# Platforms and cloud agents

What construkt does on each operating system, inside containers and in the cloud
sandboxes that coding agents run in, and how each was checked. Measured on
2026-11-28 unless a line says otherwise. "Not observed" means nobody has looked
yet, not that it fails.

## Operating systems

| | Windows 11 | Linux | macOS |
|---|---|---|---|
| Tested on | This desktop (Ryzen 7 3700X), and CI | A CachyOS laptop (kernel 7.3, Bun 1.4.5, Node 22.23), and CI (Ubuntu 24.04) | CI only: GitHub's `macos-latest` runner, a virtual machine |
| Full test suite | Passes | Passes on the laptop and in CI | Passes in CI |
| Disk kinds | PowerShell storage query, in the background, kept in `specs.json` | `/sys/block`: rotational flag, NVMe, USB, SD | `diskutil info -plist`, one per disk, in the background, kept in `specs.json` |
| Disk percentage | As Explorer shows it | As `df` shows it; a test compares the two | Size minus free, because `/` is a small sealed volume on APFS; a test compares with `df` |
| Memory in use | Total minus what Windows reports free | Total minus `MemAvailable` | Total minus free, speculative and inactive pages from `vm_stat`; a test checks this is never less than the kernel's own free count |
| Config | `%LOCALAPPDATA%\construkt\config.toml` | `$XDG_CONFIG_HOME/construkt/config.toml`, else `~/.config/...` | `~/Library/Application Support/construkt/config.toml` |
| First call on a new machine | About 2.8 s (the physical core count needs PowerShell once) | About 0.3 s | Not measured on real hardware |

Things to know:

- **The home directory is read from `HOME` (`USERPROFILE` on Windows).** Bun on
  Linux and macOS keeps the home it started with when the variable changes inside
  the process, where Node follows it (measured with Bun 1.4.5 and Node 22.23).
  construkt reads the variable itself so both runtimes agree. This broke the trial
  driver's path checks on macOS until it was fixed.
- **Speculative pages are free on macOS.** XNU counts them in `free_count`
  (`vm_page_free_count + speculative_count`), while `vm_stat` prints them apart
  from "Pages free". Reading only that line put a CI runner at 9.9 GB used of
  14 GB; with them it is 7.2 GB. Activity Monitor's own "Memory Used" formula is
  not documented, so it is not copied.
- **macOS has been seen only in CI.** The CI log of every run prints construkt's
  output next to `df`, `diskutil`, `sysctl` and `vm_stat` (`bun run report`). The
  `diskutil` kind names were written from Apple's documented keys and have not
  been compared with a physical Mac's output.
- **Linux on ARM** has not been tried. `/proc/cpuinfo` there often has no core
  ids, in which case the core count is left out rather than guessed.

## Containers and limited processes

In a container, `/proc/meminfo` and the CPU list describe the host. On the laptop,
in a scope limited to 2 CPUs and 2 GB (systemd `CPUQuota=200%`, `MemoryMax=2G`,
plus bubblewrap for its own hostname and home), Node and Bun both said 8 CPUs and
15 GB. construkt now reads the limits from the process's cgroup (v2, with a v1
fallback), walking up the tree, and adds a line:

```
  cpu: AMD Ryzen 7 3750H, 4 cores / 8 threads - load 25%
  ram: 15 GB - 4.4 GB used (29%)
  limits: this process may use 2 CPUs and 2 GB - load 99%, 0.6 GB used (31%)
```

That was with two busy processes and 600 MB held inside the limit: the machine as
a whole was at 25%, the limit at 99%. Node's own `process.constrainedMemory()`
returned 0 in that scope while Bun's returned 2 GB, so neither runtime's answer is
used. The line appears only when a limit is below what the machine has.

A container is named as one from `/.dockerenv`, `/run/.containerenv` or a
Kubernetes variable; a virtual machine from the CPU's hypervisor flag and the
firmware's vendor name (macOS: `kern.hv_vmm_present`). Docker itself could not be
run on the laptop (this account may not use its socket), so a real Docker
container has not been observed.

## Cloud agents

From each provider's documentation, read on 2026-11-28. None of these has been
run with construkt yet.

| | Machine | How a stdio server is registered | Marker construkt reads |
|---|---|---|---|
| Claude Code cloud sessions | A VM per session, Ubuntu 24.04 x86_64, about 4 vCPU / 16 GB / 30 GB | The repository's `.mcp.json`; SessionStart hooks in the repository's `.claude/settings.json` run too | `CLAUDE_CODE_REMOTE=true` |
| Codex cloud tasks | A VM, 2 vCPU / 8 GB or 4 / 16 by plan | Not documented for cloud tasks | None documented, so it is not named |
| Cursor cloud agents | An Ubuntu VM | The Cursor dashboard, not a repository file | `CURSOR_AGENT_SOCKET` |
| GitHub Copilot cloud agent | A sandbox, or an Actions runner (2 vCPU / 8 GB for private repositories) | Repository settings, Copilot, MCP servers: `type: local` with a `tools` list | `COPILOT_AGENT_PROMPT` |
| Antigravity remote agents, Cline cloud agents | Not documented | Local MCP servers are not carried over / not loaded | None |

What changes there, and what construkt does about it:

- **Nothing written outside the repository lasts.** `HOME` is fresh (`/root` for
  Claude Code and Copilot), so a config written there is lost. Where a marker says
  so, construkt prints `runs in: ... made for this session only`, and in place of
  the usual offer to set up it says that a config has to be committed and pointed
  at with `CONSTRUKT_CONFIG`, for example in the server's `env` in `.mcp.json`.
- **The clock zone is the VM's, not the user's.** construkt adds a note saying so
  unless `time.timezone` is set.
- **The user's own machines are usually out of reach.** Outbound traffic goes
  through HTTP/HTTPS proxies, so ssh remotes and rclone are expected to show as
  unreachable. `discover` finds nothing, since there is no ssh config.
- **Use Node there, from npm.** Claude Code's documentation warns that Bun fetches
  packages badly through its proxy, so a repository meant for cloud sessions
  should register `npx -y construkt serve` (`install claude-code --scope project
  --runtime node`). That needs construkt to be on npm, which it is not yet; until
  then a cloud session can only run a bundle that is committed to the repository.
- **Node version:** construkt needs 22.13 or later. Claude Code's VM has "Node 22"
  without a minor version given. On an older Node the server still starts and only
  the call log is missing; this has not been tried.

The cloud behaviour was checked on the laptop by running the SessionStart hook
from a project-scope install inside the limited scope above, with
`CLAUDE_CODE_REMOTE=true`, a fresh home and `TZ=UTC`:

```
env: cloud-vm (this machine)
  runs in: Claude Code cloud session - made for this session only; files outside the repository do not last
  ...
  limits: this process may use 2 CPUs and 2 GB - load 1%, 18 MB used (1%)
  ...
note: time: this is the Claude Code cloud session's own zone, not necessarily the user's; time.timezone sets theirs
setup: not configured - this machine is discarded after the session, so a config written here is lost. ...
```

## Installers on Linux

Run on the laptop in a throwaway home (every variable the trial driver relocates),
with the harnesses installed there. Your real harness files were fingerprinted
before and after and did not change.

| Harness | Version | Result |
|---|---|---|
| Claude Code | 2.1.332 | Installed; `claude mcp list` connected |
| Codex | 0.172.0 | Failed at first: Codex refuses to run when `CODEX_HOME` names a missing folder. The installer now creates it. Then listed and enabled |
| OpenCode | 1.18.30 | Failed at first: this version's `mcp add` has no `--global` and takes no command. The installer now writes `mcp.construkt` into OpenCode's config file when the command cannot take one. Then `✓ construkt connected` |
| Cursor CLI | 2026.09.10 | `cursor-agent mcp list`: ready |
| Antigravity CLI | 1.2.16 | Listed and enabled |
| SessionStart hook | | Ran under `sh` in 0.3 s and printed the snapshot |
