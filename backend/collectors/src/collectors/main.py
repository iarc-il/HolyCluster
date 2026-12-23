import argparse
import asyncio
import re
import socket
import sys
from datetime import datetime, timezone

import asyncpg
import httpx
from loguru import logger
import redis.exceptions
from shared.cty import ensure_cty_available
from shared.db import HolySpot
from shared.geo import GeoException, get_geo_details
from shared.qrz import QrzSessionManager
from shared.telemetry import capture_exception, initialize_sentry
from sqlalchemy.dialects.postgresql import insert as postgres_insert
from sqlalchemy.exc import (
    DataError,
    DBAPIError,
    DisconnectionError,
    IntegrityError,
    InterfaceError as SQLAlchemyInterfaceError,
    OperationalError,
    TimeoutError as SQLAlchemyTimeoutError,
)
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from collectors.db.valkey_config import close_valkey_client, get_valkey_client
from collectors.enrichers.dxpeditions import is_active_dxpedition
from collectors.enrichers.frequencies import InvalidBandError, find_band, find_band_and_mode
from collectors.enrichers.lotw import (
    LotwResponseError,
    deserialize_lotw_user_activity,
    fetch_lotw_user_activity,
    get_lotw_status,
    serialize_lotw_user_activity,
)
from collectors.metrics import metrics, start_metrics_server
from collectors.pota import run_pota_collector
from collectors.settings import settings
from collectors.sota import SOTA_ENABLED, run_sota_collector
from collectors.telnet.runner import (
    run_concurrent_telnet_connections,
)
from collectors.telnet.spot_tracking import TelnetSpotTracker
from collectors.utils import retry_delay
from collectors.wwff import run_wwff_collector

import aiomonitor

STREAM_API = "stream-api"
COVERAGE_PIPELINE_STREAM = "coverage-holy-pipeline"
COVERAGE_PIPELINE_MAXLEN = 100_000
COVERAGE_PIPELINE_TIMEOUT = 0.5
# W3LPL is a spammer and J9AQ is a pirate
BANNED_SPOTTERS = frozenset({"W3LPL", "J9AQ"})
PERSIST_ATTEMPTS = 3
RAW_DATABASE_CONNECTION_ERRORS = (
    ConnectionError,
    socket.gaierror,
    asyncpg.PostgresConnectionError,
    asyncpg.CannotConnectNowError,
)
RETRYABLE_SQLALCHEMY_ERRORS = (
    OperationalError,
    SQLAlchemyInterfaceError,
    DisconnectionError,
    SQLAlchemyTimeoutError,
)
LOTW_CACHE_KEY = "collector:lotw:user_activity"
LOTW_REFRESH_INTERVAL_SECONDS = 3600
LOTW_RETRY_BASE_SECONDS = 600
LOTW_RETRY_MAX_SECONDS = 3600
LOTW_USERS: dict[str, datetime] = {}


class InvalidCallsignError(Exception):
    pass


# Not a perfect validation, but it filters out many useless requests to QRZ.
def validate_callsign(callsign, role):
    has_number = re.search(r"\d", callsign) is not None
    has_letter = re.search(r"[a-zA-Z]", callsign) is not None
    if not (has_number and has_letter):
        raise InvalidCallsignError(f"Invalid {role} callsign: {callsign}")


async def enrich_spot(qrz_session_key: str, spot: dict, http_client, valkey_client, refresh_qrz_session=None) -> dict:
    spot["timestamp"] = float(spot.get("timestamp") or datetime.now(timezone.utc).timestamp())

    source_mode = (spot.get("mode") or "").strip().upper()
    if source_mode:
        if source_mode in ("USB", "LSB"):
            source_mode = "SSB"
        band = find_band(spot["frequency"])
        if not band:
            raise InvalidBandError(f"Band not found for frequency={spot['frequency']}")
        mode = source_mode
        mode_selection = "source"
    else:
        band, mode, mode_selection = find_band_and_mode(frequency=spot["frequency"], comment=spot["comment"])

    validate_callsign(spot["spotter_callsign"], "spotter")
    validate_callsign(spot["dx_callsign"], "dx")

    spotter_geo, dx_geo = await asyncio.gather(
        get_geo_details(
            valkey_client,
            qrz_session_key,
            spot["spotter_callsign"],
            settings.valkey_geo_expiration,
            http_client,
            "spotter",
            refresh_qrz_session,
        ),
        get_geo_details(
            valkey_client,
            qrz_session_key,
            spot["dx_callsign"],
            settings.valkey_geo_expiration,
            http_client,
            "dx_callsign",
            refresh_qrz_session,
        ),
    )

    spot.update(
        {
            "band": band,
            "mode": mode,
            "mode_selection": mode_selection,
            "is_dxpedition": 1 if is_active_dxpedition(spot["dx_callsign"]) else 0,
            "dx_lotw_status": get_lotw_status(spot["dx_callsign"], LOTW_USERS),
            # Redis doesn't accept bools
            "spotter_geo_cache": 1 if spotter_geo.cached else 0,
            "spotter_locator_source": spotter_geo.locator_source,
            "spotter_locator": spotter_geo.locator,
            "spotter_lat": spotter_geo.lat,
            "spotter_lon": spotter_geo.lon,
            "spotter_dxcc_code": spotter_geo.dxcc_code,
            "spotter_continent": spotter_geo.continent,
            "spotter_state": spotter_geo.state,
            "spotter_cq_zone": spotter_geo.cq_zone or -1,
            "spotter_itu_zone": spotter_geo.itu_zone or -1,
            # Redis doesn't accept bools
            "dx_geo_cache": 1 if dx_geo.cached else 0,
            "dx_locator_source": dx_geo.locator_source,
            "dx_locator": dx_geo.locator,
            "dx_lat": dx_geo.lat,
            "dx_lon": dx_geo.lon,
            "dx_dxcc_code": dx_geo.dxcc_code,
            "dx_continent": dx_geo.continent,
            "dx_state": dx_geo.state,
            "dx_cq_zone": dx_geo.cq_zone or -1,
            "dx_itu_zone": dx_geo.itu_zone or -1,
        }
    )

    return spot


async def add_spot_to_postgres(engine, spot: dict):
    """Add an enriched spot to PostgreSQL."""
    dt = datetime.fromtimestamp(float(spot["timestamp"]))
    record = HolySpot(
        cluster=spot["cluster"],
        time=dt.time(),
        timestamp=int(float(spot["timestamp"])),
        frequency=str(spot["frequency"]),
        band=spot["band"],
        mode=spot["mode"],
        mode_selection=spot["mode_selection"],
        spotter_callsign=spot["spotter_callsign"],
        spotter_locator=spot["spotter_locator"],
        spotter_locator_source=spot["spotter_locator_source"],
        spotter_lat=str(spot["spotter_lat"]),
        spotter_lon=str(spot["spotter_lon"]),
        spotter_dxcc_code=spot["spotter_dxcc_code"],
        spotter_continent=spot["spotter_continent"],
        spotter_state=spot["spotter_state"],
        spotter_cq_zone=spot.get("spotter_cq_zone"),
        spotter_itu_zone=spot.get("spotter_itu_zone"),
        dx_callsign=spot["dx_callsign"],
        dx_locator=spot["dx_locator"],
        dx_locator_source=spot["dx_locator_source"],
        dx_lat=str(spot["dx_lat"]),
        dx_lon=str(spot["dx_lon"]),
        dx_dxcc_code=spot["dx_dxcc_code"],
        dx_continent=spot["dx_continent"],
        dx_state=spot["dx_state"],
        dx_cq_zone=spot.get("dx_cq_zone"),
        dx_itu_zone=spot.get("dx_itu_zone"),
        dx_lotw_status=spot["dx_lotw_status"],
        pota_reference=spot.get("pota_reference"),
        pota_name=spot.get("pota_name"),
        pota_description=spot.get("pota_description"),
        sota_points=spot.get("sota_points"),
        comment=spot["comment"],
        is_dxpedition=spot["is_dxpedition"],
    )

    statement = postgres_insert(HolySpot).values(record.model_dump(exclude={"id"}))
    statement = statement.on_conflict_do_nothing(constraint="uc_holy_spots2")

    async with AsyncSession(engine) as session:
        await session.execute(statement)
        await session.commit()


async def publish_coverage_pipeline_result(valkey_client, spot: dict, result: str) -> str:
    if spot.get("type"):
        return "excluded"
    try:
        record = {field: spot[field] for field in ("time", "dx_callsign", "frequency", "spotter_callsign")}
        record["result"] = result
        async with asyncio.timeout(COVERAGE_PIPELINE_TIMEOUT):
            await valkey_client.xadd(
                COVERAGE_PIPELINE_STREAM,
                record,
                maxlen=COVERAGE_PIPELINE_MAXLEN,
                approximate=False,
            )
    except (KeyError, TypeError, ValueError, TimeoutError, redis.exceptions.RedisError):
        return "error"
    return "success"


def is_raw_database_connection_error(error: Exception) -> bool:
    if isinstance(error, RAW_DATABASE_CONNECTION_ERRORS):
        return True
    return (
        type(error) is asyncpg.InternalClientError
        and re.fullmatch(
            r"cannot switch to state \d+; another operation \(\d+\) is in progress",
            str(error),
        )
        is not None
    )


def is_retryable_persistence_error(error: Exception) -> bool:
    if isinstance(error, redis.exceptions.RedisError) or is_raw_database_connection_error(error):
        return True
    if isinstance(error, RETRYABLE_SQLALCHEMY_ERRORS):
        return True
    return isinstance(error, DBAPIError) and (
        error.connection_invalidated
        or isinstance(error.orig, Exception)
        and is_raw_database_connection_error(error.orig)
    )


def is_rejected_spot_error(error: Exception) -> bool:
    """The database refused this spot's data, so retrying or restarting will not help."""
    return isinstance(error, (DataError, IntegrityError)) and not is_retryable_persistence_error(error)


async def persist_spot(engine, valkey_client, spot: dict):
    for attempt in range(PERSIST_ATTEMPTS):
        try:
            with metrics.operation("postgres_insert"):
                await add_spot_to_postgres(engine, spot)
            if all(spot.get(key) for key in ("spotter_locator", "dx_locator", "band", "mode")):
                with metrics.operation("valkey_xadd"):
                    await valkey_client.xadd(STREAM_API, spot, "*", maxlen=10000)
            return
        except Exception as error:
            if not is_retryable_persistence_error(error):
                raise
            if is_raw_database_connection_error(error):
                await engine.dispose()
            if attempt == PERSIST_ATTEMPTS - 1:
                raise
            delay = 2**attempt
            logger.warning(f"Failed to persist spot, retrying in {delay}s ({attempt + 1}/{PERSIST_ATTEMPTS})")
            await asyncio.sleep(delay)


async def process_spots(input_queue: asyncio.Queue, qrz_manager: QrzSessionManager):
    logger.info("Spot processor started")

    valkey_client = get_valkey_client()
    engine = create_async_engine(settings.db_url, pool_pre_ping=True, pool_recycle=3600, hide_parameters=True)

    try:
        while True:
            envelope = await input_queue.get()
            source, spot = envelope.source, envelope.spot
            result = "enrich_error"
            try:
                if str(spot.get("spotter_callsign") or "").upper() in BANNED_SPOTTERS:
                    result = "banned"
                    logger.debug(f"Dropping spot from banned spotter: {spot}")
                    continue
                try:
                    with metrics.processing.labels(source, "enrich").time():
                        enriched_spot = await enrich_spot(
                            qrz_session_key=qrz_manager.get_key(),
                            spot=spot,
                            http_client=qrz_manager.http_client,
                            valkey_client=valkey_client,
                            refresh_qrz_session=qrz_manager.refresh_if_stale,
                        )
                    metrics.spots.labels(source, "enrich", "success").inc()
                except InvalidBandError:
                    result = "invalid_band"
                    logger.debug(f"Dropping spot due to invalid band: {spot}")
                    continue
                except InvalidCallsignError as e:
                    result = "invalid_callsign"
                    logger.info(f"Dropping spot due to {e}: {spot}")
                    continue
                except GeoException as e:
                    result = "geo_error"
                    logger.info(f"Dropping spot due to geo exception ({e.callsign_type}, {e.data_type}): {e.callsign}")
                    continue
                except Exception as e:
                    logger.exception("Unexpected error enriching spot")
                    capture_exception(e, operation="collector.enrich")
                    continue

                logger.debug(f"Enriched: {enriched_spot.get('dx_callsign')} on {enriched_spot.get('frequency')}")

                if enriched_spot["spotter_locator"].startswith("AA00") or enriched_spot["dx_locator"].startswith(
                    "AA00"
                ):
                    result = "south_pole"
                    logger.info(f"Dropping spot with South Pole locator: {enriched_spot.get('dx_callsign')}")
                    continue

                result = "persist_error"
                try:
                    with metrics.processing.labels(source, "persist").time():
                        await persist_spot(engine, valkey_client, enriched_spot)
                    result = "success"
                except Exception as e:
                    if is_rejected_spot_error(e):
                        logger.opt(exception=e).warning(f"Dropping spot rejected by the database: {enriched_spot}")
                    elif is_retryable_persistence_error(e):
                        logger.opt(exception=e).warning("Failed to persist spot after retries")
                    else:
                        raise
                    capture_exception(e, operation="collector.persist")
            except asyncio.CancelledError:
                result = "cancelled"
                raise
            finally:
                metrics.spots.labels(source, "pipeline", result).inc()
                if result != "cancelled":
                    publication = await publish_coverage_pipeline_result(valkey_client, spot, result)
                    metrics.spots.labels(source, "coverage", publication).inc()
                input_queue.task_done()

    except asyncio.CancelledError:
        logger.info("Spot processor cancelled")
    finally:
        await engine.dispose()


async def refresh_dxpedition_data(valkey_client):
    from collectors.enrichers.dxpeditions import refresh_dxpedition_cache

    while True:
        sleep = 86400
        try:
            with metrics.refresh("dxpeditions"):
                await refresh_dxpedition_cache(redis_client=valkey_client)
            logger.info("DXpedition data refreshed successfully")
        except Exception as e:
            sleep = 600
            logger.exception("Failed to refresh DXpedition data")
            capture_exception(e, operation="collector.dxpedition_refresh")
        await asyncio.sleep(sleep)


async def load_cached_lotw_user_data(valkey_client):
    global LOTW_USERS

    try:
        cached = await valkey_client.get(LOTW_CACHE_KEY)
    except redis.exceptions.RedisError as e:
        logger.warning(f"Failed to load cached LoTW user activity: {type(e).__name__}")
        return
    if not cached:
        return

    users = deserialize_lotw_user_activity(cached)
    if not users:
        logger.warning("Ignoring invalid cached LoTW user activity")
        return
    LOTW_USERS = users
    logger.info(f"Loaded cached LoTW user activity with {len(LOTW_USERS)} callsigns")


async def update_lotw_user_data(valkey_client):
    global LOTW_USERS

    users = await fetch_lotw_user_activity()
    LOTW_USERS = users
    logger.info(f"LoTW user activity refreshed with {len(LOTW_USERS)} callsigns")
    try:
        await valkey_client.set(LOTW_CACHE_KEY, serialize_lotw_user_activity(users))
    except redis.exceptions.RedisError as e:
        logger.warning(f"Failed to cache LoTW user activity: {type(e).__name__}")


async def refresh_lotw_user_data(valkey_client):
    await load_cached_lotw_user_data(valkey_client)
    failure_count = 0
    while True:
        try:
            with metrics.refresh("lotw"):
                await update_lotw_user_data(valkey_client)
            failure_count = 0
            sleep = LOTW_REFRESH_INTERVAL_SECONDS
        except (httpx.HTTPError, LotwResponseError) as e:
            failure_count += 1
            sleep = retry_delay(LOTW_RETRY_BASE_SECONDS, failure_count, LOTW_RETRY_MAX_SECONDS)
            logger.warning(f"LoTW user activity unavailable; retrying in {sleep:.1f}s: {type(e).__name__}")
            if failure_count == 1:
                capture_exception(e, operation="collector.lotw_refresh")
        except Exception as e:
            failure_count += 1
            sleep = retry_delay(LOTW_RETRY_BASE_SECONDS, failure_count, LOTW_RETRY_MAX_SECONDS)
            logger.exception("Failed to refresh LoTW user activity")
            capture_exception(e, operation="collector.lotw_refresh")
        await asyncio.sleep(sleep)


def start_json_collectors(spots_queue: asyncio.Queue, disabled_feeds: frozenset[str]) -> list[asyncio.Task]:
    collectors = [("pota", "pota.app", run_pota_collector), ("wwff", "spots.wwff.co", run_wwff_collector)]
    if SOTA_ENABLED:
        collectors.append(("sota", "sota", run_sota_collector))
    tasks = []
    for feed, task_name, run in collectors:
        if feed in disabled_feeds:
            logger.warning(f"The {feed} feed is disabled by DISABLED_FEEDS")
            # A disabled source is not an outage. Without the series, the source alerts ignore it.
            metrics.source_up.remove(feed)
            continue
        tasks.append(asyncio.create_task(run(spots_queue), name=task_name))
    return tasks


async def run_collector():
    logger.info("Starting collector...")

    await ensure_cty_available()

    spots_queue: asyncio.Queue = asyncio.Queue(maxsize=1000)

    valkey_client = get_valkey_client()
    telnet_spot_tracker = TelnetSpotTracker(
        valkey_client,
        window_seconds=settings.valkey_spot_expiration,
    )

    qrz_manager = QrzSessionManager(
        username=settings.qrz_user,
        password=settings.qrz_password,
        api_key=settings.qrz_api_key,
        refresh_interval=settings.qrz_session_key_refresh,
        redis_client=valkey_client,
    )
    tasks = []

    metrics.bind_queue(spots_queue)
    metrics.start_telnet()
    metrics_runner = None
    try:
        metrics_runner = await start_metrics_server(settings.collector_metrics_port)
        # QRZ is optional enrichment: sources and processing must start during an outage.
        tasks = [
            asyncio.create_task(qrz_manager.refresh_loop(), name="qrz_refresh_task"),
            asyncio.create_task(refresh_dxpedition_data(valkey_client), name="dxpedition_refresh_task"),
            asyncio.create_task(refresh_lotw_user_data(valkey_client), name="lotw_refresh_task"),
            asyncio.create_task(process_spots(spots_queue, qrz_manager), name="processor_task"),
            asyncio.create_task(telnet_spot_tracker.run(), name="telnet_spot_finalizer"),
        ]
        tasks.extend(run_concurrent_telnet_connections(spots_queue, telnet_spot_tracker))
        tasks.extend(start_json_collectors(spots_queue, settings.disabled_feeds))

        await asyncio.gather(*tasks)
    except asyncio.CancelledError:
        logger.info("Collector shutting down...")
        raise
    finally:
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        await asyncio.gather(qrz_manager.aclose(), close_valkey_client(), return_exceptions=True)
        if metrics_runner is not None:
            await metrics_runner.cleanup()


async def run_collector_with_monitor():
    loop = asyncio.get_running_loop()
    with aiomonitor.start_monitor(loop):
        await run_collector()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args()

    if not args.verbose:
        logger.remove()
        logger.add(sys.stdout, level="INFO", filter=lambda record: "task" not in record["extra"])

    initialize_sentry(settings, "collector")
    asyncio.run(run_collector_with_monitor())


if __name__ == "__main__":
    main()
