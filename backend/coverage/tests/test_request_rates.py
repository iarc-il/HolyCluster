"""Simulate an hour of upstream trouble for each feed and count the requests that arrive.

A new feed is included automatically through ADAPTERS. It needs a captured reply.
"""

import asyncio
import json
import math
import unittest
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import MagicMock

import fakeredis.aioredis
from aiohttp import web
from prometheus_client import CollectorRegistry
from shared.request_guard import OutboundMetrics, RequestGuard

from coverage_comparator.adapters import Snapshot
from coverage_comparator.main import ADAPTERS
from coverage_comparator.service import run_adapter

CAPTURED = Path(__file__).parent / "captured"
CAPTURED_AT = datetime(2026, 12, 23, 8, 33, tzinfo=UTC).timestamp()
HOUR = 3600
# These replies cannot trigger a backoff, so the poll rate is constant and a part of an hour shows it.
STEADY = ("healthy", "bad_spot", "garbage")
STEADY_SECONDS = 900
STOP_AFTER = 1500  # Enough to prove that a feed is out of control.
BACKOFF_REQUESTS = 20  # An hour of failures must stay far below normal polling.
FAILURES = ("server_error", "dropped", "timeout")
SCENARIOS = (*STEADY, "denied", "throttled", *FAILURES)
# The operator reported these frequencies from the live DX Data feed.
DXDATA_ROWS = [
    {"spotter": "W1AA", "dx": "4X1AA", "frequency": frequency, "time": "2026-12-23 08:32Z", "comment": "CQ"}
    for frequency in ("14.255.0", "1296.800.0", "10489.540.0")
]
BAD_SPOT = {"broken": True}


def captured_body(service: str, bad_spot: bool) -> str:
    if service == "dxdata":
        return json.dumps({"spots": DXDATA_ROWS + [BAD_SPOT] * bad_spot})
    if service == "dxscape":
        text = (CAPTURED / "dxscape.html").read_text()
        return text.replace("<pre>\n", "<pre>\nbroken\n") if bad_spot else text
    payload = json.loads((CAPTURED / f"{service}.json").read_text())
    if bad_spot:
        rows = payload if isinstance(payload, list) else payload.get("spots", payload.get("s"))
        if isinstance(rows, dict):
            rows["broken"] = BAD_SPOT
        else:
            rows.append(BAD_SPOT)
    return json.dumps(payload)


class SimulatedClock:
    def __init__(self, received: Counter, name: str, duration: float):
        self.now = CAPTURED_AT
        self.end = CAPTURED_AT + duration
        self.received = received
        self.name = name

    def __call__(self) -> float:
        return self.now

    async def sleep(self, delay: float):
        self.now += delay
        # Give local socket traffic a moment of real time.
        await asyncio.sleep(0.001)
        if self.now >= self.end or self.received[self.name] > STOP_AFTER:
            raise asyncio.CancelledError


class StubMatcher:
    sample_max_bytes = 4096
    metrics = MagicMock()

    async def health(self, *args, **kwargs):
        pass

    async def observe(self, *args, **kwargs):
        pass


class RunawayFeed:
    """The worst case: it ignores every error, the guard's refusal included."""

    service = "dxdata"
    poll_interval = 5.0
    requests_per_hour = 10

    def __init__(self, guard, clock, http_url, ws_url):
        self.session = guard.httpx_client()
        self.url = http_url

    async def poll(self):
        try:
            await self.session.get(self.url)
        except Exception:
            pass
        return Snapshot([], recoverable=False)

    async def close(self):
        await self.session.aclose()


class RequestRateTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        # Debug mode records a traceback for each callback, which makes these tests several times slower.
        asyncio.get_running_loop().set_debug(False)
        self.redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
        self.metrics = OutboundMetrics(CollectorRegistry())
        self.received = Counter()
        self.clocks = {}
        app = web.Application()
        app.router.add_get("/{service}/{scenario}/{path:.*}", self.reply)
        self.runner = web.AppRunner(app, shutdown_timeout=0.1)
        await self.runner.setup()
        await web.TCPSite(self.runner, "127.0.0.1", 0).start()
        self.address = f"127.0.0.1:{self.runner.addresses[0][1]}"

    async def asyncTearDown(self):
        await self.runner.cleanup()
        await self.redis.aclose()

    async def reply(self, request):
        service, scenario = request.match_info["service"], request.match_info["scenario"]
        self.received[f"{service}-{scenario}"] += 1
        if scenario == "denied":
            return web.Response(status=403)
        if scenario == "throttled":
            return web.Response(status=429, headers={"Retry-After": str(HOUR // 2)})
        if scenario == "server_error":
            return web.Response(status=500)
        if scenario == "dropped":
            request.transport.close()
            return web.Response()
        if request.headers.get("Upgrade"):
            return await self.live(request, scenario)
        if scenario == "garbage":
            return web.Response(text="not a snapshot")
        return web.Response(text=captured_body(service, scenario == "bad_spot"), content_type="application/json")

    async def live(self, request, scenario):
        socket = web.WebSocketResponse()
        await socket.prepare(request)
        if scenario == "bad_spot":
            await socket.send_json({"type": "spot", "spot": BAD_SPOT})
        elif scenario == "garbage":
            await socket.send_str("not a message")
        elif scenario == "closed":
            await socket.close()
        elif scenario == "flapping":
            # Drop the connection only after the feed has accepted it.
            clock = self.clocks["dxdata-flapping"]
            accepted = clock()
            while clock() < accepted + 5:
                await asyncio.sleep(0.001)
            await socket.close()
        async for _ in socket:
            pass
        return socket

    async def simulate(self, service: str, scenario: str, limit=math.inf, adapter_class=None) -> int:
        name = f"{service}-{scenario}"
        adapter_class = adapter_class or ADAPTERS[service]
        steady = scenario in STEADY and service != "dxdata"
        clock = self.clocks[name] = SimulatedClock(self.received, name, STEADY_SECONDS if steady else HOUR)
        guard = RequestGuard(
            name, self.redis, self.metrics, expected_per_hour=adapter_class.requests_per_hour, clock=clock
        )
        # Without the guard's limit, the feed's own retry logic must keep the rate down.
        if limit is not None:
            guard.limit = limit
        if scenario == "timeout":
            before_request = guard.before_request

            async def time_out():
                await before_request()
                self.received[name] += 1
                raise TimeoutError

            guard.before_request = time_out
        base = f"{self.address}/{service}/{scenario}"
        urls = (
            {"http_url": f"http://{base}/seed", "ws_url": f"ws://{base}/live"}
            if service == "dxdata"
            else {"base_url": f"http://{base}"}
        )
        try:
            await run_adapter(StubMatcher(), adapter_class(guard=guard, clock=clock, **urls), sleep=clock.sleep)
        except asyncio.CancelledError:
            pass
        return self.received[name]

    async def test_feeds_stay_polite_when_upstream_misbehaves(self):
        cases = [(service, scenario) for service in ADAPTERS for scenario in SCENARIOS]
        cases += [("dxdata", "closed"), ("dxdata", "flapping")]
        counts = await asyncio.gather(*(self.simulate(*case) for case in cases))
        for (service, scenario), count in zip(cases, counts, strict=True):
            with self.subTest(service=service, scenario=scenario):
                expected = ADAPTERS[service].requests_per_hour * STEADY_SECONDS / HOUR
                self.assertGreater(count, 0)
                if scenario == "denied":
                    self.assertEqual(count, 1)
                elif scenario == "throttled":
                    self.assertLessEqual(count, 2)
                elif service == "dxdata" and scenario in ("healthy", "bad_spot"):
                    self.assertEqual(count, 2)
                elif scenario in FAILURES or service == "dxdata":
                    self.assertLessEqual(count, BACKOFF_REQUESTS)
                else:
                    self.assertLessEqual(count, expected)
                    if scenario == "healthy":
                        self.assertGreater(count, expected * 0.9)

    async def test_guard_limits_a_feed_that_ignores_every_error(self):
        count = await self.simulate("dxdata", "healthy", limit=None, adapter_class=RunawayFeed)
        # The simulated hour touches two clock hours. Each permits three times the healthy rate.
        self.assertEqual(count, 2 * 3 * RunawayFeed.requests_per_hour)
        self.assertEqual(await self.simulate("dxdata", "denied", limit=None, adapter_class=RunawayFeed), 1)


if __name__ == "__main__":
    unittest.main()
