"""DX Data's native UI feed (human spots only; RBN/PSK are never enabled).

There is no replay cursor. Every connection starts with a non-emitting HTTP
seed and a full comparison-window warm-up. Any loss invalidates the whole
pending batch and requires a new connection/seed, not just a successful read.
A spot that cannot be parsed is skipped and counted. It never costs the connection.
"""

import asyncio
import json
import math
import re
import time
from collections import OrderedDict, deque
from collections.abc import Callable
from datetime import datetime

import aiohttp
from shared.request_guard import RequestGuard

from coverage_comparator.adapters import Snapshot, identity

HTTP_URL = "https://dxdata.io/filtered_spots_json/"
WS_URL = "wss://dxdata.io/ws/dxdata/"


def parse_frequency(value: object) -> float:
    """Parse kHz, including the UI's grouped `14.255.0` and `10489.540.0` representations."""
    if not isinstance(value, str) or len(value) > 32:
        raise ValueError("Expected bounded frequency text")
    value = value.strip()
    if re.fullmatch(r"\d+(?:\.\d{3})+\.\d+", value):
        integer, fraction = value.rsplit(".", 1)
        value = integer.replace(".", "") + "." + fraction
    elif not re.fullmatch(r"\d+(?:\.\d+)?", value):
        raise ValueError("Invalid frequency")
    frequency = float(value)
    if not math.isfinite(frequency) or frequency <= 0:
        raise ValueError("Invalid frequency")
    return frequency


def normalize_spot(row: object) -> dict:
    if not isinstance(row, dict):
        raise ValueError("Expected spot object")
    result = {}
    for source, target in (("spotter", "spotter_callsign"), ("dx", "dx_callsign")):
        value = row.get(source)
        if not isinstance(value, str) or len(value) > 64 or not re.fullmatch(r"[A-Za-z0-9/\-]+", value.strip()):
            raise ValueError("Invalid callsign")
        call = value.strip().upper()
        if source == "spotter":
            call = re.sub(r"-\d+$", "", call)
        if not call:
            raise ValueError("Invalid callsign")
        result[target] = call
    timestamp = row.get("time")
    if not isinstance(timestamp, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}Z", timestamp):
        raise ValueError("Invalid spot time")
    result["time"] = datetime.strptime(timestamp, "%Y-%m-%d %H:%MZ").strftime("%H%MZ")
    result["frequency"] = parse_frequency(row.get("frequency"))
    comment = row.get("comment", "")
    if not isinstance(comment, str) or len(comment) > 2048:
        raise ValueError("Invalid comment")
    result["comment"] = comment.strip()
    return result


class DXDataAdapter:
    service = "dxdata"
    poll_interval = 1.0
    # One connection normally lasts for hours. Each connection needs two requests.
    requests_per_hour = 10

    def __init__(
        self,
        *,
        guard: RequestGuard,
        http_url: str = HTTP_URL,
        ws_url: str = WS_URL,
        clock: Callable[[], float] = time.monotonic,
        queue_limit: int = 10000,
        seed_limit: int = 10000,
        identity_limit: int = 30000,
        identity_ttl: float = 300,
        warmup_seconds: float = 60,
        timeout_seconds: float = 15,
        ping_seconds: float = 30,
        max_bytes: int = 4 * 1024 * 1024,
    ):
        if min(queue_limit, seed_limit, identity_limit, max_bytes) <= 0:
            raise ValueError("Limits must be positive")
        if min(identity_ttl, timeout_seconds, ping_seconds) <= 0 or warmup_seconds < 60:
            raise ValueError("Invalid timing (warm-up must cover a comparison window)")
        self._guard = guard
        self._session: aiohttp.ClientSession | None = None
        self._http_url, self._ws_url = http_url, ws_url
        self._clock = clock
        self._queue_limit, self._seed_limit = queue_limit, seed_limit
        self._identity_limit, self._identity_ttl = identity_limit, identity_ttl
        self._warmup_seconds, self._timeout = warmup_seconds, timeout_seconds
        self._ping_seconds, self._max_bytes = ping_seconds, max_bytes
        self._queue = deque()
        self._seen = OrderedDict()
        self._ws = None
        self._reader = self._pinger = None
        self._gap = True
        self._saturated = False
        self._malformed = 0
        self._closed = False
        self._ready_at = float("inf")

    def _fail(self, *, saturated=False):
        self._gap = True
        self._saturated |= saturated
        self._queue.clear()

    def _remember(self, spot: dict) -> bool:
        now = self._clock()
        while self._seen and next(iter(self._seen.values())) <= now - self._identity_ttl:
            self._seen.popitem(last=False)
        key = identity(spot)
        if key in self._seen:
            return False
        if len(self._seen) >= self._identity_limit:
            self._fail(saturated=True)
            return False
        self._seen[key] = now
        return True

    def _normalize(self, row: object) -> dict | None:
        try:
            return normalize_spot(row)
        except ValueError:
            self._malformed += 1
            return None

    def _message(self, data: object):
        if isinstance(data, dict) and "type" in data:
            kind = data["type"]
            if kind in ("ping", "pong") and set(data) == {"type"}:
                return kind
            if kind == "spot" and set(data) == {"type", "spot"}:
                data = data["spot"]
            elif kind == "spots" and set(data) == {"type", "spots"} and isinstance(data["spots"], list):
                data = data["spots"]
            else:
                raise ValueError("Malformed or unknown control message")
        rows = data if isinstance(data, list) else [data]
        if len(rows) >= self._queue_limit:
            self._fail(saturated=True)
            return
        for row in rows:
            spot = self._normalize(row)
            if spot is not None and self._remember(spot) and self._clock() >= self._ready_at:
                if len(self._queue) >= self._queue_limit:
                    self._fail(saturated=True)
                    return
                self._queue.append(spot)
        return None

    async def _receive(self):
        try:
            while not self._gap:
                message = await self._ws.receive()
                if message.type == aiohttp.WSMsgType.TEXT:
                    if len(message.data.encode()) > self._max_bytes:
                        self._fail(saturated=True)
                        return
                    if self._message(json.loads(message.data)) == "ping":
                        async with asyncio.timeout(self._timeout):
                            await self._ws.send_json({"type": "pong"})
                elif message.type not in (aiohttp.WSMsgType.PING, aiohttp.WSMsgType.PONG):
                    raise ValueError("Socket closed or non-text message")
        except (aiohttp.ClientError, OSError, ValueError, TypeError, RuntimeError, asyncio.TimeoutError):
            self._fail()

    async def _ping(self):
        try:
            while not self._gap:
                await asyncio.sleep(self._ping_seconds)
                async with asyncio.timeout(self._timeout):
                    await self._ws.send_json({"type": "ping"})
        except (aiohttp.ClientError, OSError, RuntimeError, asyncio.TimeoutError):
            self._fail()

    async def _disconnect(self):
        tasks = [task for task in (self._reader, self._pinger) if task is not None]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._reader = self._pinger = None
        if self._ws is not None:
            await self._ws.close()
            self._ws = None

    async def _seed(self):
        self._queue.clear()
        self._seen.clear()
        self._ready_at = float("inf")
        if self._session is None:
            self._session = self._guard.aiohttp_session()
        # Open the socket first so arrivals during the HTTP seed are buffered.
        async with asyncio.timeout(self._timeout):
            self._ws = await self._session.ws_connect(
                self._ws_url,
                timeout=aiohttp.ClientWSTimeout(ws_receive=self._timeout + self._ping_seconds, ws_close=self._timeout),
                max_msg_size=self._max_bytes,
                autoping=True,
            )
        self._gap = False
        self._reader = asyncio.create_task(self._receive())
        self._pinger = asyncio.create_task(self._ping())
        async with self._session.get(
            self._http_url,
            params={"rbn": "false", "psk": "false"},
            timeout=aiohttp.ClientTimeout(total=self._timeout),
        ) as response:
            response.raise_for_status()
            body = bytearray()
            async for chunk in response.content.iter_chunked(65536):
                body.extend(chunk)
                if len(body) > self._max_bytes:
                    self._fail(saturated=True)
                    return
        payload = json.loads(body)
        if isinstance(payload, dict) and set(payload) == {"spots"}:
            rows = payload["spots"]
        else:
            rows = payload
        if not isinstance(rows, list):
            raise ValueError("Expected snapshot list")
        if len(rows) >= self._seed_limit:
            self._fail(saturated=True)
            return
        spots = [spot for row in rows if (spot := self._normalize(row)) is not None]
        if rows and not spots:
            raise ValueError("No spot in the snapshot can be parsed")
        for spot in spots:
            self._remember(spot)
        self._ready_at = self._clock() + self._warmup_seconds

    async def poll(self) -> Snapshot:
        if self._closed:
            return Snapshot([], recoverable=False)
        if self._ws is None:
            try:
                await self._seed()
            except BaseException:
                self._fail()
                await self._disconnect()
                raise
        if self._ws.closed:
            self._fail()
        malformed, self._malformed = self._malformed, 0
        if self._gap:
            # Report the loss and stop here. Only the caller knows when a new connection is polite.
            saturated, self._saturated = self._saturated, False
            await self._disconnect()
            return Snapshot([], saturated=saturated, recoverable=False, lost=True, malformed=malformed)
        if self._clock() < self._ready_at:
            # No cursor: a new connection cannot repair the gap before it.
            return Snapshot([], recoverable=False, malformed=malformed)
        spots = list(self._queue)
        self._queue.clear()
        return Snapshot(spots, malformed=malformed)

    async def close(self) -> None:
        self._closed = True
        self._fail()
        await self._disconnect()
        self._seen.clear()
        if self._session is not None:
            await self._session.close()
            self._session = None
