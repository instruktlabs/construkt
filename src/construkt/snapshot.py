"""Assemble a Snapshot, and the one `orient()` call the CLI and the server share."""

from __future__ import annotations

from collections.abc import Iterable
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from typing import Any, Protocol

from . import config as config_module
from .config import Config
from .model import SECTIONS, History, Remote, Snapshot, User
from .render import render_json, render_text
from .system import LocalSystem
from .timeinfo import now_info


class Prober(Protocol):
    def probe_all(self, cfg: Config, now: datetime) -> list[Remote]: ...


class Store(Protocol):
    def recent(self, now: datetime, show: int) -> History: ...

    def record_call(
        self, now: datetime, sections: list[str], fmt: str, client: str | None, keep: int
    ) -> None: ...


def pick_sections(requested: Iterable[str] | None, cfg: Config) -> tuple[list[str], list[str]]:
    """Return (sections in fixed order, unknown names that were ignored)."""
    if requested is None:
        return [s for s in SECTIONS if s in cfg.sections], []
    wanted = [str(item).strip().lower() for item in requested]
    unknown = [item for item in wanted if item not in SECTIONS]
    chosen = [s for s in SECTIONS if s in wanted]
    return (chosen or [s for s in SECTIONS if s in cfg.sections]), unknown


def snapshot(
    cfg: Config,
    sections: Iterable[str] | None = None,
    *,
    system: Any = None,
    now: datetime | None = None,
    prober: Prober | None = None,
    store: Store | None = None,
) -> Snapshot:
    now = now or datetime.now(UTC)
    chosen, unknown = pick_sections(sections, cfg)
    snap = Snapshot(configured=cfg.exists, tz=cfg.timezone)
    snap.notes.extend(f"config: {problem}" for problem in cfg.problems)
    if unknown:
        snap.notes.append(
            f"ignored unknown section(s) {', '.join(unknown)}; valid: {', '.join(SECTIONS)}"
        )

    if "time" in chosen:
        snap.time = now_info(cfg.timezone, now)

    # Remote probes wait on the network, so they run while the local machine is measured.
    pending = None
    pool = None
    if "remotes" in chosen and cfg.hosts and prober is not None:
        pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="construkt-remotes")
        pending = pool.submit(prober.probe_all, cfg, now)

    if "env" in chosen:
        snap.env = (system or LocalSystem()).env(cfg)
    if "user" in chosen:
        snap.user = User(name=cfg.user_name, notes=cfg.user_notes)
    if "history" in chosen and store is not None:
        try:
            snap.history = store.recent(now, cfg.history_show)
        except Exception as exc:  # noqa: BLE001 - the log must never fail a snapshot
            snap.history = History(note=f"unavailable ({_reason(exc)})")

    if pending is not None:
        try:
            snap.remotes = pending.result()
        except Exception as exc:  # noqa: BLE001
            snap.notes.append(f"remotes: probe failed ({_reason(exc)})")
        finally:
            pool.shutdown(wait=False)
    return snap


def orient(
    sections: Iterable[str] | None = None,
    fmt: str = "text",
    *,
    client: str | None = None,
    cfg: Config | None = None,
    system: Any = None,
    now: datetime | None = None,
    prober: Prober | None = None,
    store: Store | None = None,
    record: bool = True,
) -> str:
    """Measure, log the call, and return the snapshot as text or JSON text."""
    cfg = cfg or config_module.load()
    now = now or datetime.now(UTC)
    snap = snapshot(cfg, sections, system=system, now=now, prober=prober, store=store)
    if record and store is not None:
        chosen, _ = pick_sections(sections, cfg)
        try:
            store.record_call(now, chosen, fmt, client, cfg.history_keep)
        except Exception:  # noqa: BLE001 - a full disk or locked file is not the agent's problem
            pass
    return render_json(snap) if fmt == "json" else render_text(snap)


def _reason(exc: Exception) -> str:
    text = str(exc).strip().splitlines()[0] if str(exc).strip() else type(exc).__name__
    return text[:120]
