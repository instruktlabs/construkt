"""SQLite state shared by every harness on the machine.

Two tables: the log of orient calls, and the last result per remote host (which
doubles as a cache across processes and as the source of "last seen").

Each harness runs its own server process against this one file, so every
operation opens its own short-lived connection in WAL mode with a busy timeout.
Callers treat any failure here as "history unavailable", never as an error.
"""

from __future__ import annotations

import sqlite3
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from .config import state_path
from .model import History, HistoryRow

SCHEMA = """
CREATE TABLE IF NOT EXISTS calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    sections TEXT NOT NULL,
    format TEXT NOT NULL,
    client TEXT
);
CREATE TABLE IF NOT EXISTS remotes (
    name TEXT PRIMARY KEY,
    key TEXT NOT NULL,
    checked TEXT NOT NULL,
    up INTEGER NOT NULL,
    payload TEXT NOT NULL,
    last_seen TEXT
);
"""


def stamp(moment: datetime) -> str:
    """UTC ISO text that also sorts correctly as a string."""
    return moment.astimezone(UTC).isoformat(timespec="seconds")


class Store:
    def __init__(self, path: Path | None = None, busy_timeout_s: float = 2.0) -> None:
        self.path = path or state_path()
        self._timeout = busy_timeout_s
        self._ready = False

    def _connect(self) -> sqlite3.Connection:
        if not self._ready:
            self.path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.path, timeout=self._timeout)
        if not self._ready:
            try:
                conn.execute("PRAGMA journal_mode=WAL")
            except sqlite3.Error:
                pass  # some filesystems cannot do WAL; the default journal still works
            conn.executescript(SCHEMA)
            self._ready = True
        return conn

    # ------------------------------------------------------------- call log

    def record_call(
        self, now: datetime, sections: list[str], fmt: str, client: str | None, keep: int
    ) -> None:
        with closing(self._connect()) as conn, conn:
            if keep > 0:
                conn.execute(
                    "INSERT INTO calls (ts, sections, format, client) VALUES (?, ?, ?, ?)",
                    (stamp(now), ",".join(sections), fmt, client),
                )
            conn.execute(
                "DELETE FROM calls WHERE id NOT IN (SELECT id FROM calls ORDER BY id DESC LIMIT ?)",
                (max(0, keep),),
            )

    def recent(self, now: datetime, show: int) -> History:
        day_ago = stamp(now - timedelta(hours=24))
        with closing(self._connect()) as conn:
            count = conn.execute("SELECT COUNT(*) FROM calls WHERE ts >= ?", (day_ago,)).fetchone()
            rows = conn.execute(
                "SELECT ts, client FROM calls ORDER BY id DESC LIMIT ?", (max(0, show),)
            ).fetchall()
        history = History(count_24h=count[0])
        for ts, client in rows:
            age = int((now - datetime.fromisoformat(ts)).total_seconds())
            history.rows.append(HistoryRow(ts=ts, client=client, age_s=max(0, age)))
        return history

    # -------------------------------------------------------------- remotes

    def remote_get(self, name: str) -> dict[str, Any] | None:
        with closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT key, checked, up, payload, last_seen FROM remotes WHERE name = ?", (name,)
            ).fetchone()
        if row is None:
            return None
        return dict(zip(("key", "checked", "up", "payload", "last_seen"), row, strict=True))

    def remote_put(self, name: str, key: str, checked: datetime, up: bool, payload: str) -> None:
        when = stamp(checked)
        with closing(self._connect()) as conn, conn:
            conn.execute(
                "INSERT INTO remotes (name, key, checked, up, payload, last_seen) "
                "VALUES (?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(name) DO UPDATE SET key = excluded.key, checked = excluded.checked, "
                "up = excluded.up, payload = excluded.payload, "
                # Keep the old "last seen" only while the entry still means the same host.
                "last_seen = CASE WHEN excluded.last_seen IS NOT NULL THEN excluded.last_seen "
                "WHEN remotes.key = excluded.key THEN remotes.last_seen ELSE NULL END",
                (name, key, when, int(up), payload, when if up else None),
            )
