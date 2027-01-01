# construkt

[![CI](https://github.com/instruktlabs/construkt/actions/workflows/ci.yml/badge.svg)](https://github.com/instruktlabs/construkt/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@instruktlabs/construkt)](https://www.npmjs.com/package/@instruktlabs/construkt)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/instruktlabs/construkt/blob/main/LICENSE)
[![Discord](https://img.shields.io/badge/Discord-Join%20the%20community-5865F2?logo=discord&logoColor=white)](https://instruktlabs.com/discord)

**Your coding agent doesn't know where it's running, so it guesses.** construkt
is an MCP server that answers in one tool call: which machine this is, how busy
it is, whether the GPU and disks have room, which other machines and storage it
can reach, who it works for, what time it is, and how long tasks like this one
have taken here.

![One orient call answers the questions an agent would otherwise guess at](docs/images/construkt-hook.png)

Try it without installing anything:

```
bunx @instruktlabs/construkt orient
```

(or `npx -y @instruktlabs/construkt orient` with Node). To give it to your agent,
`bunx @instruktlabs/construkt install claude-code`, or `codex`, `cursor`,
`opencode` and [more](#install-into-a-harness).

`orient` returns this snapshot, in the same shape in every harness:

```
orient - Sat 2026-11-28 11:42:07 EST (UTC-05:00)

env: forge (this machine)
  os: Ubuntu 24.04, x86_64
  cpu: AMD Ryzen 9 7950X, 16 cores / 32 threads - load 12%
  ram: 64 GB - 21 GB used (33%)
  gpu: NVIDIA RTX 4090 24 GB - util 3%, vram 1.2 / 24 GB
  disk: / 1.8 TB, 700 GB free - 62% used (NVMe SSD) | /data 4 TB, 2.4 TB free - 41% used (HDD)
  uptime: 6d 4h
  notes: Primary workstation. Run GPU jobs here.

reachable:
  mini - up (ssh mini, 38 ms) - macOS 15, Apple M4 Pro, 48 GB - load 5% - disk / 460 GB, 71% used
  rack1 - unreachable (ssh rack1, timeout 2s) - last seen 2026-11-27 22:10 EST

storage:
  gdrive - up (rclone gdrive:) - 5 TB, 5% used - checked 40m ago
    notes: Archive.

user: Alex
  notes: Run long builds on the build host.

history: 3 calls in the last 24h
  last: 2026-11-28 09:15 EST (2h 27m ago) from claude-code
  prev: 2026-11-27 23:40 EST from codex

walltime: construkt - 9 tasks clocked by agents, times are rough
  now: split auth middleware out of the routes [milestone] - started 2026-11-28 11:38 EST (42m ago) - routes moved, tests pending
  elsewhere: sample-app/build (codex, updated 18m ago)
  past: fix SSH probe timeout in remotes [milestone] - 38m, done 2026-11-28 09:14 EST
  known: test suite (4m, 6x), weekly dependency bump (12m, 4x)
  more: call walltime to browse all 9 tasks
```

## What makes it different

- **One call, the same answer everywhere.** The same plain-text snapshot in Claude Code, Codex,
  Cursor, OpenCode, Antigravity and Cline, each run against the real harness
  ([harness matrix](docs/harness-matrix.md)), with installers for Gemini CLI and
  VS Code too.
- **Knows when it's in a box.** Inside a container it reads the cgroup limits, so
  an agent sees the 2 CPUs it may use, not the host's 8. In Claude Code cloud
  sessions, Copilot's and Cursor's cloud agents and GitHub Actions it says so,
  and that a config written there will not last.
- **Never guesses.** A value it cannot measure is left out with the reason.
- **Never scans your network.** Other machines and storage are opt-in: it reads
  your ssh config, Tailscale and rclone only when asked, contacts only what you
  approve, and installs nothing on a remote.
- **Remembers how long tasks take.** Agents clock each development task by
  what is being built or fixed, from pickup to verified finish, and can time
  repeated workflows like a test suite or build, so you can see what work took
  here. The times are rough and agent-clocked.
- **Small and fast.** One bundled file with no runtime dependencies, answering
  its first request about 0.2 s after `bunx` starts it.

## Why

Proprioception is the sense that tells you where your own body is and what it is
doing, without looking. Agents do not have one. A model starts a session not
knowing which machine it is on, whether another agent is already saturating the
CPU or GPU, how much free space sits on each drive, what else it can reach, or
how long it has been working — and it will guess rather than ask. construkt is
that missing sense, as one compact tool call.

People who have lost touch with reality are told to go touch grass. Agents need
to touch metal.

### What it is built for

Informed by five days of real multi-harness usage ([docs/harness-matrix.md](docs/harness-matrix.md#five-day-field-study-2026-11-30-to-2026-12-04-v020)):

- **Shared-host and multi-machine awareness.** Before running a build, GPU job
  or benchmark, one `orient` call reports live CPU/RAM/GPU load, container CPU
  and memory limits, inline free disk space and drive media kind (`NVMe SSD` vs
  `USB HDD`), reachable SSH peers (with `fresh: true` when you need a live
  check), and fresh active tasks running in other sessions (`elsewhere:`).
- **Temporal grounding on long runs.** Multi-hour autonomous sessions lose track
  of wall time. Checking in with `orient` anchors local date, time, timezone and
  exact elapsed duration since a task began, without calling shell commands.
- **Empirical workflow medians.** When agents reuse one name for a workflow they
  repeat (`kind: "work"`, e.g. `"test suite"` or `"weekly dependency bump"`), construkt tracks
  medians and spreads across harnesses on the same machine, and keeps specific
  one-off tasks separate (`kind: "milestone"`).
- **Benchmarking hygiene.** Record the machine, GPU VRAM and live load alongside
  timing numbers — or hold off when a sibling session is already pegging the CPU.

### What it is not

- **Not a task or ticket tracker.** `walltime` stores one-line names and short
  notes (up to 240 chars) for wall-time calibration, not project backlogs or
  detailed commit logs.
- **Not a stopwatch or profiler.** Elapsed times span from one `orient` call to
  another, so they include agent thinking and idle pauses. Outliers over 3x the
  median are flagged automatically.
- **Not a network scanner.** It never sweeps LANs or ports; it touches only
  configured entries or hosts explicitly passed to `discover`.
- **Not needed on every turn.** Skip it for pure Q&A, or for bare clock lookups
  inside harnesses that already inject per-turn timestamps.

Controlled blind trials ([docs/blind-trials.md](docs/blind-trials.md)) have not
been run live yet; organic field observations are recorded in
[docs/harness-matrix.md](docs/harness-matrix.md).

## Quick start

```
bunx @instruktlabs/construkt install claude-code
```

or `npx -y @instruktlabs/construkt install claude-code` with Node. Then ask your
agent to "set up construkt" if you want it to know your other machines and
storage ([Setting it up](#setting-it-up)). The install registers
the server with the harness (other harnesses below), and the harness then starts
it from the npm package, [`@instruktlabs/construkt`](https://www.npmjs.com/package/@instruktlabs/construkt),
by itself.
[docs/harness-matrix.md](docs/harness-matrix.md) records what has been verified
in each harness,
[docs/platforms.md](docs/platforms.md) what it does on Windows, Linux, macOS,
in containers and in cloud agents' sandboxes, and
[docs/blind-trials.md](docs/blind-trials.md) describes how it is tested with
agents that are told nothing about it.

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
| `orient` | Returns the snapshot. `sections` narrows it (requesting `storage` without `env` includes local disks alongside cloud targets); `format="json"` returns JSON text; `fresh` re-checks hosts and storage now instead of using kept answers; `detail` gives every disk its own line, and each host and storage target all its figures. `task`, `kind`, `state`, `note` and `project` clock a piece of work ([Clocking work](#clocking-work)). | Records local telemetry and can start, finish, restart or discard a run (`readOnlyHint: false`) |
| `discover` | With no arguments, lists the machines and cloud storage this user already has set up, from their ssh config, Tailscale and rclone, contacting nothing. With `hosts` (one or more ssh aliases, hostnames or `user@host`) or `storage`, probes those read-only and returns the one `config_set` change that adds everything that answered. *(Replaces the earlier `probe_host` MCP tool; `construkt probe <host>` remains on the CLI.)* | No |
| `config_get` | Shows the config file, its path, whether profile fields are unset, and the keys that can be set. | No |
| `config_set` | Validates a set of changes and writes them. | Yes |
| `walltime` | Lists the clocked tasks of a project with work medians and milestone durations; with `task`, every run of the tasks whose name contains it. `kind` filters `work`, `milestone` or `all` (default). `project="all"` looks across projects. | No |

What a call costs depends on the section. The machine's own figures are measured
every call (about 0.25 s); asking for `sections: ["storage"]` without `"env"`
reads local disks without running the CPU sample or `nvidia-smi`. Each reachable
host and storage target costs a network round trip, so its answer is kept (a
minute for hosts, an hour for storage) and printed with its age, `checked 40m ago`.
An agent about to act on one of those figures passes `fresh` to pay for a new
one; `sections` leaves out what it does not need at all. If you explicitly ask
for an unconfigured section (`remotes`, `storage` or `user`), construkt prints a
one-line status rather than returning empty text.

Every result is plain text. A value that cannot be measured is left out with a
reason; nothing is guessed. The zone abbreviation in the first line (`EST`) is
printed where the runtime knows an English one; elsewhere only the UTC offset
is shown.

### Clocking work

An agent has no sense of how long it has been working, or of how long a task like
this took the last time. When it calls `orient` as a development task (a feature,
fix, refactor, investigation or review) is picked up and again when it is finished
and verified, naming it each time, construkt keeps the times. The unit is the task
from pickup to verified finish, named for what is being built or fixed. Timing a
repeated workflow such as a test suite or a build works the same way, and tells an
agent what to expect from this machine:

```
orient({task: "fix SSH probe timeout in remotes", kind: "milestone", state: "start", note: "reproducing", sections: ["time"]})
orient({task: "fix SSH probe timeout in remotes", note: "fix written, running checks", sections: ["time"]})   # a check-in
orient({task: "fix SSH probe timeout in remotes", state: "done", sections: ["time"]})
orient({task: "weekly dependency bump", state: "start", sections: ["walltime"]})   # a repeated workflow: default kind "work"
```

- **Two kinds (`milestone` vs `work`).** Name a task for what is being built or
  fixed, and use `kind: "milestone"`: it records elapsed wall time and notes for
  that specific task, turn, session or subagent summary. The default `kind: "work"`
  is for a workflow repeated under one name (`"test suite"`, `"release build"`,
  `"weekly dependency bump"`); reuse the exact name so medians accumulate. On `done`, check-in
  or `drop`, the run inherits its starting kind. A conflicting kind leaves it open and reports the conflict.
- **The walltime section** shows up to 5 of the caller's fresh (`<= 24h`) open
  tasks (with `and N more open` beyond that), a compact `stale:` count for open
  tasks untouched for `24h–7d`, a single-line `elsewhere:` summary of fresh
  (`< 6h`) active tasks in other sessions on this machine, any run just closed
  (`done:`) or discarded (`dropped:`), the latest finished runs in this project,
  a `known:` line listing established repeatable `"work"` keys (`>= 2` runs) not
  currently visible, and a `more:` hint pointing to the `walltime` tool when
  earlier tasks exist. Passing `task` adds the section whatever `sections` says.
- **`state`** is `start` (the only thing that starts the clock), `done` (records
  the time it took) or `drop` (removes a run that should not count and prints a
  `dropped:` confirmation with its elapsed age and optional note). Without it,
  the call checks in on a run already started, and otherwise only shows what
  that task took before: naming a task to look it up never starts a clock.
- **Times are rough.** A time runs from one `orient` call to another, so it
  includes the agent's own pauses, and only work an agent chose to clock is
  there. A work run is flagged when it exceeds three times the median of the preceding
  2–20 retained runs of the same project and key, with a baseline of at least 60 seconds.
- **Projects.** Each task is filed under the repository the agent works in,
  read from its `.git` (the `origin` name, else the folder; a linked worktree
  counts as its repository). Directories without `.git` are not cached forever,
  so `git init` mid-session is detected automatically. The working directory
  comes from the `--hook` context where it is installed, otherwise from the
  server's own. The section names the project, and `project` overrides it.
  Outside a repository, tasks are filed under no project and the section covers
  every project.
- **Whose task.** An open task belongs to the session that started it (the
  harness's session id, else the server process). Note that harnesses that share
  one MCP stdio server across subagents (such as Codex Desktop) share the parent
  session id as `owner`. Siblings using the same project and key can restart each other’s clocks. Finished times and the `elsewhere:` line are shared by
  every agent on the machine.
- **Looking back.** The `walltime` tool, or `construkt walltime build [--kind work]`,
  lists each run of matching tasks with start time, duration, harness and note.
- Names are cut to 64 chars and notes to 240 chars on a word boundary (with `...`
  and a warning `note:` line if shortened). Keep personal details and secrets
  out of names and notes. Open tasks untouched for a week are deleted without
  being counted.

## Setting it up

The server works unconfigured: it measures the machine it is on. What it cannot
know by itself is which other machines and storage are yours, and what you want
agents to know about you. An agent fills that in, and you approve it:

1. It calls `orient`, then `discover`, which lists what your ssh config,
   Tailscale and rclone already name. Nothing is contacted at this point.
2. It tests the ones that are plainly yours, in one call, and drafts the whole
   config: a name and a note for this machine, an entry for each machine and
   storage target that answered.
3. It shows you that proposal and asks once. Nothing is written before you agree,
   and the harness asks again when `config_set` runs.

Ask any agent to "set up construkt", or use the `construkt-setup` skill. To see
what it would find without an agent: `construkt discover`.

### In a container or a cloud agent's sandbox

A process in a container sees the host's CPUs and memory. construkt reads the
container's own limits and adds a line such as
`limits: this process may use 2 CPUs and 2 GB - load 99%, 0.6 GB used (31%)`.
Where the provider marks its sandbox (Claude Code cloud sessions, GitHub
Copilot's cloud agent, Cursor's cloud agents, GitHub Actions), construkt says so
with a `runs in:` line, notes that the clock zone is the machine's own, and does
not offer a setup that would be lost when the session ends. To keep a config
there, commit it and set `CONSTRUKT_CONFIG` to its path where the server is
registered. Each provider's details are in [docs/platforms.md](docs/platforms.md).

## Install into a harness

```
bunx @instruktlabs/construkt install claude-code
bunx @instruktlabs/construkt install codex
bunx @instruktlabs/construkt install opencode
bunx @instruktlabs/construkt install cursor
```

Also `antigravity`, `cline`, `gemini` and `vscode`. With Node, use
`npx -y @instruktlabs/construkt` in place of `bunx @instruktlabs/construkt`. The
harness is set to start `bunx @instruktlabs/construkt serve` (or the `npx` form),
so nothing is installed globally. Options:

- `--from <dir | file | package spec>` launches from somewhere other than the
  published package: a checkout (its `dist/construkt.mjs` is run directly), a
  built bundle, or a spec that `bunx` and `npx` accept, such as
  `@instruktlabs/construkt@0.1.0` to pin a version.
  From a checkout: `bun run build`, then
  `bun dist/construkt.mjs install claude-code --from .`
- `--runtime bun|node` picks what runs it. The default is Bun when it is on
  `PATH`, otherwise Node.
- `--scope project` writes project-level config where the harness has one.
- `--hook` (`claude-code`, `codex`, `cursor`, `gemini`) adds lifecycle hooks, so
  the invocation log says which session, and where the harness says it, which
  model, called `orient`:
  - a session-start snapshot (Claude Code, Codex, Cursor);
  - a hook before each `orient` or `walltime` call that hands the session id and
    working directory to it (Claude Code, Codex, Gemini CLI). The model comes
    along only where the hook is told it: Codex always, Claude Code only at
    session start (not populated in tested builds), Gemini CLI never.
  Codex runs a new hook only after you trust it with `/hooks`. Cursor gets no
  per-call hook: its `beforeMCPExecution` runs for every server's tools and
  answers whether each may run, which is not construkt's to decide. Other
  harnesses can call `construkt hook --client <harness>` from their own hooks
  or plugins.
- `--dry-run` prints what would change and touches nothing.

Where the harness has its own `mcp add` command, the installer runs it. Otherwise
it merges one key into the harness's JSON file, keeps everything else, and writes
a `.bak` copy first. The `construkt-setup` skill (strictly for setup, editing and
troubleshooting — no runtime trigger, so eager harnesses do not open it on normal
sessions) is copied into the harness's skills folder and served over MCP. For
lazy harnesses that do not inject MCP server instructions into context
(`antigravity` and `opencode`), `install` also places a tiny `construkt-orient`
trigger skill inside that harness's own skills folder (`~/.gemini/config/skills`
or `~/.config/opencode/skills`) so it never leaks into other harnesses.

## Command line

The package's command is `construkt`. Run it through `bunx @instruktlabs/construkt`
or `npx -y @instruktlabs/construkt`, or put it on `PATH` with
`npm install -g @instruktlabs/construkt`.

```
construkt orient [-s time,env] [-f json]   print the snapshot
                 [--fresh] [--detail]      re-check now; the long form
                 [--task <name>]           clock a dev task: --kind work|milestone,
                                           --state start|done|drop, --note <text>,
                                           --project <name>
construkt walltime [task] [--project all]  what clocked tasks took; with a name, each run
                   [--kind work|milestone|all]
construkt stats [-f json]                  summarize persisted calls, clients and medians
construkt discover [--test]                list machines and storage to add; --test tries them
construkt probe <host>                     test a host over ssh
construkt config show | path | set k=v     read or edit the config
construkt hook [--client <name>]           pass a hook's session (and model) to the next orient/walltime
construkt serve [--client <name>]          run the MCP server over stdio
```

## One coordinator across a private link

This pilot adds two commands. `coordinator serve` owns the workstation's SQLite history and listens on IPv4 loopback. `connect` runs beside each agent and exposes `orient` and `walltime` over MCP stdio. The connector samples its own host and resolves its own working directory. The coordinator authenticates the device and timestamps observations and task events.

**Set up the coordinator.** Build this branch with `bun install --frozen-lockfile` and `bun run build`. In the examples, `construkt` means `bun /absolute/path/to/dist/construkt.mjs` from that build on each machine. Give the coordinator a local config with an `[env]` name such as `forge` and a `[[remotes.host]]` named `mini`. For an isolated pilot, set `CONSTRUKT_CONFIG` and `CONSTRUKT_STATE` to private pilot paths for **every coordinator command**, including invite and revoke. Create each connector profile in a directory accessible only to its owner.

```sh
# On the workstation, run the coordinator and leave it listening.
construkt coordinator serve --port 45113

# In a second workstation terminal, enroll its local connector.
construkt coordinator invite --local | construkt connect --enroll --port 45113 --profile /private/forge.json

# On the laptop, forward its loopback port to the workstation over the private SSH route.
ssh -NT -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=yes -L 127.0.0.1:45114:127.0.0.1:45113 forge-direct

# From a workstation terminal, deliver the laptop's invitation over SSH.
construkt coordinator invite mini | ssh mini-direct 'construkt connect --enroll --port 45114 --profile /private/mini.json'
```

Use a verified SSH alias in each direction. Both ends of the forwarded port bind to loopback. Each invitation expires after ten minutes and can be redeemed once. The credential lives in the connector profile. To revoke it, run `construkt coordinator revoke mini`. Re-enrolling the same configured name rotates its credential and preserves its device ID and history.

**Connect the agent.** Configure a stdio MCP server named `construkt` on each machine. Use its local Bun executable as the command and the arguments `["/path/to/dist/construkt.mjs", "connect", "--profile", "/private/mini.json"]`, substituting the local profile path. Launch the connector in the agent's workspace so Git project discovery sees that checkout. In unattended Codex tests, a per-run override of `mcp_servers.construkt.tools.orient.approval_mode="approve"` allows the agent to log test tasks. The interactive harness can use its normal approval settings.

| Call | Result |
| --- | --- |
| `orient({})` | `running_on=mini`, `subject=mini`, `coordinator=forge`. The CPU, GPU, RAM and disk readings come from the laptop. |
| `orient({device:"forge"})` | The coordinator measures the workstation. The agent's execution device and project still come from the laptop. |
| `orient({device:"mini"})` from the workstation | The latest laptop sample includes the coordinator's observation time, age and freshness. Samples age to stale at 60 seconds. Reachability requires a new request from the laptop. |
| `orient({task:"build",state:"start"})` then `state:"done"` | A receipt identifies the run. Ownership uses the authenticated device and agent session. Peers see bounded summaries of open tasks. `walltime({match:"build"})` reports the execution device's project history. |

On disconnection, self-orientation still returns live machine readings. Peer reads become unavailable and task writes return an unconfirmed receipt. The connector queues nothing. For a lost acknowledgment, retry the same task event from the same session with its returned `event_id`; the coordinator keeps deduplication receipts for 24 hours. Reopen the SSH forward to reconnect an enrolled device.

## Configuration

One TOML file, `~/.config/construkt/config.toml` on Linux and the platform
equivalent elsewhere (`construkt config path` prints it). `CONSTRUKT_CONFIG`
overrides the path. The server works with no file at all. The following example uses fictional names. Keep your real machine aliases, routes and profile notes in your local config.

```toml
[env]
name = "forge"                 # defaults to the hostname
notes = "Primary workstation. Run GPU jobs here."
disks = ["/", "/data"]         # default: all real mounts
gpu = "auto"                   # auto | nvidia | none

[user]
name = "Alex"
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

[storage]
timeout_s = 5
cache_s = 3600                 # a quota changes slowly and costs a round trip to ask

[[storage.remote]]
name = "gdrive"
target = "gdrive:"             # an rclone remote, with an optional path
notes = "Archive."

[history]
keep = 2000                    # rows retained (up to 50000)
show = 2                       # rows printed by orient

[walltime]
keep = 2000                    # finished task runs retained (up to 50000); 0 turns clocking off
show = 3                       # finished runs printed by orient

[server]
lock = false                   # true disables config_set
```

- **Remotes and storage are opt-in.** construkt never scans a network. It
  contacts only what is listed here, plus what an agent passes to `discover` to
  test (or `construkt probe` on the CLI). The candidates `discover` lists come
  from three places only: your `~/.ssh/config` (and the files it includes),
  `tailscale status` and `rclone listremotes`.
- **Nothing is installed on a remote.** One ssh call in batch mode runs a small
  built-in probe, which also reports the host's disks. ssh uses your existing
  keys, agent and ssh config, and never prompts.
- **Disks say what they are** where the platform tells: `NVMe SSD`, `SATA SSD`,
  `HDD`, `USB HDD`, `SD card`, `network`, or `virtual disk` where a hypervisor or
  cloud presents it and its speed cannot be told. Local free space is one system call per
  mount, under a millisecond. On Windows the kind takes a PowerShell query of a
  second or two, so it is asked in the background, kept in `specs.json`, and
  shows from the next call after a drive is attached.
- **Cloud storage goes through [rclone](https://rclone.org)**, which already
  holds the sign-in. `rclone about` takes about half a second when the provider
  answers, and providers refuse some requests as rate-limited, so the answer is
  kept for an hour; the server hands back the kept answer at once and renews it
  behind the call. A provider with no quota, such as an object store, shows only
  what is used, or `reports no quota`. A folder that a sync client keeps on a local disk
  reports that disk, not the cloud quota.
- **No credentials** belong in this file.
- **Agent edits are gated.** `config_set` is not marked read-only, so harnesses
  ask before it runs. `lock = true` turns it off, and only a hand edit can change
  the lock.

## Persistence and upgrading

Even though each harness spawns `construkt serve` as a short-lived stdio process,
all state is persisted outside the package directory in a single shared SQLite
WAL database (`history.db` beside `config.toml`; override with `CONSTRUKT_STATE`),
so calls, clocked tasks and remote caches carry over across sessions, harnesses
and package upgrades:

- **Automatic forward migrations.** Schema revisions are tracked with SQLite's
  `PRAGMA user_version` (currently `v3`). Before migrating an existing populated
  database, construkt writes a one-time snapshot backup (`history.db.v<old>.bak`)
  and applies additive `ALTER TABLE` changes only — historical rows are never
  dropped or truncated. Databases created by a newer release are tolerated
  for compatible reads, with writes disabled. A failed backup or migration leaves the prior schema intact.
- **Version tagging & stats.** New `calls` and `tasks` rows record the construkt
  `version` that wrote them (older rows stay `NULL`). Run `construkt stats` (or
  `construkt stats -f json`) at any time to inspect retention headroom, daily
  call volume, clients, models, versions and top repeated work medians. The command opens an existing database read-only, including legacy files. Sequence values are high-water IDs.
- **Refreshing copied skills.** Upgrading the package (through `bunx`/`npx` or
  rebuilding `dist/construkt.mjs`) updates the server immediately, but copies of
  `SKILL.md` written to `~/.claude/skills`, `~/.agents/skills`, etc. stay where
  they were. Re-run `construkt install <harness>` after upgrading so skills stay
  in sync.

## Development

```
bun install
bun run check        # types, lint, build, tests
bun run build        # writes dist/construkt.mjs
bun test tests/render.test.ts
bun run trial -- --help   # blind trials; a dry run unless told otherwise
bun run report       # what construkt says here, next to the platform's own tools
```

The sources use only `node:` APIs, so the same file runs on Node and on Bun. The
tests run under `bun test`; `tests/bundle.test.ts` then starts the built file on
both runtimes and talks to it with the official MCP client in both protocol eras.
After a dependency changes, `bun run notices` rewrites `THIRD_PARTY_NOTICES.md`,
and a test fails until it has.

### Releasing

Releases are published by hand, and a maintainer approves each one. Nothing in
CI can publish. Set the new version in `package.json` and `src/version.ts` (a
test keeps them equal) and merge. Then, from a clean `main`, run `npm publish`:
`prepublishOnly` runs the full check, and npm asks the maintainer to approve the
upload with two-factor authentication in the browser. Tag the commit `v<version>`
afterwards.

## License

MIT, in [LICENSE](LICENSE). The bundled file includes the MCP SDK (Apache-2.0)
and other packages under their own licenses, listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
