"""The only way a feed may reach another operator's server.

Every HTTP session comes from a RequestGuard. Its limits therefore hold even when
the feed's own error handling is wrong. The state is in Valkey, so a restart or a
deployment does not reset it. If Valkey is unavailable, no request is sent.
"""

import math
import time
from collections.abc import Callable
from datetime import UTC
from email.utils import parsedate_to_datetime

import aiohttp
import httpx
from loguru import logger
from prometheus_client import CollectorRegistry, Counter, Gauge

from shared.http import USER_AGENT

KEY_PREFIX = "request-guard"
LIMIT_FACTOR = 3
WINDOW_SECONDS = 3600
BLOCKED_RECHECK_SECONDS = 60
MAX_PAUSE_SECONDS = 86400
REFUSAL_REASONS = ("blocked", "paused", "limit")


class RequestRefused(Exception):
    """The guard did not send the request. Do not ask again before `retry_after` seconds."""

    def __init__(self, target: str, reason: str, retry_after: float):
        super().__init__(f"Request to {target} refused: {reason}")
        self.reason = reason
        self.retry_after = retry_after


class OutboundMetrics:
    def __init__(self, registry: CollectorRegistry):
        prefix = "holycluster_outbound_"
        self.requests = Counter(prefix + "requests_total", "Requests sent", ("target",), registry=registry)
        self.responses = Counter(
            prefix + "responses_total", "Responses by status class", ("target", "status"), registry=registry
        )
        self.refusals = Counter(
            prefix + "refusals_total", "Requests the guard did not send", ("target", "reason"), registry=registry
        )
        self.blocked = Gauge(
            prefix + "blocked", "The target denied access and needs an operator", ("target",), registry=registry
        )
        self.expected = Gauge(
            prefix + "expected_requests_per_hour", "Request rate of a healthy feed", ("target",), registry=registry
        )


def parse_retry_after(value: str | None, now: float) -> float | None:
    """Return the requested pause in seconds. The header holds seconds or an HTTP date."""
    if value is None:
        return None
    try:
        delay = float(value)
    except ValueError:
        try:
            date = parsedate_to_datetime(value)
        except ValueError:
            return None
        delay = (date if date.tzinfo else date.replace(tzinfo=UTC)).timestamp() - now
    if not math.isfinite(delay) or delay <= 0:
        return None
    return min(delay, MAX_PAUSE_SECONDS)


class RequestGuard:
    """Limit the requests to one target.

    - 401 or 403 stops all requests until an operator deletes the `blocked` key.
    - Retry-After on 429 or 503 pauses requests for that time.
    - A fixed clock-hour window permits `LIMIT_FACTOR` times the healthy rate.
    """

    def __init__(
        self,
        target: str,
        redis,
        metrics: OutboundMetrics,
        *,
        expected_per_hour: float,
        clock: Callable[[], float] = time.time,
    ):
        if expected_per_hour <= 0:
            raise ValueError("The expected request rate must be positive")
        self.target = target
        self.limit = math.ceil(expected_per_hour * LIMIT_FACTOR)
        self._redis = redis
        self._metrics = metrics
        self._clock = clock
        self._key = f"{KEY_PREFIX}:{target}"
        metrics.expected.labels(target).set(expected_per_hour)
        metrics.requests.labels(target)
        metrics.blocked.labels(target).set(0)
        for reason in REFUSAL_REASONS:
            metrics.refusals.labels(target, reason)

    def _refuse(self, reason: str, retry_after: float):
        self._metrics.refusals.labels(self.target, reason).inc()
        raise RequestRefused(self.target, reason, retry_after)

    async def before_request(self) -> None:
        now = self._clock()
        blocked, paused_until = await self._redis.mget(f"{self._key}:blocked", f"{self._key}:paused")
        self._metrics.blocked.labels(self.target).set(blocked is not None)
        if blocked is not None:
            self._refuse("blocked", BLOCKED_RECHECK_SECONDS)
        if paused_until is not None and float(paused_until) > now:
            self._refuse("paused", float(paused_until) - now)
        window = int(now // WINDOW_SECONDS)
        key = f"{self._key}:requests:{window}"
        async with self._redis.pipeline(transaction=True) as pipe:
            pipe.incr(key)
            pipe.expire(key, 2 * WINDOW_SECONDS)
            count, _ = await pipe.execute()
        if count > self.limit:
            if count == self.limit + 1:
                logger.error("{} reached its limit of {} requests per hour", self.target, self.limit)
            self._refuse("limit", (window + 1) * WINDOW_SECONDS - now)
        self._metrics.requests.labels(self.target).inc()

    async def after_response(self, status: int, retry_after: str | None) -> None:
        label = str(status) if status in (401, 403, 429) else f"{status // 100}xx"
        self._metrics.responses.labels(self.target, label).inc()
        if status in (401, 403):
            await self._redis.set(f"{self._key}:blocked", f"HTTP {status}")
            self._metrics.blocked.labels(self.target).set(1)
            logger.error(
                "{} answered HTTP {}. Requests stop until an operator runs: valkey-cli DEL {}:blocked",
                self.target,
                status,
                self._key,
            )
        elif status in (429, 503):
            now = self._clock()
            delay = parse_retry_after(retry_after, now)
            if delay is not None:
                await self._redis.set(f"{self._key}:paused", now + delay, ex=math.ceil(delay))
                logger.warning("{} asked for a pause of {:.0f}s", self.target, delay)

    def aiohttp_session(self, **options) -> aiohttp.ClientSession:
        """Return a session that checks each request, redirect and WebSocket handshake."""
        trace = aiohttp.TraceConfig()

        async def on_start(session, context, params):
            await self.before_request()

        async def on_redirect(session, context, params):
            await self.after_response(params.response.status, None)
            await self.before_request()

        async def on_end(session, context, params):
            await self.after_response(params.response.status, params.response.headers.get("Retry-After"))

        trace.on_request_start.append(on_start)
        trace.on_request_redirect.append(on_redirect)
        trace.on_request_end.append(on_end)
        return aiohttp.ClientSession(headers={"User-Agent": USER_AGENT}, trace_configs=[trace], **options)

    def httpx_client(self, **options) -> httpx.AsyncClient:
        """Return a client that checks each request and redirect."""

        async def on_request(request):
            await self.before_request()

        async def on_response(response):
            await self.after_response(response.status_code, response.headers.get("Retry-After"))

        return httpx.AsyncClient(
            headers={"User-Agent": USER_AGENT},
            event_hooks={"request": [on_request], "response": [on_response]},
            **options,
        )
