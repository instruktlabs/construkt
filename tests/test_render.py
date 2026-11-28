import json
from datetime import UTC, datetime

from construkt.model import (
    Disk,
    Env,
    Gpu,
    History,
    HistoryRow,
    Remote,
    Snapshot,
    User,
)
from construkt.render import fmt_duration, fmt_size, render_json, render_text
from construkt.timeinfo import now_info

# The sample output from the spec, character for character.
SPEC_SAMPLE = """\
orient - Sat 2026-11-28 11:42:07 EST (UTC-05:00)

env: forge (this machine)
  os: Ubuntu 24.04, x86_64
  cpu: AMD Ryzen 9 7950X, 16 cores / 32 threads - load 12%
  ram: 64 GB - 21 GB used (33%)
  gpu: NVIDIA RTX 4090 24 GB - util 3%, vram 1.2 / 24 GB
  disk: / 1.8 TB - 62% used | /data 4 TB - 41% used
  uptime: 6d 4h
  notes: Primary workstation. Run GPU jobs here.

reachable:
  mini - up (ssh mini, 38 ms) - macOS 15, Apple M4 Pro, 48 GB - load 5%
  rack1 - unreachable (ssh rack1, timeout 2s) - last seen 2026-11-27 22:10 EST

user: Matthew
  notes: <free text from config>

history: 3 calls in the last 24h
  last: 2026-11-28 09:15 EST (2h 27m ago) from claude-code
  prev: 2026-11-27 23:40 EST from codex"""

NOW = datetime(2026, 11, 28, 16, 42, 7, tzinfo=UTC)
ZONE = "America/New_York"


def spec_snapshot() -> Snapshot:
    return Snapshot(
        time=now_info(ZONE, NOW),
        env=Env(
            name="forge",
            os="Ubuntu 24.04",
            arch="x86_64",
            cpu="AMD Ryzen 9 7950X",
            cores=16,
            threads=32,
            cpu_load_pct=12,
            ram_total_gb=64.0,
            ram_used_gb=21.1,
            gpus=[Gpu("NVIDIA RTX 4090", vram_total_gb=24.0, vram_used_gb=1.2, util_pct=3)],
            disks=[Disk("/", 1843.2, 62), Disk("/data", 4096.0, 41)],
            uptime_s=6 * 86400 + 4 * 3600 + 120,
            notes="Primary workstation. Run GPU jobs here.",
        ),
        remotes=[
            Remote(
                name="mini",
                host="mini",
                up=True,
                latency_ms=38,
                os="macOS 15",
                cpu="Apple M4 Pro",
                ram_total_gb=48.0,
                load_pct=5,
            ),
            Remote(
                name="rack1",
                host="rack1",
                up=False,
                error="timeout 2s",
                last_seen="2026-11-28T03:10:00+00:00",
            ),
        ],
        user=User(name="Matthew", notes="<free text from config>"),
        history=History(
            count_24h=3,
            rows=[
                HistoryRow("2026-11-28T14:15:00+00:00", "claude-code", age_s=8820),
                HistoryRow("2026-11-28T04:40:00+00:00", "codex", age_s=43327),
            ],
        ),
        tz=ZONE,
    )


def test_text_matches_the_spec_sample_exactly():
    assert render_text(spec_snapshot()) == SPEC_SAMPLE


def test_spec_sample_stays_near_the_token_budget():
    # The spec targets about 300 tokens; at roughly 3.5 characters per token
    # for this kind of text that is about 1,050 characters.
    assert len(SPEC_SAMPLE) < 1200


def test_json_carries_the_same_fields_and_no_nulls():
    data = json.loads(render_json(spec_snapshot()))
    assert data["time"]["zone"] == "EST"
    assert data["env"]["gpus"][0]["util_pct"] == 3
    assert data["remotes"][1] == {
        "name": "rack1",
        "host": "rack1",
        "via": "ssh",
        "up": False,
        "error": "timeout 2s",
        "gpus": [],
        "notes": "",
        "last_seen": "2026-11-28T03:10:00+00:00",
    }
    assert "tz" not in data
    assert "null" not in render_json(spec_snapshot())


def test_unmeasured_fields_are_left_out_not_guessed():
    snap = Snapshot(env=Env(name="box", threads=4, gpu_note="none detected (no nvidia-smi)"))
    assert render_text(snap) == (
        "env: box (this machine)\n  cpu: 4 threads\n  gpu: none detected (no nvidia-smi)"
    )


def test_apple_gpu_reports_model_with_reason():
    chip = Gpu("Apple M4 Pro", note="utilization unavailable")
    snap = Snapshot(env=Env(name="mini", gpus=[chip]))
    assert "  gpu: Apple M4 Pro (utilization unavailable)" in render_text(snap)


def test_unconfigured_snapshot_says_setup_is_available():
    text = render_text(Snapshot(env=Env(name="box"), user=User(), configured=False))
    assert text.endswith("remote hosts")
    assert "setup: not configured yet" in text
    assert "user:" not in text


def test_cached_remote_shows_its_age_and_notes():
    remote = Remote(name="mini", host="mini", up=True, latency_ms=20, age_s=42, notes="Always on.")
    text = render_text(Snapshot(remotes=[remote]))
    assert text == (
        "reachable:\n  mini - up (ssh mini, 20 ms) - checked 42s ago\n    notes: Always on."
    )


def test_multiline_notes_are_indented_under_the_label():
    text = render_text(Snapshot(user=User(name="M", notes="one\n\ntwo\n")))
    assert text == "user: M\n  notes: one\n    two"


def test_history_states():
    assert render_text(Snapshot(history=History())) == "history: no earlier calls on this machine"
    note = History(note="unavailable (database is locked)")
    assert render_text(Snapshot(history=note)) == "history: unavailable (database is locked)"


def test_size_and_duration_formatting():
    assert [fmt_size(v) for v in (1.2, 8.0, 31.9, 64, 929.9, 1843.2, 4096)] == [
        "1.2 GB", "8 GB", "32 GB", "64 GB", "930 GB", "1.8 TB", "4 TB",
    ]  # fmt: skip
    assert [fmt_duration(v) for v in (5, 65, 3700, 90000)] == ["5s", "1m", "1h 1m", "1d 1h"]
