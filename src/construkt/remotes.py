"""Reach the remote hosts the user listed, over the system ssh, and nothing else.

One ssh call per host runs a small built-in probe script, so nothing needs to be
installed on the remote. ssh runs in BatchMode: it uses the user's existing keys,
agent and ssh config, and fails fast instead of prompting.

The server never scans a network. It contacts only hosts from the config file,
plus the single host an agent passes to probe_host.
"""

from __future__ import annotations

import base64
import dataclasses
import json
import math
import re
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from importlib import resources
from typing import Any

from .config import OS_KINDS, SSH_HOST_RE, Config, RemoteHost
from .gpu import parse_nvidia_csv
from .history import stamp
from .model import Gpu, Remote
from .proc import Runner, RunResult, run
from .specs import clean_cpu_name

# Time allowed for the probe script itself, on top of the connect timeout.
PROBE_BUDGET_S = 6.0
MAX_PARALLEL = 16
KIB_PER_GIB = 1024 * 1024


def script(kind: str) -> bytes:
    name = "probe.ps1" if kind == "windows" else "probe.sh"
    data = resources.files("construkt.probes").joinpath(name).read_bytes()
    return data.replace(b"\r\n", b"\n")


def ssh_command(host: str, timeout_s: float, kind: str) -> tuple[list[str], bytes | None]:
    """Return (argv, stdin). The host goes after `--` so it can never be an option."""
    if not SSH_HOST_RE.match(host):
        raise ValueError(f"not a valid ssh destination: {host!r}")
    argv = [
        "ssh",
        "-T",
        "-o", "BatchMode=yes",
        "-o", f"ConnectTimeout={max(1, math.ceil(timeout_s))}",
        "-o", "ConnectionAttempts=1",
        "--",
        host,
    ]  # fmt: skip
    if kind == "windows":
        # An encoded command survives any remote shell's quoting rules.
        encoded = base64.b64encode(script("windows").decode("utf-8").encode("utf-16-le"))
        argv.append(
            "powershell -NoProfile -NonInteractive -EncodedCommand " + encoded.decode("ascii")
        )
        return argv, None
    argv.append("sh")
    return argv, script("posix")


def parse_probe(text: str) -> dict[str, Any] | None:
    """Parse key=value lines. None means the probe never ran to its start marker."""
    facts: dict[str, Any] = {}
    gpu_lines = []
    for line in text.splitlines():
        key, sep, value = line.strip().partition("=")
        if not sep:
            continue
        if key == "gpu":
            gpu_lines.append(value)
        elif value.strip():
            facts[key] = value.strip()
    if facts.get("construkt_probe") != "1":
        return None
    facts["gpus"] = parse_nvidia_csv("\n".join(gpu_lines))
    return facts


def _number(value: Any) -> float | None:
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def classify_failure(result: RunResult, timeout_s: float) -> str:
    """A short reason an agent can act on."""
    err = result.err.lower()
    if result.missing:
        return "ssh not installed"
    if result.timed_out or "timed out" in err:
        return f"timeout {timeout_s:g}s"
    if "permission denied" in err:
        return "auth failed"
    if "host key verification failed" in err:
        return "host key not verified"
    if "could not resolve hostname" in err or "name or service not known" in err:
        return "unknown host"
    if "connection refused" in err:
        return "connection refused"
    if "no route to host" in err or "network is unreachable" in err:
        return "no route"
    return f"ssh exit {result.code}"


def remote_from_facts(base: Remote, facts: dict[str, Any], elapsed_s: float) -> Remote:
    remote = dataclasses.replace(base, up=True, latency_ms=round(elapsed_s * 1000))
    os_name = re.sub(r"\s+", " ", facts.get("os", "")).strip()
    remote.os = os_name or facts.get("kernel")
    if cpu := facts.get("cpu"):
        remote.cpu = clean_cpu_name(cpu)
    threads = _number(facts.get("threads"))
    remote.threads = int(threads) if threads else None
    total_kb = _number(facts.get("mem_total_kb"))
    remote.ram_total_gb = total_kb / KIB_PER_GIB if total_kb else None
    cpu_pct, load1 = _number(facts.get("cpu_pct")), _number(facts.get("load1"))
    if cpu_pct is not None:
        remote.load_pct = round(cpu_pct)
    elif load1 is not None and remote.threads:
        # 1-minute load average as a share of the logical CPUs.
        remote.load_pct = round(100 * load1 / remote.threads)
    remote.gpus = facts.get("gpus", [])
    return remote


def _to_payload(remote: Remote) -> str:
    return json.dumps(dataclasses.asdict(remote))


def _from_payload(payload: str) -> Remote:
    data = json.loads(payload)
    data["gpus"] = [Gpu(**gpu) for gpu in data.get("gpus", [])]
    return Remote(**data)


class SshProber:
    def __init__(self, runner: Runner = run, store: Any = None) -> None:
        self._runner = runner
        self._store = store
        self._cache: dict[str, tuple[str, datetime, Remote]] = {}
        self._lock = threading.Lock()

    # ----------------------------------------------------------- one host

    def _run_probe(self, base: Remote, kind: str, timeout_s: float) -> tuple[Remote, bool]:
        """Returns (result, connected). `connected` is False when ssh itself failed."""
        try:
            argv, stdin = ssh_command(base.host, timeout_s, kind)
        except ValueError as exc:
            return dataclasses.replace(base, up=False, error=str(exc)), False
        result = self._runner(argv, input=stdin, timeout=timeout_s + PROBE_BUDGET_S)
        facts = parse_probe(result.out)
        if facts is not None:
            return remote_from_facts(base, facts, result.elapsed_s), True
        if result.missing or result.timed_out or result.code == 255:
            reason = classify_failure(result, timeout_s)
            return dataclasses.replace(base, up=False, error=reason), False
        shell = "PowerShell" if kind == "windows" else "POSIX shell"
        return dataclasses.replace(base, up=False, error=f"connected, but no {shell}"), True

    def detect(self, host: str, timeout_s: float = 5.0) -> tuple[Remote, str | None]:
        """Probe an unlisted host, trying each OS kind. Returns (result, kind that worked)."""
        base = Remote(name=suggest_name(host), host=host)
        last = base
        for kind in OS_KINDS:
            last, connected = self._run_probe(base, kind, timeout_s)
            if last.up:
                return last, kind
            if not connected:
                break
        return last, None

    # --------------------------------------------------- configured hosts

    def probe(self, host: RemoteHost, cfg: Config, now: datetime) -> Remote:
        key = f"{host.via}:{host.host}:{host.os}"
        cached = self._cached(host.name, key, cfg.remotes_cache_s, now)
        if cached is not None:
            cached.notes = host.notes
            return cached

        base = Remote(name=host.name, host=host.host, via=host.via, notes=host.notes)
        remote, _ = self._run_probe(base, host.os, cfg.remotes_timeout_s)
        remote.checked = stamp(now)
        with self._lock:
            self._cache[host.name] = (key, now, remote)
        if self._store is not None:
            try:
                self._store.remote_put(host.name, key, now, remote.up, _to_payload(remote))
                if not remote.up:
                    row = self._store.remote_get(host.name)
                    remote.last_seen = row["last_seen"] if row else None
            except Exception:  # noqa: BLE001 - state is optional
                pass
        if remote.up:
            remote.last_seen = remote.checked
        return dataclasses.replace(remote)

    def _cached(self, name: str, key: str, cache_s: float, now: datetime) -> Remote | None:
        if cache_s <= 0:
            return None
        with self._lock:
            entry = self._cache.get(name)
        if entry is None and self._store is not None:
            try:
                row = self._store.remote_get(name)
            except Exception:  # noqa: BLE001
                row = None
            if row:
                try:
                    remote = _from_payload(row["payload"])
                    remote.last_seen = row["last_seen"]
                    entry = (row["key"], datetime.fromisoformat(row["checked"]), remote)
                except (ValueError, TypeError, KeyError):
                    entry = None
        if entry is None:
            return None
        entry_key, checked, remote = entry
        age = (now - checked).total_seconds()
        if entry_key != key or not 0 <= age < cache_s:
            return None
        return dataclasses.replace(remote, age_s=int(age))

    def probe_all(self, cfg: Config, now: datetime) -> list[Remote]:
        hosts = cfg.hosts
        if not hosts:
            return []
        with ThreadPoolExecutor(max_workers=min(MAX_PARALLEL, len(hosts))) as pool:
            return list(pool.map(lambda host: self.probe(host, cfg, now), hosts))


HINTS = {
    "auth failed": "ssh runs in batch mode and cannot ask for a password. The user needs a "
    "key or agent set up so that `ssh {host}` works without a prompt.",
    "host key not verified": "The user should run `ssh {host}` once by hand to accept the "
    "host key.",
    "unknown host": "The name does not resolve. Check the ssh alias, hostname or Tailscale name.",
    "ssh not installed": "No ssh client was found on this machine.",
}


def probe_report(host: str, via: str = "ssh", *, prober: SshProber, timeout_s: float = 5.0) -> str:
    """Text for the probe_host tool: is this host reachable, and how to add it."""
    from .render import remote_line

    host = host.strip()
    if via != "ssh":
        return f'cannot probe: via must be "ssh" (got "{via}")'
    if not SSH_HOST_RE.match(host):
        return "cannot probe: host must be an ssh alias, hostname or user@host"
    remote, kind = prober.detect(host, timeout_s)
    lines = [remote_line(remote)]
    if kind:
        entry = json.dumps({f"remotes.host.{remote.name}": {"host": host, "os": kind}})
        lines.append(f"os kind: {kind}")
        lines.append(f"to add it: config_set with changes {entry}")
    else:
        hint = HINTS.get(remote.error or "")
        if hint:
            lines.append(hint.format(host=host))
        lines.append("not added: only reachable hosts should go in the config")
    return "\n".join(lines)


def suggest_name(host: str) -> str:
    """'user@rack1.lan' -> 'rack1': a config name for a host an agent just probed."""
    label = host.rsplit("@", 1)[-1].strip("[]")
    if not re.fullmatch(r"[0-9.]+|[0-9A-Fa-f:%]+", label):  # keep a whole IP address
        label = label.split(".")[0]
    label = re.sub(r"[^A-Za-z0-9_-]", "-", label).strip("-")
    return label or "remote"
