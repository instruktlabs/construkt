# Harness matrix

What each harness actually showed its model, measured on 2026-11-28 on Windows 11.
"Not observed" means nobody has looked yet, not that it fails.

The first round used construkt 0.1.0 (Python, FastMCP 4.2.6). The Claude Code and
OpenCode rows were run again the same day with 0.2.0 (TypeScript, the official MCP
SDK 2.4.0, started with Bun 1.4.2) and gave the same results. The Codex
registration was redone with 0.2.0; everything else on this page that is not
about startup time or the wire format dates from the first round.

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
  the first turn (547 characters). With 0.2.0 the hook command was run through
  Git Bash by hand and printed the snapshot in 0.4 s; it was not installed again.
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

Checked with raw JSON-RPC over stdio against `construkt serve` (0.2.0, on Bun and
on Node), and on every test run by the official client in both modes:

| | Handshake era | 2026-07-28 |
|---|---|---|
| Opening call | `initialize` (asked for 2025-06-18, got it) | `server/discover` |
| `instructions` returned | Yes | Yes |
| `orient` keys in `tools/list` | `name`, `title`, `description`, `inputSchema`, `annotations`, `_meta` | same |
| `outputSchema` | absent | absent |
| `tools/call` result keys | `content` (plus `isError` on a refusal) | `content`, `resultType`, `_meta` |
| `structuredContent` | absent | absent |
| Skills | resource `skill://construkt-setup/SKILL.md`; `skills/list` is answered too, though the SDK's own client only asks on 2026-07-28 | resource, plus `skills/list` |
| Client name in the call log | from `initialize` | from each request's `_meta` |
| Exits when stdin closes | Yes | Yes |

## Startup time

Windows 11, Ryzen 7 3700X, machine at 35 to 60% CPU from other work. Median of 7
cold starts of `dist/construkt.mjs serve`, timed from process start.

| Step | Bun 1.4.2 | Node 24.20 |
|---|---|---|
| First response to `initialize` | 0.16 s | 0.18 s |
| `tools/list` answered | 0.17 s | 0.19 s |
| First `orient` answered | 0.42 s | 0.47 s |
| `construkt orient` from the CLI, no remotes | 0.36 s | 0.41 s |

An `orient` call costs about 0.25 s whatever the runtime: a 0.15 s CPU sample,
then `nvidia-smi` (about 0.085 s). The two run one after the other so that the
child process does not show up in the load figure it is helping to report.

How the server is launched adds to this:

| Launch | Added before the server starts |
|---|---|
| `bun <path>/construkt.mjs` or `node <path>/construkt.mjs` | nothing |
| `bunx construkt` | about 0.1 s |
| `npx -y construkt` | about 1.1 s |

The `bunx` and `npx` figures were measured with a locally installed package,
since construkt is not published yet.

For comparison, 0.1.0 on FastMCP took 2.3 to 3.1 s to its first response on the
same machine, nearly all of it importing the framework: at Claude Code's 3-second
"slow server" mark. Other shapes measured before choosing this one: a hand-written
Python transport at 0.11 s (rejected, it would have to be maintained here) and a
Rust build on `rmcp` at 0.012 s (rejected, it needs a compiled binary for every
platform).

Two things to know:

- The first run on a Windows machine takes about a second longer. Windows only
  reports the physical core count through a PowerShell query, so the answer is
  cached in `specs.json` next to the history database.
- Under Bun the history uses `bun:sqlite`, under Node `node:sqlite`. Bun also
  offers `node:sqlite`, but in 1.4.2 a database closed through it keeps its file
  open until the statements are garbage collected.
## Output size

| Output | Characters | Rough tokens |
|---|---|---|
| Spec sample (two remotes, user, history) | 711 | about 200 |
| This machine, unconfigured, with two history rows | 580 | about 165 |
| Server instructions | 245 | |
| `orient` description | 313 | |

Token figures are characters divided by 3.5, not a tokenizer count.

## Remote probes

- `probe.sh` ran under real `sh` on Linux and macOS in CI, and under Git Bash here.
- `probe.ps1` ran under Windows PowerShell here (about 2 s, mostly PowerShell and
  CIM startup).
- Both scripts are unchanged, byte for byte, between 0.1.0 and 0.2.0.
- No live remote has answered over ssh yet. On the test day every configured host
  timed out (Tailscale was logged out on this machine), which did confirm the
  unreachable path, the 2 second timeout and the shared cache.
