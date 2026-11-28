"""Local time with a real zone abbreviation and UTC offset.

Windows reports its zone as "Eastern Standard Time", so the IANA zone is
resolved through tzlocal and the abbreviation comes from zoneinfo.
"""

from __future__ import annotations

from datetime import UTC, datetime, tzinfo
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .model import TimeInfo


def resolve_zone(name: str = "auto") -> tuple[tzinfo | None, str | None]:
    """Return (tzinfo, IANA name). (None, None) means: use the OS local zone."""
    if name and name != "auto":
        try:
            return ZoneInfo(name), name
        except (ZoneInfoNotFoundError, ValueError):
            pass
    try:
        from tzlocal import get_localzone

        zone = get_localzone()
        key = getattr(zone, "key", None)
        if key:
            return zone, key
    except Exception:  # noqa: BLE001 - tzlocal raises several unrelated types
        pass
    return None, None


def localize(moment: datetime, zone_name: str = "auto") -> datetime:
    """Convert an aware datetime to the configured or local zone."""
    zone, _ = resolve_zone(zone_name)
    return moment.astimezone(zone) if zone else moment.astimezone()


def format_offset(moment: datetime) -> str:
    offset = moment.utcoffset()
    total = int(offset.total_seconds()) if offset is not None else 0
    sign = "-" if total < 0 else "+"
    hours, rest = divmod(abs(total), 3600)
    return f"UTC{sign}{hours:02d}:{rest // 60:02d}"


def zone_label(moment: datetime) -> str:
    """Short zone name such as EST. Empty when the platform only has a long one."""
    label = moment.tzname() or ""
    return "" if " " in label else label


def now_info(zone_name: str = "auto", now: datetime | None = None) -> TimeInfo:
    moment = now or datetime.now(UTC)
    zone, key = resolve_zone(zone_name)
    local = moment.astimezone(zone) if zone else moment.astimezone()
    return TimeInfo(
        iso=local.isoformat(timespec="seconds"),
        weekday=local.strftime("%a"),
        date=local.strftime("%Y-%m-%d"),
        time=local.strftime("%H:%M:%S"),
        zone=zone_label(local),
        utc_offset=format_offset(local),
        iana=key,
    )
