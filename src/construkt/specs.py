"""Static facts about this machine: OS, architecture, CPU model, core counts."""

from __future__ import annotations

import platform
import re
import socket
import sys

import psutil

from .proc import Runner, run


def hostname() -> str:
    name = socket.gethostname() or platform.node() or "unknown"
    return name.split(".")[0]


def arch() -> str | None:
    machine = platform.machine()
    if not machine:
        return None
    return {"AMD64": "x86_64", "ARM64": "arm64", "aarch64": "arm64"}.get(machine, machine)


def os_name() -> str | None:
    try:
        if sys.platform == "win32":
            return _windows_name()
        if sys.platform == "darwin":
            version = platform.mac_ver()[0]
            return f"macOS {version}" if version else "macOS"
        try:
            release = platform.freedesktop_os_release()
        except OSError:
            release = {}
        if release.get("NAME") and release.get("VERSION_ID"):
            return f"{release['NAME']} {release['VERSION_ID']}"
        pretty = release.get("PRETTY_NAME") or release.get("NAME")
        return pretty or f"{platform.system()} {platform.release()}".strip() or None
    except Exception:  # noqa: BLE001 - a missing OS name must not break a snapshot
        return platform.system() or None


def _windows_name() -> str:
    version = platform.version()  # e.g. 10.0.26200
    try:
        build = int(version.split(".")[2])
    except (IndexError, ValueError):
        build = 0
    major = "11" if build >= 22000 else platform.release()
    edition = platform.win32_edition() or ""
    edition = {"Professional": "Pro", "Core": "Home", "CoreSingleLanguage": "Home"}.get(
        edition, edition
    )
    return f"Windows {major} {edition}".strip()


def cpu_name(runner: Runner = run) -> str | None:
    try:
        if sys.platform == "win32":
            raw = _windows_cpu()
        elif sys.platform == "darwin":
            result = runner(("sysctl", "-n", "machdep.cpu.brand_string"), timeout=2.0)
            raw = result.out.strip() if result.ok else None
        else:
            raw = _linux_cpu()
    except Exception:  # noqa: BLE001
        raw = None
    return clean_cpu_name(raw) if raw else None


def _windows_cpu() -> str | None:
    import winreg

    key_path = r"HARDWARE\DESCRIPTION\System\CentralProcessor\0"
    with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, key_path) as key:
        value, _ = winreg.QueryValueEx(key, "ProcessorNameString")
    return str(value)


def _linux_cpu() -> str | None:
    fallback = None
    with open("/proc/cpuinfo", encoding="utf-8", errors="replace") as handle:
        for line in handle:
            label, _, value = line.partition(":")
            label, value = label.strip().lower(), value.strip()
            if label == "model name" and value:
                return value
            if label in ("hardware", "model") and value and fallback is None:
                fallback = value
    return fallback


def clean_cpu_name(raw: str) -> str:
    """'Intel(R) Core(TM) i7-9700K CPU @ 3.60GHz' -> 'Intel Core i7-9700K'."""
    name = re.sub(r"\((R|TM|tm|r)\)", "", raw)
    name = re.sub(r"\s+@\s+[\d.]+\s*[GM]Hz", "", name)
    name = re.sub(r"\s+\d+-Core Processor\b", "", name)
    name = re.sub(r"\s+(CPU|Processor)\b", "", name)
    return re.sub(r"\s+", " ", name).strip()


def apple_chip(cpu: str | None) -> str | None:
    """The chip name doubles as the GPU model on Apple Silicon."""
    if sys.platform == "darwin" and arch() == "arm64" and cpu and cpu.startswith("Apple"):
        return cpu
    return None


def cpu_counts() -> tuple[int | None, int | None]:
    return psutil.cpu_count(logical=False), psutil.cpu_count(logical=True)
