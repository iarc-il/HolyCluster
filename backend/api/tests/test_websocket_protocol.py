import asyncio
import threading
import unittest
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from api.main import app, broadcast_spots
from shared.geo import GeoData, GeoException


class FakeExecuteResult:
    def __init__(self, spots):
        self.spots = spots

    def scalars(self):
        return self.spots


class FakeSession:
    def __init__(self, spots):
        self.spots = spots

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    async def execute(self, _statement):
        return FakeExecuteResult(self.spots)


class FakeHistoryScalarResult:
    def __init__(self, samples):
        self.samples = samples

    def all(self):
        return self.samples


class FakeHistoryExecuteResult:
    def __init__(self, samples):
        self.samples = samples

    def scalars(self):
        return FakeHistoryScalarResult(self.samples)


class FakeHistorySession:
    def __init__(self, samples):
        self.samples = samples

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    async def execute(self, _statement):
        return FakeHistoryExecuteResult(self.samples)


def create_geo_data(callsign, *, cached=False, source="qrz"):
    return GeoData(
        cached=cached,
        locator_source=source,
        locator="CM87",
        lon=-122.4,
        lat=37.7,
        dxcc_code=291,
        country="USA",
        continent="NA",
        state="CA",
        cq_zone=3,
        itu_zone=6,
    )


class WebSocketProtocolTest(unittest.TestCase):
    def setUp(self):
        app.state.active_ws_spot_connections = set()
        app.state.active_connections = set()
        patcher = patch.object(app.state, "spot_snapshot", None, create=True)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.client = TestClient(app)

    def test_ws_rejects_malformed_json(self):
        with self.client.websocket_connect("/ws") as websocket:
            websocket.send_text("not json")

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "error",
                    "error_type": "MalformedMessage",
                    "message": "WebSocket message must be valid JSON",
                },
            )

    def test_ws_requires_version(self):
        with self.client.websocket_connect("/ws") as websocket:
            websocket.send_json({"type": "spots"})

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "error",
                    "error_type": "MissingVersion",
                    "message": "Missing websocket protocol version",
                },
            )
            with self.assertRaises(WebSocketDisconnect) as disconnect:
                websocket.receive_json()
            self.assertEqual(disconnect.exception.code, 1008)

    def test_ws_closes_spots_subscription_without_ui_version(self):
        with self.client.websocket_connect("/ws") as websocket:
            websocket.send_json({"version": 1, "type": "spots", "action": "initial"})

            with self.assertRaises(WebSocketDisconnect) as disconnect:
                websocket.receive_json()
            self.assertEqual(disconnect.exception.code, 1008)

    def test_ws_rejects_unsupported_version(self):
        with self.client.websocket_connect("/ws") as websocket:
            websocket.send_json({"version": 2, "type": "spots"})

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "error",
                    "error_type": "UnsupportedVersion",
                    "message": "Unsupported websocket protocol version",
                    "received_version": 2,
                },
            )

    def test_ws_records_bounded_ui_refresh_event_without_acknowledgement(self):
        with (
            patch("api.main.metrics.UI_REFRESH_EVENTS") as counter,
            self.client.websocket_connect("/ws") as websocket,
        ):
            websocket.send_json(
                {
                    "version": 1,
                    "type": "ui_refresh",
                    "event": "blocked",
                    "blocker": "modal",
                }
            )
            websocket.send_text("not json")
            self.assertEqual(websocket.receive_json()["error_type"], "MalformedMessage")

        counter.labels.assert_called_once_with("blocked", "modal")
        counter.labels.return_value.inc.assert_called_once_with()

    def test_ws_rejects_unbounded_ui_refresh_values(self):
        invalid_messages = [
            {"event": "private", "blocker": "none"},
            {"event": ["private"], "blocker": "none"},
            {"event": "blocked", "blocker": "private"},
            {"event": "blocked", "blocker": ["private"]},
            {"event": "blocked", "blocker": "none"},
            {"event": "detected", "blocker": "modal"},
            {"event": "detected", "blocker": "none", "route": "/private"},
        ]
        for values in invalid_messages:
            with self.subTest(values=values), self.client.websocket_connect("/ws") as websocket:
                websocket.send_json({"version": 1, "type": "ui_refresh", **values})
                response = websocket.receive_json()
                self.assertEqual(response["error_type"], "MalformedMessage")

    def test_ws_returns_spots_initial_response(self):
        spots = [{"dx_callsign": "K1ABC", "time": 10000}]

        with (
            patch("api.main.async_session", new=lambda: FakeSession(spots)),
            patch("api.main.cleanup_spots", new=lambda raw_spots: list(raw_spots)),
            patch("api.main.time.time", return_value=10000),
            self.client.websocket_connect("/ws") as websocket,
        ):
            websocket.send_json({"version": 1, "type": "spots", "action": "initial", "ui_version": None})

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "spots",
                    "event": "initial",
                    "server_time": 10000,
                    "spots": spots,
                },
            )
            self.assertEqual(len(app.state.active_ws_spot_connections), 1)

    def test_ws_returns_spots_catch_up_response(self):
        spots = [{"dx_callsign": "K2ABC", "time": 10000}]

        with (
            patch("api.main.async_session", new=lambda: FakeSession(spots)),
            patch("api.main.cleanup_spots", new=lambda raw_spots: list(raw_spots)),
            patch("api.main.time.time", return_value=10000),
            self.client.websocket_connect("/ws") as websocket,
        ):
            websocket.send_json(
                {"version": 1, "type": "spots", "action": "catch_up", "last_time": 123, "ui_version": None}
            )

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "spots",
                    "event": "update",
                    "server_time": 10000,
                    "spots": spots,
                },
            )
            self.assertEqual(len(app.state.active_ws_spot_connections), 1)

    def test_subscription_acknowledges_before_blocked_query(self):
        for action in ("initial", "catch_up"):
            release_query = threading.Event()
            query_started = threading.Event()
            query_finished = threading.Event()

            async def query(*_args):
                self.assertEqual(len(app.state.active_ws_spot_connections), 1)
                query_started.set()
                await asyncio.to_thread(release_query.wait, 5)
                query_finished.set()
                await broadcast_spots(app, [{"dx_callsign": "LIVE", "time": 10000}])
                return []

            with (
                patch("api.main.get_initial_spots", new=query),
                patch("api.main.get_spots_after", new=query),
                patch("api.main.time.time", return_value=10000),
                self.client.websocket_connect("/ws") as websocket,
            ):
                websocket.send_json(
                    {
                        "version": 1,
                        "type": "spots",
                        "action": action,
                        "ui_version": None,
                        "last_time": 123,
                        "subscription_id": "epoch-1",
                    }
                )
                acknowledgement = websocket.receive_json()
                self.assertEqual(
                    acknowledgement,
                    {
                        "version": 1,
                        "type": "spots",
                        "event": "subscribed",
                        "server_time": 10000,
                        "subscription_id": "epoch-1",
                        "subscription_ack": True,
                    },
                )
                self.assertTrue(query_started.wait(2))
                self.assertFalse(query_finished.is_set())
                release_query.set()
                self.assertEqual(websocket.receive_json()["spots"][0]["dx_callsign"], "LIVE")
                response = websocket.receive_json()
                self.assertEqual(response["spots"], [])
                self.assertNotIn("subscription_id", response)
                self.assertNotIn("subscription_ack", response)
                self.assertEqual(response["event"], "initial" if action == "initial" else "update")

    def test_subscription_acknowledges_before_blocked_presence_write(self):
        write_started = threading.Event()
        release_write = threading.Event()
        write_finished = threading.Event()

        async def blocked_upsert(*_args):
            write_started.set()
            await asyncio.to_thread(release_write.wait, 5)
            write_finished.set()

        release_timer = threading.Timer(1, release_write.set)
        try:
            with (
                patch("api.main.upsert_user_presence", new=blocked_upsert),
                patch("api.main.get_initial_spots", new=AsyncMock(return_value=[])),
                self.client.websocket_connect("/ws") as websocket,
            ):
                websocket.send_json(
                    {
                        "version": 1,
                        "type": "spots",
                        "action": "initial",
                        "ui_version": None,
                        "subscription_id": "epoch-1",
                        "user_id": "123e4567-e89b-42d3-a456-426614174000",
                    }
                )
                self.assertTrue(write_started.wait(2))
                release_timer.start()
                self.assertEqual(websocket.receive_json()["event"], "subscribed")
                self.assertFalse(write_finished.is_set())
        finally:
            release_write.set()
            release_timer.cancel()

    def test_ws_rejects_spots_catch_up_without_last_time(self):
        with self.client.websocket_connect("/ws") as websocket:
            websocket.send_json({"version": 1, "type": "spots", "action": "catch_up", "ui_version": None})

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "error",
                    "error_type": "MissingField",
                    "message": "Missing last_time",
                    "field": "last_time",
                },
            )

    def test_ws_returns_history_spots_response(self):
        spots = [{"dx_callsign": "K3ABC"}]
        session = FakeHistorySession(spots)

        with (
            patch("api.main.async_session", new=lambda: session),
            patch("api.main.cleanup_spots", new=lambda raw_spots: list(raw_spots)),
            self.client.websocket_connect("/ws") as websocket,
        ):
            websocket.send_json(
                {
                    "version": 1,
                    "type": "history",
                    "event": "spots",
                    "start_time": 100,
                    "end_time": 200,
                }
            )

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "history",
                    "event": "spots",
                    "start_time": 100,
                    "end_time": 200,
                    "spots": {"spots": spots},
                },
            )

    def test_ws_returns_history_propagation_response(self):
        history = {
            "start_time": 1800,
            "end_time": 3600,
            "metrics": {
                "a_index": [{"timestamp": 2000, "value": 7.0}],
                "k_index": [{"timestamp": 2000, "value": 2.0}],
                "sfi": [{"timestamp": 2000, "value": 111.0}],
            },
        }
        get_history = AsyncMock(return_value=history)

        with (
            patch("api.main.get_propagation_history_data", new=get_history),
            self.client.websocket_connect("/ws") as websocket,
        ):
            websocket.send_json(
                {
                    "version": 1,
                    "type": "history",
                    "event": "propagation",
                    "start_time": 1800,
                    "end_time": 3600,
                }
            )

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "history",
                    "event": "propagation",
                    "start_time": 1800,
                    "end_time": 3600,
                    "metrics": {
                        "a_index": [{"timestamp": 2700, "value": 7.0}],
                        "k_index": [{"timestamp": 2700, "value": 2.0}],
                        "sfi": [{"timestamp": 2700, "value": 111.0}],
                    },
                },
            )

        get_history.assert_awaited_once_with(1800, 3600)

    def test_ws_rejects_history_ranges_over_24_hours(self):
        with self.client.websocket_connect("/ws") as websocket:
            websocket.send_json(
                {
                    "version": 1,
                    "type": "history",
                    "event": "spots",
                    "start_time": 100,
                    "end_time": 86501,
                }
            )

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "error",
                    "error_type": "MalformedMessage",
                    "message": "time range cannot exceed 24 hours",
                    "field": "end_time",
                },
            )

    def test_ws_returns_search_response_for_normalized_callsign(self):
        spots = [{"dx_callsign": "K3ABC"}]
        session = FakeHistorySession(spots)
        ten_days = 10 * 86400

        with (
            patch("api.main.async_session", new=lambda: session),
            patch("api.main.cleanup_spots", new=lambda raw_spots: list(raw_spots)),
            self.client.websocket_connect("/ws") as websocket,
        ):
            websocket.send_json(
                {
                    "version": 1,
                    "type": "search",
                    "dx_callsign": " k3abc ",
                    "start_time": 100,
                    "end_time": 100 + ten_days,
                }
            )

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "search",
                    "dx_callsign": "K3ABC",
                    "start_time": 100,
                    "end_time": 100 + ten_days,
                    "truncated": False,
                    "spots": spots,
                },
            )

    def test_ws_search_truncates_to_newest_spots(self):
        # The query returns newest first; the response is oldest first.
        rows = [{"dx_callsign": "K3ABC", "time": t} for t in (300, 200, 100)]
        session = FakeHistorySession(rows)

        with (
            patch("api.main.MAX_SEARCH_RESULTS", 2),
            patch("api.main.async_session", new=lambda: session),
            patch("api.main.cleanup_spots", new=lambda raw_spots: list(raw_spots)),
            self.client.websocket_connect("/ws") as websocket,
        ):
            websocket.send_json(
                {"version": 1, "type": "search", "dx_callsign": "K3ABC", "start_time": 0, "end_time": 1000}
            )
            response = websocket.receive_json()

        self.assertTrue(response["truncated"])
        self.assertEqual([spot["time"] for spot in response["spots"]], [200, 300])

    def test_ws_search_errors(self):
        cases = [
            (
                {"start_time": 100, "end_time": 200},
                {"error_type": "MissingField", "message": "Missing dx_callsign", "field": "dx_callsign"},
            ),
            (
                {"dx_callsign": "K3ABC", "end_time": 200},
                {"error_type": "MissingField", "message": "Missing start_time", "field": "start_time"},
            ),
            (
                {"dx_callsign": "K3 ABC!", "start_time": 100, "end_time": 200},
                {"error_type": "MalformedMessage", "message": "Invalid dx_callsign", "field": "dx_callsign"},
            ),
            (
                {"dx_callsign": "K3ABC", "start_time": 200, "end_time": 100},
                {
                    "error_type": "MalformedMessage",
                    "message": "end_time must be greater than start_time",
                    "field": "start_time",
                },
            ),
            (
                {"dx_callsign": "K3ABC", "start_time": 100, "end_time": 100 + 15 * 86400},
                {"error_type": "MalformedMessage", "message": "time range cannot exceed 14 days", "field": "end_time"},
            ),
        ]

        with self.client.websocket_connect("/ws") as websocket:
            for fields, expected in cases:
                with self.subTest(fields=fields):
                    websocket.send_json({"version": 1, "type": "search", **fields})
                    self.assertEqual(websocket.receive_json(), {"version": 1, "type": "error", **expected})

    def test_ws_rejects_unknown_spots_action(self):
        with self.client.websocket_connect("/ws") as websocket:
            websocket.send_json({"version": 1, "type": "spots", "action": "unknown", "ui_version": None})

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "error",
                    "error_type": "UnsupportedAction",
                    "message": "Unsupported spots action",
                    "received_action": "unknown",
                },
            )
            self.assertEqual(len(app.state.active_ws_spot_connections), 0)

    def test_ws_returns_submit_success_response(self):
        valkey = object()
        app.state.valkey_client = valkey
        response = {"status": "success", "attempts": 2}
        handle_spot = AsyncMock(return_value=response)
        message = {
            "version": 1,
            "type": "submit",
            "spotter_callsign": "K1ABC",
            "dx_callsign": "K2ABC",
            "freq": 14074,
            "comment": "CQ",
        }

        with (
            patch("api.main.submit_spot.handle_spot", new=handle_spot),
            self.client.websocket_connect("/ws") as websocket,
        ):
            websocket.send_json(message)

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "submit",
                    "status": "success",
                    "attempts": 2,
                },
            )

        handle_spot.assert_awaited_once_with(message)

    def test_ws_returns_submit_failure_response(self):
        app.state.valkey_client = object()
        handle_spot = AsyncMock(
            return_value={
                "status": "failure",
                "type": "InvalidFrequency",
                "error_data": "Invalid frequency",
            }
        )

        with (
            patch("api.main.submit_spot.handle_spot", new=handle_spot),
            self.client.websocket_connect("/ws") as websocket,
        ):
            websocket.send_json({"version": 1, "type": "submit"})

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "submit",
                    "status": "failure",
                    "error_type": "InvalidFrequency",
                    "error_data": "Invalid frequency",
                },
            )

    def test_ws_returns_radio_unavailable_response(self):
        with self.client.websocket_connect("/ws") as websocket:
            websocket.send_json({"version": 1, "type": "radio"})

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "radio",
                    "event": "status",
                    "status": "unavailable",
                },
            )
            self.assertEqual(len(app.state.active_ws_spot_connections), 0)

    def test_ws_missing_resolves_streamed_job(self):
        app.state.valkey_client = object()
        app.state.http_client = object()
        resolved_callsigns = []

        async def fake_get_geo_details(_valkey_client, _qrz_key, callsign, *_args):
            resolved_callsigns.append(callsign)
            if callsign == "BAD":
                raise GeoException(callsign, "missing_import", "locator")
            return create_geo_data(callsign, cached=callsign == "K1ABC", source="cty")

        with (
            patch("api.main.get_qrz_session_key_from_redis", new=AsyncMock(return_value="session")),
            patch("api.main.get_geo_details", new=fake_get_geo_details),
            self.client.websocket_connect("/ws") as websocket,
        ):
            websocket.send_json({"version": 1, "type": "missing", "action": "start", "job_id": "job-1"})
            websocket.send_json(
                {
                    "version": 1,
                    "type": "missing",
                    "action": "add",
                    "job_id": "job-1",
                    "callsigns": ["k1abc", "BAD", "BAD!", "K1ABC"],
                }
            )
            websocket.send_json({"version": 1, "type": "missing", "action": "finish", "job_id": "job-1"})

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "missing",
                    "event": "accepted",
                    "job_id": "job-1",
                    "total": 3,
                },
            )

            results = {}
            errors = {}
            complete = None
            while complete is None:
                message = websocket.receive_json()
                if message["event"] == "results":
                    results.update(message["results"])
                    errors.update(message["errors"])
                else:
                    complete = message

        self.assertEqual(set(resolved_callsigns), {"K1ABC", "BAD"})
        self.assertEqual(results["K1ABC"]["source"], "cache")
        self.assertEqual(errors, {"BAD!": "invalid callsign", "BAD": "locator not found"})
        self.assertEqual(
            complete,
            {
                "version": 1,
                "type": "missing",
                "event": "complete",
                "job_id": "job-1",
                "completed": 3,
                "total": 3,
            },
        )

    def test_legacy_websocket_routes_are_removed(self):
        paths = {route.path for route in app.routes}
        self.assertNotIn("/submit_spot", paths)
        self.assertNotIn("/radio", paths)

    def test_ws_missing_requires_job_id(self):
        with self.client.websocket_connect("/ws") as websocket:
            websocket.send_json({"version": 1, "type": "missing", "action": "start"})

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "error",
                    "error_type": "MissingField",
                    "message": "Missing job_id",
                    "field": "job_id",
                },
            )

    def test_ws_missing_rejects_unknown_job(self):
        with self.client.websocket_connect("/ws") as websocket:
            websocket.send_json({"version": 1, "type": "missing", "action": "finish", "job_id": "job-1"})

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "error",
                    "error_type": "UnknownJob",
                    "message": "Unknown missing job",
                    "job_id": "job-1",
                },
            )

    def test_ws_returns_not_implemented_for_unrouted_v1_type(self):
        with self.client.websocket_connect("/ws") as websocket:
            websocket.send_json({"version": 1, "type": "unknown"})

            self.assertEqual(
                websocket.receive_json(),
                {
                    "version": 1,
                    "type": "error",
                    "error_type": "NotImplemented",
                    "message": "WebSocket protocol v1 routing is not implemented yet",
                    "received_type": "unknown",
                },
            )


if __name__ == "__main__":
    unittest.main()
