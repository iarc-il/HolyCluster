import asyncio
import ssl
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

import aiohttp
import fakeredis.aioredis
import httpx
from prometheus_client import CollectorRegistry
from coverage_comparator.adapters import FakeAdapter, Snapshot
from coverage_comparator.matcher import Matcher
from coverage_comparator.metrics import Metrics
from coverage_comparator.samples import MemorySampleSink
from coverage_comparator.service import consume_snapshot, run_adapter
from coverage_comparator.settings import Settings

SPOT = {"time": "1200", "dx_callsign": "4X1AA", "frequency": "14074", "spotter_callsign": "W1AA"}


class SafetyTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
        self.registry = CollectorRegistry()
        self.sink = MemorySampleSink()
        self.matcher = Matcher(self.redis, Metrics(self.registry), self.sink, window=60)
        for source in ("holy", "dxsummit"):
            await self.matcher.health(source, True, 0)
            await self.matcher.health(source, True, 60)

    async def asyncTearDown(self):
        await self.redis.aclose()

    async def test_incomplete_snapshots_skip_instead_of_mismatch(self):
        for snapshot, reason in (
            (Snapshot([], saturated=True), "saturated"),
            (Snapshot([], recoverable=False), "unrecoverable"),
        ):
            with self.subTest(reason=reason):
                await self.matcher.observe("holy", SPOT, 60)
                await consume_snapshot(self.matcher, "dxsummit", snapshot, 61)
                await self.matcher.finalize(120)
                self.assertEqual(
                    self.registry.get_sample_value(
                        "holycluster_coverage_outcomes_total", {"service": "dxsummit", "result": "holy_only"}
                    ),
                    0,
                )
                self.assertEqual(
                    self.registry.get_sample_value(
                        "holycluster_coverage_skipped_total", {"service": "dxsummit", "reason": reason}
                    ),
                    1,
                )
                await self.redis.flushall()
                await self.asyncSetUp()

    async def test_sample_retry_is_durable_and_idempotent(self):
        await self.matcher.observe("holy", SPOT, 60)
        self.sink.put = AsyncMock(side_effect=RuntimeError("database unavailable"))
        with self.assertRaises(RuntimeError):
            await self.matcher.finalize(120)
        recovered_sink = MemorySampleSink()
        recovered = Matcher(self.redis, self.matcher.metrics, recovered_sink, window=60)
        await recovered.finalize(121)
        await recovered.finalize(122)
        self.assertEqual(len(recovered_sink.samples), 1)
        self.assertEqual(
            self.registry.get_sample_value(
                "holycluster_coverage_outcomes_total", {"service": "dxsummit", "result": "holy_only"}
            ),
            1,
        )

    async def test_snapshot_parse_error_invalidates_all_observations(self):
        await self.matcher.observe("holy", SPOT, 60)
        await consume_snapshot(self.matcher, "dxsummit", Snapshot([SPOT, {"time": "bad"}]), 61)
        await self.matcher.finalize(120)
        self.assertEqual(
            self.registry.get_sample_value("holycluster_coverage_parse_errors_total", {"service": "dxsummit"}), 1
        )
        self.assertEqual(
            self.registry.get_sample_value(
                "holycluster_coverage_outcomes_total", {"service": "dxsummit", "result": "matched"}
            ),
            0,
        )

    async def test_adapter_cancellation_closes_resources(self):
        adapter = FakeAdapter("dxsummit", [])
        adapter.poll = AsyncMock(side_effect=asyncio.CancelledError())
        adapter.close = AsyncMock()
        with self.assertRaises(asyncio.CancelledError):
            await run_adapter(self.matcher, adapter)
        adapter.close.assert_awaited_once()

    async def test_expected_network_failures_report_once_per_sustained_outage(self):
        request = httpx.Request("GET", "https://example.test")
        for error in (
            TimeoutError(),
            aiohttp.ClientConnectionError("unavailable"),
            aiohttp.ClientResponseError(MagicMock(), (), status=502, message="Bad Gateway"),
            httpx.ConnectError("unavailable", request=request),
            httpx.ReadTimeout("unavailable", request=request),
            httpx.RemoteProtocolError("incomplete chunked read", request=request),
            httpx.HTTPStatusError(
                "service unavailable",
                request=request,
                response=httpx.Response(503, request=request),
            ),
        ):
            with self.subTest(error=type(error).__name__):
                adapter = FakeAdapter("dxsummit", [])
                adapter.poll = AsyncMock(side_effect=[error] * 5 + [asyncio.CancelledError()])
                adapter.close = AsyncMock()
                with (
                    patch("coverage_comparator.service.capture_exception") as capture,
                    patch("coverage_comparator.service.asyncio.sleep", new_callable=AsyncMock),
                    self.assertRaises(asyncio.CancelledError),
                ):
                    await run_adapter(self.matcher, adapter)
                capture.assert_called_once_with(error, operation="coverage.poll.dxsummit")
                adapter.close.assert_awaited_once()

    async def run_polls(self, polls):
        adapter = FakeAdapter("dxsummit", [])
        adapter.poll = AsyncMock(side_effect=[*polls, asyncio.CancelledError()])
        with (
            patch("coverage_comparator.service.capture_exception") as capture,
            self.assertRaises(asyncio.CancelledError),
        ):
            await run_adapter(self.matcher, adapter, sleep=AsyncMock())
        return capture

    async def test_recovered_network_failures_are_counted_but_not_reported(self):
        error = TimeoutError()
        capture = await self.run_polls([error, error, Snapshot([])] * 3)
        capture.assert_not_called()
        self.assertEqual(
            self.registry.get_sample_value("holycluster_coverage_reconnects_total", {"service": "dxsummit"}), 6
        )

    async def test_each_sustained_outage_is_reported(self):
        error = TimeoutError()
        capture = await self.run_polls([*[error] * 4, Snapshot([]), *[error] * 4])
        self.assertEqual(capture.call_count, 2)

    async def test_outage_starting_with_lost_connections_is_reported(self):
        lost = Snapshot([], recoverable=False, lost=True)
        capture = await self.run_polls([lost, lost, lost, TimeoutError(), TimeoutError()])
        capture.assert_called_once()

    async def test_failures_after_poll_remain_reported(self):
        error = TimeoutError()
        adapter = FakeAdapter("dxsummit", [Snapshot([]), Snapshot([])])
        adapter.close = AsyncMock()
        with (
            patch(
                "coverage_comparator.service.consume_snapshot",
                new=AsyncMock(side_effect=[error, asyncio.CancelledError()]),
            ),
            patch("coverage_comparator.service.capture_exception") as capture,
            patch("coverage_comparator.service.asyncio.sleep", new_callable=AsyncMock),
            self.assertRaises(asyncio.CancelledError),
        ):
            await run_adapter(self.matcher, adapter)
        capture.assert_called_once_with(error, operation="coverage.poll.dxsummit")

    async def test_certificate_failure_remains_reported(self):
        request = httpx.Request("GET", "https://example.test")

        def make_httpx_error():
            try:
                raise httpx.ConnectError("invalid certificate", request=request) from ssl.SSLCertVerificationError(
                    1, "self signed"
                )
            except httpx.ConnectError as error:
                return error

        for error in (
            aiohttp.ClientConnectorCertificateError(MagicMock(), OSError("invalid certificate")),
            make_httpx_error(),
        ):
            with self.subTest(error=type(error).__name__):
                adapter = FakeAdapter("dxsummit", [])
                adapter.poll = AsyncMock(side_effect=[error, asyncio.CancelledError()])
                adapter.close = AsyncMock()
                with (
                    patch("coverage_comparator.service.capture_exception") as capture,
                    patch("coverage_comparator.service.asyncio.sleep", new_callable=AsyncMock),
                    self.assertRaises(asyncio.CancelledError),
                ):
                    await run_adapter(self.matcher, adapter)
                capture.assert_called_once_with(error, operation="coverage.poll.dxsummit")

    async def test_unexpected_adapter_failure_remains_reported(self):
        request = httpx.Request("GET", "https://example.test")
        for error in (
            RuntimeError("broken adapter"),
            httpx.LocalProtocolError("invalid request", request=request),
        ):
            with self.subTest(error=type(error).__name__):
                adapter = FakeAdapter("dxsummit", [])
                adapter.poll = AsyncMock(side_effect=[error, asyncio.CancelledError()])
                adapter.close = AsyncMock()
                with (
                    patch("coverage_comparator.service.capture_exception") as capture,
                    patch("coverage_comparator.service.asyncio.sleep", new_callable=AsyncMock),
                    self.assertRaises(asyncio.CancelledError),
                ):
                    await run_adapter(self.matcher, adapter)
                capture.assert_called_once_with(error, operation="coverage.poll.dxsummit")

    async def test_many_windows_recover_and_finalize_in_bounded_batches(self):
        for number in range(105):
            await self.matcher.observe("holy", {**SPOT, "dx_callsign": f"X{number}"}, 60)
        self.assertEqual(await self.redis.hlen("coverage:windows"), 105)
        recovered = Matcher(self.redis, self.matcher.metrics, self.sink, window=60)
        await recovered.finalize(120)
        self.assertEqual(await self.redis.hlen("coverage:windows"), 5)
        await recovered.finalize(120)
        self.assertEqual(await self.redis.hlen("coverage:windows"), 0)
        self.assertEqual(
            self.registry.get_sample_value(
                "holycluster_coverage_outcomes_total", {"service": "dxsummit", "result": "holy_only"}
            ),
            105,
        )

    async def test_disabled_services_emit_no_classifications_or_skips(self):
        matcher = Matcher(self.redis, self.matcher.metrics, self.sink, window=60, services=("dxsummit",))
        await matcher.observe("holy", SPOT, 60)
        await matcher.finalize(120)
        self.assertEqual(
            self.registry.get_sample_value(
                "holycluster_coverage_outcomes_total", {"service": "dxsummit", "result": "holy_only"}
            ),
            1,
        )
        self.assertEqual(
            self.registry.get_sample_value(
                "holycluster_coverage_skipped_total", {"service": "dxheat", "reason": "feed_down"}
            ),
            0,
        )

    async def test_pending_sample_limit_does_not_change_classification(self):
        matcher = Matcher(self.redis, self.matcher.metrics, self.sink, max_samples=0, window=60)
        await matcher.observe("holy", SPOT, 60)
        await matcher.finalize(120)
        self.assertEqual(len(self.sink.samples), 0)
        self.assertEqual(
            self.registry.get_sample_value(
                "holycluster_coverage_outcomes_total", {"service": "dxsummit", "result": "holy_only"}
            ),
            1,
        )


class SettingsTests(unittest.TestCase):
    def test_comparator_reuses_shared_settings_only(self):
        self.assertFalse(any(name.startswith("coverage_") for name in Settings.model_fields))
