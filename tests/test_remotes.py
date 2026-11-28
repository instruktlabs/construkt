import shutil
import sys
import threading
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from construkt.config import Config, RemoteHost
from construkt.history import Store
from construkt.proc import RunResult, run
from construkt.remotes import (
    SshProber,
    classify_failure,
    parse_probe,
    probe_report,
    script,
    ssh_command,
    suggest_name,
)
from construkt.render import remote_line

NOW = datetime(2026, 11, 28, 16, 42, 7, tzinfo=UTC)

LINUX = """\
construkt_probe=1
kernel=Linux
arch=x86_64
hostname=rack1
os=Ubuntu 24.04
cpu=AMD EPYC 7302P 16-Core Processor
threads=32
mem_total_kb=131072000
mem_avail_kb=100000000
load1=8.00
uptime_s=86400
gpu=NVIDIA RTX A6000, 49140, 1024, 7
construkt_probe_end=1
"""
MAC = """\
construkt_probe=1
kernel=Darwin
arch=arm64
os=macOS 15.1
cpu=Apple M4 Pro
threads=14
mem_total_kb=50331648
load1=0.70
construkt_probe_end=1
"""
ANDROID = """\
construkt_probe=1
kernel=Linux
arch=aarch64
os=Android 15
cpu=
threads=8
load1=
construkt_probe_end=1
"""


def cfg(*hosts, timeout=2.0, cache=60.0) -> Config:
    return Config(
        path=Path("unused"), hosts=list(hosts), remotes_timeout_s=timeout, remotes_cache_s=cache
    )


class FakeSsh:
    """Answers by ssh destination; records every call."""

    def __init__(self, answers):
        self.answers = answers
        self.calls = []
        self._lock = threading.Lock()

    def __call__(self, argv, *, input=None, timeout=5.0):
        host = argv[argv.index("--") + 1]
        with self._lock:
            self.calls.append((host, argv[-1].split(" ")[0], timeout))
        answer = self.answers[host]
        return answer(argv) if callable(answer) else answer


def up(text, elapsed=0.038):
    return RunResult(code=0, out=text, elapsed_s=elapsed)


DOWN = RunResult(code=255, err="ssh: connect to host rack1 port 22: Connection timed out")


# ------------------------------------------------------------------- command


def test_ssh_runs_in_batch_mode_with_the_host_after_a_double_dash():
    argv, stdin = ssh_command("user@rack1.lan", 2, "posix")
    assert argv[0] == "ssh" and "BatchMode=yes" in argv and "ConnectTimeout=2" in argv
    assert argv[-3:] == ["--", "user@rack1.lan", "sh"]
    assert stdin == script("posix") and b"\r" not in stdin


def test_fractional_timeouts_round_up_to_whole_seconds():
    assert "ConnectTimeout=1" in ssh_command("h", 0.5, "posix")[0]
    assert "ConnectTimeout=3" in ssh_command("h", 2.2, "posix")[0]


def test_windows_probe_is_sent_as_an_encoded_command_without_stdin():
    argv, stdin = ssh_command("hubw", 2, "windows")
    assert stdin is None
    assert argv[-1].startswith("powershell -NoProfile -NonInteractive -EncodedCommand ")
    assert len(argv[-1]) < 8000, "must fit a Windows command line"


@pytest.mark.parametrize("host", ["-oProxyCommand=evil", "a b", "x;y", ""])
def test_unsafe_destinations_never_reach_ssh(host):
    with pytest.raises(ValueError):
        ssh_command(host, 2, "posix")


# --------------------------------------------------------------------- parse


def test_probe_output_without_the_start_marker_is_not_a_probe():
    assert parse_probe("'sh' is not recognized as an internal or external command") is None
    assert parse_probe("") is None


def host_line(text, **kwargs):
    prober = SshProber(runner=FakeSsh({"h": up(text, **kwargs)}))
    return remote_line(prober.probe(RemoteHost("h", "h"), cfg(), NOW))


def test_linux_host_summary():
    assert host_line(LINUX) == (
        "h - up (ssh h, 38 ms) - Ubuntu 24.04, AMD EPYC 7302P, 125 GB, "
        "NVIDIA RTX A6000 48 GB (util 7%, vram 1 / 48 GB) - load 25%"
    )


def test_mac_host_summary_matches_the_spec_shape():
    assert host_line(MAC) == "h - up (ssh h, 38 ms) - macOS 15.1, Apple M4 Pro, 48 GB - load 5%"


def test_fields_a_host_will_not_reveal_are_left_out():
    assert host_line(ANDROID) == "h - up (ssh h, 38 ms) - Android 15"


@pytest.mark.parametrize(
    ("result", "reason"),
    [
        (RunResult(timed_out=True), "timeout 2s"),
        (RunResult(code=255, err="ssh: connect to host x port 22: Connection timed out"),
         "timeout 2s"),
        (RunResult(code=255, err="user@x: Permission denied (publickey)."), "auth failed"),
        (RunResult(code=255, err="Host key verification failed."), "host key not verified"),
        (RunResult(code=255, err="ssh: Could not resolve hostname x: No such host is known."),
         "unknown host"),
        (RunResult(code=255, err="ssh: connect to host x port 22: Connection refused"),
         "connection refused"),
        (RunResult(missing=True), "ssh not installed"),
        (RunResult(code=255, err="something new"), "ssh exit 255"),
    ],
)  # fmt: skip
def test_failures_are_classified(result, reason):
    assert classify_failure(result, 2) == reason


# ------------------------------------------------------------------- probing


def test_hosts_are_probed_concurrently_and_one_down_host_does_not_block():
    def slow(text):
        def answer(argv):
            time.sleep(0.4)
            return up(text)

        return answer

    ssh = FakeSsh({"a": slow(LINUX), "b": slow(MAC), "c": lambda argv: (time.sleep(0.4), DOWN)[1]})
    hosts = [RemoteHost(name, name) for name in "abc"]
    started = time.monotonic()
    remotes = SshProber(runner=ssh).probe_all(cfg(*hosts), NOW)
    assert time.monotonic() - started < 1.0
    assert [(r.name, r.up, r.error) for r in remotes] == [
        ("a", True, None),
        ("b", True, None),
        ("c", False, "timeout 2s"),
    ]
    # connect timeout plus the script budget is the hard cap on every call
    assert {timeout for _, _, timeout in ssh.calls} == {8.0}


def test_results_are_cached_and_cached_data_shows_its_age():
    ssh = FakeSsh({"mini": up(MAC)})
    prober = SshProber(runner=ssh)
    host = RemoteHost("mini", "mini", notes="Always on.")
    first = prober.probe(host, cfg(), NOW)
    again = prober.probe(host, cfg(), NOW + timedelta(seconds=42))
    expired = prober.probe(host, cfg(), NOW + timedelta(seconds=61))
    assert (first.age_s, again.age_s, expired.age_s) == (None, 42, None)
    assert len(ssh.calls) == 2
    assert again.notes == "Always on." and "checked 42s ago" in remote_line(again)


def test_cache_can_be_turned_off():
    ssh = FakeSsh({"mini": up(MAC)})
    prober = SshProber(runner=ssh)
    for _ in range(2):
        prober.probe(RemoteHost("mini", "mini"), cfg(cache=0), NOW)
    assert len(ssh.calls) == 2


def test_cache_and_last_seen_are_shared_through_the_state_file(tmp_path):
    store = Store(tmp_path / "state.db")
    host = RemoteHost("rack1", "rack1")
    answers = {"rack1": up(LINUX)}

    SshProber(runner=FakeSsh(answers), store=store).probe(host, cfg(), NOW)

    # Another process, 30 s later: served from the shared cache, no ssh call.
    other = FakeSsh(answers)
    cached = SshProber(runner=other, store=store).probe(host, cfg(), NOW + timedelta(seconds=30))
    assert other.calls == [] and cached.age_s == 30 and cached.up

    # A day later the host is down: the line says when it last answered.
    later = NOW + timedelta(days=1)
    down = SshProber(runner=FakeSsh({"rack1": DOWN}), store=store).probe(host, cfg(), later)
    assert (down.up, down.error, down.last_seen) == (
        False,
        "timeout 2s",
        "2026-11-28T16:42:07+00:00",
    )
    assert "last seen 2026-11-28" in remote_line(down, "UTC")


def test_changing_a_remotes_destination_invalidates_its_cache(tmp_path):
    store = Store(tmp_path / "state.db")
    SshProber(runner=FakeSsh({"old": up(LINUX)}), store=store).probe(
        RemoteHost("box", "old"), cfg(), NOW
    )
    ssh = FakeSsh({"new": DOWN})
    moved = SshProber(runner=ssh, store=store).probe(RemoteHost("box", "new"), cfg(), NOW)
    assert len(ssh.calls) == 1 and not moved.up
    assert moved.last_seen is None, "the new destination has never answered"


# ---------------------------------------------------------------- probe_host


def test_probe_host_reports_the_host_and_the_change_that_adds_it():
    prober = SshProber(runner=FakeSsh({"user@mini.lan": up(MAC)}))
    assert probe_report("user@mini.lan", prober=prober).splitlines() == [
        "mini - up (ssh user@mini.lan, 38 ms) - macOS 15.1, Apple M4 Pro, 48 GB - load 5%",
        "os kind: posix",
        'to add it: config_set with changes {"remotes.host.mini": '
        '{"host": "user@mini.lan", "os": "posix"}}',
    ]


def test_probe_host_falls_back_to_the_windows_probe_when_there_is_no_posix_shell():
    def answer(argv):
        if argv[-1] == "sh":
            return RunResult(code=1, err="'sh' is not recognized as an internal command")
        return up(LINUX.replace("kernel=Linux", "kernel=Windows"))

    ssh = FakeSsh({"hubw": answer})
    report = probe_report("hubw", prober=SshProber(runner=ssh))
    assert [call[1] for call in ssh.calls] == ["sh", "powershell"]
    assert "os kind: windows" in report


def test_probe_host_does_not_retry_when_ssh_itself_failed():
    ssh = FakeSsh({"rack1": RunResult(code=255, err="Permission denied (publickey).")})
    report = probe_report("rack1", prober=SshProber(runner=ssh))
    assert len(ssh.calls) == 1
    assert report.splitlines()[0] == "rack1 - unreachable (ssh rack1, auth failed)"
    assert "without a prompt" in report and "not added" in report


def test_probe_host_refuses_unsafe_input_without_calling_ssh():
    ssh = FakeSsh({})
    assert "cannot probe" in probe_report("-oProxyCommand=x", prober=SshProber(runner=ssh))
    assert "cannot probe" in probe_report("mini", "telnet", prober=SshProber(runner=ssh))
    assert ssh.calls == []


@pytest.mark.parametrize(
    ("host", "name"),
    [("user@rack1.lan", "rack1"), ("mini", "mini"), ("10.0.0.2", "10-0-0-2"), ("@", "remote")],
)
def test_suggested_names_are_valid_config_names(host, name):
    assert suggest_name(host) == name


# ---------------------------------------------------- the real probe scripts


def run_script_locally(argv, *, input=None, timeout=5.0):
    """Stands in for ssh: runs the remote command on this machine instead."""
    remote_command = argv[-1]
    if remote_command == "sh":
        return run([shutil.which("sh") or "sh"], input=input, timeout=30)
    return run(remote_command.split(" "), input=input, timeout=30)


@pytest.mark.skipif(sys.platform == "win32", reason="needs a native POSIX shell")
def test_posix_probe_script_runs_on_this_machine():
    remote = SshProber(runner=run_script_locally).probe(RemoteHost("me", "localhost"), cfg(), NOW)
    assert remote.up, remote.error
    assert remote.os and remote.threads and remote.threads >= 1
    assert remote.ram_total_gb and remote.ram_total_gb > 0.1


@pytest.mark.skipif(sys.platform != "win32", reason="needs Windows PowerShell")
def test_windows_probe_script_runs_on_this_machine():
    host = RemoteHost("me", "localhost", os="windows")
    remote = SshProber(runner=run_script_locally).probe(host, cfg(), NOW)
    assert remote.up, remote.error
    assert remote.os.startswith("Windows") and remote.cpu and remote.threads >= 1
    assert remote.ram_total_gb > 0.1 and remote.load_pct is not None
