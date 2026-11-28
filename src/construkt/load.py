"""Live measurements: CPU load, memory, disk usage, uptime."""

from __future__ import annotations

import sys
import time

import psutil

from .model import Disk

GIB = 1024**3

# Filesystems that are not storage a job could use.
PSEUDO_FS = {
    "autofs", "binfmt_misc", "bpf", "cgroup", "cgroup2", "configfs", "debugfs", "devfs",
    "devpts", "devtmpfs", "efivarfs", "fusectl", "hugetlbfs", "mqueue", "nsfs", "overlay",
    "proc", "pstore", "ramfs", "securityfs", "squashfs", "sysfs", "tmpfs", "tracefs",
}  # fmt: skip
SKIP_MOUNT_PREFIXES = (
    "/snap/", "/boot", "/run/", "/dev/", "/sys/", "/proc/", "/var/lib/docker/",
    "/System/Volumes/", "/private/var/vm", "/Library/Developer/",
)  # fmt: skip


def cpu_load(interval: float = 0.15) -> int | None:
    """Percentage over a short blocking sample, so it means "right now"."""
    try:
        return round(psutil.cpu_percent(interval=interval))
    except Exception:  # noqa: BLE001
        return None


def memory() -> tuple[float | None, float | None]:
    """(total GiB, used GiB) where used is total minus available."""
    try:
        mem = psutil.virtual_memory()
    except Exception:  # noqa: BLE001
        return None, None
    return mem.total / GIB, (mem.total - mem.available) / GIB


def uptime_s() -> int | None:
    try:
        return max(0, int(time.time() - psutil.boot_time()))
    except Exception:  # noqa: BLE001
        return None


def default_mounts() -> list[str]:
    """Real, mounted, non-removable-empty volumes, one per device."""
    mounts, seen = [], set()
    try:
        partitions = psutil.disk_partitions(all=False)
    except Exception:  # noqa: BLE001
        return []
    for part in partitions:
        options = part.opts.lower().split(",")
        if part.fstype.lower() in PSEUDO_FS or not part.fstype:
            continue
        if "cdrom" in options or part.device in seen:
            continue
        if sys.platform != "win32" and part.mountpoint.startswith(SKIP_MOUNT_PREFIXES):
            continue
        seen.add(part.device)
        mounts.append(part.mountpoint)
    return mounts


def disks(selected: list[str] | None = None) -> list[Disk]:
    result = []
    for mount in selected if selected is not None else default_mounts():
        try:
            usage = psutil.disk_usage(mount)
        except Exception:  # noqa: BLE001 - unmounted, denied or empty drive
            continue
        if usage.total <= 0:
            continue
        result.append(
            Disk(mount=_label(mount), total_gb=usage.total / GIB, used_pct=round(usage.percent))
        )
    return result


def _label(mount: str) -> str:
    """'C:\\' reads better as 'C:'."""
    if sys.platform == "win32" and len(mount) == 3 and mount.endswith(":\\"):
        return mount[:2]
    return mount
