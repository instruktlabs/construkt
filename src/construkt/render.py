"""Turn a Snapshot into the short labeled text an agent reads, or into JSON."""

from __future__ import annotations

import json
from datetime import datetime

from .model import Env, Gpu, History, Remote, Snapshot, User
from .timeinfo import localize, zone_label

SETUP_LINE = (
    "setup: not configured yet - config_get, probe_host and config_set can set the "
    "machine name, user notes and remote hosts"
)


# ------------------------------------------------------------------- helpers


def _trim(number: float) -> str:
    text = f"{number:.1f}"
    return text[:-2] if text.endswith(".0") else text


def fmt_size(gb: float) -> str:
    """64 -> '64 GB', 1.2 -> '1.2 GB', 1843 -> '1.8 TB'."""
    if gb >= 1000:
        return f"{_trim(gb / 1024)} TB"
    if gb < 10:
        return f"{_trim(gb)} GB"
    return f"{round(gb)} GB"


def fmt_amount(gb: float) -> str:
    """The number part only, for 'vram 1.2 / 24 GB'."""
    return fmt_size(gb).split(" ")[0]


def fmt_duration(seconds: float) -> str:
    seconds = max(0, int(seconds))
    days, rest = divmod(seconds, 86400)
    hours, rest = divmod(rest, 3600)
    minutes, secs = divmod(rest, 60)
    if days:
        return f"{days}d {hours}h"
    if hours:
        return f"{hours}h {minutes}m"
    if minutes:
        return f"{minutes}m"
    return f"{secs}s"


def fmt_stamp(iso_utc: str, zone: str) -> str:
    """UTC ISO time -> '2026-11-27 22:10 EST' in the snapshot's zone."""
    try:
        local = localize(datetime.fromisoformat(iso_utc), zone)
    except ValueError:
        return iso_utc
    label = zone_label(local)
    return local.strftime("%Y-%m-%d %H:%M") + (f" {label}" if label else "")


def _notes(text: str, indent: str = "  ") -> list[str]:
    lines = [line.rstrip() for line in text.strip().splitlines() if line.strip()]
    if not lines:
        return []
    return [f"{indent}notes: {lines[0]}", *(f"{indent}  {line}" for line in lines[1:])]


def _gpu_line(gpu: Gpu) -> str:
    head = gpu.name
    if gpu.vram_total_gb is not None:
        head += f" {fmt_size(gpu.vram_total_gb)}"
    if gpu.note:
        return f"{head} ({gpu.note})"
    live = []
    if gpu.util_pct is not None:
        live.append(f"util {gpu.util_pct}%")
    if gpu.vram_used_gb is not None and gpu.vram_total_gb is not None:
        used, total = fmt_amount(gpu.vram_used_gb), fmt_size(gpu.vram_total_gb)
        live.append(f"vram {used} / {total}")
    return f"{head} - {', '.join(live)}" if live else head


def _gpu_brief(gpu: Gpu) -> str:
    """Same facts as _gpu_line, bracketed so they fit inside a one-line host summary."""
    head, sep, live = _gpu_line(gpu).partition(" - ")
    return f"{head} ({live})" if sep else head


# ------------------------------------------------------------------ sections


def _time(snap: Snapshot) -> list[str]:
    t = snap.time
    zone = f" {t.zone}" if t.zone else ""
    return [f"orient - {t.weekday} {t.date} {t.time}{zone} ({t.utc_offset})"]


def _env(env: Env) -> list[str]:
    lines = [f"env: {env.name} (this machine)"]
    os_parts = [part for part in (env.os, env.arch) if part]
    if os_parts:
        lines.append(f"  os: {', '.join(os_parts)}")

    cpu = [env.cpu] if env.cpu else []
    if env.cores and env.threads:
        cpu.append(f"{env.cores} cores / {env.threads} threads")
    elif env.threads:
        cpu.append(f"{env.threads} threads")
    cpu_text = ", ".join(cpu)
    if env.cpu_load_pct is not None:
        load = f"load {env.cpu_load_pct}%"
        cpu_text = f"{cpu_text} - {load}" if cpu_text else load
    if cpu_text:
        lines.append(f"  cpu: {cpu_text}")

    if env.ram_total_gb is not None:
        ram = fmt_size(env.ram_total_gb)
        if env.ram_used_gb is not None and env.ram_total_gb > 0:
            pct = round(100 * env.ram_used_gb / env.ram_total_gb)
            ram += f" - {fmt_size(env.ram_used_gb)} used ({pct}%)"
        lines.append(f"  ram: {ram}")

    lines.extend(f"  gpu: {_gpu_line(gpu)}" for gpu in env.gpus)
    if not env.gpus and env.gpu_note:
        lines.append(f"  gpu: {env.gpu_note}")

    if env.disks:
        parts = [f"{d.mount} {fmt_size(d.total_gb)} - {d.used_pct}% used" for d in env.disks]
        lines.append(f"  disk: {' | '.join(parts)}")
    if env.uptime_s is not None:
        lines.append(f"  uptime: {fmt_duration(env.uptime_s)}")
    lines.extend(_notes(env.notes))
    return lines


def _remote(remote: Remote, zone: str) -> list[str]:
    how = f"{remote.via} {remote.host}"
    if remote.up:
        if remote.latency_ms is not None:
            how += f", {remote.latency_ms} ms"
        line = f"  {remote.name} - up ({how})"
        facts = [part for part in (remote.os, remote.cpu) if part]
        if remote.ram_total_gb is not None:
            facts.append(fmt_size(remote.ram_total_gb))
        facts.extend(_gpu_brief(gpu) for gpu in remote.gpus)
        if facts:
            line += f" - {', '.join(facts)}"
        if remote.load_pct is not None:
            line += f" - load {remote.load_pct}%"
    else:
        line = f"  {remote.name} - unreachable ({how}, {remote.error or 'no answer'})"
        if remote.last_seen:
            line += f" - last seen {fmt_stamp(remote.last_seen, zone)}"
    if remote.age_s is not None:
        line += f" - checked {fmt_duration(remote.age_s)} ago"
    return [line, *_notes(remote.notes, indent="    ")]


def remote_line(remote: Remote, zone: str = "auto") -> str:
    """The one-line summary of a host, as probe_host shows it."""
    return _remote(remote, zone)[0].strip()


def _remotes(remotes: list[Remote], zone: str) -> list[str]:
    lines = ["reachable:"]
    for remote in remotes:
        lines.extend(_remote(remote, zone))
    return lines


def _user(user: User) -> list[str]:
    return [f"user: {user.name or '(name not set)'}", *_notes(user.notes)]


def _history(history: History, zone: str) -> list[str]:
    if history.note:
        return [f"history: {history.note}"]
    if not history.count_24h and not history.rows:
        return ["history: no earlier calls on this machine"]
    plural = "call" if history.count_24h == 1 else "calls"
    lines = [f"history: {history.count_24h} {plural} in the last 24h"]
    for index, row in enumerate(history.rows):
        text = fmt_stamp(row.ts, zone)
        if index == 0 and row.age_s is not None:
            text += f" ({fmt_duration(row.age_s)} ago)"
        if row.client:
            text += f" from {row.client}"
        lines.append(f"  {'last' if index == 0 else 'prev'}: {text}")
    return lines


# -------------------------------------------------------------------- public


def render_text(snap: Snapshot) -> str:
    blocks: list[list[str]] = []
    if snap.time:
        blocks.append(_time(snap))
    if snap.env:
        blocks.append(_env(snap.env))
    if snap.remotes:
        blocks.append(_remotes(snap.remotes, snap.tz))
    if snap.user and (snap.user.name or snap.user.notes):
        blocks.append(_user(snap.user))
    if snap.history:
        blocks.append(_history(snap.history, snap.tz))
    tail = [f"note: {note}" for note in snap.notes]
    if not snap.configured:
        tail.append(SETUP_LINE)
    if tail:
        blocks.append(tail)
    return "\n\n".join("\n".join(block) for block in blocks)


def render_json(snap: Snapshot) -> str:
    return json.dumps(snap.to_dict(), ensure_ascii=False)
