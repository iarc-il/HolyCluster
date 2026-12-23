"""Drive the guard through real sessions against a local server."""

import unittest
from datetime import UTC, datetime
from email.utils import format_datetime

import aiohttp
import fakeredis.aioredis
from aiohttp import web
from prometheus_client import CollectorRegistry

from shared.request_guard import OutboundMetrics, RequestGuard, RequestRefused

HOUR = 1_800_000_000


class RequestGuardTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.now = HOUR
        self.redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
        self.registry = CollectorRegistry()
        self.metrics = OutboundMetrics(self.registry)
        self.received = []
        self.reply = lambda request: web.Response(text="ok")

        async def handle(request):
            self.received.append(request)
            return self.reply(request)

        app = web.Application()
        app.router.add_get("/{path:.*}", handle)
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        await web.TCPSite(self.runner, "127.0.0.1", 0).start()
        self.url = f"http://127.0.0.1:{self.runner.addresses[0][1]}/"

    async def asyncTearDown(self):
        await self.runner.cleanup()
        await self.redis.aclose()

    def guard(self, expected=1):
        return RequestGuard("feed", self.redis, self.metrics, expected_per_hour=expected, clock=lambda: self.now)

    async def aiohttp_get(self, guard, **options):
        async with guard.aiohttp_session() as session, session.get(self.url, **options) as response:
            return response.status

    async def httpx_get(self, guard, **options):
        async with guard.httpx_client(**options) as client:
            return (await client.get(self.url)).status_code

    async def websocket(self, guard):
        async with guard.aiohttp_session() as session:
            try:
                async with session.ws_connect(self.url):
                    return 101
            except aiohttp.WSServerHandshakeError as error:
                return error.status

    def value(self, name, **labels):
        return self.registry.get_sample_value(f"holycluster_outbound_{name}", {"target": "feed", **labels})

    async def refused(self, send, guard):
        with self.assertRaises(RequestRefused) as caught:
            await send(guard)
        return caught.exception

    async def reset(self):
        await self.redis.flushall()
        self.received.clear()

    async def test_requests_identify_the_project_and_a_contact(self):
        for send in (self.aiohttp_get, self.httpx_get, self.websocket):
            with self.subTest(send=send.__name__):
                await self.reset()
                await send(self.guard())
                (request,) = self.received
                self.assertRegex(request.headers["User-Agent"], r"^HolyCluster .*https://.*@")
                self.assertNotIn("Origin", request.headers)

    async def test_hourly_limit_holds_across_restarts(self):
        for send in (self.aiohttp_get, self.httpx_get, self.websocket):
            with self.subTest(send=send.__name__):
                await self.reset()
                self.now = HOUR + 600
                for _ in range(3):
                    await send(self.guard())
                refusal = await self.refused(send, self.guard())
                self.assertEqual((refusal.reason, refusal.retry_after), ("limit", 3000))
                self.assertEqual(len(self.received), 3)
                self.now += refusal.retry_after
                await send(self.guard())
                self.assertEqual(len(self.received), 4)

    async def test_denied_access_stops_requests_until_cleared(self):
        for send in (self.aiohttp_get, self.httpx_get, self.websocket):
            for status in (401, 403):
                with self.subTest(send=send.__name__, status=status):
                    await self.reset()
                    self.reply = lambda request, status=status: web.Response(status=status)
                    self.assertEqual(await send(self.guard()), status)
                    self.assertEqual(self.value("blocked"), 1)
                    self.now += 7 * 86400
                    self.assertEqual((await self.refused(send, self.guard())).reason, "blocked")
                    self.assertEqual(self.value("blocked"), 1)
                    self.assertEqual(len(self.received), 1)
                    await self.redis.delete("request-guard:feed:blocked")
                    self.reply = lambda request: web.Response(text="ok")
                    await send(self.guard())
                    self.assertEqual(self.value("blocked"), 0)
                    self.assertEqual(len(self.received), 2)

    async def test_retry_after_pauses_requests(self):
        date = format_datetime(datetime.fromtimestamp(HOUR + 120, UTC), usegmt=True)
        for send in (self.aiohttp_get, self.httpx_get):
            for status, header, delay in ((429, "120", 120), (503, date, 120), (429, "9999999", 86400)):
                with self.subTest(send=send.__name__, status=status, header=header):
                    await self.reset()
                    self.now = HOUR
                    self.reply = lambda request, status=status, header=header: web.Response(
                        status=status, headers={"Retry-After": header}
                    )
                    self.assertEqual(await send(self.guard()), status)
                    refusal = await self.refused(send, self.guard())
                    self.assertEqual((refusal.reason, refusal.retry_after), ("paused", delay))
                    self.now += delay
                    await send(self.guard())
                    self.assertEqual(len(self.received), 2)

    async def test_unusable_retry_after_does_not_pause(self):
        for header in ("soon", "-5", "nan", ""):
            with self.subTest(header=header):
                await self.reset()
                self.reply = lambda request, header=header: web.Response(status=429, headers={"Retry-After": header})
                await self.httpx_get(self.guard())
                await self.httpx_get(self.guard())
                self.assertEqual(len(self.received), 2)

    async def test_redirects_count_as_requests(self):
        self.reply = lambda request: web.Response(status=302, headers={"Location": self.url})
        for send in (self.aiohttp_get, lambda guard: self.httpx_get(guard, follow_redirects=True)):
            await self.reset()
            self.assertEqual((await self.refused(send, self.guard())).reason, "limit")
            self.assertEqual(len(self.received), 3)

    async def test_targets_are_independent(self):
        self.reply = lambda request: web.Response(status=403)
        await self.httpx_get(self.guard())
        self.reply = lambda request: web.Response(text="ok")
        other = RequestGuard("other", self.redis, self.metrics, expected_per_hour=1, clock=lambda: self.now)
        self.assertEqual(await self.httpx_get(other), 200)

    async def test_metrics_count_what_was_sent(self):
        for _ in range(3):
            await self.httpx_get(self.guard())
        await self.refused(self.httpx_get, self.guard())
        self.assertEqual(self.value("requests_total"), len(self.received))
        self.assertEqual(self.value("responses_total", status="2xx"), 3)
        self.assertEqual(self.value("refusals_total", reason="limit"), 1)
        self.assertEqual(self.value("expected_requests_per_hour"), 1)
