import asyncio
import signal
import sys
import time
from collections.abc import Callable
from pathlib import Path

from loguru import logger
from prometheus_client import CollectorRegistry, start_http_server
from redis.asyncio import Redis
from redis.exceptions import RedisError
from shared.logging import LogFilePolicy, add_bounded_file_sink
from shared.request_guard import OutboundMetrics, RequestGuard
from shared.telemetry import initialize_sentry
from sqlalchemy.ext.asyncio import create_async_engine

from .adapters import ENABLED_SERVICES, Adapter
from .consumer import HolyConsumer, PipelineConsumer
from .feeds.dxdata import DXDataAdapter
from .feeds.dxheat import DXHeatAdapter
from .feeds.dxscape import DXscapeAdapter
from .feeds.dxsummit import DXSummitAdapter
from .feeds.dxwatch import DXWatchAdapter
from .feeds.hamqth import HamQTHAdapter
from .matcher import Matcher
from .metrics import Metrics
from .postgres_samples import PostgresSampleSink
from .samples import SampleSink
from .service import run_adapter, run_finalizer
from .settings import Settings

METRICS_PORT = 9102
AdapterBuilder = Callable[[tuple[str, ...], Redis, OutboundMetrics], tuple[Adapter, ...]]


ADAPTERS = {
    adapter.service: adapter
    for adapter in (DXSummitAdapter, DXHeatAdapter, DXWatchAdapter, DXDataAdapter, HamQTHAdapter, DXscapeAdapter)
}


def guarded_adapters(services: tuple[str, ...], redis: Redis, metrics: OutboundMetrics) -> tuple[Adapter, ...]:
    return tuple(
        ADAPTERS[service](
            guard=RequestGuard(service, redis, metrics, expected_per_hour=ADAPTERS[service].requests_per_hour)
        )
        for service in services
    )


async def renew_lease(lease):
    while True:
        await asyncio.sleep(10)
        if not await lease.extend(30, replace_ttl=True):
            raise RuntimeError("Coverage process lease lost")


async def release_lease(lease):
    try:
        if await lease.owned():
            await lease.release()
    except RedisError as error:
        logger.warning("Cannot release coverage process lease: {}", type(error).__name__)


async def run(settings: Settings, build_adapters: AdapterBuilder, sink: SampleSink | None = None):
    if sink is None:
        raise ValueError("Coverage needs a SampleSink")
    registry = CollectorRegistry()
    metrics = Metrics(registry)
    server, thread = start_http_server(METRICS_PORT, registry=registry)
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    try:
        async with Redis(
            host=settings.valkey_effective_host,
            port=settings.valkey_effective_port,
            db=int(settings.valkey_db),
            decode_responses=True,
            socket_connect_timeout=10,
            socket_timeout=10,
        ) as redis:
            services = tuple(service for service in ENABLED_SERVICES if service not in settings.disabled_feeds)
            adapters = build_adapters(services, redis, OutboundMetrics(registry))
            if tuple(adapter.service for adapter in adapters) != services:
                raise ValueError("Coverage needs one adapter for each enabled service")
            lease = redis.lock("coverage:process", timeout=30, blocking_timeout=1, thread_local=False)
            if not await lease.acquire():
                raise RuntimeError("A coverage comparator is already active")
            try:
                matcher = Matcher(redis, metrics, sink, services=services)
                await matcher.restart(time.time())
                async with asyncio.TaskGroup() as group:
                    tasks = [
                        group.create_task(renew_lease(lease)),
                        group.create_task(HolyConsumer(redis, matcher).run()),
                        group.create_task(PipelineConsumer(redis, matcher).run()),
                        group.create_task(run_finalizer(matcher)),
                    ]
                    tasks.extend(group.create_task(run_adapter(matcher, adapter)) for adapter in adapters)
                    await stop.wait()
                    for task in tasks:
                        task.cancel()
            finally:
                await release_lease(lease)
    finally:
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(sig)
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


async def run_with_database(settings: Settings, build_adapters: AdapterBuilder = guarded_adapters):
    engine = create_async_engine(
        settings.db_url,
        isolation_level="READ COMMITTED",
        pool_pre_ping=True,
        pool_size=1,
        max_overflow=0,
    )
    try:
        sink = PostgresSampleSink(engine)
        await run(settings, build_adapters, sink)
    finally:
        await engine.dispose()


def main():
    settings = Settings()
    logger.remove()
    logger.add(sys.stderr)
    add_bounded_file_sink(
        Path(settings.log_dir) / "coverage" / "coverage.log",
        policy=LogFilePolicy(retention=3),
    )
    initialize_sentry(settings, "coverage-comparator")
    logger.info("Start coverage comparator")
    asyncio.run(run_with_database(settings))
