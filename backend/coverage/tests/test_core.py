import json
import unittest
from datetime import UTC, datetime
from unittest.mock import MagicMock

import fakeredis.aioredis
from prometheus_client import CollectorRegistry, generate_latest

from coverage_comparator.adapters import SERVICES, FakeAdapter, Snapshot
from coverage_comparator.feeds.dxsummit import DXSummitAdapter
from coverage_comparator.matcher import Matcher, empty_state
from coverage_comparator.metrics import Metrics
from coverage_comparator.postgres_samples import PostgresSampleSink
from coverage_comparator.samples import MemorySampleSink
from coverage_comparator.service import consume_snapshot

SPOT = {"time": "1200", "dx_callsign": "4X1AA", "frequency": 14074.0, "spotter_callsign": "W1AA"}


class MatcherTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
        self.registry = CollectorRegistry()
        self.metrics = Metrics(self.registry)
        self.sink = MemorySampleSink()
        self.matcher = Matcher(self.redis, self.metrics, self.sink, window=60)
        for source in ("holy", *SERVICES):
            await self.matcher.health(source, True, 0)
            await self.matcher.health(source, True, 60)

    async def asyncTearDown(self):
        await self.redis.aclose()

    def count(self, service, result):
        return (
            self.registry.get_sample_value(
                "holycluster_coverage_outcomes_total", {"service": service, "result": result}
            )
            or 0
        )

    def cause_count(self, service, cause):
        return (
            self.registry.get_sample_value(
                "holycluster_coverage_service_only_causes_total", {"service": service, "cause": cause}
            )
            or 0
        )

    async def test_default_window_covers_delayed_feed(self):
        redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
        registry = CollectorRegistry()
        matcher = Matcher(redis, Metrics(registry), MemorySampleSink())
        for source in ("holy", "dxscape"):
            for now in (0, 60, 120, 180):
                await matcher.health(source, True, now)
        await matcher.observe("holy", SPOT, 180)
        for source in ("holy", "dxscape"):
            await matcher.health(source, True, 299)
        await matcher.observe("dxscape", SPOT, 299)
        await matcher.finalize(360)
        self.assertEqual(
            registry.get_sample_value(
                "holycluster_coverage_outcomes_total", {"service": "dxscape", "result": "matched"}
            ),
            1,
        )
        await redis.aclose()

    async def test_additive_service_state_migration(self):
        state = empty_state()
        state["version"] = 1
        state["feeds"]["holy"]["generation"] = 4
        state["outcomes"]["dxsummit|matched"] = 7
        del state["feeds"]["dxscape"]
        await self.redis.set("coverage:state", json.dumps(state))

        await self.matcher.restart(100)

        migrated = json.loads(await self.redis.get("coverage:state"))
        self.assertEqual(migrated["version"], 2)
        self.assertEqual(set(migrated["feeds"]), {"holy", *SERVICES})
        self.assertFalse(migrated["feeds"]["dxscape"]["up"])
        self.assertEqual(migrated["feeds"]["dxscape"]["generation"], 1)
        self.assertEqual(migrated["feeds"]["holy"]["generation"], 5)
        self.assertEqual(migrated["outcomes"]["dxsummit|matched"], 7)

    async def test_service_only_outcomes_are_attributed_to_pipeline_results(self):
        cases = (
            ([], "not_observed"),
            (["invalid_band"], "invalid_band"),
            (["geo_error", "invalid_callsign"], "multiple_drops"),
            (["invalid_band", "success"], "pipeline_gap"),
        )
        for index, (results, cause) in enumerate(cases):
            spot = {**SPOT, "dx_callsign": f"4X{index}AA"}
            await self.matcher.observe("dxsummit", spot, 60)
            for result in results:
                await self.matcher.observe_pipeline(spot, result, 61)
        await self.matcher.finalize(120)
        for _, cause in cases:
            self.assertEqual(self.cause_count("dxsummit", cause), 1)

    async def test_spotter_origin_markers_do_not_split_identity(self):
        markers = ("-#", "-@", "-2-@", " -@")
        for index, marker in enumerate(markers):
            spot = {**SPOT, "dx_callsign": f"4X{index}AA"}
            await self.matcher.observe("holy", spot, 60)
            await self.matcher.observe("dxscape", {**spot, "spotter_callsign": f"W1AA{marker}"}, 61)
        await self.matcher.finalize(130)
        self.assertEqual(self.count("dxscape", "matched"), len(markers))
        self.assertEqual(self.count("dxscape", "service_only"), 0)

    async def test_spotter_matches_on_its_base_call(self):
        # DXdata drops the spotter's portable prefix or suffix, and some nodes cut spotters to 8 characters.
        cases = (("UD6AOP/0", "UD6AOP"), ("J6/8P5KH", "8P5KH"), ("SP8QC/P", "SP8QC"), ("LZ1001SWL", "LZ1001SW"))
        for index, (telnet, service) in enumerate(cases):
            spot = {**SPOT, "dx_callsign": f"4X{index}AA"}
            await self.matcher.observe("holy", {**spot, "spotter_callsign": telnet}, 60)
            await self.matcher.observe("dxdata", {**spot, "spotter_callsign": service}, 61)
        await self.matcher.finalize(130)
        self.assertEqual(self.count("dxdata", "matched"), len(cases))
        self.assertEqual(self.count("dxdata", "service_only"), 0)

    async def test_frequency_rounding_differences_still_match(self):
        pairs = ((7076.17, "7076.1"), (7076.6, 7076.5), (1830.45, 1830.4), (7076.25, 7076.3))
        for index, (ours, theirs) in enumerate(pairs):
            spot = {**SPOT, "dx_callsign": f"4X{index}AA"}
            await self.matcher.observe("holy", {**spot, "frequency": ours}, 60)
            await self.matcher.observe("dxdata", {**spot, "frequency": theirs}, 61)
        dropped = {**SPOT, "dx_callsign": "4X9AA"}
        await self.matcher.observe("dxdata", {**dropped, "frequency": 7076.1}, 60)
        await self.matcher.observe_pipeline({**dropped, "frequency": 7076.17}, "invalid_band", 61)
        distinct = {**SPOT, "dx_callsign": "4X8AA"}
        await self.matcher.observe("holy", {**distinct, "frequency": 14074.0}, 60)
        await self.matcher.observe("dxdata", {**distinct, "frequency": 14074.2}, 61)
        await self.matcher.finalize(130)
        self.assertEqual(self.count("dxdata", "matched"), len(pairs))
        self.assertEqual(self.count("dxdata", "holy_only"), 1)
        self.assertEqual(self.count("dxdata", "service_only"), 2)
        self.assertEqual(self.cause_count("dxdata", "invalid_band"), 1)
        self.assertEqual(self.cause_count("dxdata", "not_observed"), 1)

    async def test_dx_summit_web_spots_are_attributed_as_web_only(self):
        def dxsummit(number, dx, spotter):
            record = {"id": number, "time": "2026-11-03T12:00:00Z", "frequency": 14074, "comment": ""}
            return DXSummitAdapter._normalize({**record, "dx_call": dx, "de_call": spotter})[1]

        web = dxsummit(1, "4X1AA", "w1aa-@")
        await self.matcher.observe("dxsummit", web, 60)
        await self.matcher.observe("dxdata", {**web, "spotter_callsign": "W1AA"}, 61)
        dropped = dxsummit(2, "4X2AA", "w1aa-@")
        await self.matcher.observe("dxsummit", dropped, 60)
        await self.matcher.observe_pipeline({**dropped, "spotter_callsign": "W1AA"}, "invalid_band", 61)
        await self.matcher.observe("dxsummit", dxsummit(3, "4X3AA", "w1aa"), 60)
        await self.matcher.finalize(130)
        self.assertEqual(self.cause_count("dxsummit", "web_only"), 1)
        self.assertEqual(self.cause_count("dxdata", "web_only"), 1)
        self.assertEqual(self.cause_count("dxsummit", "invalid_band"), 1)
        self.assertEqual(self.cause_count("dxsummit", "not_observed"), 1)

    async def test_holy_output_takes_precedence_over_pipeline_drop(self):
        await self.matcher.observe("dxsummit", SPOT, 60)
        await self.matcher.observe_pipeline(SPOT, "invalid_band", 61)
        await self.matcher.observe("holy", SPOT, 62)
        await self.matcher.finalize(120)
        self.assertEqual(self.count("dxsummit", "matched"), 1)
        self.assertEqual(self.cause_count("dxsummit", "invalid_band"), 0)

    async def test_pipeline_metadata_does_not_start_comparison_window(self):
        self.assertEqual(await self.matcher.observe_pipeline(SPOT, "success", 60), "pending")
        await self.matcher.observe("dxsummit", SPOT, 119)
        self.assertEqual(await self.matcher.observe_pipeline(SPOT, "success", 119), "matched")
        await self.matcher.observe("holy", SPOT, 170)
        await self.matcher.finalize(179)
        self.assertEqual(self.count("dxsummit", "matched"), 1)
        self.assertEqual(self.count("dxsummit", "service_only"), 0)

    async def test_late_pipeline_metadata_does_not_reach_repeated_identity(self):
        await self.matcher.observe("dxsummit", SPOT, 60)
        await self.matcher.finalize(120)
        self.assertEqual(await self.matcher.observe_pipeline(SPOT, "invalid_band", 121), "discarded")
        for source in ("holy", "dxsummit"):
            await self.matcher.health(source, True, 130)
        await self.matcher.observe("dxsummit", SPOT, 130)
        await self.matcher.finalize(190)
        self.assertEqual(self.count("dxsummit", "service_only"), 2)
        self.assertEqual(self.cause_count("dxsummit", "invalid_band"), 0)
        self.assertEqual(self.cause_count("dxsummit", "not_observed"), 2)

    async def test_discarded_pipeline_metadata_extends_finalized_marker(self):
        await self.matcher.observe("dxsummit", SPOT, 60)
        await self.matcher.finalize(120)
        for source in ("holy", "dxsummit"):
            await self.matcher.health(source, True, 120)
        self.assertEqual(await self.matcher.observe_pipeline(SPOT, "invalid_band", 179), "discarded")

        for source in ("holy", "dxsummit"):
            await self.matcher.health(source, True, 181)
        await self.matcher.observe("dxsummit", SPOT, 181)
        self.assertEqual(await self.matcher.observe_pipeline(SPOT, "invalid_band", 182), "discarded")
        await self.matcher.finalize(241)
        self.assertEqual(self.cause_count("dxsummit", "invalid_band"), 0)
        self.assertEqual(self.cause_count("dxsummit", "not_observed"), 2)

    async def test_example_throttle_does_not_sample_outcome_metrics(self):
        sink = PostgresSampleSink(MagicMock(), clock=lambda: 0, utcnow=lambda: datetime.fromtimestamp(120, UTC))
        sink.sessions = MagicMock()
        self.matcher.sink = sink
        for index in range(10):
            await self.matcher.observe("holy", {**SPOT, "dx_callsign": f"4X{index}AA"}, 60)
        await self.matcher.finalize(120)
        for service in SERVICES:
            self.assertEqual(self.count(service, "holy_only"), 10)
        sink.sessions.begin.assert_not_called()
        state = json.loads(await self.redis.get("coverage:state"))
        self.assertEqual(state["samples"], {})

    async def test_either_order_and_repeat_dedupe(self):
        for first, second in (("holy", "dxsummit"), ("dxsummit", "holy")):
            with self.subTest(first=first):
                await self.redis.flushall()
                await self.asyncSetUp()
                await self.matcher.observe(first, SPOT, 60)
                await self.matcher.observe(first, SPOT, 90)
                await self.matcher.observe(second, SPOT, 119)
                await self.matcher.finalize(150)
                self.assertEqual(self.count("dxsummit", "matched"), 1)
                self.assertEqual(self.count("dxsummit", "holy_only"), 0)

    async def test_repeated_source_extends_window(self):
        await self.matcher.observe("holy", SPOT, 60)
        await self.matcher.observe("holy", SPOT, 110)
        await self.matcher.observe("dxsummit", SPOT, 169)
        await self.matcher.finalize(170)
        self.assertEqual(self.count("dxsummit", "matched"), 1)
        self.assertEqual(self.count("dxsummit", "holy_only"), 0)
        self.assertEqual(self.count("dxsummit", "service_only"), 0)

    async def test_window_extension_is_bounded(self):
        await self.matcher.observe("holy", SPOT, 60)
        await self.matcher.observe("holy", SPOT, 119)
        await self.matcher.observe("holy", SPOT, 178)
        await self.matcher.finalize(179.999)
        self.assertEqual(self.count("dxsummit", "holy_only"), 0)
        await self.matcher.finalize(180)
        self.assertEqual(self.count("dxsummit", "holy_only"), 1)

    async def test_source_time_difference_matches_within_observation_window(self):
        await self.matcher.observe("holy", SPOT, 60)
        await self.matcher.observe("dxsummit", {**SPOT, "time": "1201Z"}, 61)
        await self.matcher.finalize(120)
        self.assertEqual(self.count("dxsummit", "matched"), 1)
        self.assertEqual(self.count("dxsummit", "holy_only"), 0)
        self.assertEqual(self.count("dxsummit", "service_only"), 0)

    async def test_exact_boundary_and_new_window(self):
        await self.matcher.observe("holy", SPOT, 60)
        await self.matcher.finalize(119.999)
        self.assertEqual(self.count("dxsummit", "holy_only"), 0)
        await self.matcher.observe("dxsummit", SPOT, 120)
        self.assertEqual(self.count("dxsummit", "holy_only"), 1)
        await self.matcher.finalize(180)
        self.assertEqual(self.count("dxsummit", "service_only"), 1)
        self.assertEqual(len(self.sink.samples), len(SERVICES) + 1)

    async def test_pairwise_and_absent_sides(self):
        await self.matcher.observe("dxsummit", SPOT, 60)
        await self.matcher.finalize(120)
        self.assertEqual(self.count("dxsummit", "service_only"), 1)
        self.assertEqual(self.count("dxheat", "service_only"), 0)
        for source in ("holy", *SERVICES):
            await self.matcher.health(source, True, 121)
        await self.matcher.observe("holy", SPOT, 121)
        await self.matcher.observe("dxheat", SPOT, 122)
        await self.matcher.finalize(181)
        self.assertEqual(self.count("dxheat", "matched"), 1)
        self.assertEqual(self.count("dxwatch", "holy_only"), 1)

    async def test_health_generation_failure_and_recovery_skip(self):
        await self.matcher.observe("holy", SPOT, 60)
        await self.matcher.health("dxsummit", False, 70)
        await self.matcher.health("dxsummit", True, 71)
        await self.matcher.finalize(131)
        self.assertEqual(self.count("dxsummit", "holy_only"), 0)
        self.assertEqual(self.count("dxheat", "holy_only"), 1)

    async def test_startup_stale_and_saturated_skip(self):
        await self.matcher.restart(60)
        await self.matcher.observe("holy", SPOT, 61)
        await self.matcher.finalize(121)
        self.assertEqual(self.count("dxsummit", "holy_only"), 0)
        for source in ("holy", *SERVICES):
            await self.matcher.health(source, True, 122)
            await self.matcher.health(source, True, 182)
        await self.matcher.observe("holy", SPOT, 182)
        await self.matcher.health("dxsummit", True, 190, saturated=True)
        await self.matcher.finalize(242)
        self.assertEqual(self.count("dxsummit", "holy_only"), 0)
        await self.matcher.observe("dxheat", SPOT, 400)
        await self.matcher.finalize(460)
        self.assertEqual(self.count("dxheat", "service_only"), 0)

    async def test_restart_recovers_windows_and_stream_dedupe(self):
        await self.matcher.observe("holy", SPOT, 60, event_id="60000-0")
        recovered = Matcher(self.redis, self.metrics, self.sink, window=60)
        await recovered.observe("holy", SPOT, 120, event_id="60000-0")
        await recovered.finalize(180)
        self.assertEqual(self.count("dxsummit", "holy_only"), 1)
        self.assertEqual(len(self.sink.samples), len(SERVICES))

    async def test_labels_are_bounded(self):
        with self.assertRaises(ValueError):
            await self.matcher.observe("arbitrary-user-value", SPOT, 60)
        await self.matcher.observe("holy", SPOT, 60)
        await self.matcher.finalize(120)
        for family in self.registry.collect():
            for sample in family.samples:
                self.assertLessEqual(set(sample.labels), {"service", "result", "reason", "cause"})
                if "service" in sample.labels:
                    self.assertIn(sample.labels["service"], ("holy", *SERVICES))
        self.assertNotIn(b"4X1AA", generate_latest(self.registry))

    async def test_fake_adapter_end_to_end(self):
        adapter = FakeAdapter("dxsummit", [Snapshot([SPOT])])
        await self.matcher.observe("holy", SPOT, 60)
        await consume_snapshot(self.matcher, adapter.service, await adapter.poll(), 61)
        await self.matcher.observe("holy", {**SPOT, "dx_callsign": "4X2AA"}, 62)
        await self.matcher.finalize(122)
        self.assertEqual(self.count("dxsummit", "matched"), 1)
        self.assertEqual(self.count("dxsummit", "holy_only"), 1)
        self.assertTrue(any(s["spot"]["dx_callsign"] == "4X2AA" for s in self.sink.samples.values()))
        self.assertIn(
            b'holycluster_coverage_outcomes_total{result="matched",service="dxsummit"} 1.0',
            generate_latest(self.registry),
        )

    async def test_state_is_bounded(self):
        matcher = Matcher(self.redis, self.metrics, self.sink, max_windows=1, window=60)
        await matcher.observe("holy", SPOT, 60)
        await matcher.observe("holy", {**SPOT, "dx_callsign": "4X2AA"}, 61)
        self.assertEqual(await self.redis.hlen("coverage:windows"), 1)
        self.assertEqual(await self.redis.zcard("coverage:deadlines"), 1)
        await matcher.finalize(120)
        self.assertEqual(self.count("dxsummit", "holy_only"), 0)
        state = json.loads(await self.redis.get("coverage:state"))
        self.assertEqual(state["pending_windows"], 0)
        self.assertEqual(await self.redis.hlen("coverage:windows"), 0)
