import hashlib
import json
from collections.abc import Callable

from loguru import logger
from redis.exceptions import WatchError

from .adapters import SERVICES, SOURCES, encode_spot, identity_variants, is_web_spot, validate_source
from .metrics import PIPELINE_RESULTS, Metrics
from .samples import SampleSink

WINDOW = 180
FINALIZED = "coverage:finalized"
STATE_VERSION = 2


def empty_feed() -> dict:
    return {"up": False, "generation": 0, "since": 0, "success": None, "spot": None}


def empty_state() -> dict:
    return {
        "version": STATE_VERSION,
        "feeds": {source: empty_feed() for source in SOURCES},
        "windows": {},
        "pending_windows": 0,
        "oldest_deadline": 0,
        "outcomes": {},
        "skipped": {},
        "service_only_causes": {},
        "samples": {},
        "last_event_id": "0-0",
    }


def increment(state: dict, metric: str, service: str, result: str):
    key = f"{service}|{result}"
    state[metric][key] = state[metric].get(key, 0) + 1


def service_only_cause(window: dict) -> str:
    results = set(window.get("pipeline_results", ()))
    if "success" in results:
        return "pipeline_gap"
    if not results:
        return "web_only" if window.get("web") else "not_observed"
    if len(results) > 1:
        return "multiple_drops"
    return results.pop()


def window_keys(spot: dict) -> tuple[str, ...]:
    """Return the exact window key first, then the 0.1 kHz neighbor keys."""
    return tuple(hashlib.sha256(variant.encode()).hexdigest() for variant in identity_variants(spot))


def stream_id(value: str) -> tuple[int, int]:
    return tuple(map(int, value.split("-")))


class Matcher:
    def __init__(
        self,
        redis,
        metrics: Metrics,
        sink: SampleSink,
        *,
        max_windows: int = 10000,
        max_samples: int = 1000,
        sample_max_bytes: int = 4096,
        stale_after: float = 120,
        window: int = WINDOW,
        services: tuple[str, ...] = SERVICES,
    ):
        self.redis = redis
        self.metrics = metrics
        self.sink = sink
        self.max_windows = max_windows
        self.max_samples = max_samples
        self.sample_max_bytes = sample_max_bytes
        self.stale_after = stale_after
        if type(window) is not int or window <= 0:
            raise ValueError("window must be a positive integer")
        self.window = window
        self.metrics.window.set(window)
        if len(set(services)) != len(services) or any(service not in SERVICES for service in services):
            raise ValueError("Unknown or repeated coverage service")
        self.services = services

    def eligibility(self, state: dict, service: str, now: float) -> str | None:
        for source in ("holy", service):
            feed = state["feeds"][source]
            if not feed["up"]:
                return feed.get("reason", "feed_down")
            if now - feed["since"] < self.window:
                return "warmup"
            if feed["success"] is None or now - feed["success"] > self.stale_after:
                return "stale"
        return None

    async def change(self, now: float, mutate: Callable, *, window_keys: tuple[str, ...] = (), load_due=False):
        # WATCH keeps stream replay and finalization atomic without a lease expiry race.
        while True:
            async with self.redis.pipeline(transaction=True) as pipe:
                try:
                    await pipe.watch("coverage:state", "coverage:windows", "coverage:deadlines", FINALIZED)
                    raw = await pipe.get("coverage:state")
                    reset = raw is None
                    try:
                        state = json.loads(raw) if raw else empty_state()
                        if state["version"] == 1:
                            feeds = state["feeds"]
                            if not isinstance(feeds, dict):
                                raise ValueError("Invalid coverage feeds")
                            for source in SOURCES:
                                feeds.setdefault(source, empty_feed())
                            state["version"] = STATE_VERSION
                        if state["version"] != STATE_VERSION:
                            raise ValueError("Unknown coverage state version")
                        state.setdefault("service_only_causes", {})
                        for key in empty_state():
                            if key not in state:
                                raise ValueError("Incomplete coverage state")
                    except (ValueError, TypeError, KeyError):
                        logger.error("Coverage state is not recoverable; start a new health generation")
                        state = empty_state()
                        reset = True
                        for service in self.services:
                            increment(state, "skipped", service, "unrecoverable")
                    keys = (
                        set(await pipe.zrangebyscore("coverage:deadlines", "-inf", now, start=0, num=100))
                        if load_due
                        else set()
                    )
                    keys.update(window_keys)
                    if reset:
                        keys.clear()
                    state["windows"] = {}
                    for key in keys:
                        value = await pipe.hget("coverage:windows", key)
                        if value:
                            state["windows"][key] = json.loads(value)
                    state["_recently_finalized"] = set()
                    for key in window_keys:
                        finalized_until = await pipe.zscore(FINALIZED, key)
                        if finalized_until is not None and finalized_until > now:
                            state["_recently_finalized"].add(key)
                    state["_finalized_keys"] = []
                    before = {key: json.dumps(value, allow_nan=False) for key, value in state["windows"].items()}
                    count = 0 if reset else await pipe.zcard("coverage:deadlines")
                    state["pending_windows"] = count
                    oldest = await pipe.zrange("coverage:deadlines", 0, 0, withscores=True)
                    state["oldest_deadline"] = oldest[0][1] if oldest else now
                    mutate(state)
                    finalized_keys = state.pop("_finalized_keys")
                    state.pop("_recently_finalized")
                    removed = before.keys() - state["windows"].keys()
                    state["pending_windows"] = count + len(state["windows"]) - len(before)
                    pipe.multi()
                    if reset:
                        pipe.delete("coverage:windows", "coverage:deadlines", FINALIZED)
                    if removed:
                        pipe.hdel("coverage:windows", *removed)
                        pipe.zrem("coverage:deadlines", *removed)
                    for key, value in state["windows"].items():
                        encoded = json.dumps(value, allow_nan=False)
                        if before.get(key) != encoded:
                            pipe.hset("coverage:windows", key, encoded)
                            pipe.zadd("coverage:deadlines", {key: value["deadline"]})
                    pipe.zremrangebyscore(FINALIZED, "-inf", now)
                    if finalized_keys:
                        pipe.zadd(FINALIZED, {key: now + self.window for key in finalized_keys})
                    pipe.set("coverage:state", json.dumps({**state, "windows": {}}, allow_nan=False))
                    await pipe.execute()
                    self.metrics.sync(state, now, self.eligibility)
                    return state
                except WatchError:
                    continue

    async def health(self, source: str, up: bool, now: float, *, saturated=False, recoverable=True):
        validate_source(source)
        if saturated:
            self.metrics.saturated.labels(source).inc()

        def update(state):
            feed = state["feeds"][source]
            good = up and not saturated and recoverable
            stale = feed["success"] is not None and now - feed["success"] > self.stale_after
            if not good or not feed["up"] or stale:
                feed["generation"] += 1
                feed["since"] = now
            feed["up"] = good
            feed["reason"] = "saturated" if saturated else "unrecoverable" if not recoverable else "feed_down"
            if good:
                feed["success"] = now

        await self.change(now, update)

    async def restart(self, now: float):
        def update(state):
            for feed in state["feeds"].values():
                feed["up"] = False
                feed["reason"] = "feed_down"
                feed["generation"] += 1
                feed["since"] = now

        await self.change(now, update)

    def finish(self, state: dict, now: float):
        for key, window in list(state["windows"].items()):
            if now < window["deadline"]:
                continue
            for service in self.services:
                holy = "holy" in window["sources"]
                other = service in window["sources"]
                if not holy and not other:
                    continue
                # Activity feeds are not Telnet, so services are not expected to carry their spots.
                if window.get("typed") and not other:
                    continue
                pair = window["pairs"].get(service)
                if pair is None:
                    increment(state, "skipped", service, "warmup")
                    continue
                generations = [state["feeds"][s]["generation"] for s in ("holy", service)]
                reason = pair["reason"] or self.eligibility(state, service, now)
                if generations != pair["generations"]:
                    reason = self.eligibility(state, service, now) or "generation"
                if reason:
                    increment(state, "skipped", service, reason)
                    continue
                result = "matched" if holy and other else "holy_only" if holy else "service_only"
                increment(state, "outcomes", service, result)
                cause = None
                if result == "service_only":
                    cause = service_only_cause(window)
                    increment(state, "service_only_causes", service, cause)
                if result != "matched":
                    if len(state["samples"]) < self.max_samples:
                        sample_id = f"{key}:{window['opened']}:{service}"
                        state["samples"][sample_id] = {
                            "service": service,
                            "result": result,
                            "cause": cause,
                            "opened": window["opened"],
                            "finalized": now,
                            "spot": window["spot"],
                        }
                    else:
                        increment(state, "skipped", service, "sample_limit")
            state["_finalized_keys"].append(key)
            del state["windows"][key]
            state["pending_windows"] -= 1

    async def observe(self, source: str, spot: dict, now: float, *, event_id: str | None = None):
        validate_source(source)
        keys = window_keys(spot)
        encoded = encode_spot(spot, self.sample_max_bytes)
        web = is_web_spot(spot)
        typed = bool(spot.get("type"))
        if event_id is not None:
            if source != "holy":
                raise ValueError("Stream IDs are for Holy observations only")
            stream_id(event_id)

        def update(state):
            if event_id is not None:
                if stream_id(event_id) <= stream_id(state["last_event_id"]):
                    return
                state["last_event_id"] = event_id
            self.finish(state, now)
            state["feeds"][source]["spot"] = now
            key = next((candidate for candidate in keys if candidate in state["windows"]), keys[0])
            if key not in state["windows"]:
                if state["pending_windows"] >= self.max_windows:
                    for feed in state["feeds"].values():
                        feed["up"] = False
                        feed["reason"] = "capacity"
                        feed["generation"] += 1
                    for service in self.services if source == "holy" else (source,):
                        increment(state, "skipped", service, "capacity")
                    return
                state["windows"][key] = {
                    "opened": now,
                    "deadline": now + self.window,
                    "sources": [],
                    "pipeline_results": [],
                    "spot": json.loads(encoded),
                    "pairs": {
                        service: {
                            "generations": [state["feeds"][s]["generation"] for s in ("holy", service)],
                            "reason": self.eligibility(state, service, now),
                        }
                        for service in self.services
                    },
                }
            window = state["windows"][key]
            if web:
                window["web"] = True
            if source == "holy":
                window["typed"] = typed and window.get("typed", True)
            if source in window["sources"]:
                window["deadline"] = min(
                    window["opened"] + 2 * self.window,
                    max(window["deadline"], now + self.window),
                )
            else:
                window["sources"].append(source)

        state = await self.change(now, update, window_keys=keys, load_due=True)
        await self.flush_samples(now, state)

    async def observe_pipeline(self, spot: dict, result: str, now: float) -> str:
        if result not in PIPELINE_RESULTS:
            raise ValueError("Unknown pipeline result")
        keys = window_keys(spot)
        encode_spot(spot, self.sample_max_bytes)
        status = "pending"

        def update(state):
            nonlocal status
            status = "pending"
            self.finish(state, now)
            finalized = [
                candidate
                for candidate in keys
                if candidate in state["_recently_finalized"] or candidate in state["_finalized_keys"]
            ]
            if finalized:
                for candidate in finalized:
                    if candidate not in state["_finalized_keys"]:
                        state["_finalized_keys"].append(candidate)
                status = "discarded"
                return
            key = next((candidate for candidate in keys if candidate in state["windows"]), None)
            if key is None:
                return
            window = state["windows"][key]
            results = window.setdefault("pipeline_results", [])
            if result not in results:
                results.append(result)
            status = "matched"

        state = await self.change(now, update, window_keys=keys, load_due=True)
        await self.flush_samples(now, state)
        return status

    async def finalize(self, now: float):
        state = await self.change(now, lambda state: self.finish(state, now), load_due=True)
        await self.flush_samples(now, state)

    async def flush_samples(self, now: float, state: dict | None = None):
        if state is None:
            state = await self.change(now, lambda state: None)
        for sample_id, sample in state["samples"].items():
            await self.sink.put(sample_id, sample)
            await self.change(now, lambda current: current["samples"].pop(sample_id, None))
