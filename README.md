# construkt

An MCP server that tells an agent where it is running: which machine, how loaded
it is, which other machines it can reach, who it works for, and what time it is.

One tool call, `orient`, returns that snapshot in the same shape in every harness.

```
orient - Sat 2026-11-28 11:42:07 EST (UTC-05:00)

env: forge (this machine)
  os: Ubuntu 24.04, x86_64
  cpu: AMD Ryzen 9 7950X, 16 cores / 32 threads - load 12%
  ram: 64 GB - 21 GB used (33%)
  gpu: NVIDIA RTX 4090 24 GB - util 3%, vram 1.2 / 24 GB
  disk: / 1.8 TB - 62% used | /data 4 TB - 41% used
  uptime: 6d 4h
  notes: Primary workstation. Run GPU jobs here.

reachable:
  mini - up (ssh mini, 38 ms) - macOS 15, Apple M4 Pro, 48 GB - load 5%
  rack1 - unreachable (ssh rack1, timeout 2s) - last seen 2026-11-27 22:10 EST

user: Matthew
  notes: Prefers uv for Python.

history: 3 calls in the last 24h
  last: 2026-11-28 09:15 EST (2h 27m ago) from claude-code
  prev: 2026-11-27 23:40 EST from codex
```

## Why

Proprioception is the sense that tells you where your own body is and what it is
doing, without looking. Agents do not have one. A model starts a session not
knowing which machine it is on, whether that machine is already busy, what else
it can reach, or what day it is, and it will guess rather than ask. construkt is
that missing sense, as one tool call.

People who have lost touch with reality are told to go touch grass. Agents need
to touch metal.

Status: in development and not yet on npm. Until it is, install from a checkout
with `--from` (below). [docs/harness-matrix.md](docs/harness-matrix.md) records
what has been verified in each harness.

## Requirements

[Bun](https://bun.sh) 1.4 or later, or Node 22.13 or later. Nothing else: the
server is one bundled file, `dist/construkt.mjs`, with no runtime dependencies.
Bun is recommended because `bunx` starts a package in about 0.2 s where `npx`
takes over a second.

The protocol is handled by the official MCP TypeScript SDK
(`@modelcontextprotocol/server`), which speaks both the handshake revisions and
2026-07-28. The server answers its first request about 0.2 s after it is started.

## Tools

| Tool | What it does | Changes state |
|---|---|---|
| `orient` | Returns the snapshot. `sections` narrows it; `format="json"` returns JSON text. | Appends one log row |
| `config_get` | Shows the config file, its path and the keys that can be set. | No |
| `config_set` | Validates a set of changes and writes them. | Yes |
| `probe_host` | Tests whether a host is reachable over ssh before it is added. | No |

Every result is plain text. A value that cannot be measured is left out with a
reason; nothing is guessed. The zone abbreviation in the first line (`EST`) is
printed where the runtime knows an English one; elsewhere only the UTC offset
is shown.

## Install into a harness

```
construkt install claude-code
construkt install codex
construkt install opencode
construkt install cursor
```

Also `antigravity`, `cline`, `gemini` and `vscode`. Options:

- `--from <dir | file | package spec>` launches from somewhere other than the
  published package: a checkout (its `dist/construkt.mjs` is run directly), a
  built bundle, or a spec that `bunx` and `npx` accept.
  From a checkout: `bun run build`, then
  `bun dist/construkt.mjs install claude-code --from .`
- `--runtime bun|node` picks what runs it. The default is Bun when it is on
  `PATH`, otherwise Node.
- `--scope project` writes project-level config where the harness has one.
- `--hook` (Claude Code) adds a SessionStart hook that puts the snapshot in
  context before the first turn.
- `--dry-run` prints what would change and touches nothing.

Where the harness has its own `mcp add` command, the installer runs it. Otherwise
it merges one key into the harness's JSON file, keeps everything else, and writes
a `.bak` copy first. The `construkt-setup` skill is copied into the harness's
skills folder and is also served over MCP.

## Command line

```
construkt orient [-s time,env] [-f json]   print the snapshot
construkt probe <host>                     test a host over ssh
construkt config show | path | set k=v     read or edit the config
construkt serve                            run the MCP server over stdio
```

## Configuration

One TOML file, `~/.config/construkt/config.toml` on Linux and the platform
equivalent elsewhere (`construkt config path` prints it). `CONSTRUKT_CONFIG`
overrides the path. The server works with no file at all.

```toml
[env]
name = "forge"                 # defaults to the hostname
notes = "Primary workstation. Run GPU jobs here."
disks = ["/", "/data"]         # default: all real mounts
gpu = "auto"                   # auto | nvidia | none

[user]
name = "Matthew"
notes = "Anything an agent should know about you."

[time]
timezone = "auto"              # or an IANA name such as "America/New_York"

[remotes]
timeout_s = 2
cache_s = 60

[[remotes.host]]
name = "mini"
host = "mini"                  # ssh alias, hostname or user@host
os = "posix"                   # posix | windows
notes = "Mac mini, always on."

[history]
keep = 200                     # rows retained
show = 2                       # rows printed by orient

[server]
lock = false                   # true disables config_set
```

- **Remotes are opt-in.** construkt never scans a network. It contacts only the
  hosts listed here, plus the one host passed to `probe_host`.
- **Nothing is installed on a remote.** One ssh call in batch mode runs a small
  built-in probe. ssh uses your existing keys, agent and ssh config, and never
  prompts.
- **No credentials** belong in this file.
- **Agent edits are gated.** `config_set` is not marked read-only, so harnesses
  ask before it runs. `lock = true` turns it off, and only a hand edit can change
  the lock.

## Development

```
bun install
bun run check        # types, lint, build, tests
bun run build        # writes dist/construkt.mjs
bun test tests/render.test.ts
```

The sources use only `node:` APIs, so the same file runs on Node and on Bun. The
tests run under `bun test`; `tests/bundle.test.ts` then starts the built file on
both runtimes and talks to it with the official MCP client in both protocol eras.
