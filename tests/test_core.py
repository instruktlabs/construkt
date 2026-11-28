import json
from datetime import UTC, datetime
from pathlib import Path

import pytest

from construkt import gpu, load, specs
from construkt.config import Config
from construkt.model import Env, Gpu
from construkt.proc import RunResult
from construkt.snapshot import orient, pick_sections, snapshot
from construkt.system import LocalSystem
from construkt.timeinfo import now_info

NOW = datetime(2026, 11, 28, 16, 42, 7, tzinfo=UTC)


class FakeSystem:
    def env(self, cfg):
        return Env(name=cfg.env_name or "fakehost", os="TestOS 1", cpu="Test CPU", threads=4)


def cfg(**overrides) -> Config:
    return Config(path=Path("unused.toml"), **overrides)


# ---------------------------------------------------------------------- time


def test_time_uses_a_real_zone_abbreviation_and_offset():
    info = now_info("America/New_York", NOW)
    assert (info.weekday, info.date, info.time) == ("Sat", "2026-11-28", "11:42:07")
    assert (info.zone, info.utc_offset, info.iana) == ("EST", "UTC-05:00", "America/New_York")


def test_time_handles_half_hour_and_positive_offsets():
    assert now_info("Asia/Kolkata", NOW).utc_offset == "UTC+05:30"


def test_auto_zone_resolves_on_this_machine():
    info = now_info("auto")
    assert info.utc_offset.startswith("UTC")
    assert " " not in info.zone  # never "Eastern Standard Time"


# --------------------------------------------------------------------- specs


@pytest.mark.parametrize(
    ("raw", "clean"),
    [
        ("AMD Ryzen 7 3700X 8-Core Processor", "AMD Ryzen 7 3700X"),
        ("Intel(R) Core(TM) i7-9700K CPU @ 3.60GHz", "Intel Core i7-9700K"),
        ("AMD Ryzen 9 7950X 16-Core Processor            ", "AMD Ryzen 9 7950X"),
        ("Apple M4 Pro", "Apple M4 Pro"),
    ],
)
def test_cpu_names_are_cleaned(raw, clean):
    assert specs.clean_cpu_name(raw) == clean


def test_local_system_measures_this_machine():
    env = LocalSystem().env(cfg(env_gpu="none"))
    assert env.name
    assert env.threads and env.threads >= 1
    assert env.ram_total_gb and env.ram_total_gb > 0
    assert 0 <= env.cpu_load_pct <= 100
    assert env.disks, "at least one real disk should be found"
    assert env.gpus == [] and env.gpu_note is None


# ----------------------------------------------------------------------- gpu


def test_nvidia_csv_is_parsed_and_bad_cells_stay_unmeasured():
    text = "NVIDIA GeForce RTX 3070, 8192, 2110, 41\nTesla T4, 15360, [N/A], [N/A]\n\n"
    assert gpu.parse_nvidia_csv(text) == [
        Gpu("NVIDIA GeForce RTX 3070", vram_total_gb=8.0, vram_used_gb=2110 / 1024, util_pct=41),
        Gpu("Tesla T4", vram_total_gb=15.0),
    ]


def test_gpu_query_reports_why_nothing_was_measured():
    def timed_out(cmd, **kwargs):
        return RunResult(timed_out=True)

    def failed(cmd, **kwargs):
        return RunResult(code=9, err="driver not loaded")

    assert gpu.query("nvidia", runner=timed_out) == ([], "nvidia-smi timed out")
    assert gpu.query("nvidia", runner=failed) == ([], "nvidia-smi failed (exit 9)")
    assert gpu.query("none", runner=failed) == ([], None)


def test_explicit_disk_list_skips_missing_mounts():
    assert load.disks(["/definitely/not/a/mount/point"]) == []


# ------------------------------------------------------------------ snapshot


def test_sections_keep_fixed_order_and_ignore_unknown_names():
    assert pick_sections(["user", "TIME", "bogus"], cfg()) == (["time", "user"], ["bogus"])
    assert pick_sections(None, cfg(sections=["env", "time"])) == (["time", "env"], [])
    assert pick_sections(["bogus"], cfg())[0] == ["time", "env", "remotes", "user", "history"]


def test_snapshot_narrows_to_requested_sections():
    snap = snapshot(cfg(), ["env"], system=FakeSystem(), now=NOW)
    assert snap.time is None and snap.user is None
    assert snap.env.name == "fakehost"


def test_orient_works_with_no_config_file():
    text = orient(cfg=cfg(), system=FakeSystem(), now=NOW)
    assert text.splitlines()[0].startswith("orient - Sat 2026-11-28")
    assert "env: fakehost (this machine)" in text
    assert "setup: not configured yet" in text


def test_orient_json_is_valid_and_reports_unknown_sections():
    data = json.loads(orient(["env", "nope"], "json", cfg=cfg(), system=FakeSystem(), now=NOW))
    assert data["env"]["cpu"] == "Test CPU"
    assert data["configured"] is False
    assert "nope" in data["notes"][0]


def test_config_problems_surface_as_notes():
    text = orient(cfg=cfg(exists=True, problems=["env.gpu: bad"]), system=FakeSystem(), now=NOW)
    assert "note: config: env.gpu: bad" in text
    assert "setup:" not in text
