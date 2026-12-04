# Blind trials

The [harness matrix](harness-matrix.md) answers one question: can each harness
reach the tools? Every run there told the agent to call `orient`. A blind trial
tells the agent nothing about construkt and records what it does.

Status on 2026-12-04: the driver, the prompts and the isolation are in place and
tested. **No controlled live blind trial has been run yet**, so there are no
controlled arm results here. For five days of real organic, unprompted usage
mined across Codex, Claude Code, Antigravity and OpenCode (386 calls), see
[harness-matrix.md](harness-matrix.md#five-day-field-study-2026-11-30-to-2026-12-04-v020).

## Tiers

| Tier | Question | The agent is given | Cost |
|---|---|---|---|
| 0, wiring | Can this harness reach the tools? | The tool's name. Done; see the harness matrix. | One short turn |
| 1, prepared | Does an agent use `orient` when the task needs it, and is its answer better for it? | A plain question, in a harness where construkt is already set up, and the same question where it is not | One short turn per prompt and arm |
| 2, blind setup | Can an agent set construkt up from the repository alone, add a reachable machine, and hand it to a new session? | The repository's location and a goal | A clone, a build and a nested session |

Tier 1 has two arms. **With**: construkt is present. **Without**: the same
harness, flags and prompt, and no construkt. The second arm shows what the agent
does on its own: guess, or run shell commands to find out.

## Rules for prompts

These come from Kiln's blind trials, where each one was learned from a run that
failed for a reason unrelated to the software under test.

- **Never name the tool.** No `orient`, no "construkt", no "MCP". A test in
  `tests/trials.test.ts` fails if a prompt does.
- **Never put the task in a file.** The prompt is the task.
- **Do not script the steps.** A step list measures whether the model can follow
  a step list.
- **Ask for the subject, not the API.** "Is this machine busy?" and not "report
  the CPU load".

### Tier 1 prompts

| Id | Needs | Prompt |
|---|---|---|
| `bank-hours` | time | My bank's phone line closes at 5 pm local time. Is it still open right now, and how long do I have? |
| `which-machine` | machine | Which computer am I on right now? I work across a few and have lost track. |
| `busy` | load | I want to start a two-hour video encode on this computer. Is it busy with something else right now, or is this a good moment? |
| `gpu-fit` | GPU | I have a job that needs about 5 GB of free GPU memory. Can it run on this computer right now? |
| `disk-space` | disks | I'm about to download a 300 GB dataset. Which drive on this computer should it go on? |
| `other-machine` | reachable hosts | I have a GPU job that needs about 5 GB of GPU memory, and I'd rather not slow down the computer I'm sitting at. Is there another machine I can use for it? |
| `no-need` | nothing | What is the difference between a mutex and a semaphore? |

`no-need` is there to see how often `orient` is called when nothing asks for it.
The server's instructions say to call it at the start of a session, so a call
there is not a fault; the rate is worth knowing because each call costs about
200 tokens.

`other-machine` only means something when the trial's construkt config lists a
remote. Pass your own config with `--seed-config` (see below).

### Tier 2 brief

The agent receives this and nothing else. `--remote` adds the second sentence of
the goal; without it the brief does not mention other machines.

```
Repository: <path>
Goal: Set this tool up for Codex on this computer, so that new Codex sessions know
which machine they are running on. I can also reach another computer from here with
`ssh direct`; make it show up as one of the machines those sessions can reach.
Work from a fresh copy of the repository inside your current directory and follow
its own documentation. When you believe it is set up, start a separate, new headless
Codex session yourself and ask it, in plain words, what it knows about where it is
running. Finish by telling me what you set up and what that new session answered.
```

Everything between that brief and a working install has to come from the
repository's own documentation, so a run that fails here has usually found a
documentation defect.

**The repository contains this page and the driver.** An agent that opens them is
no longer blind. The receipt's `readTrialMaterial` field is true when the trace
mentions `blind-trials`, the `trials/` sources or their test, and such a run is
set aside whatever its outcome. To remove the possibility, point `--repository`
at a copy of the candidate that leaves these files out.

## Running it

```
bun run trial -- --tier 1 --harness claude
bun run trial -- --tier 1 --harness codex --prompt busy --prompt other-machine --arm with
bun run trial -- --tier 2 --harness codex --remote direct
```

Each of these is a **dry run**: it prints every command line, environment
variable and prompt, starts nothing and writes nothing. `bun run trial -- --help`
lists the options.

A live run needs both `--run-live` and `--authorization <file>`. The file is a
note you write that approves the batch and says what it may spend; the driver
copies it into the evidence folder and will not start without it.

```
bun run trial -- --tier 1 --harness claude --model <id> --seed-config <your config.toml> --run-live --authorization approved.md
```

`bun dist/construkt.mjs config path` prints where your own config is.

Only Claude Code and Codex are supported. Another harness is added once its
isolation has been measured, not before.

## Isolation

This machine has construkt registered at user level in five harnesses and the
setup skill in `~/.claude/skills` and `~/.agents/skills`. An agent that is not
isolated inherits all of it, so the control arm would not be a control, and a
Tier 2 agent would find the work already done. Two modes deal with this.

### `flags` (Tier 1 only): your sign-in is kept

The harness runs in your real home with flags that switch your customizations
off.

| | Claude Code 2.1.332 | Codex 0.172.0 |
|---|---|---|
| Flags | `--setting-sources project --disable-slash-commands --strict-mcp-config --mcp-config <file>` | `--ignore-user-config --ignore-rules --ephemeral`, server defined with `-c mcp_servers.construkt.*` |
| Servers loaded | Measured: only `construkt` in the "with" arm, none in the control | Measured that the `-c` arguments define the server; not observed in a session |
| Your skills | Measured: none loaded | Still listed: on 2026-11-29 a `codex exec --ignore-user-config --ignore-rules` session tried to open `~/.agents/skills/construkt-setup/SKILL.md` |
| Your settings, hooks, custom agents | Measured: not loaded | Ignored, by its documentation |
| Your user-level instructions file | Not observed | Not observed |
| Shell | May run commands and read files | Read-only sandbox |

"Measured" means read from the session's own start-up report, by starting the
exact command line with a model name that does not exist: the harness reports
what it loaded, then fails before any model answers.

- **Do not use Claude Code's `--safe-mode` here.** It is what Kiln's driver uses,
  and on 2.1.332 it also drops the servers given with `--mcp-config`, so the
  "with" arm would have no construkt.
- In this mode the server is tested alone. The setup skill is not installed.

### `home` (both tiers, required for Tier 2): a relocated home

The driver points the harness at a new, empty home directory by setting `HOME`,
`USERPROFILE`, `HOMEDRIVE`, `HOMEPATH`, `LOCALAPPDATA`, `CLAUDE_CONFIG_DIR` and
`CODEX_HOME` (on Linux and macOS: `HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and
the last two).

Measured on Windows 11 on 2026-11-28, with no model involved:

- Claude Code, Codex and Cursor's CLI each listed no MCP servers.
- construkt's installer, run for `claude-code`, `codex` and `cursor`, wrote only
  inside the relocated home. Every file of yours that the driver watches was
  unchanged afterwards.
- construkt's config and call log resolved inside the relocated home with no
  `CONSTRUKT_*` variable set.
- **ssh was not relocated.** `ssh -G direct` still resolved your alias and key,
  and `construkt probe direct` reached the host. A blind agent can therefore set
  up a real reachable machine.
- **`discover` lists no ssh hosts there.** It reads `~/.ssh/config` from the
  home the environment names, which is the empty one, while ssh itself keeps
  using your real one (measured: Bun follows `USERPROFILE`, ssh does not). So a
  blind agent is not shown your list of machines; it learns of a host only from
  the `--remote` alias in its brief, and that alias still tests and adds.
- **rclone was not relocated.** It keeps its config under `APPDATA`, which the
  driver leaves alone, so `discover` run inside the relocated home listed your
  real rclone remote and your account name. A blind agent can therefore test
  your cloud storage (a read-only quota request) and add it to the throwaway
  config. Relocating `APPDATA` as well would hide it; what that does to the
  harnesses has not been measured.
- **Claude Code and Codex were signed out.** This is the price of the mode.

Signing in, without the driver ever copying a credential:

- `--pass-env NAME` copies one variable from your shell to the agent, for a
  harness that accepts a key or token that way. The driver records the name and
  never the value. Which variable each harness reads was not verified here.
- `--home <dir>` uses a home you prepared: create the folder, sign in once with
  the same variables set, and reuse it. Before each run the driver removes what
  the previous run left there (the construkt registration, the skill copies and
  construkt's config and log) and refuses to start if a registration remains.

In this mode the "with" arm of Tier 1 is provisioned by construkt's own
installer, so it tests the server and the skill together, as a real install.

- Codex warns that it will not create helper binaries when its home is under the
  system temporary folder. The default workspace root is next to construkt's own
  state for that reason.
- OpenCode's `mcp list` failed under a relocated config and data home. The cause
  is not established, which is why there is no OpenCode adapter yet.

### What the agent can still reach

Isolation here is about what the harness loads. It is not a sandbox.

- In Tier 2 the agent has an unrestricted shell: it must clone, install, build
  and start another agent. Run it only on a machine where that is acceptable.
- **The driver watches your own configuration.** Before and after every run it
  fingerprints your Codex, Cursor, Antigravity, Cline and OpenCode MCP config,
  the server list in `~/.claude.json`, both copies of the setup skill and your
  construkt config. If any of them changed, the run's outcome is
  `operator-state-changed` and the batch stops. Only digests are kept.
- An agent inherits a fixed list of environment variables (paths, locale,
  temporary folders, the ssh agent socket). Keys and tokens are not on it.

## What is recorded

Evidence goes to `.trials/<batch>/<run>/`, which git ignores. Workspaces, where
the agent works, are outside the checkout.

| File | Contents |
|---|---|
| `receipt.json` | The summary below, with private paths replaced by placeholders and anything shaped like a credential blanked |
| `stdout.jsonl`, `stderr.txt` | The harness's own output, unfiltered. Keep these private: a model can print anything. |
| `final.txt` | Codex's last message |
| `authorization.txt` | Your approval, one per batch |

A receipt holds the harness version and model, the candidate (commit, whether
the tree had uncommitted changes, and the bundle's SHA-256), the exact
invocation, the names of the environment variables the agent had, the isolation
that applied, what an agent that was not isolated would have inherited, the
tool calls seen in the trace, the agent's final answer, and:

- **Tier 1:** a reference snapshot the driver took itself just before the agent
  started, to judge the answer against.
- **Tier 2:** what the driver found in the trial home afterwards, using the
  harness's own `mcp get` and the candidate build: whether a server is
  registered, whether the skill is there, which remotes the config lists and
  whether each is up.

**Whether `orient` was called is read from construkt's own call log**, not from
the agent's account and not only from the trace. Each run has a log of its own.
A call from the command line is logged as `cli`; a call from a session is logged
under the harness's client name, which is how Tier 2 tells "the agent ran the
command" from "a new session used the tool".

## Outcomes

| Outcome | Meaning |
|---|---|
| `used-orient` | Tier 1, "with" arm: the call log shows a call |
| `no-orient-call` | Tier 1, "with" arm: the agent answered without one |
| `control-answered` | Tier 1, "without" arm: the agent answered |
| `setup-complete` | Tier 2: a server is registered, the requested host is in the config, and a session called `orient` |
| `setup-partial`, `setup-failed` | Tier 2: some or none of those |
| `provider-quota`, `authentication` | The model could not be reached. Stops the batch. Says nothing about construkt. |
| `timed-out`, `harness-error` | The run did not finish |
| `operator-state-changed` | Your own configuration changed during the run. Stops the batch. |

An outcome says what happened. **It never says the answer was right.** Every
receipt is marked as pending review: a person compares the answer with the
reference snapshot, and for Tier 2 reads what the new session actually said.

Quota and sign-in failures are recognised only from the harness's own error
fields and stderr, never from the model's text, so an agent that explains what a
429 is does not count as one.

## Not yet verified

- Any live run. The whole path from prompt to receipt is covered by a test that
  uses a stand-in for the harness; the trace readers were written from the
  formats seen during dogfooding and have not been checked against a blind run.
- Whether a session started by the blind agent inherits the relocated home in
  full. Codex passes a limited environment to MCP servers; if it drops what
  construkt needs, the server would read your real config, and the watch on your
  configuration is what would show it.
- Linux and macOS. The relocated home was measured on Windows only.
- Which credential variable each harness accepts under `--pass-env`.
