import asyncio
import errno
import json
import os
import re
import socket
import time
from collections import Counter

import redis.exceptions
from loguru import logger
from shared.telemetry import capture_exception

from collectors.db.valkey_config import get_valkey_client
from collectors.logging_setup import open_task_log_file
from collectors.metrics import SpotEnvelope, metrics
from collectors.settings import settings
from shared.spot_identity import build_spot_key

DX_CC_RE = re.compile(r"^DX de (\S+):\s*(\d+\.\d+)\s+(\S+)\s+(.*?)\s+?(\w+) (\d+Z)\s+(\w+)")
DX_AR_RE = re.compile(r"^DX de (\S+):\s*(\d+\.\d+)\s+(\S+)\s+(.*?)\s+?(\d+Z)")
TRANSIENT_CONNECTION_ERRNOS = {
    errno.EHOSTUNREACH,
    errno.ENETDOWN,
    errno.ENETUNREACH,
    socket.EAI_AGAIN,
}
OUTAGE_WARNING_INTERVAL_SECONDS = 3600
reconnect_failure_counts: Counter[tuple[str, int, str]] = Counter()


def is_transient_connection_error(error: BaseException) -> bool:
    if isinstance(error, (TimeoutError, ConnectionError)):
        return True
    return isinstance(error, OSError) and error.errno in TRANSIENT_CONNECTION_ERRNOS


async def open_cluster_connection(host: str, port: int) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
    """Raise the most telling address error, because asyncio's combined error has no errno."""
    try:
        return await asyncio.open_connection(host, port, all_errors=True)
    except ExceptionGroup as group:
        errors = group.exceptions
        raise next((e for e in errors if not is_transient_connection_error(e)), errors[0]) from None


def record_reconnect_failure(host: str, port: int, error: OSError, level: str) -> int:
    reason = error.__class__.__name__
    key = (host, port, reason)
    reconnect_failure_counts[key] += 1
    count = reconnect_failure_counts[key]
    logger.bind(
        metric="telnet_reconnect_failures_total",
        metric_value=count,
        host=host,
        port=port,
        reason=reason,
    ).log(level, f"Connection failed: {host}:{port}  {error} (reason={reason}, total={count})")
    return count


def parse_cc_dx_cluster_line(line: str) -> dict | None:
    match = DX_CC_RE.match(line.strip())
    if match:
        return {
            "spotter_callsign": match.group(1),
            "frequency": float(match.group(2)),
            "dx_callsign": match.group(3),
            "comment": match.group(4).strip(),
            "dx_locator": match.group(5),
            "time": match.group(6),
            "spotter_locator": match.group(7),
        }
    return None


def parse_ar_cluster_line(line: str) -> dict | None:
    # DX de K5TR-#:    14056.0  VE2PID/W8    CW 17 dB 22 WPM CQ             2010Z
    # DX de KB8OTK:    18100.9  OD5ZZ                                       2053Z
    match = DX_AR_RE.match(line.strip())
    if match:
        return {
            "spotter_callsign": match.group(1),
            "frequency": float(match.group(2)),
            "dx_callsign": match.group(3),
            "comment": match.group(4).strip(),
            "time": match.group(5),
            "dx_locator": "",
            "spotter_locator": "",
        }
    return None


def parse_dx_line(line: str):
    spot = parse_cc_dx_cluster_line(line)
    if spot is None:
        spot = parse_ar_cluster_line(line)

    if spot is None:
        return None

    spot["spotter_callsign"] = re.sub(r"-\d+$", "", spot["spotter_callsign"])

    return spot


async def telnet_and_collect(
    host,
    port,
    username,
    telnet_log_dir,
    output_queue: asyncio.Queue,
    *,
    source: str,
    spot_tracker=None,
):
    """
    Establishes a Telnet connection, sends a username, and collects spots.
    If the connection is lost, it attempts to reconnect with exponential backoff.
    Push spots to output_queue for processing.
    """
    metrics.register_telnet_source(source)
    reconnect_attempts = 0
    INITIAL_BACKOFF = 60
    MAX_BACKOFF = 86400  # 1 day

    log_filename_prefix = os.path.join(telnet_log_dir, "cluster")
    task_logger = open_task_log_file(log_filename_prefix=log_filename_prefix)

    task_logger.info(f"Start of telnet_and_collect for {host}")
    valkey_client = get_valkey_client()
    outage_started_at = None
    next_outage_warning_at = None

    def log_reconnect_failure(error: OSError) -> None:
        nonlocal outage_started_at, next_outage_warning_at
        now = time.monotonic()
        if outage_started_at is None:
            outage_started_at = now
            next_outage_warning_at = now + OUTAGE_WARNING_INTERVAL_SECONDS
            level = "WARNING"
        elif next_outage_warning_at is not None and now >= next_outage_warning_at:
            next_outage_warning_at = now + OUTAGE_WARNING_INTERVAL_SECONDS
            level = "WARNING"
        else:
            level = "INFO"

        failure_count = record_reconnect_failure(host, port, error, level)
        task_logger.log(level, f"Connection failed: {host}:{port}  {error} (total {failure_count})")

    initial_attempt = True
    while True:
        connected = False
        reader, writer = None, None
        line_buffer = b""
        try:
            if not initial_attempt:
                metrics.reconnects.labels(source).inc()
            initial_attempt = False
            logger.debug(f"Attempting to connect to {host}:{port} ...")
            reader, writer = await asyncio.wait_for(open_cluster_connection(host, int(port)), timeout=10)

            connected = True
            metrics.connection(source, True)
            logger.info(f"{host}:{port}  Successfully connected")
            if outage_started_at is not None:
                outage_duration = time.monotonic() - outage_started_at
                logger.bind(
                    metric="telnet_outage_duration_seconds",
                    metric_value=outage_duration,
                    host=host,
                    port=port,
                ).info(f"{host}:{port} Recovered after {outage_duration:.0f} seconds")
                task_logger.info(f"Connection recovered after {outage_duration:.0f} seconds")
                outage_started_at = None
                next_outage_warning_at = None
            reconnect_attempts = 0
            if username:
                await asyncio.sleep(2)
                writer.write(f"{username}\n".encode("utf-8"))
                await writer.drain()

            while True:
                try:
                    data = await asyncio.wait_for(reader.read(4096), timeout=60)
                except asyncio.TimeoutError:
                    # This is just universal command that is used as kind of "ping"
                    writer.write(b"help\n")
                    await writer.drain()
                    data = await asyncio.wait_for(reader.read(4096), timeout=5)

                if not data:
                    task_logger.info("Connection closed by remote host.")
                    break

                lines = (line_buffer + data).split(b"\n")
                line_buffer = lines.pop()

                for line_bytes in lines:
                    line = line_bytes.decode("utf-8", errors="ignore").replace("\r", "")
                    task_logger.info(line)

                    if not line.startswith("DX de"):
                        continue

                    spot = parse_dx_line(line)
                    if spot is None:
                        metrics.spots.labels(source, "ingest", "malformed").inc()
                        task_logger.warning(f"Could not parse spot line: {line}")
                        logger.warning(f"Could not parse spot line: {line}")
                        continue

                    metrics.source_last_spot.labels(source).set_to_current_time()

                    cluster = f"{host}:{port}"
                    spot["cluster"] = cluster
                    spot_data = json.dumps(spot)
                    task_logger.debug(json.dumps(spot, indent=2))
                    logger.debug(json.dumps(spot, indent=2))

                    spot_key = build_spot_key(spot)
                    if spot_tracker is not None:
                        try:
                            await spot_tracker.record(spot_key, source)
                        except redis.exceptions.RedisError as e:
                            logger.warning(f"Failed to record Telnet spot source: {type(e).__name__}")
                    added = await valkey_client.set(spot_key, 1, ex=settings.valkey_spot_expiration, nx=True)
                    if added:
                        await output_queue.put(SpotEnvelope(source, spot))
                        metrics.spots.labels(source, "ingest", "queued").inc()
                        task_logger.debug(f"Spot added to queue: {spot_data}")
                        logger.debug(f"Spot added to queue: {host}:{port}  {spot_data}")
                    else:
                        metrics.spots.labels(source, "ingest", "duplicate").inc()
                        task_logger.debug(f"Duplicate spot not queued: {spot_data}")
                        logger.debug(f"Duplicate spot not queued: {host}:{port}  {spot_data}")

        except OSError as e:
            if is_transient_connection_error(e):
                log_reconnect_failure(e)
            else:
                task_logger.opt(exception=e).warning(f"Unexpected collector failure: {host}:{port}")
                logger.opt(exception=e).warning(f"Unexpected collector failure: {host}:{port}")
                capture_exception(e, operation="collector.telnet.unexpected")

        except asyncio.CancelledError:
            logger.info(f"{host}:{port} Task cancelled, shutting down.")
            if writer is not None:
                try:
                    writer.write(b"bye\n")
                    await asyncio.wait_for(writer.drain(), timeout=2)
                except (asyncio.TimeoutError, ConnectionError, OSError):
                    pass
            break

        except Exception as e:
            task_logger.opt(exception=e).warning(f"Unexpected collector failure: {host}:{port}")
            logger.opt(exception=e).warning(f"Unexpected collector failure: {host}:{port}")
            capture_exception(e, operation="collector.telnet.unexpected")

        finally:
            if connected:
                metrics.connection(source, False)
            if writer:
                try:
                    writer.close()
                    await asyncio.wait_for(writer.wait_closed(), timeout=5.0)
                except (asyncio.TimeoutError, ConnectionError, OSError) as e:
                    logger.warning(f"{host}:{port} Failed to close connection cleanly: {e}")

        delay = min(INITIAL_BACKOFF * (2**reconnect_attempts), MAX_BACKOFF)

        task_logger.info(
            f"{host}:{port} Reconnection attempt {reconnect_attempts + 1}. Waiting for {delay // 60} minutes before retrying."
        )
        logger.info(
            f"{host}:{port} Reconnection attempt {reconnect_attempts + 1}. Waiting for {delay // 60} minutes before retrying."
        )

        try:
            await asyncio.sleep(delay)
            reconnect_attempts += 1
        except asyncio.CancelledError:
            logger.info(f"{host}:{port} Task cancelled during backoff.")
            break
