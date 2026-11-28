"""The MCP server. Tools are the whole contract; everything else repeats them.

Every tool returns plain text only: no return annotation and `output_schema=None`,
because harnesses disagree on whether text or structured content reaches the model.
"""

from __future__ import annotations

import asyncio
import importlib
import re
import threading
from typing import Annotated, Any, Literal

from fastmcp import Context, FastMCP
from fastmcp.dependencies import CurrentContext
from fastmcp.exceptions import ToolError
from mcp.types import ToolAnnotations
from pydantic import Field

from . import __version__, config
from .history import Store
from .install import SKILL
from .remotes import SshProber, probe_report
from .snapshot import orient as core_orient
from .system import LocalSystem

# Kept self-contained and well under 512 characters, the tightest limit any
# harness is reported to apply to server instructions.
INSTRUCTIONS = (
    "construkt tells you where you are running. Call orient at the start of a session "
    "and before compute-heavy or time-sensitive work. If orient reports that the server "
    "is not configured, offer to set it up with config_get, probe_host and config_set."
)

ORIENT_DESCRIPTION = (
    "Get your bearings. Returns the machine you are running on (OS, CPU, RAM, GPU, disk), "
    "its current load, other machines you can reach, who you are working for, and the "
    "current local time with timezone. Call once at the start of a session, before heavy "
    "compute or anything date-sensitive, and again after a long gap."
)

CONFIG_GET_DESCRIPTION = (
    "Show the construkt config: the file path, whether it is locked, the keys config_set "
    "accepts, and the current file. Use before changing the machine name, user notes or "
    "remote hosts."
)

CONFIG_SET_DESCRIPTION = (
    "Change the construkt config. Takes dotted keys and values, validates all of them, and "
    "writes the file only if every change is valid. Later agents read the notes fields, so "
    "write only what the user asked for."
)

PROBE_HOST_DESCRIPTION = (
    "Test whether another machine is reachable over ssh before adding it as a remote. "
    "Reports its OS, CPU, memory and load, and the exact config_set change that adds it. "
    "Uses the user's existing ssh keys; it never prompts and never changes anything."
)

READ_ONLY = ToolAnnotations(readOnlyHint=True)
# Claude Code defers MCP tool definitions behind tool search unless told otherwise.
ALWAYS_LOAD = {"anthropic/alwaysLoad": True}


def client_name(ctx: Context) -> str | None:
    """Name of the calling client, in either protocol era, or None."""
    name: Any = None
    try:
        name = ctx.request_context.session.client_params.client_info.name
    except Exception:  # noqa: BLE001 - absent on some connections
        pass
    if not name:
        try:
            meta = ctx.request_context.meta or {}
            name = (meta.get("io.modelcontextprotocol/clientInfo") or {}).get("name")
        except Exception:  # noqa: BLE001
            name = None
    if not isinstance(name, str):
        return None
    name = re.sub(r"[^\w .:/@+-]", "", name).strip()[:48]
    return name or None


ORIENT_PROMPT = (
    "Call the construkt orient tool, then tell me briefly where this session is running: "
    "the machine and its current load, which other machines are reachable, and the current "
    "local time."
)


def _skill_providers() -> list[Any]:
    """Serve the setup skill over MCP for harnesses that load skills from servers.

    An optional layer: the same skill ships as files, and every step in it uses
    the tools. If it cannot be loaded the server still starts with its tools.
    """
    try:
        from fastmcp import Skill
        from fastmcp.skills.provider import SkillCatalogProvider

        return [SkillCatalogProvider([Skill.from_package("construkt", f"skills/{SKILL}")])]
    except Exception:  # noqa: BLE001
        return []


def build_server(*, system: Any = None, prober: Any = None, store: Any = None) -> FastMCP:
    system = system or LocalSystem()
    store = store if store is not None else Store()
    prober = prober if prober is not None else SshProber(store=store)
    mcp = FastMCP(
        "construkt", instructions=INSTRUCTIONS, version=__version__, providers=_skill_providers()
    )

    @mcp.prompt(
        name="orient",
        description="Show where this session is running: machine, load, reachable hosts, "
        "user and local time.",
    )
    def orient_prompt():
        return ORIENT_PROMPT

    # orient is registered first so it leads every tool list.
    @mcp.tool(
        name="orient",
        title="Orient",
        description=ORIENT_DESCRIPTION,
        annotations=READ_ONLY,
        meta=ALWAYS_LOAD,
        output_schema=None,
    )
    async def orient(
        sections: Annotated[
            list[str] | None,
            Field(
                description="Limit the output to these sections: time, env, remotes, user, "
                "history. Omit for all of them."
            ),
        ] = None,
        format: Annotated[
            Literal["text", "json"],
            Field(description='"text" (default) for short labeled lines, "json" for JSON text.'),
        ] = "text",
        ctx: Context = CurrentContext(),
    ):
        return await asyncio.to_thread(
            core_orient,
            sections,
            format,
            client=client_name(ctx),
            system=system,
            prober=prober,
            store=store,
        )

    @mcp.tool(
        name="config_get",
        title="Read construkt config",
        description=CONFIG_GET_DESCRIPTION,
        annotations=READ_ONLY,
        output_schema=None,
    )
    async def config_get():
        return await asyncio.to_thread(config.describe)

    @mcp.tool(
        name="config_set",
        title="Change construkt config",
        description=CONFIG_SET_DESCRIPTION,
        annotations=ToolAnnotations(
            readOnlyHint=False, destructiveHint=False, idempotentHint=True, openWorldHint=False
        ),
        output_schema=None,
    )
    async def config_set(
        changes: Annotated[
            dict[str, Any],
            Field(
                description="Object of dotted config keys to new values, for example "
                '{"env.name": "forge", "user.notes": "Prefers uv."}. A null value removes the '
                'key. Add a remote with {"remotes.host.mini": {"host": "mini", "os": "posix"}}.'
            ),
        ],
    ):
        try:
            report = await asyncio.to_thread(config.apply_changes, changes)
        except config.ConfigError as exc:
            raise ToolError(str(exc)) from exc
        return "\n".join(["config updated:", *(f"  {line}" for line in report)])

    @mcp.tool(
        name="probe_host",
        title="Probe a host",
        description=PROBE_HOST_DESCRIPTION,
        annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=True),
        output_schema=None,
    )
    async def probe_host(
        host: Annotated[
            str, Field(description="ssh alias, hostname, Tailscale name or user@host to test.")
        ],
        via: Annotated[
            Literal["ssh"], Field(description='How to reach it. Only "ssh" is supported.')
        ] = "ssh",
    ):
        return await asyncio.to_thread(probe_report, host, via, prober=prober)

    return mcp


# FastMCP imports these on the first request rather than at startup. Measured at
# about 0.8 s on Windows, which would otherwise land on the first tools/list.
LAZY_FRAMEWORK_MODULES = ("key_value.aio.adapters.pydantic", "key_value.aio.stores.memory")


def _warm(system: LocalSystem) -> None:
    system.warm()
    for module in LAZY_FRAMEWORK_MODULES:
        try:
            importlib.import_module(module)
        except Exception:  # noqa: BLE001 - an optimization only; FastMCP imports it itself
            pass


def serve() -> None:
    """Run over stdio. stdout carries protocol messages only; logs go to stderr."""
    system = LocalSystem()
    # Done in the background while the client is still connecting, so starting
    # the server never waits on it and the first calls do not either.
    threading.Thread(target=_warm, args=(system,), name="construkt-warm", daemon=True).start()
    build_server(system=system).run(transport="stdio", show_banner=False)
