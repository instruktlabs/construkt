"""Plain data that a snapshot is made of.

Every measured field is optional. A value that could not be measured stays None
and the renderer leaves it out; nothing here is ever filled with a guess.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any

SECTIONS = ("time", "env", "remotes", "user", "history")


@dataclass
class TimeInfo:
    iso: str
    weekday: str
    date: str
    time: str
    zone: str
    utc_offset: str
    iana: str | None = None


@dataclass
class Gpu:
    name: str
    vram_total_gb: float | None = None
    vram_used_gb: float | None = None
    util_pct: int | None = None
    note: str | None = None


@dataclass
class Disk:
    mount: str
    total_gb: float
    used_pct: int


@dataclass
class Env:
    name: str
    os: str | None = None
    arch: str | None = None
    cpu: str | None = None
    cores: int | None = None
    threads: int | None = None
    cpu_load_pct: int | None = None
    ram_total_gb: float | None = None
    ram_used_gb: float | None = None
    gpus: list[Gpu] = field(default_factory=list)
    gpu_note: str | None = None
    disks: list[Disk] = field(default_factory=list)
    uptime_s: int | None = None
    notes: str = ""


@dataclass
class Remote:
    name: str
    host: str
    via: str = "ssh"
    up: bool = False
    latency_ms: int | None = None
    error: str | None = None
    os: str | None = None
    cpu: str | None = None
    threads: int | None = None
    ram_total_gb: float | None = None
    load_pct: int | None = None
    gpus: list[Gpu] = field(default_factory=list)
    notes: str = ""
    checked: str | None = None
    """UTC ISO time this result was measured."""
    age_s: int | None = None
    """Seconds since `checked` when the result came from cache, else None."""
    last_seen: str | None = None
    """UTC ISO time the host last answered."""


@dataclass
class User:
    name: str = ""
    notes: str = ""


@dataclass
class HistoryRow:
    ts: str
    """UTC ISO time of the call."""
    client: str | None = None
    age_s: int | None = None


@dataclass
class History:
    count_24h: int = 0
    rows: list[HistoryRow] = field(default_factory=list)
    note: str | None = None


@dataclass
class Snapshot:
    time: TimeInfo | None = None
    env: Env | None = None
    remotes: list[Remote] | None = None
    user: User | None = None
    history: History | None = None
    configured: bool = True
    notes: list[str] = field(default_factory=list)
    tz: str = "auto"
    """Zone used to print stored UTC times; a rendering hint, not part of the data."""

    def to_dict(self) -> dict[str, Any]:
        data = _prune(asdict(self))
        data.pop("tz", None)
        return data


def _prune(value: Any) -> Any:
    """Drop None values so the JSON form never carries an unmeasured field."""
    if isinstance(value, dict):
        return {k: _prune(v) for k, v in value.items() if v is not None}
    if isinstance(value, list):
        return [_prune(v) for v in value]
    if isinstance(value, float):
        return round(value, 2)
    return value
