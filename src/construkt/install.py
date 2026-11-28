"""`construkt install <harness>`: register the MCP server and copy the setup skill.

Each harness is handled the least invasive way available:

- Where the harness has its own `mcp add` command (Claude Code, Codex, OpenCode),
  that command is used, so the harness writes its own config in its own format.
- Otherwise one key is merged into the harness's JSON file. Everything else in
  the file is kept, a `.bak` copy is written first, and a file that is not plain
  JSON (comments, for example) is left alone and the snippet is printed instead.

`--dry-run` builds the same plan and prints it without touching anything.
"""

from __future__ import annotations

import json
import os
import shutil
import tempfile
from collections.abc import Callable
from dataclasses import dataclass, field
from importlib import resources
from pathlib import Path
from typing import Any

from .proc import Runner, run

NAME = "construkt"
SKILL = "construkt-setup"
HARNESSES = ("claude-code", "codex", "gemini", "antigravity", "cursor", "vscode", "opencode")
HOOK_MATCHER = "startup|resume|clear|compact"
HOOK_MARKER = "construkt orient"


class InstallError(Exception):
    """The install could not be done. The message says what to do by hand."""


@dataclass
class Step:
    describe: str
    apply: Callable[[], str | None] = field(repr=False, default=lambda: None)


# ---------------------------------------------------------------- the command


def server_command(
    source: str | None = None, verb: str = "serve", *, for_shell: bool = False
) -> list[str]:
    """How a harness should launch construkt.

    No source: the published package through uvx. A directory: that checkout's own
    environment. Anything else (a git URL, a pinned version): uvx --from.

    `for_shell` is for command lines a harness passes to a shell, such as hooks.
    Claude Code runs hooks through Git Bash on Windows, which strips backslashes
    from an unquoted path, so the path is written with forward slashes.
    """
    if not source:
        return ["uvx", NAME, verb]
    path = Path(source).expanduser()
    if path.is_dir():
        resolved = path.resolve()
        where = resolved.as_posix() if for_shell else str(resolved)
        return ["uv", "run", "--directory", where, NAME, verb]
    return ["uvx", "--from", source, NAME, verb]


def _quote(arg: str) -> str:
    """Quote for display and for hook command lines; paths with spaces get double quotes."""
    if '"' in arg:
        return f"'{arg}'"
    return f'"{arg}"' if (" " in arg or not arg) else arg


def command_line(argv: list[str]) -> str:
    return " ".join(_quote(arg) for arg in argv)


# ------------------------------------------------------------------ json files


def _atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, temp_name = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}-", suffix=".tmp")
    try:
        with os.fdopen(handle, "w", encoding="utf-8", newline="\n") as stream:
            stream.write(text)
        os.replace(temp_name, path)
    except BaseException:
        Path(temp_name).unlink(missing_ok=True)
        raise


def _load_json(path: Path, snippet: dict[str, Any]) -> dict[str, Any]:
    try:
        text = path.read_text(encoding="utf-8-sig")
    except FileNotFoundError:
        return {}
    if not text.strip():
        return {}
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise InstallError(
            f"{path} is not plain JSON ({exc.msg} at line {exc.lineno}), so it was left "
            f"untouched. Add this to it by hand:\n{json.dumps(snippet, indent=2)}"
        ) from exc
    if not isinstance(data, dict):
        raise InstallError(f"{path} does not hold a JSON object; left untouched.")
    return data


def _backup(path: Path) -> None:
    if path.exists():
        shutil.copy2(path, path.with_name(path.name + ".bak"))


def merge_json_entry(path: Path, keys: list[str], entry: dict[str, Any]) -> str:
    """Set data[keys[0]]...[keys[-1]] = entry, keeping everything else."""
    snippet: dict[str, Any] = entry
    for key in reversed(keys):
        snippet = {key: snippet}
    data = _load_json(path, snippet)
    node = data
    for key in keys[:-1]:
        child = node.setdefault(key, {})
        if not isinstance(child, dict):
            raise InstallError(f'{path}: "{key}" is not an object; left untouched.')
        node = child
    before = node.get(keys[-1])
    if before == entry:
        return f"{path}: already up to date"
    node[keys[-1]] = entry
    _backup(path)
    _atomic_write(path, json.dumps(data, indent=2, ensure_ascii=False) + "\n")
    return f"{path}: {'updated' if before is not None else 'added'} {'.'.join(keys)}"


def add_session_hook(path: Path, command: str) -> str:
    """Append a Claude Code SessionStart hook that prints the snapshot into context."""
    hook = {"type": "command", "command": command, "timeout": 20}
    group = {"matcher": HOOK_MATCHER, "hooks": [hook]}
    data = _load_json(path, {"hooks": {"SessionStart": [group]}})
    hooks = data.setdefault("hooks", {})
    if not isinstance(hooks, dict):
        raise InstallError(f'{path}: "hooks" is not an object; left untouched.')
    groups = hooks.setdefault("SessionStart", [])
    if not isinstance(groups, list):
        raise InstallError(f'{path}: "hooks.SessionStart" is not a list; left untouched.')
    for existing in groups:
        for item in existing.get("hooks", []) if isinstance(existing, dict) else []:
            if HOOK_MARKER in str(item.get("command", "")):
                if item.get("command") == command:
                    return f"{path}: SessionStart hook already present"
                item["command"] = command
                _backup(path)
                _atomic_write(path, json.dumps(data, indent=2, ensure_ascii=False) + "\n")
                return f"{path}: updated the SessionStart hook"
    groups.append(group)
    _backup(path)
    _atomic_write(path, json.dumps(data, indent=2, ensure_ascii=False) + "\n")
    return f"{path}: added a SessionStart hook"


# ----------------------------------------------------------------------- skill


def copy_skill(dest_root: Path) -> str:
    """Copy the packaged skill folder into a harness's skills directory."""
    source = resources.files("construkt").joinpath("skills", SKILL)
    target = dest_root / SKILL
    target.mkdir(parents=True, exist_ok=True)
    for item in source.iterdir():
        if item.is_file():
            (target / item.name).write_bytes(item.read_bytes().replace(b"\r\n", b"\n"))
    return f"{target}: skill copied"


# ------------------------------------------------------------------ harnesses


def _cli(runner: Runner, argv: list[str], what: str) -> str:
    binary = shutil.which(argv[0])
    if binary is None:
        raise InstallError(f"`{argv[0]}` is not on PATH. Run this yourself: {command_line(argv)}")
    result = runner([binary, *argv[1:]], timeout=60)
    if not result.ok:
        detail = (result.err or result.out).strip().splitlines()
        raise InstallError(f"{what} failed: {detail[-1] if detail else f'exit {result.code}'}")
    return f"{what}: done"


def _cli_has(runner: Runner, argv: list[str]) -> bool:
    binary = shutil.which(argv[0])
    return bool(binary) and runner([binary, *argv[1:]], timeout=30).ok


def plan(
    harness: str,
    *,
    scope: str = "user",
    source: str | None = None,
    hook: bool = False,
    skill: bool = True,
    home: Path | None = None,
    cwd: Path | None = None,
    runner: Runner = run,
) -> list[Step]:
    """The ordered steps an install would take. Nothing is done until a step is applied."""
    if harness not in HARNESSES:
        raise InstallError(f"unknown harness {harness!r}. Choose from: {', '.join(HARNESSES)}")
    if scope not in ("user", "project"):
        raise InstallError('scope must be "user" or "project"')
    home, cwd = home or Path.home(), cwd or Path.cwd()
    user = scope == "user"
    argv = server_command(source)
    stdio = {"type": "stdio", "command": argv[0], "args": argv[1:]}
    bare = {"command": argv[0], "args": argv[1:]}
    agents_skills = (home if user else cwd) / ".agents" / "skills"
    skill_root = agents_skills
    steps: list[Step] = []

    def json_step(path: Path, keys: list[str], entry: dict[str, Any]) -> None:
        steps.append(
            Step(
                f"set {'.'.join(keys)} in {path} to {json.dumps(entry)}",
                lambda: merge_json_entry(path, keys, entry),
            )
        )

    if harness == "claude-code":
        skill_root = (home if user else cwd) / ".claude" / "skills"
        if user:
            claude_add = ["claude", "mcp", "add-json", "--scope", "user", NAME, json.dumps(stdio)]
            remove = ["claude", "mcp", "remove", "--scope", "user", NAME]

            def register() -> str:
                if _cli_has(runner, ["claude", "mcp", "get", NAME]):
                    _cli(runner, remove, "remove the old entry")
                return _cli(runner, claude_add, "claude mcp add-json")

            steps.append(Step(f"run: {command_line(claude_add)}", register))
        else:
            json_step(cwd / ".mcp.json", ["mcpServers", NAME], stdio)
        if hook:
            settings = (home if user else cwd) / ".claude" / "settings.json"
            orient = server_command(source, "orient", for_shell=True)
            line = command_line([*orient, "--client", "claude-code-hook"])
            steps.append(
                Step(
                    f"add a SessionStart hook to {settings} that runs: {line}",
                    lambda: add_session_hook(settings, line),
                )
            )
    elif hook:
        raise InstallError("--hook is only supported for claude-code")

    if harness == "codex":
        if not user:
            raise InstallError("codex has no project-level MCP config; use --scope user")
        codex_add = ["codex", "mcp", "add", NAME, "--", *argv]

        def register_codex() -> str:
            # Codex rewrites its whole config file when it adds a server (key order
            # and number formats in other entries change), so keep a copy first.
            _backup(home / ".codex" / "config.toml")
            if _cli_has(runner, ["codex", "mcp", "get", NAME]):
                _cli(runner, ["codex", "mcp", "remove", NAME], "remove the old entry")
            return _cli(runner, codex_add, "codex mcp add")

        steps.append(Step(f"run: {command_line(codex_add)}", register_codex))
    elif harness == "opencode":
        oc_add = ["opencode", "mcp", "add", *(["--global"] if user else []), NAME, "--", *argv]
        steps.append(
            Step(f"run: {command_line(oc_add)}", lambda: _cli(runner, oc_add, "opencode mcp add"))
        )
    elif harness == "gemini":
        base = home if user else cwd
        json_step(base / ".gemini" / "settings.json", ["mcpServers", NAME], bare)
    elif harness == "antigravity":
        if not user:
            raise InstallError("antigravity is configured per user; use --scope user")
        json_step(home / ".gemini" / "config" / "mcp_config.json", ["mcpServers", NAME], bare)
        skill_root = home / ".gemini" / "config" / "skills"
    elif harness == "cursor":
        base = home if user else cwd
        json_step(base / ".cursor" / "mcp.json", ["mcpServers", NAME], stdio)
    elif harness == "vscode":
        if user:
            entry = {**stdio, "tools": ["*"]}
            json_step(home / ".copilot" / "mcp-config.json", ["mcpServers", NAME], entry)
        else:
            json_step(cwd / ".vscode" / "mcp.json", ["servers", NAME], stdio)

    if skill:
        steps.append(
            Step(f"copy the {SKILL} skill to {skill_root / SKILL}", lambda: copy_skill(skill_root))
        )
    return steps


def install(harness: str, *, dry_run: bool = False, **options: Any) -> list[str]:
    """Run (or with dry_run, only describe) the install. Returns report lines."""
    steps = plan(harness, **options)
    if dry_run:
        return [f"would {step.describe}" for step in steps]
    report = []
    for step in steps:
        outcome = step.apply()
        report.append(outcome or step.describe)
    return report
