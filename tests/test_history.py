import subprocess
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path

from construkt.config import Config
from construkt.history import Store
from construkt.model import Env
from construkt.snapshot import orient

NOW = datetime(2026, 11, 28, 16, 42, 7, tzinfo=UTC)


class FakeSystem:
    def env(self, cfg):
        return Env(name="fakehost")


def cfg(**overrides) -> Config:
    return Config(path=Path("unused"), exists=True, timezone="America/New_York", **overrides)


def test_recent_counts_the_last_day_and_returns_newest_first(tmp_path):
    store = Store(tmp_path / "h.db")
    store.record_call(NOW - timedelta(days=2), ["time"], "text", "cursor", 200)
    store.record_call(NOW - timedelta(hours=17, minutes=2), ["time"], "text", "codex", 200)
    store.record_call(NOW - timedelta(hours=2, minutes=27), ["time"], "text", "claude-code", 200)
    history = store.recent(NOW, 2)
    assert history.count_24h == 2
    assert [(row.client, row.age_s) for row in history.rows] == [
        ("claude-code", 8820),
        ("codex", 61320),
    ]


def test_log_is_pruned_to_keep_and_zero_keeps_nothing(tmp_path):
    store = Store(tmp_path / "h.db")
    for minute in range(10):
        store.record_call(NOW + timedelta(minutes=minute), ["time"], "text", f"c{minute}", 3)
    assert [row.client for row in store.recent(NOW + timedelta(hours=1), 20).rows] == [
        "c9", "c8", "c7",
    ]  # fmt: skip
    store.record_call(NOW + timedelta(hours=1), ["time"], "text", "x", 0)
    assert store.recent(NOW + timedelta(hours=1), 20).rows == []


def test_orient_reads_the_log_before_adding_its_own_call(tmp_path):
    store = Store(tmp_path / "h.db")
    first = orient(["history"], cfg=cfg(), system=FakeSystem(), now=NOW, store=store, client="a")
    assert first == "history: no earlier calls on this machine"
    later = NOW + timedelta(hours=2, minutes=27)
    second = orient(["history"], cfg=cfg(), system=FakeSystem(), now=later, store=store, client="b")
    assert second == (
        "history: 1 call in the last 24h\n  last: 2026-11-28 11:42 EST (2h 27m ago) from a"
    )
    assert [row.client for row in store.recent(later, 5).rows] == ["b", "a"]


def test_history_show_limits_the_rows_printed(tmp_path):
    store = Store(tmp_path / "h.db")
    for minute in range(5):
        store.record_call(NOW + timedelta(minutes=minute), ["time"], "text", "c", 200)
    text = orient(
        ["history"], cfg=cfg(history_show=3), system=FakeSystem(), store=store,
        now=NOW + timedelta(hours=1),
    )  # fmt: skip
    assert text.splitlines()[0] == "history: 5 calls in the last 24h"
    assert [line.split(":")[0].strip() for line in text.splitlines()[1:]] == [
        "last",
        "prev",
        "prev",
    ]


def test_an_unusable_state_file_never_fails_the_call(tmp_path):
    blocked = tmp_path / "state-is-a-directory"
    blocked.mkdir()
    text = orient(cfg=cfg(), system=FakeSystem(), now=NOW, store=Store(blocked))
    assert "env: fakehost (this machine)" in text
    assert "history: unavailable (" in text


def test_no_record_flag_leaves_the_log_untouched(tmp_path):
    store = Store(tmp_path / "h.db")
    orient(cfg=cfg(), system=FakeSystem(), now=NOW, store=store, record=False)
    assert store.recent(NOW, 5).rows == []


WRITER = """
import sys
from datetime import UTC, datetime
from pathlib import Path
from construkt.history import Store

store = Store(Path(sys.argv[1]), busy_timeout_s=20)
for _ in range(40):
    store.record_call(datetime.now(UTC), ["time"], "text", sys.argv[2], 1000)
    store.recent(datetime.now(UTC), 2)
"""


def test_several_harness_processes_can_share_one_state_file(tmp_path):
    path = tmp_path / "shared.db"
    writers = [
        subprocess.Popen(
            [sys.executable, "-c", WRITER, str(path), f"harness-{n}"], stderr=subprocess.PIPE
        )  # fmt: skip
        for n in range(3)
    ]
    errors = [writer.communicate(timeout=120)[1].decode() for writer in writers]
    assert [writer.returncode for writer in writers] == [0, 0, 0], errors
    history = Store(path).recent(datetime.now(UTC), 20)
    assert history.count_24h == 120
