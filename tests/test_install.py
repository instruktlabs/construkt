import json

import pytest

from construkt import install as inst
from construkt.install import InstallError, add_session_hook, install, merge_json_entry
from construkt.proc import RunResult


class FakeCli:
    """Records harness CLI calls. `known` lists servers that `mcp get` should find."""

    def __init__(self, known=()):
        self.known = set(known)
        self.calls = []

    def __call__(self, argv, *, input=None, timeout=5.0):
        args = [str(a) for a in argv[1:]]
        self.calls.append(args)
        if args[:2] == ["mcp", "get"]:
            return RunResult(code=0 if args[2] in self.known else 1)
        return RunResult(code=0)


@pytest.fixture
def dirs(tmp_path, monkeypatch):
    home, cwd = tmp_path / "home", tmp_path / "project"
    home.mkdir()
    cwd.mkdir()
    monkeypatch.setattr(inst.shutil, "which", lambda name: f"/bin/{name}")
    return {"home": home, "cwd": cwd}


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


# --------------------------------------------------------------- the command


def test_default_command_is_the_published_package_through_uvx():
    assert inst.server_command() == ["uvx", "construkt", "serve"]


def test_a_directory_source_runs_that_checkout(tmp_path):
    assert inst.server_command(str(tmp_path)) == [
        "uv", "run", "--directory", str(tmp_path.resolve()), "construkt", "serve",
    ]  # fmt: skip


def test_any_other_source_goes_through_uvx_from():
    url = "git+https://github.com/instruktlabs/construkt"
    assert inst.server_command(url) == ["uvx", "--from", url, "construkt", "serve"]


# ---------------------------------------------------------------- json files


def test_json_merge_keeps_everything_else_and_writes_a_backup(tmp_path):
    path = tmp_path / "mcp.json"
    original = {"mcpServers": {"other": {"command": "x", "args": []}}, "theme": "dark"}
    path.write_text(json.dumps(original), encoding="utf-8")
    entry = {"command": "uvx", "args": ["construkt", "serve"]}

    assert "added mcpServers.construkt" in merge_json_entry(
        path, ["mcpServers", "construkt"], entry
    )
    assert read(path) == {
        "mcpServers": {"other": {"command": "x", "args": []}, "construkt": entry},
        "theme": "dark",
    }
    assert read(tmp_path / "mcp.json.bak") == original
    assert "already up to date" in merge_json_entry(path, ["mcpServers", "construkt"], entry)


def test_a_file_with_comments_is_left_alone_and_the_snippet_is_given(tmp_path):
    path = tmp_path / "settings.json"
    text = '{\n  // my comment\n  "mcpServers": {}\n}\n'
    path.write_text(text, encoding="utf-8")
    with pytest.raises(InstallError, match="by hand") as caught:
        merge_json_entry(path, ["mcpServers", "construkt"], {"command": "uvx"})
    assert '"construkt"' in str(caught.value)
    assert path.read_text(encoding="utf-8") == text
    assert not (tmp_path / "settings.json.bak").exists()


def test_session_hook_is_appended_without_disturbing_existing_hooks(tmp_path):
    path = tmp_path / "settings.json"
    mine = {"matcher": "", "hooks": [{"type": "command", "command": "notify.ps1"}]}
    path.write_text(json.dumps({"hooks": {"SessionStart": [mine], "Stop": [mine]}}), "utf-8")

    assert "added" in add_session_hook(path, "uvx construkt orient --client claude-code-hook")
    data = read(path)
    assert data["hooks"]["Stop"] == [mine]
    assert data["hooks"]["SessionStart"][0] == mine
    assert data["hooks"]["SessionStart"][1] == {
        "matcher": "startup|resume|clear|compact",
        "hooks": [
            {
                "type": "command",
                "command": "uvx construkt orient --client claude-code-hook",
                "timeout": 20,
            }
        ],
    }
    # Running it again changes nothing; a new command replaces the old one in place.
    assert "already present" in add_session_hook(
        path, "uvx construkt orient --client claude-code-hook"
    )
    assert "updated" in add_session_hook(path, "uv run construkt orient")
    assert len(read(path)["hooks"]["SessionStart"]) == 2


# ----------------------------------------------------------------- harnesses


def test_dry_run_describes_every_harness_and_touches_nothing(dirs):
    cli = FakeCli()
    for harness in inst.HARNESSES:
        lines = install(harness, dry_run=True, runner=cli, **dirs)
        assert lines and all(line.startswith("would ") for line in lines)
        assert any("construkt-setup" in line for line in lines)
    assert cli.calls == []
    assert list(dirs["home"].iterdir()) == [] and list(dirs["cwd"].iterdir()) == []


def test_claude_code_uses_its_own_cli_and_replaces_an_old_entry(dirs):
    cli = FakeCli(known={"construkt"})
    install("claude-code", runner=cli, **dirs)
    assert cli.calls[0] == ["mcp", "get", "construkt"]
    assert cli.calls[1] == ["mcp", "remove", "--scope", "user", "construkt"]
    assert cli.calls[2][:5] == ["mcp", "add-json", "--scope", "user", "construkt"]
    assert json.loads(cli.calls[2][5]) == {
        "type": "stdio",
        "command": "uvx",
        "args": ["construkt", "serve"],
    }
    skill = dirs["home"] / ".claude" / "skills" / "construkt-setup" / "SKILL.md"
    assert skill.read_text(encoding="utf-8").startswith("---\nname: construkt-setup\n")


def test_claude_code_project_scope_writes_mcp_json_and_hook(dirs):
    install("claude-code", scope="project", hook=True, runner=FakeCli(), **dirs)
    cwd = dirs["cwd"]
    assert read(cwd / ".mcp.json")["mcpServers"]["construkt"]["command"] == "uvx"
    hook = read(cwd / ".claude" / "settings.json")["hooks"]["SessionStart"][0]["hooks"][0]
    assert hook["command"] == "uvx construkt orient --client claude-code-hook"
    assert (cwd / ".claude" / "skills" / "construkt-setup" / "SKILL.md").exists()


def test_codex_and_opencode_use_their_own_add_commands(dirs):
    cli = FakeCli()
    install("codex", runner=cli, **dirs)
    install("opencode", runner=cli, **dirs)
    install("opencode", scope="project", runner=cli, skill=False, **dirs)
    assert cli.calls == [
        ["mcp", "get", "construkt"],
        ["mcp", "add", "construkt", "--", "uvx", "construkt", "serve"],
        ["mcp", "add", "--global", "construkt", "--", "uvx", "construkt", "serve"],
        ["mcp", "add", "construkt", "--", "uvx", "construkt", "serve"],
    ]
    assert (dirs["home"] / ".agents" / "skills" / "construkt-setup" / "SKILL.md").exists()


@pytest.mark.parametrize(
    ("harness", "scope", "file", "keys", "extra"),
    [
        ("cursor", "user", ".cursor/mcp.json", ["mcpServers"], {"type": "stdio"}),
        ("cursor", "project", ".cursor/mcp.json", ["mcpServers"], {"type": "stdio"}),
        ("gemini", "user", ".gemini/settings.json", ["mcpServers"], {}),
        ("antigravity", "user", ".gemini/config/mcp_config.json", ["mcpServers"], {}),
        ("vscode", "user", ".copilot/mcp-config.json", ["mcpServers"],
         {"type": "stdio", "tools": ["*"]}),
        ("vscode", "project", ".vscode/mcp.json", ["servers"], {"type": "stdio"}),
    ],
)  # fmt: skip
def test_json_harnesses_get_the_documented_entry_shape(dirs, harness, scope, file, keys, extra):
    install(harness, scope=scope, runner=FakeCli(), **dirs)
    base = dirs["home"] if scope == "user" else dirs["cwd"]
    entry = read(base / file)[keys[0]]["construkt"]
    assert entry == {"command": "uvx", "args": ["construkt", "serve"], **extra}


def test_antigravity_skill_goes_to_its_own_folder(dirs):
    install("antigravity", runner=FakeCli(), **dirs)
    assert (dirs["home"] / ".gemini/config/skills/construkt-setup/SKILL.md").exists()


def test_a_missing_harness_cli_gives_the_command_to_run_by_hand(dirs, monkeypatch):
    monkeypatch.setattr(inst.shutil, "which", lambda name: None)
    with pytest.raises(InstallError, match="Run this yourself: codex mcp add construkt"):
        install("codex", runner=FakeCli(), **dirs)


def test_unsupported_combinations_are_refused_before_anything_changes(dirs):
    for kwargs in (
        {"harness": "codex", "scope": "project"},
        {"harness": "cursor", "hook": True},
        {"harness": "nope"},
    ):
        with pytest.raises(InstallError):
            install(runner=FakeCli(), **kwargs, **dirs)
    assert list(dirs["home"].iterdir()) == []


def test_from_a_checkout_is_used_for_both_server_and_hook(dirs, tmp_path):
    install("claude-code", scope="project", hook=True, source=str(tmp_path), **dirs)
    cwd = dirs["cwd"]
    entry = read(cwd / ".mcp.json")["mcpServers"]["construkt"]
    assert entry["command"] == "uv" and entry["args"][-2:] == ["construkt", "serve"]
    hook = read(cwd / ".claude" / "settings.json")["hooks"]["SessionStart"][0]["hooks"][0]
    assert hook["command"].startswith("uv run --directory ")
    assert hook["command"].endswith("construkt orient --client claude-code-hook")
    # Claude Code runs hooks through Git Bash on Windows, which strips backslashes.
    assert "\\" not in hook["command"]
    assert tmp_path.resolve().as_posix() in hook["command"]
