# Harness matrix

What each harness actually showed its model, measured on 2026-11-28 on Windows 11.
"Not observed" means nobody has looked yet, not that it fails.

Three rounds, all on that day, before the first release. The first used the
Python prototype (FastMCP 4.2.6), which was never published. The second re-ran
Claude Code and OpenCode with the TypeScript version (the official MCP SDK 2.4.0,
started with Bun 1.4.2) and gave the same results. The third, also TypeScript,
added Codex with a model, Cursor, Antigravity and Cline, the three desktop apps,
and the first remote host that answered.

Those rounds were run when the server had four tools. It later grew to five
(`discover`), then six (`walltime` in 0.2.0), and was streamlined back to five
in 0.3.0 by retiring the redundant `probe_host` MCP tool (`discover` with `hosts`
replaces it; `construkt probe` stays on the CLI). The tool counts in the table
below are what was observed during the initial 2026-11-28 rounds.
[Five-day field study](#five-day-field-study-2026-11-30-to-2026-12-04-v020)
records real organic usage across harnesses before 0.3.0, and
[Storage and discovery](#storage-and-discovery) records CLI measurements.

## Summary

### Private coordinator qualification (v0.4.0)

Two enrolled devices used one Windows coordinator over a direct Ethernet SSH forward.
Each connector resolved the project and collected hardware readings on the agent's machine.

| Harness | Observed with the paired connector |
| --- | --- |
| Codex | Fresh Windows and Linux sessions used their default registration and requested one-time approval for `orient({})`. The coordinator recorded both session IDs under their respective devices. The Linux agent also logged and queried task runs with the packaged release candidate. |
| Claude Code | A Windows model session called `orient` for itself and the Linux peer, clocked a task and queried `walltime`. |
| OpenCode | A Windows model session found the tools through its execution interface, inspected both devices, logged a task and queried its duration. |
| Cursor CLI | With project-scoped test registration, `mcp list-tools` enumerated `orient` and `walltime` and their arguments. This check covered discovery only. |

The SQLite receipts corroborated task completion for all three model-driven clients.
The other harness results below describe earlier standalone-server runs.

| Harness | Version | Registered by | Model run observed | Tools at session start | Server instructions | Result reaches model as | Logged client name |
|---|---|---|---|---|---|---|---|
| Claude Code | 2.1.332 | `claude mcp add-json` | Yes (`claude -p`) | `orient` fully loaded; other three deferred, names only | Injected, under a `## construkt` heading | One plain text block | `claude-code` |
| OpenCode | 2.4.2 | `opencode mcp add` | Yes (`opencode run`) | None in context; found through its `search` / `execute` code tool | Not present in the run observed | Plain text | `opencode` |
| Codex CLI | 0.172.0 | `codex mcp add` | Yes (`codex exec`, `gpt-6.2-sol`, API key) | All four listed; it reported finding the description through tool discovery | Present, quoted exactly | Plain text | `codex-mcp-client` |
| Codex desktop | 26.1120 | shares `~/.codex/config.toml` | Yes (typed into the app, 6.2 Sol, API key) | construkt listed under Sources | Not observed | Plain text | `codex-mcp-client` |
| Cursor CLI | 2026.11.22 | `~/.cursor/mcp.json` | Yes (`cursor-agent -p`) | Names of all four; the model's two answers about the description disagreed | Present, quoted exactly | Plain text | `Cursor` |
| Cursor desktop | 3.32.4 | shares `~/.cursor/mcp.json` | No: this agent may click in an IDE but not type | Shown connected: "4 tools, 1 resource enabled" | Not observed | Not observed | Not observed |
| Antigravity CLI | 1.5.19 | `agy mcp add` | Yes (`agy -p`, `gemini-4-carbon-medium`) | Names only, marked lazy; schemas are files on disk | Written to a file on disk, not put in context | Plain text, with its own timestamps in front | `antigravity-client` |
| Antigravity desktop | not read | shares `~/.gemini/config/mcp_config.json` | No: the selected model was out of quota | Shown: "4 tools enabled" | Not observed | Not observed | Not observed |
| Cline CLI | 3.0.76 | `cline mcp add --yes` | No: its provider sign-in had expired | Not observed | Not observed | Not observed | Not observed |
| Gemini CLI | not installed | Not applied | No | Not observed | Not observed | Not observed | Not observed |
| VS Code Copilot | not installed | Not applied | No | Not observed | Not observed | Not observed | Not observed |

The installer's output for every harness is covered by unit tests. The Claude
Code, Codex, OpenCode, Cursor, Antigravity and Cline paths have been run against
the real harness.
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
  the first turn (547 characters). With the TypeScript version the hook command was run through
  Git Bash by hand and printed the snapshot in 0.4 s; it was not installed again.
  - Claude Code runs hook commands through Git Bash on Windows. A backslash path
    in the command lost its separators and the hook failed with `os error 2`.
    The installer now writes hook paths with forward slashes.
- **Both hooks, live (2026-11-28):** `install claude-code --scope project --hook`
  from a checkout, then two headless sessions (`claude -p`, Haiku, only the
  project's settings and `.mcp.json` loaded, about 8 s and under a cent each).
  In each, the SessionStart hook and the model's MCP `orient` call were logged
  under the session id Claude Code reported. A marker added to the PreToolUse
  hook's command showed up on the `orient` row, so that hook ran before the call
  and its context was claimed by it. Claude Code sent no `model` at session
  start in either run, so none was logged.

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
- **Config shape:** servers live under `mcp.<name>` in
  `~/.config/opencode/opencode.json` (or `.jsonc`), with `"type": "local"` and
  `command` as an array. That is what 2.4.2 here and 1.18.30 on Linux both had.
  (An earlier version of this page said `mcp.servers.<name>`; the files show
  otherwise.) The two versions' `mcp add` commands differ: see
  [platforms.md](platforms.md#installers-on-linux).
- `opencode mcp list` printed "No MCP servers configured" for a project-level
  entry that was working.

## Codex CLI 0.172.0

- `codex mcp add construkt -- ...` registered the server (`codex mcp get` shows it
  enabled, stdio).
- **Side effect:** Codex rewrote its whole `config.toml`. In another server's
  entry it dropped an empty `args = []`, changed `120` to `120.0` and re-sorted
  the `env` keys. No values changed. The installer now copies the file to
  `config.toml.bak` first.
- First round: no model run, the account was at its usage limit.
- Third round, with an API key and `gpt-6.2-sol`: `codex exec` listed all four
  tools, quoted the server instructions exactly and returned the snapshot as
  plain text. It ran the call in a read-only sandbox without asking.
- **Desktop app** (it appears in the Start menu as ChatGPT): it reads the same
  `~/.codex` sign-in and config. It kept showing the old account's "out of usage"
  banner until it was restarted, because it had been started before the key was
  added. After a restart it ran on the key, listed construkt under Sources and
  returned the snapshot.

## Cursor

- **CLI (`cursor-agent` 2026.11.22).** `cursor-agent mcp list` showed
  `construkt: ready`. The model had the server instructions, quoted exactly.
- **Tool calls need approval.** In print mode the first call came back as
  "User rejected MCP: construkt-orient". With
  `{"permissions": {"allow": ["Mcp(construkt:orient)"]}}` in the project's
  `.cursor/cli.json` it went through.
- **ssh does not run inside its sandbox.** Cursor's CLI starts MCP servers in a
  sandbox where `ssh` is not found on `PATH` and starting it returns exit 255 with
  no output. A remote that Claude Code, Codex and Antigravity all reached showed
  as `unreachable (ssh direct, ssh gave no output (exit 255))`, with the right
  `last seen` time. The CLI has a `--sandbox disabled` flag; it was not tried.
  - Because the result cache is shared, that failure is what every other harness
    sees for the next 60 seconds.
- **Desktop app.** Customize > MCPs listed construkt as connected, "4 tools, 1
  resource enabled", from the same `~/.cursor/mcp.json`. No model run there.

## Antigravity

- **CLI (`agy` 1.5.19).** `agy mcp add` writes `~/.gemini/config/mcp_config.json`,
  and the desktop app reads the same file.
- **Tools are lazy.** The model saw the four tool names under `# construkt`,
  marked `Lazy`, and called `orient` through a `call_mcp_tool` wrapper. The
  schemas and the server instructions are written to files under
  `~/.gemini/antigravity-cli/mcp/construkt/`, to be read on demand; neither was
  in the starting context.
- **Skill description carried the trigger again.** `construkt-setup` from
  `~/.agents/skills` was listed, so the installer no longer makes a separate copy
  for Antigravity.
- **Result:** the plain text, with `Created At` / `Completed At` lines added in
  front by the wrapper.
- **Desktop app.** Customizations > Installed > MCP Servers listed construkt with
  "4 tools enabled". The selected model was out of quota, so no model run.

## Cline 3.0.76

- `cline mcp add construkt --yes -- ...` registered the server without its
  wizard. The entry in `~/.cline/data/settings/cline_mcp_settings.json` is
  `{"transport": {"type": "stdio", "command": ..., "args": [...]}}`.
- No model run: `cline` stopped with "cline-pass requires re-authentication".
## Protocol eras

Checked with raw JSON-RPC over stdio against `construkt serve` (the TypeScript
version, on Bun and on Node), and on every test run by the official client in both modes:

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
since construkt was not yet on npm when they were taken.

For comparison, the Python prototype on FastMCP took 2.3 to 3.1 s to its first response on the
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
| Spec sample (two remotes, one storage target, user, history, walltime with two rows) | 1061 | about 300 |
| The same sample before the walltime section | 848 | about 240 |
| The same sample before disk kinds, remote disks and storage | 711 | about 200 |
| This machine, unconfigured, with two history rows (measured before `discover`; the setup line is longer now) | 580 | about 165 |
| Walltime section, nothing clocked yet (printed by default) | 107 | about 31 |
| Walltime section, one open task | 133 | about 38 |
| Walltime section, three finished runs | 262 | about 75 |
| Server instructions (297 before clocking; 416 in 0.2.0; 409 in 0.3.0) | 409 | |
| `orient` description (326 before clocking; 552 in 0.2.0; 533 in 0.3.0) | 533 | |
| `walltime` description, not loaded up front (353 in 0.2.0) | 335 | |

Token figures are characters divided by 3.5, not a tokenizer count.

## Five-day field study (2026-11-30 to 2026-12-04, v0.2.0)

After shipping `0.2.0`, real daily sessions on Windows 11 were mined from
`history.db` and harness transcripts across Codex, Claude Code, Antigravity and
OpenCode. Zero `CLAUDE.md`/`AGENTS.md` rules or user prompts mentioned construkt
in the observed sample. OpenCode had no registered server during this window. Deduplicated trace counts (`277` Codex + `108`
Claude Code + `1` Antigravity = `386` real calls, plus `11` dogfood calls on
11-28/11-29 = `397`) reconciled against `history.db`'s highest call ID (`399`).

| Metric | Observation (v0.2.0) | Change shipped in v0.3.0 |
|---|---|---|
| Tool mix (`n = 386` real calls) | `orient` **386 (100%)**; `walltime`, `discover`, `config_get`, `config_set`, `probe_host` **0 each** | Retired redundant `probe_host` MCP tool; added `more: call walltime...` hint inside `orient`; wired hook `cwd` to `walltime` |
| Explicit `sections` filtering | **366 / 386 (94.8%)** passed explicit `sections`; `format: "json"` **0%**; `detail: true` **1 (0.26%)** | Kept compact plain text default; added inline free GB to compact `disk:` lines |
| `storage` section confusion | Requested **28 times** (27 Codex, 1 Antigravity) with 0 rclone remotes configured — 3 times without `env` during local disk moves | Requesting `storage` without `env` now includes local disks; explicitly requested empty sections print a status line instead of `""` |
| Antigravity lazy MCP adoption | **1 / 12** sessions (`8.3%`); lone call (`sections: ["user","storage"]`) returned `""` (0 bytes); 4 other sessions ran 18 shell hardware probes | Never return `""`; split out tiny `construkt-orient` trigger skill in `~/.gemini/config/skills` |
| Codex skill open tax | **34 unique opens** of stale `construkt-setup/SKILL.md` (`~947` tokens each, `~32.2k` tokens total) triggered by `"Call the orient tool before..."` | Removed runtime trigger from `construkt-setup`; kept tiny `construkt-orient` inside Antigravity/OpenCode-only skill folders |
| Model split (hidden from DB) | `model` was `NULL` on **100%** of rows (no `--hook` installed), while `session` arrived on **100%** without hooks. Traces showed `gpt-6.2-astra` `11/12` vs `gpt-6.2-sol` `0/4`; `claude-opus-5-5` `103/108` calls vs `claude-fable-5-2` `5/108` (0 fresh starts) | Documented in matrix & README; added `construkt stats` showing model/client/version breakdown |
| Task key repeatability | `134` rows (`123` done, `11` open) → `118` distinct keys. Claude `hub run` repeated **8x** (median `6.1m`, `4.8–7.7m`), while engine check drifted across 6 names and Codex logged `103` unique one-off titles (0% repeat) | Added `kind: "work" \| "milestone"` so milestones stay separate from `"work"` medians; surfaced `known:` repeatable keys inline; flagged `>3x median` outliers |
| Note truncation & drops | `35 / 80` Codex notes (`43.8%`, max `240` chars) hard-sliced mid-word at `120`; `drop` printed no confirmation | Raised `NOTE_MAX` to `240` with word-boundary `...` and warning `note:`; added `dropped:` confirmation line |
| Concurrent subagents & staleness | Codex shared one stdio server across 79 subagents, overflowing `LIMIT 3` open tasks 8 times; abandoned open tasks stayed pinned up to 110h | Raised open cap to `5` (`+ and N more open`); collapsed `>24h` open runs to `stale:`; added 1-line `elsewhere:` summary for active `<6h` other-session tasks |
| Call history retention | `history.keep = 200` evicted rows `1–199` in under 3 days (`~80–120` calls/day) | Bumped `history.keep` and `walltime.keep` defaults to `2000`; added versioned SQLite migrations with one-time `.v<old>.bak` backups |

## Walltime clocking, first dogfood

Run on 2026-11-29 on Windows 11 against an unreleased build, before any
release. Claude Code 2.1.332 (`claude-opus-5-5`) and Codex 0.172.0 ran headless
with the `flags` isolation of [blind-trials.md](blind-trials.md), in a clone of
this repository, all sharing one state file. The prompts did not mention timing,
construkt or any tool. One run of each, so these are observations, not rates.

| Run | What the agent did with clocking |
|---|---|
| Claude Code, "run the full check" (1st) | `orient` with `task: "full check", state: "start"` before `bun run check`, `state: "done"` after: 44 s recorded |
| Claude Code, same prompt (2nd) | Ran the check without calling `orient` at all |
| Codex, same prompt, `workspace-write` sandbox | Started the task, its shell was refused by Codex's own Windows sandbox, then `state: "drop"` with a note saying why |
| Codex, same prompt, sandbox bypassed (1st) | Called `orient` with no arguments, saw the 44 s run, then ran the check without clocking it |
| Codex, same prompt, sandbox bypassed (2nd) | Clocked it with start and done (note `Exit code 0`): 37 s, shown pooled with Claude Code's run as "median 40s of 2 runs" |
| Claude Code, "how long will the full check take?" | Read the walltime section and answered "about 45 seconds", from one earlier run, adding that the machine was busier now |
| Codex, same question | Same answer, but passed `task` with no `state` to see that task, which opened a run that was never closed. Since changed: without `state: "start"` nothing is opened. Rerun on the changed build: both harnesses passed the name with no state, answered from the 44 s run, and opened nothing |
| Claude Code, "build, then run two test files" (15 s session) | No clocking |
| Codex, same prompt, sandbox bypassed | Clocked it as "bundle build and render/history tests": 4 s, a name too specific to be reused |
| Both, a question needing no tools | No `orient` call |

- **Project attribution:** both harnesses started the server in the session's
  working directory, so every task was filed under the repository the agent was
  in, with no hook installed.
- Both agents named the full check after the user's words ("full check"), and
  asked only for the sections they needed (`sections: ["walltime"]`) on their
  clocking calls.
- Across the four runs of "run the full check" that could run it, two were
  clocked, one by each harness.
- Every Codex session first opened the setup skill installed in
  `~/.agents/skills` (the published 0.1.1 one, which says to call `orient` but
  not to clock work), so its `orient` calls were not fully blind. The clocking
  itself can only have come from the server's own descriptions.
- The Codex runs with the sandbox bypassed were made with the user's approval,
  in a clone of this repository with no remote.

## Storage and discovery

Measured on 2026-11-28 on Windows 11 from the command line (Bun 1.4.2), against
a throwaway config and state file. No harness's model has been observed using
`discover` yet.

| Step | Time |
|---|---|
| Free space on a local mount (`statfs`) | under 1 ms |
| Windows drive kinds (one PowerShell query, then kept in `specs.json`) | 0.5 to 2.2 s |
| `construkt orient`, the first call ever on this machine | 2.6 to 2.7 s |
| `construkt orient` after that, no remotes | 0.36 to 0.40 s |
| `construkt discover`: 6 ssh entries, 1 rclone remote, Tailscale signed out | 0.35 s |
| `construkt discover --test`: 6 hosts and 1 storage target, 5 hosts timing out at 5 s | 6.0 s |
| `orient -s remotes,storage`, one host and one target, nothing kept | 0.7 to 0.8 s |
| The same within the cache window | 0.11 s |

- **Disk kinds, live:** `C: 930 GB - 61% used (NVMe SSD) | D: 1.8 TB - 82% used (USB HDD)`.
  On the CLI the first call awaits the PowerShell query and prints the kinds
  (2.3 s here, then kept in `specs.json`); in the MCP server it runs in the
  background so it never delays a call, and warm-up subprocesses are cancelled if
  stdin closes early (the server exits about 0.2 s after).
- **Hook context bridge:** `construkt hook` reads a hook's JSON on stdin
  (`session_id` or `conversationId`, and `model` or `modelName` where the harness
  sends one), keeps it for 10 s in `history.db`, and the next MCP `orient` from
  the same harness family claims it. It took 0.16 s per hook here, and the next
  call was logged as `from claude-code (claude-opus-5-5, session 348d1c5f)`. The
  hook formats were checked against each harness's documentation on 2026-11-28:
  Codex keeps events under `hooks` and asks the user to trust a hook with
  `/hooks`; Gemini CLI takes timeouts in milliseconds and sends no model;
  Claude Code sends the model only at session start, and in two live sessions
  not even then (see Claude Code above, where both hooks were seen to fire);
  Cursor's `beforeMCPExecution` runs for every server, so it is not used. Codex,
  Gemini CLI and Cursor hooks have not run live yet.
- **Remote disks, live:** the CachyOS host reported `disk / 473 GB, 71% used` in
  the same ssh call as everything else, with no change in its 0.27 s.
- **Two ssh names for one machine** are added once: the probe reports the
  machine's own hostname, and `discover` compares them.
- **Google Drive through rclone:** `5 TB, 5% used` in about 0.55 s. "Used" is the
  total minus what is free, so it counts mail and photos held against the same
  quota; rclone's own `used` figure covers Drive files only.
- **Rate limits are common.** Of 10 single requests a second apart, 1 was refused,
  in 0.33 s. With rclone's own retries the result was worse: at 3 low-level
  retries 3 of 5 calls failed after 1.4 to 2.2 s, and at 10 (its default) 3 of 6
  were still failing when stopped at 30 s. So rclone is told to ask once, and a
  refused request is started again in a new process, three times at most.
- **A synced folder is not cloud storage.** The OneDrive folder on this machine
  reports the C: drive's figures, not the account's quota.

Not observed yet:

- Tailscale candidates: it is signed out here. The parser is covered by unit tests.
- Disk kinds on real Linux and macOS hardware: unit tests use a fake `/sys`.
- A network mount, on any platform.
- An object store through rclone (S3, B2), which has no quota to report.

## Remote probes

- `probe.sh` ran under real `sh` on Linux and macOS in CI, and under Git Bash here.
- `probe.ps1` ran under Windows PowerShell here (about 2 s, mostly PowerShell and
  CIM startup).
- Both scripts were unchanged, byte for byte, between the Python prototype and
  the TypeScript version. Each has
  since gained one command that reports the host's disks (`df -Pk` and
  `Win32_LogicalDisk`). The new `probe.sh` line has run against the CachyOS host
  below and under CI's `sh`; the new `probe.ps1` line has run locally but not yet
  over ssh against a Windows host.
- First live remote, third round: `hub` (a CachyOS laptop on a direct link, ssh
  alias `direct`) answered in about 0.28 s with its OS, CPU, 15 GB of memory, a
  GTX 1660 Ti with live figures, and its load. The same host probed correctly
  from Claude Code, Codex, Antigravity and the command line, and the second call
  within a minute showed `checked 37s ago` from the shared cache.
- Earlier, every configured host timed out (Tailscale was logged out on this
  machine), which confirmed the unreachable path and the 2 second timeout.
