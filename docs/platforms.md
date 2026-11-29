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
| Disk kinds | PowerShell storage query, kept in `specs.json` (awaited on CLI; background in `serve`) | `/sys/block`: rotational flag, NVMe, USB, SD. A mount on `/dev/root` (GitHub's and Azure's VMs) is traced to its disk by device number. A disk a hypervisor or cloud presents (by its model name, or virtio and Xen drivers) is "virtual disk" | `diskutil info -plist`, one per disk, kept in `specs.json` (awaited on CLI; background in `serve`) |
| Disk percentage | Used over size, to the nearest point | As `df` shows it, rounded up as GNU `df` does; a test compares the two | Size minus free, because `/` is a small sealed volume on APFS; a test compares with `df`. A remote Mac is worked out the same way |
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
firmware's vendor name, with a DMI fallback for known cloud/hypervisor vendors
on ARM64 Linux (macOS: `kern.hv_vmm_present`). Hybrid cgroup v1+v2 hosts fall back
to v1 controllers when v2 reports no CPU or memory limit.

### A real container: rootless Docker on the laptop

The laptop's root Docker socket is kept for root on purpose, so this used rootless
Docker (`docker --context rootless`, 29.9.2, cgroup v2 with the CPU and memory
controllers delegated) and `node:22.13-bookworm-slim`, which has Node 22.13.1, the
oldest Node construkt supports. The bundle was mounted read-only and run with
`--cpus 2 --memory 2g` and a volume at `/work`:

```
env: box1 (this machine)
  runs in: container
  os: Debian GNU/Linux 12, x86_64
  cpu: AMD Ryzen 7 3750H, 4 cores / 8 threads - load 1%
  ram: 15 GB - 4 GB used (26%)
  limits: this process may use 2 CPUs and 2 GB - load 1%, 27 MB used (1%)
  disks:
    / - 473 GB, 134 GB free (72% used)
    /work - NVMe SSD, 473 GB, 134 GB free (72% used)
```

- **Limits matched the container's own files:** `cpu.max` 200000/100000 and
  `memory.max` 2 GiB, while `nproc` and `/proc/meminfo` gave the host's 8 threads
  and 15 GB. The process sees its cgroup as `/` (a cgroup namespace), and that
  level holds the limits.
- **The disk list was wrong until this run.** The container's `/` is an overlay,
  which was skipped as not a real disk, and the first real mount left was
  `/etc/hostname`, a file Docker mounts in from the host. Now a container's
  overlay `/` is listed (with no kind, since the overlay cannot say), and nothing
  under `/etc/` is. Percentages and free space agree with `df`.
- **The MCP server works on Node 22.13** over stdio inside the limited container:
  `initialize`, `tools/list` and an `orient` call all answered.
- **As a non-root user** (`--user node`, `HOME=/home/node`) the call log was kept
  in `~/.local/state/construkt` and the second call saw the first.
- **A container is not called short-lived.** Nothing in a container says whether
  it will be kept, so construkt makes the usual offer to set up.

## Cloud agents

From each provider's documentation, read on 2026-11-28. Copilot has been run with
construkt (below); the others have not.

| | Machine | How a stdio server is registered | Marker construkt reads |
|---|---|---|---|
| Claude Code cloud sessions | A VM per session, Ubuntu 24.04 x86_64, about 4 vCPU / 16 GB / 30 GB | The repository's `.mcp.json`; SessionStart hooks in the repository's `.claude/settings.json` run too | `CLAUDE_CODE_REMOTE=true` |
| Codex cloud tasks | A VM, 2 vCPU / 8 GB or 4 / 16 by plan | Not documented for cloud tasks | None documented, so it is not named |
| Cursor cloud agents | An Ubuntu VM | The Cursor dashboard, not a repository file | `CURSOR_AGENT_SOCKET` |
| GitHub Copilot cloud agent | An Actions runner: measured as an Azure Hyper-V VM, 2 threads, 7.7 GB, 72 GB disk | Repository settings, Copilot, MCP servers: `type: local` with a `tools` list | `COPILOT_AGENT_SESSION_ID` or `GITHUB_COPILOT_API_TOKEN` (both seen); `COPILOT_AGENT_PROMPT` (documented, not seen) |
| Antigravity remote agents, Cline cloud agents | Not documented | Local MCP servers are not carried over / not loaded | None |

How each can be started from a terminal, as of 2026-11-28: `claude --cloud
"<task>"` (Claude Code; the repository needs the Claude GitHub app),
`gh agent-task create -F task.md -R owner/repo` (Copilot; it ends in a pull
request), `codex cloud exec --env <id>` (after `codex login` and a cloud
environment set up on the web), and `agy --remote-agent` (needs AI Pro or
Ultra). Cursor's cloud agents and Cline's start from their apps or the web only.

What changes there, and what construkt does about it:

- **Nothing written outside the repository lasts.** `HOME` is fresh (`/root` for
  Claude Code, `/home/runner` for Copilot), so a config written there is lost. Where a marker says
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

### A real run: GitHub Copilot cloud agent

Started from a terminal with `gh agent-task create` on 2026-11-28. It took about
three minutes and put its report in a pull request. The machine was an Actions
runner: Ubuntu 24.04.5, kernel 7.0 (azure), Node 22.23.5, and no Bun until it ran
`npm install --global bun@1.4.2`. The suite passed there (284 pass, 3 skip).
construkt said:

```
env: runnervmeozm8 (this machine)
  runs in: GitHub Copilot cloud agent, virtual machine (Hyper-V) - made for this session only; files outside the repository do not last
  os: Ubuntu 24.04, x86_64
  cpu: AMD EPYC 9V74, 1 core / 2 threads - load 3%
  ram: 7.7 GB - 2.1 GB used (27%)
  disks:
    / - 72 GB, 10 GB free (86% used)
```

Against the machine's own tools:

- **Place, CPUs and memory agreed** with `systemd-detect-virt` (microsoft),
  `nproc` (2) and `free -m` (2121 MiB used of 7932).
- **No limits line, and rightly.** The agent runs in a firewall cgroup
  (`/user.slice/.../ebpf-cgroup-firewall`) with no CPU or memory controller, so
  the VM is the only limit.
- **The disk showed no kind.** `/` is mounted from `/dev/root`, a name the kernel
  gives the boot disk that `/sys/block` does not list. It is now traced through its
  device number (`/proc/self/mountinfo`, then `/sys/dev/block`) to `nvme0n1`.
  That disk is Azure's "MSFT NVMe Accelerator", a managed disk behind a virtual
  NVMe controller, so it reads "virtual disk". CI then showed why "SSD" or "HDD"
  would be a guess there: another runner's Hyper-V "Virtual Disk" says it spins,
  and an AWS hard-drive volume (st1, sc1) appears as an NVMe device, which Linux
  always marks as not spinning. Windows and macOS virtual machines are not checked
  for this yet.
- **86% where `df` said 87%.** GNU `df` rounds up (86.08% prints as 87%); construkt
  rounded to the nearest. It now rounds up on Linux and on remote Linux hosts.
- **The marker documented for Copilot was not set.** `COPILOT_AGENT_PROMPT` was
  absent; `GITHUB_COPILOT_API_TOKEN` named the place. `COPILOT_AGENT_SESSION_ID`
  is read as well now, in case the token is filtered out.
- **Outbound traffic goes through Copilot's firewall** (an allow list, in
  `COPILOT_AGENT_FIREWALL_*` variables). npm was reachable. construkt does not
  report the firewall.
- **Swap (3 GB) is not reported**; construkt does not report swap anywhere.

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
