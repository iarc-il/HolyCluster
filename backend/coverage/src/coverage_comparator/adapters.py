import json
import math
import re
from dataclasses import dataclass
from typing import Protocol

SERVICES = ("dxsummit", "dxheat", "dxwatch", "dxdata", "hamqth", "dxscape")
# The dxdata.io operator asked us to stop reading it. Contact them before enabling it again.
ENABLED_SERVICES = tuple(service for service in SERVICES if service != "dxdata")
SOURCES = ("holy", *SERVICES)
IDENTITY_FIELDS = ("time", "dx_callsign", "frequency", "spotter_callsign")
MATCH_FIELDS = ("dx_callsign", "frequency", "spotter_callsign")
# SSIDs, DXscape relay (-#) and DX Summit web (-@) markers are not part of the callsign.
SPOTTER_MARKERS = re.compile(r"(?:\s*-(?:\d+|#|@))+$")


def validate_source(source: str) -> None:
    if source not in SOURCES:
        raise ValueError("Unknown coverage source")


def identity(spot: dict, frequency_offset: int = 0) -> str:
    """Return the match identity, optionally shifted by whole 0.1 kHz steps."""
    if not isinstance(spot, dict):
        raise ValueError("Expected a normalized spot dict")
    for field in IDENTITY_FIELDS:
        if not isinstance(spot.get(field), (str, int, float)) or isinstance(spot[field], bool):
            raise ValueError(f"Invalid identity field: {field}")
    dx = str(spot["dx_callsign"]).strip().upper()
    spotter = SPOTTER_MARKERS.sub("", str(spot["spotter_callsign"]).strip().upper())
    # DXdata drops the spotter's portable prefix or suffix (UD6AOP/0 as UD6AOP), and some nodes cut
    # spotters to 8 characters (LZ1001SWL as LZ1001SW), so match on the base call's first 8 characters.
    spotter = max(spotter.split("/"), key=len)[:8]
    frequency = float(spot["frequency"])
    if not dx or not spotter or not math.isfinite(frequency) or frequency <= 0:
        raise ValueError("Invalid normalized identity")
    frequency = (round(frequency * 10) + frequency_offset) / 10
    values = {"dx_callsign": dx, "frequency": frequency, "spotter_callsign": spotter}
    return ":".join(str(values[field]) for field in MATCH_FIELDS)


def is_web_spot(spot: dict) -> bool:
    """DX Summit marks spots submitted through its website with a trailing -@."""
    markers = SPOTTER_MARKERS.search(str(spot.get("spotter_callsign", "")).strip().upper())
    return markers is not None and "@" in markers.group()


def identity_variants(spot: dict) -> tuple[str, ...]:
    """Feeds round or truncate to 0.1 kHz differently, so neighbors are the same spot."""
    return tuple(identity(spot, offset) for offset in (0, -1, 1))


def encode_spot(spot: dict, max_bytes: int) -> str:
    identity(spot)
    encoded = json.dumps(spot, allow_nan=False)
    if len(encoded.encode()) > max_bytes:
        raise ValueError("Spot exceeds the sample size limit")
    return encoded


@dataclass
class Snapshot:
    spots: list[dict]
    saturated: bool = False
    recoverable: bool = True
    # The connection is gone. The caller must back off before the next poll opens a new one.
    lost: bool = False
    malformed: int = 0


class Adapter(Protocol):
    service: str
    poll_interval: float

    async def poll(self) -> Snapshot: ...

    async def close(self) -> None: ...


class FakeAdapter:
    def __init__(self, service: str, snapshots: list[Snapshot]):
        if service not in SERVICES:
            raise ValueError("Unknown coverage service")
        self.service = service
        self.poll_interval = 1.0
        self.snapshots = iter(snapshots)

    async def poll(self) -> Snapshot:
        return next(self.snapshots)

    async def close(self) -> None:
        pass
