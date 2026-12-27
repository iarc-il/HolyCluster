import asyncio
import json
import re
import time
import weakref
from contextlib import asynccontextmanager
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import UTC, datetime
from enum import StrEnum

import asyncpg
import fastapi
import httpx
import redis.asyncio
from fastapi import HTTPException, Query, websockets
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from loguru import logger
from prometheus_client import CONTENT_TYPE_LATEST, Info, generate_latest
from shared.cty import ensure_cty_available
from shared.db import GeoCache, HolySpot, PropagationMeasurement, SpotsWithIssues
from shared.geo import GeoException, get_geo_details
from shared.telemetry import capture_exception, initialize_sentry
from sqlalchemy import desc, func
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.orm import sessionmaker
from sqlmodel import select

from . import metrics, propagation, releases, submit_spot, voacap
from .coverage import CoveragePublisher
from .release_cache import ReleaseCacheMiddleware
from .release_response import validated_response
from .settings import settings
from .static_files import ImmutableStaticFiles, OptionalStaticFiles
from .user_presence import parse_user_presence, upsert_user_presence

initialize_sentry(settings, "api")
Info("holycluster_api_build", "API build release").info({"release": settings.sentry_release})


def build_propagation_measurement_rows(history, collected_at):
    rows = []
    for metric, samples in history.items():
        for sample in samples:
            value = sample.get("value")
            timestamp = sample.get("timestamp")
            if value is None or timestamp is None:
                continue

            rows.append(
                {
                    "metric": metric,
                    "timestamp": int(timestamp),
                    "value": float(value),
                    "collected_at": collected_at,
                }
            )
    return rows


async def upsert_propagation_history(history):
    rows = build_propagation_measurement_rows(history, datetime.now(UTC).replace(tzinfo=None))
    if not rows:
        return 0

    statement = pg_insert(PropagationMeasurement.__table__).values(rows)
    statement = statement.on_conflict_do_update(
        index_elements=["metric", "timestamp"],
        set_={
            "value": statement.excluded.value,
            "collected_at": statement.excluded.collected_at,
        },
    )

    async with async_session() as session:
        await session.execute(statement)
        await session.commit()

    return len(rows)


async def propagation_data_collector(app):
    while True:
        sleep = 3600
        started = time.perf_counter()
        outcome = "success"
        try:
            propagation_history = await propagation.collect_propagation_history()
            app.state.propagation = propagation.latest_propagation_from_history(propagation_history)
            app.state.propagation["time"] = int(time.time())
            logger.info(f"Got propagation data: {app.state.propagation}")

            try:
                stored_samples = await upsert_propagation_history(propagation_history)
                logger.info(f"Stored {stored_samples} propagation samples")
            except Exception as e:
                outcome = "error"
                sleep = 10
                logger.exception(f"Failed to persist propagation data: {str(e)}")
                capture_exception(e, operation="api.propagation.persist")
        except Exception as e:
            outcome = "error"
            sleep = 10
            logger.exception(f"Failed to fetch propagation data: {str(e)}")
            capture_exception(e, operation="api.propagation.fetch")
        metrics.background_run("propagation", outcome, started)
        await asyncio.sleep(sleep)


def get_websocket_send_lock(websocket):
    send_locks = getattr(app.state, "websocket_send_locks", None)
    if send_locks is None:
        send_locks = weakref.WeakKeyDictionary()
        app.state.websocket_send_locks = send_locks
    return send_locks.setdefault(websocket, asyncio.Lock())


def get_closed_websockets():
    closed_websockets = getattr(app.state, "closed_websockets", None)
    if closed_websockets is None:
        closed_websockets = weakref.WeakSet()
        app.state.closed_websockets = closed_websockets
    return closed_websockets


def mark_websocket_closed(websocket):
    get_closed_websockets().add(websocket)
    if connection := getattr(websocket, "scope", {}).get("metrics_connection"):
        connection.close()


# Bound both lock acquisition and socket backpressure for broadcasts only.
BROADCAST_WEBSOCKET_TIMEOUT = 1.0


def get_websocket_close_tasks():
    tasks = getattr(app.state, "websocket_close_tasks", None)
    if tasks is None:
        tasks = set()
        app.state.websocket_close_tasks = tasks
    return tasks


async def close_broadcast_websocket(websocket):
    try:
        await websocket.close()
    except Exception as e:
        logger.debug(f"Failed to close websocket: {e}")


async def cancel_websocket_close_tasks():
    tasks = list(get_websocket_close_tasks())
    for task in tasks:
        task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


async def send_json_to_websockets(connections, message):
    for websocket in connections.copy():
        try:
            await asyncio.wait_for(
                send_ws_json(websocket, get_websocket_send_lock(websocket), message),
                timeout=BROADCAST_WEBSOCKET_TIMEOUT,
            )
            continue
        except websockets.WebSocketDisconnect:
            pass
        except Exception as e:
            logger.warning(f"Failed to send to websocket: {e}")

        metrics.BROADCAST_FAILURES.inc()
        # Remove the recipient before closing: close can also fail or stall.
        mark_websocket_closed(websocket)
        connections.discard(websocket)
        app.state.websocket_send_locks.pop(websocket, None)
        # Starlette changes its state before the ASGI close send completes.
        # Keep that send alive after the deadline, and supervise it until shutdown.
        close_tasks = get_websocket_close_tasks()
        close_task = asyncio.create_task(close_broadcast_websocket(websocket))
        close_tasks.add(close_task)
        close_task.add_done_callback(close_tasks.discard)
        try:
            await asyncio.wait_for(asyncio.shield(close_task), timeout=BROADCAST_WEBSOCKET_TIMEOUT)
        except TimeoutError:
            logger.debug("Websocket close continues after broadcast deadline")


async def broadcast_spots(app, spots):
    with metrics.BROADCAST_DURATION.time():
        await send_json_to_websockets(app.state.active_connections, {"type": "update", "spots": spots})
        await send_json_to_websockets(
            app.state.active_ws_spot_connections,
            build_ws_spot_message(WsSpotEvent.UPDATE, spots=spots),
        )


async def spots_broadcast_task(app):
    STREAM_NAME = "stream-api"
    CONSUMER_GROUP = "api-group"
    CONSUMER_NAME = "consumer_1"

    valkey_client = redis.asyncio.Redis(
        host=settings.valkey_effective_host,
        port=settings.valkey_effective_port,
        db=int(settings.valkey_db),
        decode_responses=True,
    )

    coverage = CoveragePublisher()
    coverage_task = asyncio.create_task(coverage.run())
    try:
        while True:
            started = time.perf_counter()
            try:
                await valkey_client.xgroup_create(STREAM_NAME, CONSUMER_GROUP, id="0", mkstream=True)
                break
            except redis.exceptions.RedisError as e:
                if isinstance(e, redis.exceptions.ResponseError) and "BUSYGROUP" in str(e):
                    break
                metrics.background_run("spot_broadcast", "error", started)
                logger.warning(f"Failed to initialize spots consumer group: {e}")
                capture_exception(e, operation="api.broadcast.initialize")
                await asyncio.sleep(2)

        stream_id = "0"
        while True:
            try:
                started = time.perf_counter()
                try:
                    response = await valkey_client.xreadgroup(
                        CONSUMER_GROUP, CONSUMER_NAME, {STREAM_NAME: stream_id}, count=10, block=60000
                    )
                except Exception:
                    metrics.background_run("spot_broadcast", "error", started)
                    raise
                if not any(messages for _, messages in response):
                    stream_id = ">"
                    continue

                for stream_name, messages in response:
                    if not messages:
                        continue
                    started = time.perf_counter()
                    try:
                        message_ids = []
                        spots = []
                        raw_spots = []
                        for msg_id, raw_spot in messages:
                            message_ids.append(msg_id)
                            spot = cleanup_spot(raw_spot)
                            if spot is not None:
                                spots.append(spot)
                                raw_spots.append(raw_spot)

                        if spots:
                            await broadcast_spots(app, spots)
                            for raw_spot in raw_spots:
                                coverage.submit(raw_spot)

                        await valkey_client.xack(STREAM_NAME, CONSUMER_GROUP, *message_ids)
                        await valkey_client.xdel(STREAM_NAME, *message_ids)
                    except Exception:
                        metrics.background_run("spot_broadcast", "error", started)
                        raise
                    else:
                        # Success means stream processing, not delivery to every socket.
                        metrics.background_run("spot_broadcast", "success", started)
            except asyncio.CancelledError:
                raise
            except Exception as e:
                logger.opt(exception=e).warning("Error in spots broadcast task")
                capture_exception(e, operation="api.broadcast")
                await asyncio.sleep(2)
    finally:
        coverage_task.cancel()
        await asyncio.gather(coverage_task, return_exceptions=True)
        await valkey_client.aclose()


def get_user_presence_write_tasks():
    tasks = getattr(app.state, "user_presence_write_tasks", None)
    if tasks is None:
        tasks = set()
        app.state.user_presence_write_tasks = tasks
    return tasks


async def record_user_presence(observation):
    try:
        await upsert_user_presence(async_session, {observation})
    except (SQLAlchemyError, OSError, TimeoutError) as exc:
        logger.opt(exception=exc).warning("Failed to record anonymous user presence")
        capture_exception(exc, operation="api.user_presence", evidence={"trigger": "connect", "observations": 1})


def schedule_user_presence_write(websocket: fastapi.WebSocket, observation):
    websocket.scope["user_presence"] = observation
    tasks = get_user_presence_write_tasks()
    task = asyncio.create_task(record_user_presence(observation))
    tasks.add(task)
    task.add_done_callback(tasks.discard)


async def cancel_user_presence_write_tasks():
    tasks = list(get_user_presence_write_tasks())
    for task in tasks:
        task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


async def user_presence_task(app: fastapi.FastAPI):
    consecutive_failures = 0
    last_success = None
    while True:
        await asyncio.sleep(300)
        connections = app.state.active_connections | app.state.active_ws_spot_connections
        observations = {websocket.scope.get("user_presence") for websocket in connections}
        observations.discard(None)
        try:
            await upsert_user_presence(async_session, observations)
            # Without observations nothing reaches the database.
            if observations:
                consecutive_failures = 0
                last_success = time.monotonic()
        except (SQLAlchemyError, OSError, TimeoutError) as exc:
            consecutive_failures += 1
            logger.opt(exception=exc).warning("Failed to refresh anonymous user presence")
            capture_exception(
                exc,
                operation="api.user_presence",
                evidence={
                    "trigger": "periodic",
                    "observations": len(observations),
                    "consecutive_failures": consecutive_failures,
                    "seconds_since_success": None if last_success is None else round(time.monotonic() - last_success),
                },
            )


@asynccontextmanager
async def lifespan(app: fastapi.FastAPI):
    if not settings.ui_dist_path.is_dir():
        raise RuntimeError(f"UI directory does not exist: {settings.ui_dist_path}")

    app.state.active_connections = set()
    app.state.active_ws_spot_connections = set()
    app.state.websocket_send_locks = weakref.WeakKeyDictionary()
    app.state.closed_websockets = weakref.WeakSet()
    app.state.websocket_close_tasks = set()
    app.state.user_presence_write_tasks = set()
    app.state.propagation = None
    app.state.spot_snapshot = SpotSnapshot()

    app.state.valkey_client = redis.asyncio.Redis(
        host=settings.valkey_effective_host,
        port=settings.valkey_effective_port,
        db=int(settings.valkey_db),
        decode_responses=True,
    )

    app.state.http_client = httpx.AsyncClient()
    tasks = []

    try:
        await ensure_cty_available()

        tasks = [
            asyncio.create_task(propagation_data_collector(app)),
            asyncio.create_task(spots_broadcast_task(app)),
            asyncio.create_task(user_presence_task(app)),
        ]

        yield
    finally:
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        await cancel_websocket_close_tasks()
        await cancel_user_presence_write_tasks()
        await asyncio.gather(
            app.state.http_client.aclose(),
            app.state.valkey_client.aclose(),
            engine.dispose(),
            return_exceptions=True,
        )


engine = create_async_engine(
    settings.db_url,
    pool_size=10,
    max_overflow=20,
    pool_timeout=30,
    pool_pre_ping=True,
    pool_recycle=3600,
)
async_session = sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)

app = fastapi.FastAPI(lifespan=lifespan, openapi_url=None, docs_url=None, redoc_url=None)
app.add_middleware(GZipMiddleware, minimum_size=1000)
app.add_middleware(ReleaseCacheMiddleware)
app.add_middleware(metrics.MetricsMiddleware)


@app.get("/metrics", include_in_schema=False)
async def scrape_metrics():
    return fastapi.Response(content=generate_latest(), headers={"Content-Type": CONTENT_TYPE_LATEST})


MISSING_RESOLVE_RESULT_BATCH_SIZE = 50
MISSING_RESOLVE_WORKER_COUNT = 4
MISSING_CALLSIGN_PATTERN = re.compile(r"^[A-Z0-9][A-Z0-9/]{0,31}$")
PROPAGATION_METRICS = ("a_index", "k_index", "sfi")
MAX_PROPAGATION_HISTORY_RANGE_SECONDS = 86400
PROPAGATION_BUCKET_SECONDS = 1800
WS_PROTOCOL_VERSION = 1


class WsErrorType(StrEnum):
    MALFORMED_MESSAGE = "MalformedMessage"
    MISSING_VERSION = "MissingVersion"
    MISSING_CLIENT_VERSION = "MissingClientVersion"
    MISSING_FIELD = "MissingField"
    UNSUPPORTED_ACTION = "UnsupportedAction"
    UNSUPPORTED_VERSION = "UnsupportedVersion"
    NOT_IMPLEMENTED = "NotImplemented"
    UNKNOWN_JOB = "UnknownJob"


class WsMessageType(StrEnum):
    SPOTS = "spots"
    SUBMIT = "submit"
    RADIO = "radio"
    MISSING = "missing"
    HISTORY = "history"
    UI_REFRESH = "ui_refresh"
    SEARCH = "search"


class WsSpotAction(StrEnum):
    INITIAL = "initial"
    CATCH_UP = "catch_up"


class WsSpotEvent(StrEnum):
    SUBSCRIBED = "subscribed"
    INITIAL = "initial"
    UPDATE = "update"


class WsRadioEvent(StrEnum):
    STATUS = "status"


class WsHistoryEvent(StrEnum):
    SPOTS = "spots"
    PROPAGATION = "propagation"


class WsMissingAction(StrEnum):
    START = "start"
    ADD = "add"
    FINISH = "finish"


class WsMissingEvent(StrEnum):
    ACCEPTED = "accepted"
    RESULTS = "results"
    COMPLETE = "complete"


UI_REFRESH_EVENTS = {
    "detected",
    "blocked",
    "manual_reload",
    "auto_reload",
    "loaded_target",
    "target_mismatch",
}
UI_REFRESH_BLOCKERS = {"none", "modal", "submission", "import", "cat_update", "radio", "rotator"}


def build_ws_error(error_type: WsErrorType, message: str, **data):
    response = {
        "version": WS_PROTOCOL_VERSION,
        "type": "error",
        "error_type": error_type.value,
        "message": message,
    }
    response.update(data)
    return response


def build_ws_message(message_type: WsMessageType, **data):
    response = {
        "version": WS_PROTOCOL_VERSION,
        "type": message_type.value,
    }
    response.update(data)
    return response


def build_ws_spot_message(event: WsSpotEvent, **data):
    return build_ws_message(WsMessageType.SPOTS, event=event.value, server_time=time.time(), **data)


def validate_ws_protocol_message(message):
    if not isinstance(message, dict):
        return build_ws_error(WsErrorType.MALFORMED_MESSAGE, "WebSocket message must be a JSON object")

    if "version" not in message:
        return build_ws_error(WsErrorType.MISSING_VERSION, "Missing websocket protocol version")

    if message["version"] != WS_PROTOCOL_VERSION:
        return build_ws_error(
            WsErrorType.UNSUPPORTED_VERSION,
            "Unsupported websocket protocol version",
            received_version=message["version"],
        )

    return None


def build_propagation_history_response(start_time, end_time, range_samples, previous_samples):
    metrics = {metric: [] for metric in PROPAGATION_METRICS}
    samples = sorted(
        [*previous_samples, *range_samples],
        key=lambda sample: (sample.timestamp, sample.metric),
    )

    for sample in samples:
        metrics.setdefault(sample.metric, []).append(
            {
                "timestamp": sample.timestamp,
                "value": sample.value,
            }
        )

    return {
        "start_time": start_time,
        "end_time": end_time,
        "metrics": metrics,
    }


async def get_propagation_history_data(start_time, end_time):
    async with async_session() as session:
        range_query = (
            select(PropagationMeasurement)
            .where(PropagationMeasurement.metric.in_(PROPAGATION_METRICS))
            .where(PropagationMeasurement.timestamp >= start_time)
            .where(PropagationMeasurement.timestamp <= end_time)
            .order_by(PropagationMeasurement.timestamp, PropagationMeasurement.metric)
        )
        range_samples = (await session.execute(range_query)).scalars().all()

        previous_sample_ids = (
            select(
                PropagationMeasurement.id,
                func.row_number()
                .over(
                    partition_by=PropagationMeasurement.metric,
                    order_by=desc(PropagationMeasurement.timestamp),
                )
                .label("row_number"),
            )
            .where(PropagationMeasurement.metric.in_(PROPAGATION_METRICS))
            .where(PropagationMeasurement.timestamp < start_time)
            .subquery()
        )
        previous_query = (
            select(PropagationMeasurement)
            .join(previous_sample_ids, PropagationMeasurement.id == previous_sample_ids.c.id)
            .where(previous_sample_ids.c.row_number == 1)
            .order_by(PropagationMeasurement.timestamp, PropagationMeasurement.metric)
        )
        previous_samples = (await session.execute(previous_query)).scalars().all()

    return build_propagation_history_response(start_time, end_time, range_samples, previous_samples)


def propagation_bucket_start(timestamp):
    return (timestamp // PROPAGATION_BUCKET_SECONDS) * PROPAGATION_BUCKET_SECONDS


def bucket_propagation_history(history):
    start_time = history["start_time"]
    end_time = history["end_time"]
    first_bucket_start = propagation_bucket_start(start_time)
    last_bucket_start = propagation_bucket_start(max(end_time - 1, start_time))
    bucket_centers = [
        b + PROPAGATION_BUCKET_SECONDS // 2
        for b in range(first_bucket_start, last_bucket_start + PROPAGATION_BUCKET_SECONDS, PROPAGATION_BUCKET_SECONDS)
    ]

    bucketed_metrics = {}
    for metric in PROPAGATION_METRICS:
        samples = history["metrics"].get(metric, [])
        idx = 0
        latest_value = None
        bucket_values = []
        for center in bucket_centers:
            while idx < len(samples) and samples[idx]["timestamp"] <= center:
                latest_value = samples[idx]["value"]
                idx += 1
            if latest_value is not None:
                bucket_values.append({"timestamp": center, "value": latest_value})
        bucketed_metrics[metric] = bucket_values

    return {
        "start_time": first_bucket_start,
        "end_time": last_bucket_start + PROPAGATION_BUCKET_SECONDS,
        "metrics": bucketed_metrics,
    }


@dataclass
class MissingWsJob:
    job_id: str
    callsigns: list[str] = field(default_factory=list)
    seen_callsigns: set[str] = field(default_factory=set)
    errors: dict[str, str] = field(default_factory=dict)
    task: asyncio.Task | None = None


def cleanup_spot(spot):
    try:
        if spot["mode"].upper() in ("SSB", "USB", "LSB"):
            mode = "SSB"
        else:
            mode = spot["mode"].upper()

        if spot["band"].upper() not in ("VHF", "UHF", "SHF"):
            band = float(spot["band"])
        else:
            band = spot["band"]

        cleaned_spot = {
            "spotter_callsign": spot["spotter_callsign"],
            "spotter_loc": [float(spot["spotter_lon"]), float(spot["spotter_lat"])],
            "spotter_dxcc_code": int(spot["spotter_dxcc_code"]),
            "spotter_continent": spot["spotter_continent"],
            "spotter_state": spot.get("spotter_state"),
            "spotter_cq_zone": int(spot.get("spotter_cq_zone") or -1),
            "spotter_itu_zone": int(spot.get("spotter_itu_zone") or -1),
            "dx_callsign": spot["dx_callsign"],
            "dx_loc": [float(spot["dx_lon"]), float(spot["dx_lat"])],
            "dx_dxcc_code": int(spot["dx_dxcc_code"]),
            "dx_continent": spot["dx_continent"],
            "dx_state": spot.get("dx_state"),
            "dx_cq_zone": int(spot.get("dx_cq_zone") or -1),
            "dx_itu_zone": int(spot.get("dx_itu_zone") or -1),
            "freq": float(spot["frequency"]),
            "band": band,
            "mode": mode,
            "time": float(spot["timestamp"]),
            "comment": spot["comment"],
            "is_dxpedition": bool(int(spot.get("is_dxpedition", 0))),
        }
        if spot.get("dx_lotw_status") is not None:
            cleaned_spot["dx_lotw_status"] = spot["dx_lotw_status"]
        spot_type = spot.get("type")
        if not spot_type and spot.get("cluster") == "pota.app":
            spot_type = "pota"
        if not spot_type and spot.get("cluster") == "spots.wwff.co":
            spot_type = "wwff"
        if not spot_type and spot.get("cluster") == "sota":
            spot_type = "sota"
        if spot_type:
            cleaned_spot["type"] = spot_type
        for key in ("pota_reference", "pota_name", "pota_description"):
            value = spot.get(key)
            if value is not None:
                cleaned_spot[key] = value
        sota_points = spot.get("sota_points")
        if sota_points is not None:
            cleaned_spot["sota_points"] = int(sota_points)
        return cleaned_spot
    except (KeyError, ValueError):
        logger.exception(f"Failed to process spot: {spot}")
        return None


def cleanup_spots(spots):
    spots = [cleanup_spot(dict(spot)) for spot in spots]
    spots = [spot for spot in spots if spot is not None]
    return spots


async def get_qrz_session_key_from_redis() -> str:
    qrz_key = await app.state.valkey_client.get("qrz:session_key")
    if not qrz_key:
        raise HTTPException(status_code=503, detail="QRZ session key not available")
    return qrz_key


def normalize_missing_callsigns(callsigns):
    normalized_callsigns = []
    errors = {}
    seen_callsigns = set()

    for callsign in callsigns:
        if not isinstance(callsign, str):
            errors[str(callsign)] = "invalid callsign"
            continue
        normalized = callsign.strip().upper()
        if not MISSING_CALLSIGN_PATTERN.fullmatch(normalized):
            errors[normalized] = "invalid callsign"
            continue
        if normalized in seen_callsigns:
            continue
        seen_callsigns.add(normalized)
        normalized_callsigns.append(normalized)

    return normalized_callsigns, errors


async def get_missing_qrz_session_key():
    try:
        return await get_qrz_session_key_from_redis()
    except Exception as e:
        logger.warning(f"QRZ session key unavailable for missing resolve; continuing with CTY fallback: {e}")
        return ""


def build_missing_geo_result(callsign, geo_data):
    return {
        "callsign": callsign,
        "dxcc_code": geo_data.dxcc_code,
        "continent": geo_data.continent,
        "state": geo_data.state,
        "cq_zone": geo_data.cq_zone,
        "itu_zone": geo_data.itu_zone,
        "locator": geo_data.locator,
        "lat": geo_data.lat,
        "lon": geo_data.lon,
        "source": "cache" if geo_data.cached else geo_data.locator_source,
    }


async def resolve_missing_callsign(callsign, qrz_session_key):
    geo_data = await get_geo_details(
        app.state.valkey_client,
        qrz_session_key,
        callsign,
        settings.valkey_geo_expiration,
        app.state.http_client,
        "missing_import",
    )
    return build_missing_geo_result(callsign, geo_data)


@app.get("/locator/{callsign}")
async def get_locator(callsign: str):
    callsign = callsign.upper()
    qrz_session_key = await get_qrz_session_key_from_redis()

    try:
        geo_data = await get_geo_details(
            app.state.valkey_client,
            qrz_session_key,
            callsign,
            settings.valkey_geo_expiration,
            app.state.http_client,
            "user_request",
        )
    except GeoException:
        geo_data = None

    if geo_data is not None and geo_data.locator and geo_data.lat is not None and geo_data.lon is not None:
        return {
            "callsign": callsign,
            "locator": geo_data.locator,
            "lat": geo_data.lat,
            "lon": geo_data.lon,
            "source": "cache" if geo_data.cached else geo_data.locator_source,
        }
    else:
        return {"callsign": callsign, "error": "not found"}


@app.get("/geocache/all")
async def geocache_all():
    async with async_session() as session:
        geodata = (await session.exec(select(GeoCache))).all()
        return [data.model_dump() for data in geodata]


@app.get("/geocache/{callsign}")
async def geocache(callsign: str):
    async with async_session() as session:
        query = select(GeoCache).where(GeoCache.callsign == callsign.upper())
        geodata = (await session.exec(query)).one_or_none()
        if geodata is not None:
            return geodata.model_dump()
        else:
            return {}


@app.get("/spots_with_issues")
async def spots_with_issues():
    async with async_session() as session:
        spots = (await session.exec(select(SpotsWithIssues))).all()
        spots = [spot.model_dump() for spot in spots]
        return spots


@app.get("/propagation")
def propagation_data():
    return app.state.propagation


@app.get("/propagation/history")
async def propagation_history(start_time: int, end_time: int):
    if end_time < start_time:
        raise HTTPException(status_code=400, detail="end_time must be greater than start_time")
    if end_time - start_time > MAX_PROPAGATION_HISTORY_RANGE_SECONDS:
        raise HTTPException(status_code=400, detail="time range cannot exceed 24 hours")

    result = await get_propagation_history_data(start_time, end_time)
    metrics.HISTORY_RECORDS.labels("propagation").inc(sum(len(samples) for samples in result["metrics"].values()))
    return result


@app.get("/voacap")
async def voacap_grid(
    center_lat: float = Query(..., ge=-90.0, le=90.0),
    center_lon: float = Query(..., ge=-180.0, le=180.0),
    band: str = Query(...),
    utc_hour: int | None = Query(default=None, ge=0, le=23),
    month: int | None = Query(default=None, ge=1, le=12),
    ssn: float = Query(default=voacap.DEFAULT_SSN, ge=0.0, le=300.0),
    step_deg: float = Query(default=voacap.DEFAULT_STEP_DEG, ge=1.0, le=30.0),
    metric: voacap.VoacapMetric = voacap.DEFAULT_METRIC,
):
    now = datetime.now(UTC)
    try:
        return await asyncio.to_thread(
            voacap.generate_voacap_grid,
            center_lat=center_lat,
            center_lon=center_lon,
            band=band,
            utc_hour=utc_hour if utc_hour is not None else now.hour,
            month=month if month is not None else now.month,
            ssn=ssn,
            step_deg=step_deg,
            metric=metric,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@app.get("/dxpeditions")
async def get_dxpeditions():
    dxpeditions_json = await app.state.valkey_client.get("dxpeditions:active")
    if not dxpeditions_json:
        return []
    return json.loads(dxpeditions_json)


async def dispatch_ws_message(websocket, send_lock, missing_jobs, message):
    error = validate_ws_protocol_message(message)
    if error is not None:
        await send_ws_json(websocket, send_lock, error)
        return WsErrorType(error["error_type"])

    if message.get("type") == WsMessageType.SPOTS.value:
        if "ui_version" not in message:
            return WsErrorType.MISSING_CLIENT_VERSION
        await send_ws_spots(websocket, send_lock, message)
        return

    if message.get("type") == WsMessageType.SUBMIT.value:
        await send_ws_submit(websocket, send_lock, message)
        return

    if message.get("type") == WsMessageType.RADIO.value:
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_message(WsMessageType.RADIO, event=WsRadioEvent.STATUS.value, status="unavailable"),
        )
        return

    if message.get("type") == WsMessageType.MISSING.value:
        await send_ws_missing(websocket, send_lock, missing_jobs, message)
        return

    if message.get("type") == WsMessageType.HISTORY.value:
        await send_ws_history(websocket, send_lock, message)
        return

    if message.get("type") == WsMessageType.UI_REFRESH.value:
        await record_ui_refresh(websocket, send_lock, message)
        return

    if message.get("type") == WsMessageType.SEARCH.value:
        await send_ws_search(websocket, send_lock, message)
        return

    await send_ws_json(
        websocket,
        send_lock,
        build_ws_error(
            WsErrorType.NOT_IMPLEMENTED,
            "WebSocket protocol v1 routing is not implemented yet",
            received_type=message.get("type"),
        ),
    )


@app.websocket("/ws")
async def ws(websocket: fastapi.WebSocket):
    await websocket.accept()
    missing_jobs = {}
    send_lock = get_websocket_send_lock(websocket)

    try:
        while True:
            try:
                raw_message = await websocket.receive_text()
            except websockets.WebSocketDisconnect:
                break

            try:
                message = json.loads(raw_message)
            except json.JSONDecodeError:
                await send_ws_json(
                    websocket,
                    send_lock,
                    build_ws_error(WsErrorType.MALFORMED_MESSAGE, "WebSocket message must be valid JSON"),
                )
                continue

            error_type = await dispatch_ws_message(websocket, send_lock, missing_jobs, message)
            if error_type in (WsErrorType.MISSING_VERSION, WsErrorType.MISSING_CLIENT_VERSION):
                await websocket.close(code=1008)
                break
    except websockets.WebSocketDisconnect:
        pass
    finally:
        mark_websocket_closed(websocket)
        app.state.active_ws_spot_connections.discard(websocket)
        app.state.websocket_send_locks.pop(websocket, None)
        await cancel_missing_jobs(missing_jobs)


async def record_ui_refresh(websocket: fastapi.WebSocket, send_lock: asyncio.Lock, message: dict):
    expected_fields = {"version", "type", "event", "blocker"}
    if set(message) != expected_fields:
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_error(WsErrorType.MALFORMED_MESSAGE, "Invalid UI refresh fields"),
        )
        return

    event = message["event"]
    blocker = message["blocker"]
    if not isinstance(event, str) or event not in UI_REFRESH_EVENTS:
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_error(WsErrorType.MALFORMED_MESSAGE, "Invalid UI refresh event", field="event"),
        )
        return
    if not isinstance(blocker, str) or blocker not in UI_REFRESH_BLOCKERS:
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_error(WsErrorType.MALFORMED_MESSAGE, "Invalid UI refresh blocker", field="blocker"),
        )
        return
    if (event == "blocked") != (blocker != "none"):
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_error(
                WsErrorType.MALFORMED_MESSAGE,
                "UI refresh blocker is only valid for blocked events",
                field="blocker",
            ),
        )
        return

    metrics.UI_REFRESH_EVENTS.labels(event, blocker).inc()


async def send_ws_submit(websocket: fastapi.WebSocket, send_lock: asyncio.Lock, message: dict):
    metrics.FEATURES.labels("submit_spot").inc()
    response = await submit_spot.handle_spot(message)
    if "type" in response:
        response = {**response, "error_type": response["type"]}
        del response["type"]
    await send_ws_json(websocket, send_lock, build_ws_message(WsMessageType.SUBMIT, **response))


async def send_ws_json(websocket: fastapi.WebSocket, send_lock: asyncio.Lock, message: dict):
    if websocket in get_closed_websockets():
        raise websockets.WebSocketDisconnect(code=1000)
    async with send_lock:
        if websocket in get_closed_websockets():
            raise websockets.WebSocketDisconnect(code=1000)
        try:
            if hasattr(websocket, "scope"):
                websocket.scope["metrics_outgoing_type"] = metrics.message_kind(message)
            await websocket.send_json(message)
        except RuntimeError as e:
            if str(e) == 'Cannot call "send" once a close message has been sent.':
                raise websockets.WebSocketDisconnect(code=1000) from e
            raise


async def send_ws_history(websocket: fastapi.WebSocket, send_lock: asyncio.Lock, message: dict):
    end_time = message["end_time"]
    start_time = message["start_time"]
    event = message.get("event", WsHistoryEvent.SPOTS.value)
    kind = "propagation" if event == WsHistoryEvent.PROPAGATION.value else "spots"
    metrics.FEATURES.labels("propagation_history" if kind == "propagation" else "spot_history").inc()

    if start_time is None:
        await send_ws_json(
            websocket, send_lock, build_ws_error(WsErrorType.MISSING_FIELD, "Missing start_time", field="start_time")
        )
        return
    if end_time is None:
        await send_ws_json(
            websocket, send_lock, build_ws_error(WsErrorType.MISSING_FIELD, "Missing end_time", field="end_time")
        )
        return

    if end_time < start_time:
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_error(
                WsErrorType.MALFORMED_MESSAGE, "end_time must be greater than start_time", field="start_time"
            ),
        )
        return
    if end_time - start_time > MAX_PROPAGATION_HISTORY_RANGE_SECONDS:
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_error(WsErrorType.MALFORMED_MESSAGE, "time range cannot exceed 24 hours", field="end_time"),
        )
        return

    if event == WsHistoryEvent.PROPAGATION.value:
        snapped_start = propagation_bucket_start(start_time)
        snapped_end = propagation_bucket_start(max(end_time - 1, start_time)) + PROPAGATION_BUCKET_SECONDS
        raw_history = await get_propagation_history_data(snapped_start, snapped_end)
        result = bucket_propagation_history(raw_history)
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_message(WsMessageType.HISTORY, event=WsHistoryEvent.PROPAGATION.value, **result),
        )
        metrics.HISTORY_RECORDS.labels("propagation").inc(sum(len(samples) for samples in result["metrics"].values()))
        return

    async with async_session() as session:
        query = (
            select(HolySpot)
            .where(HolySpot.timestamp >= start_time)
            .where(HolySpot.timestamp <= end_time)
            .order_by(HolySpot.timestamp)
        )

        result = (await session.execute(query)).scalars().all()
        spots = cleanup_spots(result)
        payload = {"spots": spots}

        await send_ws_json(
            websocket,
            send_lock,
            build_ws_message(
                WsMessageType.HISTORY,
                event=WsHistoryEvent.SPOTS.value,
                start_time=start_time,
                end_time=end_time,
                spots=payload,
            ),
        )
        metrics.HISTORY_RECORDS.labels("spots").inc(len(spots))


MAX_SEARCH_RANGE_SECONDS = 14 * 86400
MAX_SEARCH_RESULTS = 10_000


async def send_ws_search(websocket: fastapi.WebSocket, send_lock: asyncio.Lock, message: dict):
    metrics.FEATURES.labels("callsign_search").inc()

    for field_name in ("dx_callsign", "start_time", "end_time"):
        if message.get(field_name) is None:
            await send_ws_json(
                websocket,
                send_lock,
                build_ws_error(WsErrorType.MISSING_FIELD, f"Missing {field_name}", field=field_name),
            )
            return

    start_time = message["start_time"]
    end_time = message["end_time"]
    dx_callsign = str(message["dx_callsign"]).strip().upper()

    if not MISSING_CALLSIGN_PATTERN.fullmatch(dx_callsign):
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_error(WsErrorType.MALFORMED_MESSAGE, "Invalid dx_callsign", field="dx_callsign"),
        )
        return
    if end_time < start_time:
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_error(
                WsErrorType.MALFORMED_MESSAGE, "end_time must be greater than start_time", field="start_time"
            ),
        )
        return
    if end_time - start_time > MAX_SEARCH_RANGE_SECONDS:
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_error(WsErrorType.MALFORMED_MESSAGE, "time range cannot exceed 14 days", field="end_time"),
        )
        return

    # Newest first so a busy DX is cut off at its oldest spots; one extra row
    # tells us whether anything was cut.
    async with async_session() as session:
        query = (
            select(HolySpot)
            .where(HolySpot.dx_callsign == dx_callsign)
            .where(HolySpot.timestamp >= start_time)
            .where(HolySpot.timestamp <= end_time)
            .order_by(desc(HolySpot.timestamp))
            .limit(MAX_SEARCH_RESULTS + 1)
        )
        rows = list((await session.execute(query)).scalars().all())
    truncated = len(rows) > MAX_SEARCH_RESULTS
    spots = cleanup_spots(reversed(rows[:MAX_SEARCH_RESULTS]))

    await send_ws_json(
        websocket,
        send_lock,
        build_ws_message(
            WsMessageType.SEARCH,
            dx_callsign=dx_callsign,
            start_time=start_time,
            end_time=end_time,
            truncated=truncated,
            spots=spots,
        ),
    )
    metrics.HISTORY_RECORDS.labels("search").inc(len(spots))


async def cancel_missing_jobs(missing_jobs):
    tasks = [job.task for job in missing_jobs.values() if job.task is not None]
    for task in tasks:
        if not task.done():
            task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


async def send_ws_missing(websocket: fastapi.WebSocket, send_lock: asyncio.Lock, missing_jobs, message: dict):
    action = message.get("action")
    job_id = message.get("job_id")
    if not job_id:
        await send_ws_json(
            websocket, send_lock, build_ws_error(WsErrorType.MISSING_FIELD, "Missing job_id", field="job_id")
        )
        return

    if action == WsMissingAction.START.value:
        old_job = missing_jobs.get(job_id)
        if old_job is not None and old_job.task is not None and not old_job.task.done():
            old_job.task.cancel()
        missing_jobs[job_id] = MissingWsJob(job_id=job_id)
        return

    job = missing_jobs.get(job_id)
    if job is None:
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_error(WsErrorType.UNKNOWN_JOB, "Unknown missing job", job_id=job_id),
        )
        return

    if action == WsMissingAction.ADD.value:
        if job.task is not None:
            await send_ws_json(
                websocket,
                send_lock,
                build_ws_error(WsErrorType.UNSUPPORTED_ACTION, "Missing job is already running", job_id=job_id),
            )
            return

        callsigns = message.get("callsigns")
        if not isinstance(callsigns, list):
            await send_ws_json(
                websocket,
                send_lock,
                build_ws_error(WsErrorType.MISSING_FIELD, "Missing callsigns", field="callsigns", job_id=job_id),
            )
            return

        normalized_callsigns, errors = normalize_missing_callsigns(callsigns)
        job.errors.update(errors)
        for callsign in normalized_callsigns:
            if callsign in job.seen_callsigns:
                continue
            job.seen_callsigns.add(callsign)
            job.callsigns.append(callsign)
        return

    if action == WsMissingAction.FINISH.value:
        if job.task is not None and not job.task.done():
            await send_ws_json(
                websocket,
                send_lock,
                build_ws_error(WsErrorType.UNSUPPORTED_ACTION, "Missing job is already running", job_id=job_id),
            )
            return
        metrics.FEATURES.labels("resolve_missing").inc()
        job.task = asyncio.create_task(run_missing_resolve_job(websocket, send_lock, job))
        return

    await send_ws_json(
        websocket,
        send_lock,
        build_ws_error(
            WsErrorType.UNSUPPORTED_ACTION, "Unsupported missing action", received_action=action, job_id=job_id
        ),
    )


async def run_missing_resolve_job(websocket: fastapi.WebSocket, send_lock: asyncio.Lock, job: MissingWsJob):
    total = len(job.callsigns) + len(job.errors)
    completed = 0
    await send_ws_json(
        websocket,
        send_lock,
        build_ws_message(WsMessageType.MISSING, event=WsMissingEvent.ACCEPTED.value, job_id=job.job_id, total=total),
    )

    if job.errors:
        completed = len(job.errors)
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_message(
                WsMessageType.MISSING,
                event=WsMissingEvent.RESULTS.value,
                job_id=job.job_id,
                completed=completed,
                total=total,
                results={},
                errors=dict(job.errors),
            ),
        )

    if not job.callsigns:
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_message(
                WsMessageType.MISSING,
                event=WsMissingEvent.COMPLETE.value,
                job_id=job.job_id,
                completed=completed,
                total=total,
            ),
        )
        return

    qrz_session_key = await get_missing_qrz_session_key()
    queue = asyncio.Queue()
    result_queue = asyncio.Queue()

    for callsign in job.callsigns:
        queue.put_nowait(callsign)

    worker_count = min(MISSING_RESOLVE_WORKER_COUNT, len(job.callsigns))
    workers = [
        asyncio.create_task(resolve_missing_queue_worker(queue, result_queue, qrz_session_key))
        for _ in range(worker_count)
    ]
    for _ in workers:
        queue.put_nowait(None)

    batch_results = {}
    batch_errors = {}
    try:
        while completed < total:
            callsign, result, error = await result_queue.get()
            completed += 1
            if error is None:
                batch_results[callsign] = result
            else:
                batch_errors[callsign] = error

            if len(batch_results) + len(batch_errors) >= MISSING_RESOLVE_RESULT_BATCH_SIZE:
                await send_missing_result_batch(
                    websocket, send_lock, job.job_id, completed, total, batch_results, batch_errors
                )
                batch_results = {}
                batch_errors = {}

        if batch_results or batch_errors:
            await send_missing_result_batch(
                websocket, send_lock, job.job_id, completed, total, batch_results, batch_errors
            )

        await asyncio.gather(*workers)
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_message(
                WsMessageType.MISSING,
                event=WsMissingEvent.COMPLETE.value,
                job_id=job.job_id,
                completed=completed,
                total=total,
            ),
        )
    finally:
        for worker in workers:
            if not worker.done():
                worker.cancel()
        await asyncio.gather(*workers, return_exceptions=True)


async def send_missing_result_batch(websocket, send_lock, job_id, completed, total, results, errors):
    await send_ws_json(
        websocket,
        send_lock,
        build_ws_message(
            WsMessageType.MISSING,
            event=WsMissingEvent.RESULTS.value,
            job_id=job_id,
            completed=completed,
            total=total,
            results=results,
            errors=errors,
        ),
    )


async def resolve_missing_queue_worker(queue, result_queue, qrz_session_key):
    while True:
        callsign = await queue.get()
        try:
            if callsign is None:
                return
            try:
                result = await resolve_missing_callsign(callsign, qrz_session_key)
                await result_queue.put((callsign, result, None))
            except GeoException as e:
                await result_queue.put((callsign, None, f"{e.data_type} not found"))
            except Exception:
                logger.exception(f"Failed to resolve missing callsign: {callsign}")
                await result_queue.put((callsign, None, "not found"))
        finally:
            queue.task_done()


SPOT_SNAPSHOT_TTL = 1.0


@dataclass
class SpotSnapshot:
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    spots: tuple[dict, ...] = ()
    expires_at: float = 0.0


async def get_spots_after(last_time):
    snapshot = getattr(app.state, "spot_snapshot", None)
    if snapshot is None:
        snapshot = app.state.spot_snapshot = SpotSnapshot()

    # The timestamp predicate selects a prefix of descending rows, so filtering
    # the newest 500 is equivalent to filtering first and then limiting to 500.
    async with snapshot.lock:
        if time.monotonic() >= snapshot.expires_at:
            async with async_session() as session:
                query = select(HolySpot).order_by(desc(HolySpot.timestamp)).limit(500)
                spots = tuple(cleanup_spots((await session.execute(query)).scalars()))
            # Publish only after success. Cancellation/failure releases the lock
            # without caching a failed refresh; the next caller can retry.
            snapshot.spots = spots
            snapshot.expires_at = time.monotonic() + SPOT_SNAPSHOT_TTL
        spots = snapshot.spots

    # Location lists and dictionaries must not expose the cached snapshot.
    return [deepcopy(spot) for spot in spots if spot["time"] > last_time]


async def get_initial_spots():
    return await get_spots_after(time.time() - 3600)


async def send_ws_spots(websocket: fastapi.WebSocket, send_lock: asyncio.Lock, message: dict):
    action = message.get("action")
    if action not in (WsSpotAction.INITIAL.value, WsSpotAction.CATCH_UP.value):
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_error(
                WsErrorType.UNSUPPORTED_ACTION,
                "Unsupported spots action",
                received_action=action,
            ),
        )
        return
    if action == WsSpotAction.CATCH_UP.value and "last_time" not in message:
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_error(WsErrorType.MISSING_FIELD, "Missing last_time", field="last_time"),
        )
        return

    # Registration must not depend on the duration of the snapshot query.
    app.state.active_ws_spot_connections.add(websocket)
    observation = parse_user_presence(message)
    if observation:
        schedule_user_presence_write(websocket, observation)
    if connection := websocket.scope.get("metrics_connection"):
        connection.report_client_versions(message)
        if observation:
            connection.report_user_id(str(observation.user_id))
    if isinstance(message.get("subscription_id"), str):
        await send_ws_json(
            websocket,
            send_lock,
            build_ws_spot_message(
                WsSpotEvent.SUBSCRIBED,
                subscription_id=message["subscription_id"],
                subscription_ack=True,
            ),
        )
    metrics.FEATURES.labels("initial_spots" if action == WsSpotAction.INITIAL.value else "spot_catch_up").inc()
    if action == WsSpotAction.INITIAL.value:
        spots = await get_initial_spots()
        event = WsSpotEvent.INITIAL
    else:
        spots = await get_spots_after(message["last_time"])
        event = WsSpotEvent.UPDATE
    await send_ws_json(websocket, send_lock, build_ws_spot_message(event, spots=spots))


async def send_spots(websocket: fastapi.WebSocket, send_lock: asyncio.Lock, message: dict):
    if "initial" in message or "last_time" in message:
        observation = parse_user_presence(message)
        if observation:
            schedule_user_presence_write(websocket, observation)
        if connection := websocket.scope.get("metrics_connection"):
            connection.report_client_versions(message)
            if observation:
                connection.report_user_id(str(observation.user_id))
    if "initial" in message:
        metrics.FEATURES.labels("initial_spots").inc()
        spots = await get_initial_spots()
        await send_ws_json(websocket, send_lock, {"type": "initial", "spots": spots})
    elif "last_time" in message:
        metrics.FEATURES.labels("spot_catch_up").inc()
        spots = await get_spots_after(message["last_time"])
        await send_ws_json(websocket, send_lock, {"type": "update", "spots": spots})


@app.websocket("/spots_ws")
async def spots_ws(websocket: fastapi.WebSocket):
    await websocket.accept()
    send_lock = get_websocket_send_lock(websocket)

    app.state.active_connections.add(websocket)

    try:
        message = await websocket.receive_json()
        await send_spots(websocket, send_lock, message)

        while True:
            await websocket.receive_text()

    except websockets.WebSocketDisconnect:
        pass
    finally:
        mark_websocket_closed(websocket)
        app.state.active_connections.discard(websocket)
        app.state.websocket_send_locks.pop(websocket, None)


def get_release_manifest():
    try:
        return releases.load_release_manifest(settings.catserver_msi_dir)
    except releases.ReleaseManifestError as e:
        status_code = 404 if str(e) == "No releases found" else 503
        raise HTTPException(status_code=status_code, detail=str(e)) from e


def get_release_artifact(platform: str, architecture: str):
    artifact = get_release_manifest().select(platform, architecture)
    if artifact is None:
        raise HTTPException(status_code=404, detail="Release not found")
    return artifact


def get_latest_catserver_name():
    return get_release_artifact("windows", "x86_64").name


def serve_release_artifact(artifact):
    try:
        path = releases.artifact_path(settings.catserver_msi_dir, artifact.name)
        return validated_response(path, artifact)
    except releases.ReleaseManifestError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e


@app.get("/catserver/releases/latest")
def latest_catserver_release():
    return get_release_manifest().as_dict()


@app.get("/catserver/releases/{platform}/{architecture}")
def catserver_release(platform: str, architecture: str):
    return get_release_artifact(platform, architecture).as_dict()


@app.get("/catserver/artifacts/{name}")
def download_catserver_artifact(name: str):
    manifest = get_release_manifest()
    artifact = next((artifact for artifact in manifest.artifacts if artifact.name == name), None)
    if artifact is None:
        raise HTTPException(status_code=404, detail="Artifact not found")
    return serve_release_artifact(artifact)


@app.get("/catserver/latest", response_class=PlainTextResponse)
def latest_catserver():
    return get_latest_catserver_name()


@app.get("/catserver/download")
def download_catserver():
    return serve_release_artifact(get_release_artifact("windows", "x86_64"))


@app.get("/catserver/download/{platform}/{architecture}")
def download_catserver_release(platform: str, architecture: str):
    return serve_release_artifact(get_release_artifact(platform, architecture))


@app.get("/history")
async def spot_history(start_time: int, end_time: int):
    if end_time < start_time:
        logger.info("test 1s")
        raise HTTPException(status_code=400, detail="end_time must be greater than start_time")
    if end_time - start_time > 86400:
        logger.info("test")
        raise HTTPException(status_code=400, detail="time range cannot exceed 24 hours")

    perf = {}

    async with async_session() as session:
        query = (
            select(HolySpot)
            .where(HolySpot.timestamp >= start_time)
            .where(HolySpot.timestamp <= end_time)
            .order_by(HolySpot.timestamp)
        )

        t0 = time.perf_counter()
        result = (await session.execute(query)).scalars().all()
        perf["db_query_ms"] = round((time.perf_counter() - t0) * 1000, 2)
        perf["row_count"] = len(result)

        t1 = time.perf_counter()
        spots = cleanup_spots(result)
        perf["cleanup_ms"] = round((time.perf_counter() - t1) * 1000, 2)

        t2 = time.perf_counter()
        payload = json.dumps({"spots": spots, "perf": perf})
        perf["serialize_ms"] = round((time.perf_counter() - t2) * 1000, 2)
        perf["payload_bytes"] = len(payload)

        logger.info(f"history perf: {perf}")

    metrics.HISTORY_RECORDS.labels("spots").inc(len(spots))
    return fastapi.Response(content=payload, media_type="application/json")


@app.api_route("/health", methods=["GET", "HEAD"])
async def health():
    try:
        async with async_session() as session:
            await session.execute(select(HolySpot).limit(1))
    except (SQLAlchemyError, asyncpg.PostgresError, OSError, TimeoutError) as exc:
        logger.warning("Database health check failed: {}", exc)
        return JSONResponse(status_code=503, content={"status": "unhealthy", "database": "unavailable"})
    return {"status": "ok"}


@app.api_route("/", methods=["GET", "HEAD"])
async def get_index():
    response = FileResponse(f"{settings.ui_dist_path}/index.html", media_type="text/html")
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/robots.txt", response_class=PlainTextResponse)
async def get_robots():
    # Internal tools proxied on the same host; crawlers that still load the app are counted as browser_type "bot"
    return "User-agent: *\nAllow: /\nDisallow: /grafana/\nDisallow: /errors/\n"


@app.get("/manifest.webmanifest")
async def get_manifest():
    manifest_path = settings.ui_dist_path / "manifest.webmanifest"
    # UI builds before the PWA files have no manifest
    if not manifest_path.is_file():
        raise HTTPException(status_code=404)
    response = FileResponse(
        manifest_path,
        media_type="application/manifest+json",
    )
    response.headers["Cache-Control"] = "no-store"
    return response


app.mount(
    "/assets",
    ImmutableStaticFiles(directory=f"{settings.ui_dist_path}/assets"),
    name="static",
)
app.mount(
    "/icons",
    # UI builds before the PWA files have no icons directory
    OptionalStaticFiles(directory=f"{settings.ui_dist_path}/icons"),
    name="icons",
)


@app.get("/{path:path}")
async def spa(path: str):
    response = FileResponse(f"{settings.ui_dist_path}/index.html", media_type="text/html")
    response.headers["Cache-Control"] = "no-store"
    return response
