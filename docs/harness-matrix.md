# Harness matrix

What each harness actually showed its model, measured on 2026-11-28 on Windows 11
with construkt 0.1.0 and FastMCP 4.2.6. "Not observed" means nobody has looked yet,
not that it fails.

## Summary

| Harness | Version | Registered by | Model run observed | Tools at session start | Server instructions | Result reaches model as | Logged client name |
|---|---|---|---|---|---|---|---|
| Claude Code | 2.1.332 | `claude mcp add-json` | Yes (`claude -p`) | `orient` fully loaded; other three deferred, names only | Injected, under a `## construkt` heading | One plain text block | `claude-code` |
| OpenCode | 2.4.2 | `opencode mcp add` | Yes (`opencode run`) | None in context; found through its `search` / `execute` code tool | Not present in the run observed | Plain text | `opencode` |
| Codex CLI | 0.172.0 | `codex mcp add` | No: account usage limit until 2026-11-29 | Not observed | Not observed | Not observed | Not observed |
| Cursor | 3.32.4 | Not applied | No: no headless agent on this machine | Not observed | Not observed | Not observed | Not observed |
| Gemini CLI | not installed | Not applied | No | Not observed | Not observed | Not observed | Not observed |
| Antigravity | not checked | Not applied | No | Not observed | Not observed | Not observed | Not observed |
| VS Code Copilot | not installed | Not applied | No | Not observed | Not observed | Not observed | Not observed |

The installer's output for every harness is covered by unit tests. Only the
Claude Code, Codex and OpenCode paths have been run against the real harness.

## Claude Code 2.1.332

- **Always-load works.** With `_meta: {"anthropic/alwaysLoad": true}` on `orient`,
  the model saw its full description and parameter schema before any tool search.
  `config_get`, `config_set` and `probe_host` appeared as deferred names only.
- **Instructions are injected** verbatim under a `## construkt` heading.
- **Result:** a single `{"type": "text"}` content block. No structured content.
- **Prompt:** the `orient` MCP prompt is listed as `mcp__construkt__orient`.
- **Skill:** the file copy in `~/.claude/skills` is listed. The MCP-served copy
  cannot be checked in `claude -p`, which does not load MCP skills, so whether an
  interactive session lists the skill twice is not yet known.
- **SessionStart hook:** plain stdout from `construkt orient` was in context before
  the first turn (547 characters).
  - Claude Code runs hook commands through Git Bash on Windows. A backslash path
    in the command lost its separators and the hook failed with `os error 2`.
    The installer now writes hook paths with forward slashes.

## OpenCode 2.4.2

- **Tools are not in context.** The model called a `search` function, then
  `tools.construkt.orient({})` through OpenCode's `execute` tool. The tool
  description was never in its starting context.
- **Instructions:** another server's instructions were present in an
  `<mcp_instructions>` block; construkt's were not. Cause not established.
- **Skill description carried the trigger.** `construkt-setup` from
  `~/.agents/skills` was listed in `<available_skills>` and was the only text
  telling the model to call `orient`. This is why the skill description leads
  with "Call the orient tool before...".
- **Config shape:** `opencode mcp add` writes `mcp.servers.<name>` with
  `"type": "local"` and `command` as an array.
- `opencode mcp list` printed "No MCP servers configured" for a project-level
  entry that was working.

## Codex CLI 0.172.0

- `codex mcp add construkt -- ...` registered the server (`codex mcp get` shows it
  enabled, stdio).
- **Side effect:** Codex rewrote its whole `config.toml`. In another server's
  entry it dropped an empty `args = []`, changed `120` to `120.0` and re-sorted
  the `env` keys. No values changed. The installer now copies the file to
  `config.toml.bak` first.
- No model run: the account was at its usage limit.

## Protocol eras

Checked with raw JSON-RPC over stdio against `construkt serve`:

| | Handshake era | 2026-07-28 |
|---|---|---|
| Opening call | `initialize` (asked for 2025-06-18, got it) | `server/discover` |
| `instructions` returned | Yes | Yes |
| `orient` keys in `tools/list` | `name`, `title`, `description`, `inputSchema`, `annotations`, `_meta` | same |
| `outputSchema` | absent | absent |
| `tools/call` result keys | `content`, `isError` | `content`, `isError`, `resultType`, `_meta` |
| `structuredContent` | absent | absent |
| Skills | plain resource `skill://construkt-setup/SKILL.md` | resource, plus `skills/list` |
| Exits when stdin closes | Yes | Yes |

## Startup time

Windows 11, Ryzen 7 3700X, machine at 40 to 75% CPU from other work, bytecode cached.

| Step | Time |
|---|---|
| `import mcp` (the MCP SDK) | about 1.4 s |
| First response to `initialize` or `server/discover` | 2.2 to 2.7 s |
| `tools/list` answered | 3.0 to 3.4 s |
| `orient` call itself | 0.26 s |
| `construkt orient` from the CLI, no remotes | 0.7 s |

Startup is almost entirely importing FastMCP and the MCP SDK; construkt's own
modules are about 0.3 s. This misses the 1 second target set in the plan and sits
at Claude Code's 3-second "slow server" mark. Claude Code still connected and
loaded `orient` up front.

Two things make it worse:

- `PYTHONDONTWRITEBYTECODE=1` in the launching environment. With no `.pyc` files
  every start recompiles every library: about 3.5 s to first response here.
- `uvx` resolving on each start. An installed copy (`uv tool install construkt`)
  avoids that.

## Output size

| Output | Characters | Rough tokens |
|---|---|---|
| Spec sample (two remotes, user, history) | 711 | about 200 |
| This machine, unconfigured | 446 | about 130 |
| Server instructions | 245 | |
| `orient` description | 313 | |

Token figures are characters divided by 3.5, not a tokenizer count.

## Remote probes

- `probe.sh` ran under real `sh` on Linux and macOS in CI, and under Git Bash here.
- `probe.ps1` ran under Windows PowerShell here (about 2 s, mostly PowerShell and
  CIM startup).
- No live remote has answered over ssh yet. On the test day every configured host
  timed out (Tailscale was logged out on this machine), which did confirm the
  unreachable path, the 2 second timeout and the shared cache.
