"""Run a JSON collector against a local server that denies access."""

import asyncio
import os
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch

import fakeredis.aioredis
from aiohttp import web
from collectors import main, utils
from collectors.metrics import CollectorMetrics
from test_collector_telemetry import SETTINGS_ENV

POLLS = 50


class OutboundRequestTest(IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.received = []
        self.status = 200
        self.valkey = fakeredis.aioredis.FakeRedis(decode_responses=True)

        async def reply(request):
            self.received.append(request)
            return web.json_response([], status=self.status)

        app = web.Application()
        app.router.add_get("/spots", reply)
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        await web.TCPSite(self.runner, "127.0.0.1", 0).start()

    async def asyncTearDown(self):
        await self.runner.cleanup()
        await self.valkey.aclose()

    async def collect(self):
        """Poll without real delays until the collector has slept POLLS times."""
        sleeps = 0
        real_sleep = asyncio.sleep

        async def sleep(delay, *args):
            nonlocal sleeps
            sleeps += 1
            if sleeps == POLLS:
                raise asyncio.CancelledError
            await real_sleep(0)

        with (
            patch.dict(os.environ, SETTINGS_ENV, clear=True),
            patch("collectors.db.valkey_config.get_valkey_client", return_value=self.valkey),
            patch("collectors.utils.asyncio.sleep", side_effect=sleep),
        ):
            try:
                await utils.run_json_spot_collector(
                    asyncio.Queue(),
                    source_label="POTA",
                    metric_name="pota",
                    url=f"http://127.0.0.1:{self.runner.addresses[0][1]}/spots",
                    poll_interval=60,
                    request_timeout=5,
                    spot_expiration=1,
                    get_spot_key=lambda spot: "test",
                    parse_spot=lambda spot: spot,
                    sort_key=lambda spot: 0,
                )
            except asyncio.CancelledError:
                pass

    async def test_requests_identify_the_project(self):
        await self.collect()
        self.assertGreater(len(self.received), 1)
        self.assertRegex(self.received[0].headers["User-Agent"], r"^HolyCluster .*https://.*@")

    async def test_denied_access_stops_requests(self):
        self.status = 403
        await self.collect()
        self.assertEqual(len(self.received), 1)
        self.assertEqual(utils.metrics.registry.get_sample_value("holycluster_outbound_blocked", {"target": "pota"}), 1)

    async def test_requests_stay_within_the_hourly_limit(self):
        # All polls happen in the same moment, as in a retry loop without a delay.
        with patch("shared.request_guard.LIMIT_FACTOR", 0.1):
            await self.collect()
        self.assertEqual(len(self.received), 6)

    async def test_disabled_feed_is_not_started_and_not_an_outage(self):
        metrics = CollectorMetrics()
        with (
            patch.object(main, "metrics", metrics),
            patch.object(main, "run_pota_collector", side_effect=AssertionError("must not start")),
            patch.object(main, "run_wwff_collector"),
        ):
            tasks = main.start_json_collectors(asyncio.Queue(), frozenset({"pota", "dxheat"}))
        await asyncio.gather(*tasks)
        self.assertEqual([task.get_name() for task in tasks], ["spots.wwff.co"])
        name = "holycluster_collector_source_up"
        self.assertIsNone(metrics.registry.get_sample_value(name, {"source": "pota"}))
        self.assertEqual(metrics.registry.get_sample_value(name, {"source": "wwff"}), 0)
