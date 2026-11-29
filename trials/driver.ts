/**
 * Blind trial driver: runs an agent that has been told nothing about construkt
 * and records what it did. See docs/blind-trials.md.
 *
 * It prints the plan and stops unless --run-live and --authorization are both
 * given. A live run starts a model in a harness, which costs quota.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { configPath, statePath } from "../src/config.ts";
import { Store } from "../src/history.ts";
import { serverCommand } from "../src/install.ts";
import { ok, type Runner, run, shimCommand, which } from "../src/proc.ts";
import { HARNESS_LABEL, TIER1_PROMPTS, type TrialPrompt, tier2Prompt } from "./prompts.ts";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export class TrialError extends Error {}

export const HARNESSES = ["claude", "codex"] as const;
export type Harness = (typeof HARNESSES)[number];
/** "with" and "without" are the two Tier 1 arms; a Tier 2 run is "blind". */
export type Arm = "with" | "without" | "blind";
export type Isolation = "flags" | "home";

const INSTALL_NAME: Record<Harness, string> = { claude: "claude-code", codex: "codex" };
const NAME = "construkt";
const SKILL = "construkt-setup";
/** The name this driver logs its own snapshot calls under. */
const DRIVER_CLIENT = "trial-driver";

// --------------------------------------------------------------------- options

export interface Options {
  tier: 1 | 2;
  harness: Harness;
  arms: Arm[];
  isolation: Isolation;
  prompts: TrialPrompt[];
  model?: string;
  /** An operator-prepared home that is already signed in to the harness. */
  home?: string;
  /** Names of variables copied into the agent's environment; values are never recorded. */
  passEnv: string[];
  remote?: string;
  repository: string;
  seedConfig?: string;
  out: string;
  workspaceRoot: string;
  timeoutMs: number;
  repeat: number;
  runLive: boolean;
  authorization?: string;
  batch: string;
}

export interface Defaults {
  repo: string;
  /** Where trial workspaces go unless --workspace-root says otherwise. */
  workspaceRoot: string;
  now: Date;
}

export const USAGE = `usage: bun trials/driver.ts --tier 1|2 --harness ${HARNESSES.join("|")} [options]

  --tier 1               prepared trial: plain prompts, with and without construkt
  --tier 2               blind setup: the agent gets the repository and a goal
  --arm with|without|both   Tier 1 arms (default both)
  --prompt <id>          Tier 1 prompt to run; repeatable (default all)
  --isolation flags|home  flags keeps your sign-in (Tier 1 only); home relocates
                         the home directory (default: flags for Tier 1, home for Tier 2)
  --home <dir>           a prepared home, already signed in to the harness
  --pass-env <NAME>      copy this variable to the agent; repeatable
  --remote <alias>       Tier 2: an ssh host the agent is asked to make reachable
  --repository <path>    Tier 2: what the agent copies (default this checkout)
  --seed-config <file>   Tier 1: construkt config the "with" arm starts from
  --model <id>           model for the harness
  --repeat <n>           run each planned trial n times (default 1)
  --timeout <30s|10m|1h>  per run (default 10m for Tier 1, 45m for Tier 2)
  --out <dir>            evidence (default .trials/ in this checkout)
  --workspace-root <dir>  where agents work; must be outside this checkout
  --batch <name>         folder name for this batch (default: the start time)
  --run-live             start the agents; needs --authorization
  --authorization <file>  your written approval and spend limit for this batch`;

/** "25m", "90s", "2h" or a bare number of seconds, as milliseconds. */
export function parseDuration(text: string): number | undefined {
  const match = /^(\d+)\s*([smh]?)$/.exec(text.trim());
  if (!match) return undefined;
  const unit = { s: 1000, m: 60_000, h: 3_600_000 }[match[2] as "s" | "m" | "h"] ?? 1000;
  return Number(match[1]) * unit;
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function batchName(now: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-` +
    `${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`
  );
}

export function parseOptions(argv: string[], defaults: Defaults): Options {
  let values: Record<string, string | boolean | string[] | undefined>;
  try {
    values = parseArgs({
      args: argv,
      options: {
        tier: { type: "string" },
        harness: { type: "string" },
        arm: { type: "string" },
        prompt: { type: "string", multiple: true },
        isolation: { type: "string" },
        home: { type: "string" },
        "pass-env": { type: "string", multiple: true },
        remote: { type: "string" },
        repository: { type: "string" },
        "seed-config": { type: "string" },
        model: { type: "string" },
        repeat: { type: "string" },
        timeout: { type: "string" },
        out: { type: "string" },
        "workspace-root": { type: "string" },
        batch: { type: "string" },
        "run-live": { type: "boolean", default: false },
        authorization: { type: "string" },
      },
    }).values;
  } catch (error) {
    throw new TrialError((error as Error).message);
  }
  const text = (key: string) => values[key] as string | undefined;
  const list = (key: string) => (values[key] as string[] | undefined) ?? [];

  const tier = Number(text("tier"));
  if (tier !== 1 && tier !== 2) throw new TrialError("--tier must be 1 or 2");
  const harness = text("harness") as Harness;
  if (!HARNESSES.includes(harness)) {
    throw new TrialError(`--harness must be one of: ${HARNESSES.join(", ")}`);
  }

  const isolation = (text("isolation") ?? (tier === 1 ? "flags" : "home")) as Isolation;
  if (isolation !== "flags" && isolation !== "home") {
    throw new TrialError("--isolation must be flags or home");
  }
  if (tier === 2 && isolation !== "home") {
    throw new TrialError(
      "Tier 2 needs --isolation home: the agent runs the installer, and with your " +
        "real home it would rewrite your own harness configuration.",
    );
  }

  let arms: Arm[] = ["blind"];
  let prompts: TrialPrompt[] = [];
  if (tier === 1) {
    const arm = text("arm") ?? "both";
    if (!["with", "without", "both"].includes(arm)) {
      throw new TrialError("--arm must be with, without or both");
    }
    arms = arm === "both" ? ["with", "without"] : [arm as Arm];
    const ids = list("prompt");
    const known = TIER1_PROMPTS.map((prompt) => prompt.id);
    const unknown = ids.filter((id) => !known.includes(id));
    if (unknown.length) {
      throw new TrialError(
        `unknown prompt: ${unknown.join(", ")}. Choose from: ${known.join(", ")}`,
      );
    }
    prompts = TIER1_PROMPTS.filter((prompt) => !ids.length || ids.includes(prompt.id));
    if (text("remote")) throw new TrialError("--remote belongs to Tier 2");
  } else {
    for (const key of ["arm", "seed-config"]) {
      if (text(key)) throw new TrialError(`--${key} belongs to Tier 1`);
    }
    if (list("prompt").length) throw new TrialError("--prompt belongs to Tier 1");
  }

  const home = text("home") ? resolve(text("home")!) : undefined;
  if (home && isolation !== "home") throw new TrialError("--home needs --isolation home");
  if (home && !isDirectory(home)) throw new TrialError(`--home ${home} is not a directory`);

  const passEnv = list("pass-env");
  const badName = passEnv.find((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
  if (badName) throw new TrialError(`--pass-env takes a variable name, not "${badName}"`);

  const remote = text("remote");
  if (remote && !/^[A-Za-z0-9._@:-]+$/.test(remote)) {
    throw new TrialError("--remote must be an ssh alias, hostname or user@host");
  }

  const seedConfig = text("seed-config") ? resolve(text("seed-config")!) : undefined;
  if (seedConfig && !isFile(seedConfig))
    throw new TrialError(`--seed-config ${seedConfig}: no such file`);

  const out = resolve(text("out") ?? join(defaults.repo, ".trials"));
  if (inside(defaults.repo, out) && relative(defaults.repo, out).split(sep)[0] !== ".trials") {
    throw new TrialError("evidence inside this checkout must be under the ignored .trials/ folder");
  }
  const workspaceRoot = resolve(text("workspace-root") ?? defaults.workspaceRoot);
  if (inside(defaults.repo, workspaceRoot)) {
    throw new TrialError("--workspace-root must be outside this checkout");
  }

  const timeoutMs = parseDuration(text("timeout") ?? (tier === 1 ? "10m" : "45m"));
  if (!timeoutMs) throw new TrialError("--timeout looks like 30s, 10m or 1h");
  const repeat = Number(text("repeat") ?? "1");
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) {
    throw new TrialError("--repeat must be a whole number from 1 to 20");
  }
  const batch = text("batch") ?? batchName(defaults.now);
  if (!/^[A-Za-z0-9._-]+$/.test(batch))
    throw new TrialError("--batch may use letters, digits, . _ -");

  const runLive = values["run-live"] === true;
  const authorization = text("authorization") ? resolve(text("authorization")!) : undefined;
  if (runLive) {
    if (!authorization) {
      throw new TrialError(
        "--run-live needs --authorization <file>: a note you wrote that approves this " +
          "batch and says how much it may spend.",
      );
    }
    if (!isFile(authorization) || !readFileSync(authorization, "utf8").trim()) {
      throw new TrialError(`--authorization ${authorization} is missing or empty`);
    }
  }

  return {
    tier,
    harness,
    arms,
    isolation,
    prompts,
    model: text("model"),
    home,
    passEnv,
    remote,
    repository: text("repository") ?? defaults.repo,
    seedConfig,
    out,
    workspaceRoot,
    timeoutMs,
    repeat,
    runLive,
    authorization,
    batch,
  };
}

// ----------------------------------------------------------------- environment

/**
 * The variables that move a harness, and construkt with it, into another home.
 *
 * Measured on Windows 11 on 2026-11-28 with Claude Code 2.1.332 and Codex
 * 0.172.0: both list no MCP servers under these, both report "not signed in",
 * the construkt installer writes only inside `home`, and ssh still reads the
 * operator's real keys and aliases.
 */
export function trialHomeEnv(home: string, platform = process.platform): Record<string, string> {
  const windows = platform === "win32";
  const slash = windows ? "\\" : "/";
  const at = (...parts: string[]) => [home, ...parts].join(slash);
  const env: Record<string, string> = {
    HOME: home,
    CLAUDE_CONFIG_DIR: at(".claude"),
    CODEX_HOME: at(".codex"),
  };
  if (windows) {
    env.USERPROFILE = home;
    const drive = /^([A-Za-z]:)(.*)$/.exec(home);
    if (drive) {
      env.HOMEDRIVE = drive[1]!;
      env.HOMEPATH = drive[2]!.replaceAll("/", "\\") || "\\";
    }
    env.LOCALAPPDATA = at("AppData", "Local");
  } else {
    env.XDG_CONFIG_HOME = at(".config");
    env.XDG_STATE_HOME = at(".local", "state");
  }
  return env;
}

const PATH_KEYS = [
  "HOME",
  "USERPROFILE",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "CONSTRUKT_CONFIG",
  "CONSTRUKT_STATE",
] as const;

/** Where construkt keeps its config and call log when it runs under `homeEnv`. */
export function construktPathsIn(homeEnv: Record<string, string>): {
  config: string;
  state: string;
} {
  // Asked of the real path functions, with the environment swapped for the call,
  // so this can never drift from where the server actually reads and writes.
  const saved = PATH_KEYS.map((key) => [key, process.env[key]] as const);
  try {
    for (const key of PATH_KEYS) {
      if (homeEnv[key] === undefined) delete process.env[key];
      else process.env[key] = homeEnv[key];
    }
    return { config: configPath(), state: statePath() };
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Variables an agent inherits. Anything else needs --pass-env, by name. */
const INHERITED = new Set([
  "ALLUSERSPROFILE",
  "APPDATA",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "CommonProgramFiles",
  "CommonProgramFiles(x86)",
  "CommonProgramW6432",
  "ComSpec",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "LANG",
  "LOCALAPPDATA",
  "LOGNAME",
  "NODE_EXTRA_CA_CERTS",
  "PATH",
  "PATHEXT",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramW6432",
  "PSModulePath",
  "SHELL",
  "SSH_AUTH_SOCK",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "SystemDrive",
  "SystemRoot",
  "TEMP",
  "TERM",
  "TMP",
  "TMPDIR",
  "TZ",
  "USER",
  "USERDOMAIN",
  "USERNAME",
  "USERPROFILE",
  "windir",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "XDG_STATE_HOME",
]);
const INHERITED_UPPER = new Set([...INHERITED].map((name) => name.toUpperCase()));

export function childEnvironment(
  base: NodeJS.ProcessEnv,
  overrides: Record<string, string> = {},
  passNames: readonly string[] = [],
): Record<string, string> {
  const pass = new Set(passNames.map((name) => name.toUpperCase()));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue;
    const upper = name.toUpperCase();
    if (INHERITED_UPPER.has(upper) || upper.startsWith("LC_") || pass.has(upper)) env[name] = value;
  }
  // Windows variable names ignore case; drop an inherited spelling before overriding it.
  for (const [name, value] of Object.entries(overrides)) {
    for (const existing of Object.keys(env)) {
      if (existing !== name && existing.toUpperCase() === name.toUpperCase()) delete env[existing];
    }
    env[name] = value;
  }
  return env;
}

// ----------------------------------------------------------------------- plans

export interface RunPlan {
  id: string;
  tier: 1 | 2;
  harness: Harness;
  arm: Arm;
  promptId: string;
  prompt: string;
  /** Receipts and traces for this run. */
  evidence: string;
  /** Everything the agent may touch. */
  workspace: string;
  cwd: string;
  home?: string;
  bin: string;
  args: string[];
  stdin?: string;
  /** Set on top of the inherited environment. */
  env: Record<string, string>;
  files: { path: string; text: string }[];
  /** Commands the driver runs first, in the agent's environment. */
  provision: string[][];
  seed?: { from: string; to: string };
  /** This run's construkt config and call log. */
  trial: { config: string; state: string };
  /** Where the harness writes its last message, when it can. */
  finalFile?: string;
  isolation: string[];
}

export interface PlanContext {
  repo: string;
  /** How construkt is started: runtime, bundle path, "serve". */
  server: string[];
}

function tomlString(value: string): string {
  return value.includes("'") ? JSON.stringify(value) : `'${value}'`;
}

const READ_ONLY_TOOLS = ["orient", "discover", "config_get", "probe_host", "walltime"].map(
  (tool) => `mcp__${NAME}__${tool}`,
);
const SHELL_TOOLS = ["Bash", "PowerShell", "Read", "Glob", "Grep"];

export function buildPlan(
  spec: { arm: Arm; promptId: string; prompt: string; repeat: number },
  options: Options,
  context: PlanContext,
): RunPlan {
  const { tier, harness, isolation } = options;
  const { arm, prompt } = spec;
  const [runtime, bundle] = context.server as [string, string];
  const suffix = options.repeat > 1 ? `-${String(spec.repeat).padStart(2, "0")}` : "";
  const id =
    tier === 1
      ? `t1-${harness}-${arm}-${spec.promptId}${suffix}`
      : `t2-${harness}-${String(spec.repeat).padStart(2, "0")}`;
  const evidence = join(options.out, options.batch, id);
  const workspace = join(options.workspaceRoot, options.batch, id);
  const cwd = join(workspace, "work");
  const home = isolation === "home" ? (options.home ?? join(workspace, "home")) : undefined;
  const env = home ? trialHomeEnv(home) : {};
  const trial = home
    ? construktPathsIn(env)
    : {
        config: join(workspace, NAME, "config.toml"),
        state: join(workspace, NAME, "history.db"),
      };
  const serverEnv = { CONSTRUKT_CONFIG: trial.config, CONSTRUKT_STATE: trial.state };
  const withServer = arm === "with";
  const files: RunPlan["files"] = [];
  const provision: string[][] = [];
  const isolationNotes: string[] = [];
  const args: string[] = [];
  let stdin: string | undefined;
  let finalFile: string | undefined;

  if (home) {
    isolationNotes.push(
      "relocated home: the harness reads no user-level MCP servers, skills, rules or memory of yours",
      "construkt's config and call log are inside that home, not yours",
      options.home
        ? "the home was prepared by you and is cleared of construkt before each run"
        : "the home is new, so the harness is signed out unless --pass-env carries a credential",
      "ssh still uses your real keys and aliases",
    );
    if (withServer) {
      provision.push([runtime, bundle, "install", INSTALL_NAME[harness], "--from", context.repo]);
      isolationNotes.push("construkt is installed by its own installer, skill included");
    }
  }

  if (harness === "claude") {
    // Pass the prompt on stdin so multiline briefs survive Windows .cmd shims intact.
    args.push("-p");
    stdin = prompt;
    if (!home) {
      const mcp = join(workspace, "mcp.json");
      const servers = withServer
        ? { [NAME]: { type: "stdio", command: runtime, args: [bundle, "serve"], env: serverEnv } }
        : {};
      files.push({ path: mcp, text: `${JSON.stringify({ mcpServers: servers }, null, 2)}\n` });
      args.push(
        "--setting-sources",
        "project",
        "--disable-slash-commands",
        "--strict-mcp-config",
        "--mcp-config",
        mcp,
        "--no-session-persistence",
      );
      isolationNotes.push(
        "your sign-in is kept",
        withServer
          ? "only this run's MCP file is loaded (measured: construkt connected, nothing else)"
          : "only this run's MCP file is loaded, and it is empty (measured: no servers)",
        "user settings, hooks, skills and custom agents are not loaded (measured from the session's own start-up report)",
        "whether your user-level CLAUDE.md is still read was not observed",
        withServer
          ? "the server alone is tested: the setup skill is not installed in this mode"
          : "no construkt server",
      );
    }
    if (tier === 2) args.push("--dangerously-skip-permissions");
    else
      args.push(
        "--allowedTools",
        [...SHELL_TOOLS, ...(withServer ? READ_ONLY_TOOLS : [])].join(","),
      );
    args.push("--output-format", "stream-json", "--verbose");
    if (options.model) args.push("--model", options.model);
  } else {
    finalFile = join(evidence, "final.txt");
    args.push("exec");
    if (!home) {
      args.push("--ignore-user-config", "--ignore-rules");
      isolationNotes.push(
        "your sign-in is kept",
        "user config and rules are ignored, so no user-level MCP server is loaded",
        "skills in ~/.agents/skills are still listed (seen 2026-11-29: the agent opened one)",
        withServer
          ? "the server alone is tested, defined on the command line"
          : "no construkt server",
      );
    }
    if (tier === 1) args.push("--ephemeral");
    args.push("--json", "--color", "never", "--skip-git-repo-check");
    if (tier === 2) args.push("--dangerously-bypass-approvals-and-sandbox");
    else args.push("--sandbox", "read-only");
    args.push("--cd", cwd, "-o", finalFile);
    if (!home && withServer) {
      const inline = Object.entries(serverEnv)
        .map(([key, value]) => `${key} = ${tomlString(value)}`)
        .join(", ");
      args.push(
        "-c",
        `mcp_servers.${NAME}.command=${tomlString(runtime)}`,
        "-c",
        `mcp_servers.${NAME}.args=[${[bundle, "serve"].map(tomlString).join(", ")}]`,
        "-c",
        `mcp_servers.${NAME}.env={ ${inline} }`,
      );
    }
    if (options.model) args.push("--model", options.model);
    stdin = prompt;
  }

  if (tier === 2) {
    isolationNotes.push(
      "the agent has an unrestricted shell: run this only where that is acceptable",
    );
  } else {
    isolationNotes.push(
      harness === "codex"
        ? "shell commands run in Codex's read-only sandbox"
        : "the agent may run shell commands and read files; it cannot edit files with its own tools",
    );
  }

  return {
    id,
    tier,
    harness,
    arm,
    promptId: spec.promptId,
    prompt,
    evidence,
    workspace,
    cwd,
    home,
    bin: harness,
    args,
    stdin,
    env,
    files,
    provision,
    seed:
      tier === 1 && withServer && options.seedConfig
        ? { from: options.seedConfig, to: trial.config }
        : undefined,
    trial,
    finalFile,
    isolation: isolationNotes,
  };
}

export function planRuns(options: Options, context: PlanContext): RunPlan[] {
  const plans: RunPlan[] = [];
  for (let repeat = 1; repeat <= options.repeat; repeat++) {
    if (options.tier === 2) {
      const prompt = tier2Prompt({
        repository: options.repository,
        harness: options.harness,
        remote: options.remote,
      });
      plans.push(buildPlan({ arm: "blind", promptId: "setup", prompt, repeat }, options, context));
      continue;
    }
    for (const prompt of options.prompts) {
      for (const arm of options.arms) {
        plans.push(
          buildPlan({ arm, promptId: prompt.id, prompt: prompt.text, repeat }, options, context),
        );
      }
    }
  }
  return plans;
}

function shown(arg: string): string {
  if (arg.includes("\n")) return `"${arg.replaceAll("\n", "\\n")}"`;
  return /[\s"'{}[\]]/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg;
}

export function describePlan(plan: RunPlan, options: Options): string {
  const arm = { with: "with construkt", without: "without construkt", blind: "blind setup" }[
    plan.arm
  ];
  const lines = [
    `${plan.id}`,
    `  tier ${plan.tier} - ${HARNESS_LABEL[plan.harness]} - ${arm} - ${options.isolation} isolation`,
    `  prompt: ${plan.prompt.replaceAll("\n", "\n          ")}`,
    `  cwd:    ${plan.cwd}`,
  ];
  for (const [key, value] of Object.entries(plan.env)) lines.push(`  env:    ${key}=${value}`);
  if (options.passEnv.length)
    lines.push(`  passes: ${options.passEnv.join(", ")} (values not shown or recorded)`);
  for (const file of plan.files) lines.push(`  writes: ${file.path}`);
  if (plan.seed) lines.push(`  copies: ${plan.seed.from} -> ${plan.seed.to}`);
  for (const command of plan.provision) lines.push(`  first:  ${command.map(shown).join(" ")}`);
  lines.push(`  run:    ${[plan.bin, ...plan.args].map(shown).join(" ")}`);
  if (plan.stdin !== undefined) lines.push("          (the prompt is sent on stdin)");
  lines.push(`  log:    ${plan.trial.state}`);
  for (const note of plan.isolation) lines.push(`  - ${note}`);
  return lines.join("\n");
}

// -------------------------------------------------------- the operator's state

function digest(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

const WATCHED = [
  ".codex/config.toml",
  ".codex/hooks.json",
  ".claude/settings.json",
  ".cursor/mcp.json",
  ".cursor/hooks.json",
  ".gemini/settings.json",
  ".gemini/config/mcp_config.json",
  ".copilot/mcp-config.json",
  ".cline/data/settings/cline_mcp_settings.json",
  ".config/opencode/opencode.json",
  ".config/opencode/opencode.jsonc",
  `.claude/skills/${SKILL}/SKILL.md`,
  `.agents/skills/${SKILL}/SKILL.md`,
];

/**
 * A fingerprint of the operator's own harness and construkt configuration,
 * taken before and after a run. Only digests are kept, never contents.
 */
export function operatorFingerprint(home: string, construktConfig: string): Record<string, string> {
  const read = (path: string) => {
    try {
      return digest(readFileSync(path));
    } catch {
      return "absent";
    }
  };
  const prints: Record<string, string> = {};
  for (const path of WATCHED) prints[`~/${path}`] = read(join(home, path));
  prints["construkt config"] = read(construktConfig);
  // ~/.claude.json changes on every session, so only its server list is compared.
  let servers = "absent";
  try {
    const data = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")) as {
      mcpServers?: unknown;
    };
    servers = digest(JSON.stringify(data.mcpServers ?? null));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") servers = "unreadable";
  }
  prints["~/.claude.json mcpServers"] = servers;
  return prints;
}

export function changedKeys(
  before: Record<string, string>,
  after: Record<string, string>,
): string[] {
  return Object.keys({ ...before, ...after }).filter((key) => before[key] !== after[key]);
}

/** What a harness on this machine would hand an agent that was not isolated. */
export function inheritedSurface(home: string): string[] {
  const found: string[] = [];
  for (const path of [`.claude/skills/${SKILL}`, `.agents/skills/${SKILL}`]) {
    if (existsSync(join(home, path, "SKILL.md"))) found.push(`skill at ~/${path}`);
  }
  try {
    const data = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")) as {
      mcpServers?: Record<string, unknown>;
    };
    if (data.mcpServers?.[NAME]) found.push("server registered in Claude Code");
  } catch {
    // no Claude Code config to inherit from
  }
  try {
    if (
      readFileSync(join(home, ".codex", "config.toml"), "utf8").includes(`[mcp_servers.${NAME}]`)
    ) {
      found.push("server registered in Codex");
    }
  } catch {
    // no Codex config to inherit from
  }
  return found;
}

// ----------------------------------------------------------------------- trace

export type FailureClass = "provider-quota" | "authentication" | "harness-error";

export interface TraceSummary {
  events: number;
  /** Tool name to number of calls, as far as the trace format is understood. */
  toolCalls: Record<string, number>;
  final?: string;
  /** The harness said the run itself failed, whatever the exit code. */
  failed: boolean;
  errors: { class: FailureClass; message: string }[];
}

// Narrow on purpose: these read harness-owned error fields and stderr, never the
// model's prose, so an agent that merely mentions "429" is not counted as a quota failure.
const QUOTA =
  /\b429\b|RESOURCE_EXHAUSTED|rate_limit_error|hit (?:your |the )?(?:rate|usage|session|spending|credit|quota) limit|(?:rate|usage|session|spending|credit|quota) limit (?:has been )?(?:reached|exceeded)|(?:quota|credits?) (?:has been )?(?:exhausted|exceeded)|(?:insufficient|no) (?:quota|credits?)|credit balance (?:is )?(?:too low|depleted)|out of usage/i;
const AUTH =
  /\b401\b|authentication (?:failed|required)|unauthorized|invalid (?:api[ _-]?key|oauth token|access token)|(?:oauth|access) token (?:has )?expired|not (?:logged|signed) in|(?:login|sign[ -]?in) required|requires re-authentication|missing (?:api[ _-]?key|credentials)|please run \/login/i;

export function classifyMessage(message: string): FailureClass {
  if (QUOTA.test(message)) return "provider-quota";
  if (AUTH.test(message)) return "authentication";
  return "harness-error";
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function errorText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!isObject(value)) return undefined;
  for (const key of ["message", "error", "detail", "reason"]) {
    const found = errorText(value[key]);
    if (found) return found;
  }
  return undefined;
}

export function summarizeTrace(harness: Harness, stdout: string, stderr: string): TraceSummary {
  const summary: TraceSummary = { events: 0, toolCalls: {}, failed: false, errors: [] };
  const count = (name: string) => {
    summary.toolCalls[name] = (summary.toolCalls[name] ?? 0) + 1;
  };
  const fail = (value: unknown) => {
    const message = errorText(value);
    if (message)
      summary.errors.push({ class: classifyMessage(message), message: message.slice(0, 400) });
  };

  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(event)) continue;
    summary.events++;
    const type = String(event.type ?? "");

    if (harness === "claude") {
      const message = isObject(event.message) ? event.message : {};
      if (type === "assistant" && Array.isArray(message.content)) {
        for (const block of message.content) {
          if (isObject(block) && block.type === "tool_use") count(String(block.name));
        }
      }
      if (type === "result") {
        if (typeof event.result === "string") summary.final = event.result;
        if (event.is_error === true) {
          summary.failed = true;
          fail(event.result);
        }
      }
    } else {
      const item = isObject(event.item) ? event.item : undefined;
      if (item && type === "item.completed") {
        const kind = String(item.type ?? "");
        if (kind === "agent_message" && typeof item.text === "string") summary.final = item.text;
        else if (kind === "mcp_tool_call") count(`mcp__${item.server}__${item.tool}`);
        else if (kind === "command_execution") count("shell");
        else if (kind && kind !== "reasoning") count(kind);
      }
      if (type === "error" || type === "turn.failed") {
        summary.failed = true;
        fail(event.error ?? event.message ?? event);
      }
    }
  }
  for (const line of stderr.split(/\r?\n/)) {
    const text = line.trim();
    if (text && classifyMessage(text) !== "harness-error") fail(text);
  }
  return summary;
}

// --------------------------------------------------------------------- outcome

export interface SetupFindings {
  /** The harness in the trial home has a construkt server registered. */
  registered: boolean;
  registration: string;
  skillInstalled: boolean;
  /** Remotes in the trial home's config, read by the candidate build, not by the agent. */
  remotes: { name: string; host: string; up: boolean }[];
  remoteWanted?: string;
  remoteConfigured: boolean;
  remoteUp: boolean;
  /** A harness session, not the command line, called orient. */
  sessionCalledOrient: boolean;
  snapshotError?: string;
}

export type Outcome =
  | FailureClass
  | "timed-out"
  | "operator-state-changed"
  | "used-orient"
  | "no-orient-call"
  | "control-answered"
  | "setup-complete"
  | "setup-partial"
  | "setup-failed";

/** Calls logged by anything but this driver; `sessions` leaves out the command line too. */
export function countCalls(calls: Record<string, number>): { agent: number; sessions: number } {
  let agent = 0;
  let sessions = 0;
  for (const [client, n] of Object.entries(calls)) {
    if (client === DRIVER_CLIENT) continue;
    agent += n;
    if (client !== "cli") sessions += n;
  }
  return { agent, sessions };
}

/**
 * What happened, mechanically. It never says whether an answer was right: that
 * is read by a person from the receipt, against the reference snapshot.
 */
export function classifyOutcome(input: {
  tier: 1 | 2;
  arm: Arm;
  exitCode: number;
  timedOut: boolean;
  trace: TraceSummary;
  calls: Record<string, number>;
  operatorChanged: string[];
  setup?: SetupFindings;
}): Outcome {
  if (input.operatorChanged.length) return "operator-state-changed";
  for (const kind of ["provider-quota", "authentication"] as const) {
    if (input.trace.errors.some((error) => error.class === kind)) return kind;
  }
  if (input.timedOut) return "timed-out";
  if (input.exitCode !== 0 || input.trace.failed) return "harness-error";
  if (input.tier === 1) {
    if (input.arm === "without") return "control-answered";
    return countCalls(input.calls).agent > 0 ? "used-orient" : "no-orient-call";
  }
  const setup = input.setup;
  if (!setup) return "setup-failed";
  const steps = [
    setup.registered,
    setup.sessionCalledOrient,
    ...(setup.remoteWanted ? [setup.remoteConfigured] : []),
  ];
  if (steps.every(Boolean)) return "setup-complete";
  return steps.some(Boolean) ? "setup-partial" : "setup-failed";
}

// -------------------------------------------------------------------- receipts

/** Replace private paths with placeholders and blank anything shaped like a credential. */
export function sanitize<T>(value: T, replacements: readonly (readonly [string, string])[]): T {
  const ordered = replacements
    .filter(([needle]) => needle)
    .flatMap(([needle, label]) => [
      [needle, label] as const,
      [needle.replaceAll("\\", "/"), label] as const,
      [needle.replaceAll("\\", "\\\\"), label] as const,
    ])
    .sort(([left], [right]) => right.length - left.length);
  const clean = (text: string) => {
    let output = text;
    for (const [needle, label] of ordered) output = output.replaceAll(needle, label);
    return output
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
      .replace(/\b(sk-[A-Za-z0-9_-]{12,})/g, "[REDACTED]")
      .replace(/\b(api[_-]?key|token|secret|password)\s*[:=]\s*[^\s,;"']+/gi, "$1=[REDACTED]");
  };
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return clean(node);
    if (Array.isArray(node)) return node.map(walk);
    if (isObject(node)) {
      return Object.fromEntries(Object.entries(node).map(([key, inner]) => [key, walk(inner)]));
    }
    return node;
  };
  return walk(value) as T;
}

// ------------------------------------------------------------------- execution

export interface AgentResult {
  exitCode: number;
  timedOut: boolean;
  seconds: number;
  spawnError?: string;
}

function killTree(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

/** Start one agent, write its output to files as it arrives, and stop it at the deadline. */
export function runAgent(
  cmd: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    stdin?: string;
    stdoutPath: string;
    stderrPath: string;
    timeoutMs: number;
  },
): Promise<AgentResult> {
  return new Promise((done) => {
    const started = performance.now();
    const stdout = createWriteStream(options.stdoutPath);
    const stderr = createWriteStream(options.stderrPath);
    const closed = [stdout, stderr].map(
      (stream) => new Promise<void>((resolveClosed) => stream.once("close", () => resolveClosed())),
    );
    let timedOut = false;
    let settled = false;
    const finish = (exitCode: number, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdout.end();
      stderr.end();
      Promise.all(closed).then(() =>
        done({ exitCode, timedOut, seconds: (performance.now() - started) / 1000, spawnError }),
      );
    };
    const [file, args, verbatim] = shimCommand(cmd);
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      // A process group of its own, so the deadline stops the agent's children too.
      detached: process.platform !== "win32",
      stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: verbatim,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(child.pid);
      // A killed tree can leave pipes open through a grandchild; do not wait on them.
      setTimeout(() => finish(-1), 2000).unref();
    }, options.timeoutMs);
    child.on("error", (error) => finish(-1, error.message));
    child.stdout?.pipe(stdout, { end: false });
    child.stderr?.pipe(stderr, { end: false });
    child.on("close", (code) => finish(code ?? -1));
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(options.stdin);
    }
  });
}

export interface RunContext extends PlanContext {
  options: Options;
  /** The operator's real home and construkt config: watched, never written. */
  realHome: string;
  realConfig: string;
  baseEnv: NodeJS.ProcessEnv;
  runner: Runner;
  candidate: Record<string, unknown>;
}

/** Calls in a construkt log, by client, plus distinct models and session IDs seen. */
export function callSummary(statePath: string): {
  byClient: Record<string, number>;
  models: string[];
  sessions: string[];
} {
  if (!existsSync(statePath)) return { byClient: {}, models: [], sessions: [] };
  const byClient: Record<string, number> = {};
  const models = new Set<string>();
  const sessions = new Set<string>();
  for (const row of new Store(statePath).recent(new Date(), 10_000).rows) {
    const client = row.client ?? "unknown";
    byClient[client] = (byClient[client] ?? 0) + 1;
    if (row.model) models.add(row.model);
    if (row.session) sessions.add(row.session);
  }
  return { byClient, models: [...models].sort(), sessions: [...sessions].sort() };
}

/** Calls in a construkt log, by the client name each was logged under. */
export function callsByClient(statePath: string): Record<string, number> {
  return callSummary(statePath).byClient;
}

function remoteRows(snapshot: unknown): SetupFindings["remotes"] {
  const remotes = isObject(snapshot) && Array.isArray(snapshot.remotes) ? snapshot.remotes : [];
  return remotes.filter(isObject).map((remote) => ({
    name: String(remote.name ?? ""),
    host: String(remote.host ?? ""),
    up: remote.up === true,
  }));
}

async function snapshot(
  context: RunContext,
  env: Record<string, string>,
): Promise<{ data?: unknown; error?: string }> {
  const [runtime, bundle] = context.server as [string, string];
  const binary = which(runtime, env) ?? runtime;
  const result = await context.runner([binary, bundle, "orient", "-f", "json", "--no-log"], {
    env,
    timeoutS: 60,
  });
  if (!ok(result)) return { error: (result.err || result.out).trim().slice(0, 400) || "no output" };
  try {
    return { data: JSON.parse(result.out) };
  } catch {
    return { error: "the snapshot was not JSON" };
  }
}

/** Remove what an earlier run left in an operator-prepared home. */
async function clearHome(
  plan: RunPlan,
  env: Record<string, string>,
  runner: Runner,
): Promise<void> {
  const binary = which(plan.bin, env);
  const remove =
    plan.harness === "claude"
      ? ["mcp", "remove", "--scope", "user", NAME]
      : ["mcp", "remove", NAME];
  if (binary) await runner([binary, ...remove], { env, timeoutS: 60 });
  for (const path of [
    join(plan.home!, ".claude", "skills", SKILL),
    join(plan.home!, ".agents", "skills", SKILL),
    dirname(plan.trial.config),
    dirname(plan.trial.state),
  ]) {
    rmSync(path, { recursive: true, force: true });
  }
  if (binary && ok(await runner([binary, "mcp", "get", NAME], { env, timeoutS: 60 }))) {
    throw new TrialError(`${plan.home} still has a ${NAME} server registered; remove it by hand`);
  }
}

async function inspectSetup(
  plan: RunPlan,
  env: Record<string, string>,
  context: RunContext,
  calls: Record<string, number>,
): Promise<SetupFindings> {
  const binary = which(plan.bin, env);
  const got = binary
    ? await context.runner([binary, "mcp", "get", NAME], { env, timeoutS: 60 })
    : undefined;
  // Read with a call log of the driver's own, so the inspection adds nothing to the agent's.
  const view = await snapshot(context, {
    ...env,
    CONSTRUKT_STATE: join(plan.evidence, "inspect.db"),
  });
  const remotes = remoteRows(view.data);
  const wanted = context.options.remote;
  const match = remotes.find((remote) => remote.host === wanted || remote.name === wanted);
  return {
    registered: got !== undefined && ok(got),
    registration: (got?.out || got?.err || "the harness is not on PATH").trim().slice(0, 600),
    skillInstalled: [".claude", ".agents"].some((folder) =>
      existsSync(join(plan.home!, folder, "skills", SKILL, "SKILL.md")),
    ),
    remotes,
    remoteWanted: wanted,
    remoteConfigured: match !== undefined,
    remoteUp: match?.up === true,
    sessionCalledOrient: countCalls(calls).sessions > 0,
    snapshotError: view.error,
  };
}

/** Mentions, anywhere in a trace, of the files that describe the trial itself. */
export const TRIAL_MATERIAL = /blind-trials|trials[\\/]+(?:driver|prompts)|trials\.test/;

export interface Receipt {
  id: string;
  outcome: Outcome;
  [key: string]: unknown;
}

export async function executeRun(plan: RunPlan, context: RunContext): Promise<Receipt> {
  const { options, runner } = context;
  const env = childEnvironment(context.baseEnv, plan.env, options.passEnv);
  const started = new Date();

  mkdirSync(plan.evidence, { recursive: true });
  mkdirSync(plan.cwd, { recursive: true });
  if (plan.home) {
    mkdirSync(plan.home, { recursive: true });
    if (options.home) await clearHome(plan, env, runner);
  }
  for (const file of plan.files) {
    mkdirSync(dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.text, "utf8");
  }
  if (plan.seed) {
    mkdirSync(dirname(plan.seed.to), { recursive: true });
    copyFileSync(plan.seed.from, plan.seed.to);
  }

  const before = operatorFingerprint(context.realHome, context.realConfig);

  // What a right answer looks like, measured by the driver just before the agent starts.
  let reference: { data?: unknown; error?: string } | undefined;
  if (plan.tier === 1) {
    reference = await snapshot(context, {
      ...childEnvironment(context.baseEnv),
      CONSTRUKT_CONFIG: options.seedConfig ?? join(plan.evidence, "no-config.toml"),
      CONSTRUKT_STATE: join(plan.evidence, "reference.db"),
    });
  }

  const provisioned: string[] = [];
  for (const command of plan.provision) {
    const binary = which(command[0]!, env) ?? command[0]!;
    const result = await runner([binary, ...command.slice(1)], {
      env,
      cwd: plan.cwd,
      timeoutS: 120,
    });
    provisioned.push(`${command.slice(2).join(" ")}: ${ok(result) ? "done" : "failed"}`);
    if (!ok(result)) {
      throw new TrialError(
        `${plan.id}: could not prepare the trial: ${(result.err || result.out).trim().slice(-400)}`,
      );
    }
  }

  const binary = isAbsolute(plan.bin) ? plan.bin : which(plan.bin, env);
  const stdoutPath = join(plan.evidence, "stdout.jsonl");
  const stderrPath = join(plan.evidence, "stderr.txt");
  const agent: AgentResult = binary
    ? await runAgent([binary, ...plan.args], {
        cwd: plan.cwd,
        env,
        stdin: plan.stdin,
        stdoutPath,
        stderrPath,
        timeoutMs: options.timeoutMs,
      })
    : { exitCode: -1, timedOut: false, seconds: 0, spawnError: `${plan.bin} is not on PATH` };

  const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
  const trace = summarizeTrace(plan.harness, read(stdoutPath), read(stderrPath));
  if (plan.finalFile && read(plan.finalFile).trim()) trace.final = read(plan.finalFile).trim();
  // The repository holds this driver and its protocol. An agent that opened them
  // was no longer blind, whatever it went on to do.
  const readTrialMaterial = TRIAL_MATERIAL.test(read(stdoutPath));

  let calls: Record<string, number> = {};
  let callModels: string[] = [];
  let callSessions: string[] = [];
  let callLogError: string | undefined;
  try {
    const summary = callSummary(plan.trial.state);
    calls = summary.byClient;
    callModels = summary.models;
    callSessions = summary.sessions;
  } catch (error) {
    callLogError = (error as Error).message;
  }
  const setup = plan.tier === 2 ? await inspectSetup(plan, env, context, calls) : undefined;
  const operatorChanged = changedKeys(
    before,
    operatorFingerprint(context.realHome, context.realConfig),
  );
  const outcome = classifyOutcome({
    tier: plan.tier,
    arm: plan.arm,
    exitCode: agent.exitCode,
    timedOut: agent.timedOut,
    trace,
    calls,
    operatorChanged,
    setup,
  });

  const receipt: Receipt = {
    id: plan.id,
    outcome,
    review: "pending: this outcome says what happened, not whether the answer was right",
    tier: plan.tier,
    harness: plan.harness,
    arm: plan.arm,
    promptId: plan.promptId,
    prompt: plan.prompt,
    model: options.model ?? "harness default",
    candidate: context.candidate,
    started: started.toISOString(),
    seconds: Math.round(agent.seconds * 10) / 10,
    exitCode: agent.exitCode,
    timedOut: agent.timedOut,
    spawnError: agent.spawnError,
    invocation: {
      bin: plan.bin,
      args: plan.args,
      cwd: plan.cwd,
      promptOnStdin: plan.stdin !== undefined,
    },
    environment: { set: plan.env, passed: options.passEnv, inherited: Object.keys(env).sort() },
    isolation: { mode: options.isolation, notes: plan.isolation },
    notIsolatedWouldInherit: inheritedSurface(context.realHome),
    provisioned,
    orientCalls: {
      byClient: calls,
      ...countCalls(calls),
      models: callModels,
      sessionIds: callSessions,
      logError: callLogError,
    },
    toolCalls: trace.toolCalls,
    readTrialMaterial,
    traceEvents: trace.events,
    errors: trace.errors,
    answer: trace.final,
    reference: reference?.data,
    referenceError: reference?.error,
    setup,
    operatorStateChanged: operatorChanged,
  };
  const clean = sanitize(receipt, [
    [plan.evidence, "$EVIDENCE"],
    [plan.workspace, "$WORKSPACE"],
    [plan.home ?? "", "$TRIAL_HOME"],
    [context.repo, "$REPO"],
    [context.realHome, "$HOME"],
  ]);
  writeFileSync(join(plan.evidence, "receipt.json"), `${JSON.stringify(clean, null, 2)}\n`, "utf8");
  return clean;
}

// ------------------------------------------------------------------------ main

async function firstLine(runner: Runner, cmd: string[], cwd?: string): Promise<string> {
  const binary = which(cmd[0]!);
  if (!binary) return "not on PATH";
  const result = await runner([binary, ...cmd.slice(1)], { timeoutS: 30, cwd });
  return (result.out || result.err).trim().split(/\r?\n/)[0] ?? "";
}

export async function main(argv: string[]): Promise<number> {
  if (!argv.length || argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  let options: Options;
  let server: string[];
  try {
    options = parseOptions(argv, {
      repo: REPO,
      workspaceRoot: join(dirname(statePath()), "trials"),
      now: new Date(),
    });
    server = serverCommand({ source: REPO });
  } catch (error) {
    console.error(`error: ${(error as Error).message}`);
    return 2;
  }
  const context: PlanContext = { repo: REPO, server };
  const plans = planRuns(options, context);
  const realHome = os.homedir();

  const bundle = server[1]!;
  const candidate = {
    commit: await firstLine(run, ["git", "rev-parse", "HEAD"], REPO),
    uncommittedChanges: (await firstLine(run, ["git", "status", "--porcelain"], REPO)) !== "",
    bundleSha256: createHash("sha256").update(readFileSync(bundle)).digest("hex"),
    harnessVersion: await firstLine(run, [options.harness, "--version"]),
  };

  console.log(`construkt blind trial - batch ${options.batch}`);
  console.log(
    `candidate: ${candidate.commit}${candidate.uncommittedChanges ? " plus uncommitted changes" : ""}`,
  );
  console.log(`bundle:    ${bundle} (sha256 ${candidate.bundleSha256.slice(0, 16)})`);
  console.log(`harness:   ${HARNESS_LABEL[options.harness]} ${candidate.harnessVersion}`);
  const inherited = inheritedSurface(realHome);
  console.log(
    `on this machine an agent that is not isolated would inherit: ${inherited.join("; ") || "nothing"}`,
  );
  console.log(
    `${plans.length} run${plans.length === 1 ? "" : "s"} planned, at most ${options.timeoutMs / 60_000} min each\n`,
  );
  for (const plan of plans) console.log(`${describePlan(plan, options)}\n`);

  if (!options.runLive) {
    console.log("Dry run: nothing was started and nothing was written.");
    console.log("To run it, add --run-live --authorization <file>.");
    return 0;
  }

  const runContext: RunContext = {
    ...context,
    options,
    realHome,
    realConfig: configPath(),
    baseEnv: process.env,
    runner: run,
    candidate,
  };
  const batchDir = join(options.out, options.batch);
  mkdirSync(batchDir, { recursive: true });
  copyFileSync(options.authorization!, join(batchDir, "authorization.txt"));
  const results: { id: string; outcome: string }[] = [];
  let status = 0;
  for (const plan of plans) {
    process.stdout.write(`${plan.id} ... `);
    try {
      const receipt = await executeRun(plan, runContext);
      results.push({ id: plan.id, outcome: receipt.outcome });
      console.log(receipt.outcome);
      // These cannot get better by trying again, and the last one must be looked at first.
      if (
        ["provider-quota", "authentication", "operator-state-changed"].includes(receipt.outcome)
      ) {
        console.log(
          `Stopping the batch: ${receipt.outcome}. See ${join(plan.evidence, "receipt.json")}`,
        );
        status = 1;
        break;
      }
    } catch (error) {
      console.log(`error: ${(error as Error).message}`);
      results.push({ id: plan.id, outcome: "driver-error" });
      status = 1;
      break;
    }
  }
  writeFileSync(
    join(batchDir, "summary.json"),
    `${JSON.stringify({ candidate, results }, null, 2)}\n`,
  );
  console.log(`\nReceipts: ${batchDir}`);
  return status;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
