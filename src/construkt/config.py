"""The one TOML config file: where it lives, how it is read, checked and edited.

Reading never fails a snapshot: a broken file or a bad key becomes a line in
`Config.problems` and the default applies. Writing is strict: a change set that
does not validate is rejected whole and the file is left untouched.
"""

from __future__ import annotations

import os
import re
import tempfile
import tomllib
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import platformdirs

from .model import SECTIONS

APP = "construkt"
NOTES_MAX = 2000
NAME_MAX = 64
GPU_MODES = ("auto", "nvidia", "none")
VIA_MODES = ("ssh",)
OS_KINDS = ("posix", "windows")
HOST_FIELDS = ("host", "via", "os", "notes")

REMOTE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$")
# An ssh destination: user@host, hostname, IP or alias. It must not be able to
# start with "-", which ssh would read as an option.
SSH_HOST_RE = re.compile(r"^[A-Za-z0-9_\[][A-Za-z0-9_.@:\[\]%-]{0,252}$")
CONTROL_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")

HEADER = "# construkt configuration. Edit by hand or through the config_set tool.\n"


class ConfigError(Exception):
    """A requested change was refused. The message is safe to show an agent."""


@dataclass
class RemoteHost:
    name: str
    host: str
    via: str = "ssh"
    os: str = "posix"
    notes: str = ""


@dataclass
class Config:
    path: Path
    exists: bool = False
    env_name: str = ""
    env_notes: str = ""
    env_disks: list[str] | None = None
    env_gpu: str = "auto"
    user_name: str = ""
    user_notes: str = ""
    timezone: str = "auto"
    sections: list[str] = field(default_factory=lambda: list(SECTIONS))
    remotes_timeout_s: float = 2.0
    remotes_cache_s: float = 60.0
    hosts: list[RemoteHost] = field(default_factory=list)
    history_keep: int = 200
    history_show: int = 2
    lock: bool = False
    problems: list[str] = field(default_factory=list)


# --------------------------------------------------------------------- paths


def config_path() -> Path:
    override = os.environ.get("CONSTRUKT_CONFIG")
    if override:
        return Path(override).expanduser()
    return platformdirs.user_config_path(APP, appauthor=False) / "config.toml"


def state_path() -> Path:
    override = os.environ.get("CONSTRUKT_STATE")
    if override:
        return Path(override).expanduser()
    return platformdirs.user_state_path(APP, appauthor=False) / "history.db"


# -------------------------------------------------------------------- schema


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _short_text(value: Any) -> str | None:
    if not isinstance(value, str):
        return "must be a string"
    if len(value) > NAME_MAX or "\n" in value or CONTROL_RE.search(value):
        return f"must be one line of at most {NAME_MAX} characters"
    return None


def _notes(value: Any) -> str | None:
    if not isinstance(value, str):
        return "must be a string"
    if len(value) > NOTES_MAX:
        return f"must be at most {NOTES_MAX} characters (got {len(value)})"
    if CONTROL_RE.search(value):
        return "must not contain control characters"
    return None


def _choice(options: tuple[str, ...]) -> Callable[[Any], str | None]:
    def check(value: Any) -> str | None:
        return None if value in options else f"must be one of: {', '.join(options)}"

    return check


def _timezone(value: Any) -> str | None:
    if value == "auto":
        return None
    if not isinstance(value, str):
        return 'must be "auto" or an IANA zone name'
    try:
        ZoneInfo(value)
    except Exception:  # noqa: BLE001 - zoneinfo raises several types for bad keys
        return f'"{value}" is not a known IANA zone (example: "America/New_York")'
    return None


def _sections(value: Any) -> str | None:
    if not isinstance(value, list) or not value or any(s not in SECTIONS for s in value):
        return f"must be a non-empty list drawn from: {', '.join(SECTIONS)}"
    return None


def _disks(value: Any) -> str | None:
    if not isinstance(value, list) or any(not isinstance(d, str) or not d for d in value):
        return "must be a list of mount points"
    return None


def _number_range(low: float, high: float) -> Callable[[Any], str | None]:
    def check(value: Any) -> str | None:
        if not _is_number(value) or not low <= value <= high:
            return f"must be a number from {low:g} to {high:g}"
        return None

    return check


def _int_range(low: int, high: int) -> Callable[[Any], str | None]:
    def check(value: Any) -> str | None:
        if not _is_int(value) or not low <= value <= high:
            return f"must be a whole number from {low} to {high}"
        return None

    return check


def _bool(value: Any) -> str | None:
    return None if isinstance(value, bool) else "must be true or false"


# dotted key -> (Config attribute, validator)
SCALARS: dict[str, tuple[str, Callable[[Any], str | None]]] = {
    "env.name": ("env_name", _short_text),
    "env.notes": ("env_notes", _notes),
    "env.disks": ("env_disks", _disks),
    "env.gpu": ("env_gpu", _choice(GPU_MODES)),
    "user.name": ("user_name", _short_text),
    "user.notes": ("user_notes", _notes),
    "time.timezone": ("timezone", _timezone),
    "output.sections": ("sections", _sections),
    "remotes.timeout_s": ("remotes_timeout_s", _number_range(0.5, 30)),
    "remotes.cache_s": ("remotes_cache_s", _number_range(0, 3600)),
    "history.keep": ("history_keep", _int_range(0, 10000)),
    "history.show": ("history_show", _int_range(0, 20)),
    "server.lock": ("lock", _bool),
}
TABLES = sorted({key.split(".")[0] for key in SCALARS})


def _check_host(entry: Any, index: int, seen: set[str]) -> tuple[RemoteHost | None, list[str]]:
    where = f"remotes.host[{index}]"
    if not isinstance(entry, dict):
        return None, [f"{where}: must be a table"]
    problems = [f"{where}.{key}: unknown key" for key in entry if key not in ("name", *HOST_FIELDS)]
    name = entry.get("name")
    if not isinstance(name, str) or not REMOTE_NAME_RE.match(name):
        return None, [*problems, f"{where}.name: must be letters, digits, '-' or '_'"]
    where = f"remotes.host.{name}"
    if name in seen:
        return None, [*problems, f"{where}: duplicate name"]
    host = entry.get("host", name)
    if not isinstance(host, str) or not SSH_HOST_RE.match(host):
        problems.append(f"{where}.host: must be an ssh alias, hostname or user@host")
    via = entry.get("via", "ssh")
    if via not in VIA_MODES:
        problems.append(f"{where}.via: must be one of: {', '.join(VIA_MODES)}")
    kind = entry.get("os", "posix")
    if kind not in OS_KINDS:
        problems.append(f"{where}.os: must be one of: {', '.join(OS_KINDS)}")
    notes = entry.get("notes", "")
    if error := _notes(notes):
        problems.append(f"{where}.notes: {error}")
    if problems:
        return None, problems
    seen.add(name)
    return RemoteHost(name=name, host=host, via=via, os=kind, notes=notes.strip()), []


def validate(data: dict[str, Any], cfg: Config) -> list[str]:
    """Fill `cfg` from parsed TOML. Returns problems; bad keys keep their default."""
    problems: list[str] = []
    for table, body in data.items():
        if table not in TABLES:
            problems.append(f"{table}: unknown table")
            continue
        if not isinstance(body, dict):
            problems.append(f"{table}: must be a table")
            continue
        for key, value in body.items():
            dotted = f"{table}.{key}"
            if dotted == "remotes.host":
                if not isinstance(value, list):
                    problems.append("remotes.host: must be an array of tables ([[remotes.host]])")
                    continue
                seen: set[str] = set()
                for index, entry in enumerate(value):
                    host, host_problems = _check_host(entry, index, seen)
                    problems.extend(host_problems)
                    if host:
                        cfg.hosts.append(host)
                continue
            if dotted not in SCALARS:
                problems.append(f"{dotted}: unknown key")
                continue
            attr, check = SCALARS[dotted]
            if error := check(value):
                problems.append(f"{dotted}: {error}")
                continue
            if isinstance(value, str):
                value = value.strip()
            setattr(cfg, attr, float(value) if attr.endswith("_s") else value)
    return problems


# ---------------------------------------------------------------------- load


def load(path: Path | None = None) -> Config:
    cfg = Config(path=path or config_path())
    try:
        raw = cfg.path.read_bytes()
    except FileNotFoundError:
        return cfg
    except OSError as exc:
        cfg.problems.append(f"cannot read {cfg.path}: {exc.strerror or exc}")
        return cfg
    cfg.exists = True
    try:
        data = tomllib.loads(raw.decode("utf-8"))
    except (tomllib.TOMLDecodeError, UnicodeDecodeError) as exc:
        cfg.problems.append(f"config is not valid TOML ({exc}); using defaults")
        return cfg
    cfg.problems.extend(validate(data, cfg))
    return cfg


# ---------------------------------------------------------------------- edit


def _clean(value: Any) -> Any:
    if isinstance(value, str):
        return CONTROL_RE.sub("", value.replace("\r\n", "\n")).strip()
    return value


def _toml_value(value: Any) -> Any:
    import tomlkit

    if isinstance(value, str) and "\n" in value:
        return tomlkit.string(value + "\n", multiline=True)
    return value


def _show(value: Any) -> str:
    if value is None:
        return "(unset)"
    text = repr(value) if not isinstance(value, str) else f'"{value}"'
    text = text.replace("\n", "\\n")
    return text if len(text) <= 70 else text[:67] + '..."'


def _find_host(hosts: Any, name: str) -> int | None:
    for index, entry in enumerate(hosts or []):
        if entry.get("name") == name:
            return index
    return None


def settable_keys() -> list[str]:
    keys = [key for key in SCALARS if not key.startswith("server.")]
    keys.extend(f"remotes.host.<name>.{name}" for name in HOST_FIELDS)
    return keys


def apply_changes(changes: dict[str, Any], path: Path | None = None) -> list[str]:
    """Validate and write `changes` (dotted key -> value, None removes).

    Returns one human-readable line per change. Raises ConfigError, writing
    nothing, if the file is locked, a key is unknown or the result is invalid.
    """
    import tomlkit

    target = path or config_path()
    if not isinstance(changes, dict) or not changes:
        raise ConfigError("changes must be a non-empty object of dotted keys to values")

    try:
        text = target.read_text(encoding="utf-8")
        existed = True
    except FileNotFoundError:
        text, existed = HEADER, False
    try:
        doc = tomlkit.parse(text)
    except Exception as exc:  # noqa: BLE001 - tomlkit raises many parse error types
        raise ConfigError(f"{target} is not valid TOML and must be fixed by hand: {exc}") from exc

    if doc.get("server", {}).get("lock") is True:
        raise ConfigError(
            f"config is locked (server.lock = true in {target}); only the owner can edit it"
        )

    report: list[str] = []
    for key, raw in changes.items():
        value = _clean(raw)
        if key.startswith("server."):
            raise ConfigError(f"{key}: can only be changed by editing {target} by hand")
        if key in SCALARS:
            table_name, leaf = key.split(".")
            table = doc.get(table_name)
            before = table.get(leaf) if table is not None else None
            if value is None:
                if table is not None and leaf in table:
                    del table[leaf]
            else:
                if table is None:
                    table = doc[table_name] = tomlkit.table()
                table[leaf] = _toml_value(value)
            report.append(f"{key}: {_show(_plain(before))} -> {_show(value)}")
            continue
        if key.startswith("remotes.host."):
            report.append(_change_host(doc, key, value))
            continue
        raise ConfigError(f"{key}: unknown key. Settable keys: {', '.join(settable_keys())}")

    check = Config(path=target)
    problems = validate(doc.unwrap(), check)
    if problems:
        raise ConfigError("nothing written; the result would be invalid: " + "; ".join(problems))

    _atomic_write(target, tomlkit.dumps(doc))
    if not existed:
        report.append(f"created {target}")
    return report


def _plain(value: Any) -> Any:
    return value.unwrap() if hasattr(value, "unwrap") else value


def _change_host(doc: Any, key: str, value: Any) -> str:
    import tomlkit

    parts = key.split(".")
    if len(parts) not in (3, 4) or not REMOTE_NAME_RE.match(parts[2]):
        raise ConfigError(
            f"{key}: use remotes.host.<name> or remotes.host.<name>.<field>, where <name> is "
            "letters, digits, '-' or '_'"
        )
    name = parts[2]
    leaf = parts[3] if len(parts) == 4 else None
    if leaf is not None and leaf not in HOST_FIELDS:
        raise ConfigError(f"{key}: unknown field. Fields: {', '.join(HOST_FIELDS)}")

    remotes = doc.get("remotes")
    hosts = remotes.get("host") if remotes is not None else None
    index = _find_host(hosts, name)

    if leaf is None and value is None:
        if index is None:
            raise ConfigError(f"{key}: no remote named {name}")
        del hosts[index]
        return f"remotes.host.{name}: removed"

    if remotes is None:
        remotes = doc["remotes"] = tomlkit.table()
    if hosts is None:
        hosts = tomlkit.aot()
        remotes["host"] = hosts
    created = index is None
    if created:
        entry = tomlkit.table()
        entry["name"] = name
        entry["via"] = "ssh"
        entry["host"] = name
        hosts.append(entry)
    else:
        entry = hosts[index]

    if leaf is None:
        if not isinstance(value, dict):
            raise ConfigError(f"{key}: value must be an object of fields, or null to remove")
        for field_name, field_value in value.items():
            if field_name == "name":
                continue
            if field_name not in HOST_FIELDS:
                raise ConfigError(f"{key}.{field_name}: unknown field")
            entry[field_name] = _toml_value(_clean(field_value))
        return f"remotes.host.{name}: {'added' if created else 'updated'}"

    before = None if created else _plain(entry.get(leaf))
    if value is None:
        if leaf in entry:
            del entry[leaf]
    else:
        entry[leaf] = _toml_value(value)
    prefix = "added, " if created else ""
    return f"remotes.host.{name}.{leaf}: {prefix}{_show(before)} -> {_show(value)}"


def _atomic_write(target: Path, text: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    handle, temp_name = tempfile.mkstemp(dir=target.parent, prefix=".config-", suffix=".tmp")
    try:
        with os.fdopen(handle, "w", encoding="utf-8", newline="\n") as stream:
            stream.write(text)
        os.replace(temp_name, target)
    except BaseException:
        Path(temp_name).unlink(missing_ok=True)
        raise


def describe(path: Path | None = None) -> str:
    """Text for the config_get tool: where the file is and what is in it."""
    cfg = load(path)
    lines = [f"config file: {cfg.path}"]
    if not cfg.exists:
        lines.append("status: no config file yet; defaults are in use")
    else:
        lines.append("status: locked (config_set is disabled)" if cfg.lock else "status: editable")
    lines.extend(f"problem: {problem}" for problem in cfg.problems)
    lines.append("")
    lines.append("settable keys (config_set takes an object of these to values; null removes):")
    lines.extend(f"  {key}" for key in settable_keys())
    lines.append("  remotes.host.<name> = null removes that remote")
    if cfg.exists:
        try:
            body = cfg.path.read_text(encoding="utf-8").rstrip()
        except OSError as exc:
            body = f"(unreadable: {exc})"
        lines.extend(["", "current file:", body])
    return "\n".join(lines)
