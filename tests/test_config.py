import pytest

from construkt import config
from construkt.config import ConfigError, apply_changes, describe, load

SPEC_CONFIG = '''\
[env]
name = "forge"                 # defaults to the hostname
notes = "Primary workstation. Run GPU jobs here."
disks = ["/", "/data"]         # default: all real mounts
gpu = "auto"                   # auto | nvidia | none

[user]
name = "Matthew"
notes = """
Anything an agent should know about you.
"""

[time]
timezone = "auto"              # or an IANA name such as "America/New_York"

[output]
sections = ["time", "env", "remotes", "user", "history"]

[remotes]
timeout_s = 2
cache_s = 60

[[remotes.host]]
name = "mini"
via = "ssh"                    # uses your ssh config and agent
host = "mini"                  # ssh alias, hostname or Tailscale name
notes = "Mac mini, always on."

[[remotes.host]]
name = "rack1"
via = "ssh"
host = "rack1"

[history]
keep = 200                     # rows retained
show = 2                       # rows printed by orient

[server]
lock = false                   # true disables config_set
'''


@pytest.fixture
def path(tmp_path):
    return tmp_path / "nested" / "config.toml"


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


# ---------------------------------------------------------------------- load


def test_missing_file_gives_defaults(path):
    cfg = load(path)
    assert (cfg.exists, cfg.problems, cfg.hosts) == (False, [], [])
    assert (cfg.env_gpu, cfg.timezone, cfg.remotes_timeout_s, cfg.history_keep) == (
        "auto", "auto", 2.0, 200,
    )  # fmt: skip


def test_the_spec_example_loads_cleanly(path):
    write(path, SPEC_CONFIG)
    cfg = load(path)
    assert cfg.problems == []
    assert cfg.exists and cfg.env_name == "forge" and cfg.env_disks == ["/", "/data"]
    assert cfg.user_notes == "Anything an agent should know about you."
    assert [(h.name, h.host, h.os, h.notes) for h in cfg.hosts] == [
        ("mini", "mini", "posix", "Mac mini, always on."),
        ("rack1", "rack1", "posix", ""),
    ]


def test_bad_values_become_problems_and_keep_defaults(path):
    write(
        path,
        '[env]\ngpu = "amd"\nextra = 1\n[remotes]\ntimeout_s = 900\n[bogus]\nx = 1\n'
        '[history]\nkeep = true\n[time]\ntimezone = "Mars/Olympus"\n',
    )
    cfg = load(path)
    assert cfg.env_gpu == "auto" and cfg.remotes_timeout_s == 2.0 and cfg.history_keep == 200
    joined = "\n".join(cfg.problems)
    for expected in ("env.gpu:", "env.extra: unknown key", "remotes.timeout_s:", "bogus:",
                     "history.keep:", "time.timezone:"):  # fmt: skip
        assert expected in joined


def test_invalid_toml_is_reported_not_raised(path):
    write(path, "[env\nname = ")
    cfg = load(path)
    assert cfg.exists and "not valid TOML" in cfg.problems[0]


def test_env_override_sets_the_path(monkeypatch, tmp_path):
    monkeypatch.setenv("CONSTRUKT_CONFIG", str(tmp_path / "x.toml"))
    assert config.config_path() == tmp_path / "x.toml"


@pytest.mark.parametrize("host", ["-oProxyCommand=evil", "a b", "host;rm", "", "$(x)", "a`b`"])
def test_ssh_hosts_that_could_inject_options_or_commands_are_rejected(path, host):
    write(path, f'[[remotes.host]]\nname = "x"\nhost = "{host}"\n')
    cfg = load(path)
    assert cfg.hosts == [] and "remotes.host.x.host" in cfg.problems[0]


# ---------------------------------------------------------------------- edit


def test_first_change_creates_the_file(path):
    report = apply_changes(
        {"env.name": "forge", "user.notes": "Prefers uv.\nUses PowerShell."}, path
    )
    assert report[0] == 'env.name: (unset) -> "forge"'
    assert report[-1] == f"created {path}"
    cfg = load(path)
    assert cfg.problems == []
    assert (cfg.env_name, cfg.user_notes) == ("forge", "Prefers uv.\nUses PowerShell.")


def test_comments_and_layout_survive_an_edit(path):
    write(path, SPEC_CONFIG)
    apply_changes({"env.name": "anvil", "history.show": 3}, path)
    text = path.read_text(encoding="utf-8")
    assert 'name = "anvil"                 # defaults to the hostname' in text
    assert "show = 3                       # rows printed by orient" in text
    assert text.count("#") == SPEC_CONFIG.count("#")
    assert load(path).problems == []


def test_null_removes_a_key(path):
    write(path, SPEC_CONFIG)
    apply_changes({"env.notes": None}, path)
    assert load(path).env_notes == ""
    assert "Primary workstation" not in path.read_text(encoding="utf-8")


@pytest.mark.parametrize(
    ("changes", "message"),
    [
        ({"env.colour": "red"}, "unknown key"),
        ({"env.gpu": "amd"}, "must be one of"),
        ({"history.keep": -1}, "whole number"),
        ({"user.notes": "x" * 2001}, "at most 2000"),
        ({"server.lock": True}, "by hand"),
        ({"remotes.host.bad name.host": "h"}, "letters, digits"),
        ({"remotes.host.mini.colour": "red"}, "unknown field"),
        ({"remotes.host.mini.host": "-oProxyCommand=x"}, "ssh alias"),
        ({"remotes.host.ghost": None}, "no remote named"),
    ],
)
def test_invalid_changes_are_refused_and_nothing_is_written(path, changes, message):
    write(path, SPEC_CONFIG)
    with pytest.raises(ConfigError, match=message):
        apply_changes({"env.name": "should-not-land", **changes}, path)
    assert path.read_text(encoding="utf-8") == SPEC_CONFIG


def test_an_empty_change_set_is_refused(path):
    with pytest.raises(ConfigError, match="non-empty"):
        apply_changes({}, path)
    assert not path.exists()


def test_lock_disables_every_change(path):
    write(path, SPEC_CONFIG.replace("lock = false", "lock = true"))
    with pytest.raises(ConfigError, match="locked"):
        apply_changes({"env.name": "x"}, path)


def test_remotes_can_be_added_changed_and_removed_by_name(path):
    write(path, SPEC_CONFIG)
    report = apply_changes(
        {
            "remotes.host.hub": {"host": "user@hub.tail.ts.net", "os": "windows"},
            "remotes.host.mini.notes": "Moved to the closet.",
            "remotes.host.rack1": None,
        },
        path,
    )
    assert report == [
        "remotes.host.hub: added",
        'remotes.host.mini.notes: "Mac mini, always on." -> "Moved to the closet."',
        "remotes.host.rack1: removed",
    ]
    cfg = load(path)
    assert cfg.problems == []
    assert [(h.name, h.host, h.os, h.notes) for h in cfg.hosts] == [
        ("mini", "mini", "posix", "Moved to the closet."),
        ("hub", "user@hub.tail.ts.net", "windows", ""),
    ]


def test_a_single_field_creates_a_remote_whose_host_defaults_to_its_name(path):
    apply_changes({"remotes.host.mini.notes": "Always on."}, path)
    host = load(path).hosts[0]
    assert (host.name, host.host, host.via, host.notes) == ("mini", "mini", "ssh", "Always on.")


def test_control_characters_are_stripped_from_notes(path):
    apply_changes({"env.notes": "ok\x1b[31m red\x00"}, path)
    assert load(path).env_notes == "ok[31m red"


def test_a_failed_write_leaves_no_temp_files(path):
    write(path, SPEC_CONFIG)
    with pytest.raises(ConfigError):
        apply_changes({"env.gpu": "amd"}, path)
    assert [p.name for p in path.parent.iterdir()] == ["config.toml"]


# ------------------------------------------------------------------ describe


def test_describe_reports_path_state_keys_and_file(path):
    text = describe(path)
    assert f"config file: {path}" in text and "no config file yet" in text
    assert "  user.notes" in text and "server.lock" not in text
    write(path, SPEC_CONFIG.replace("lock = false", "lock = true"))
    text = describe(path)
    assert "status: locked" in text and 'name = "forge"' in text
