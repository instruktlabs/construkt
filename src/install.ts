/**
 * `construkt install <harness>`: register the MCP server and copy the setup skill.
 *
 * Each harness is handled the least invasive way available:
 *
 * - Where the harness has its own `mcp add` command (Claude Code, Codex, OpenCode,
 *   Antigravity, Cline),
 *   that command is used, so the harness writes its own config in its own format.
 * - Otherwise one key is merged into the harness's JSON file. Everything else in
 *   the file is kept, a `.bak` copy is written first, and a file that is not plain
 *   JSON (comments, for example) is left alone and the snippet is printed instead.
 *
 * `--dry-run` builds the same plan and prints it without touching anything.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { homeDir } from "./config.ts";
import { which as findOnPath, ok, type Runner, run } from "./proc.ts";
import { NAME, SKILL, skillText, TRIGGER_SKILL, triggerSkillText } from "./server.ts";
import { PACKAGE } from "./version.ts";

export const HARNESSES = [
  "claude-code",
  "codex",
  "gemini",
  "antigravity",
  "cursor",
  "vscode",
  "opencode",
  "cline",
] as const;
export const HOOK_HARNESSES = ["claude-code", "codex", "cursor", "gemini"] as const;
export const RUNTIMES = ["bun", "node"] as const;
export const BUNDLE = "construkt.mjs";
const HOOK_MATCHER = "startup|resume|clear|compact";
const HOOK_MARKER = "construkt";

/** The install could not be done. The message says what to do by hand. */
export class InstallError extends Error {}

export interface Step {
  describe: string;
  apply: () => Promise<string | undefined> | string | undefined;
}

type Json = Record<string, unknown>;
type Which = (name: string) => string | undefined;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------- the command

export interface CommandOptions {
  /** A checkout directory, a built bundle, or a package spec for bunx/npx. */
  source?: string;
  verb?: string;
  /** "bun" or "node". Default: bun when it is on PATH, else node. */
  runtime?: string;
  /** Write paths with forward slashes, for command lines a harness passes to a shell. */
  forShell?: boolean;
  which?: Which;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function expandHome(path: string): string {
  return path === "~" || /^~[\\/]/.test(path) ? join(homeDir(), path.slice(1)) : path;
}

/** The bundle a local source points at, or undefined when the source is a package spec. */
function localBundle(source: string): string | undefined {
  const path = resolve(expandHome(source));
  if (isDirectory(path)) {
    const bundle = [join(path, "dist", BUNDLE), join(path, BUNDLE)].find(existsSync);
    if (!bundle) {
      throw new InstallError(`${path} has no dist/${BUNDLE}. Build it first with: bun run build`);
    }
    return bundle;
  }
  return existsSync(path) && /\.[cm]?js$/.test(path) ? path : undefined;
}

/**
 * How a harness should launch construkt.
 *
 * No source: the published package, through bunx or npx. A checkout directory or
 * a bundle file: that file, run directly. Anything else (a git URL, a pinned
 * version): bunx or npx with that package spec.
 *
 * `forShell` is for command lines a harness passes to a shell, such as hooks.
 * Claude Code runs hooks through Git Bash on Windows, which strips backslashes
 * from an unquoted path, so the path is written with forward slashes.
 */
export function serverCommand(options: CommandOptions = {}): string[] {
  const { source, verb = "serve", forShell = false, which = findOnPath } = options;
  const runtime = options.runtime ?? (which("bun") ? "bun" : "node");
  if (!(RUNTIMES as readonly string[]).includes(runtime)) {
    throw new InstallError(`runtime must be one of: ${RUNTIMES.join(", ")}`);
  }
  const bundle = source ? localBundle(source) : undefined;
  if (bundle) return [runtime, forShell ? bundle.replace(/\\/g, "/") : bundle, verb];

  // The published package by default; with a spec, that package's `construkt` command.
  const spec = source ? ["--package", source, NAME] : [PACKAGE];
  if (runtime === "bun") return ["bunx", ...spec, verb];
  // On Windows npx is a .cmd file, which most harnesses cannot start directly;
  // inside a POSIX shell (such as Claude Code's Git Bash hooks), `cmd /c` is
  // mangled to `C:/`, whereas `npx` runs directly via Node's shell shim.
  const npx = process.platform === "win32" && !forShell ? ["cmd", "/c", "npx"] : ["npx"];
  return [...npx, "-y", ...spec, verb];
}

/** Quote for display; paths with spaces get double quotes. */
function quote(arg: string): string {
  if (arg.includes('"')) return `'${arg}'`;
  return arg === "" || arg.includes(" ") ? `"${arg}"` : arg;
}

export function commandLine(argv: readonly string[]): string {
  return argv.map(quote).join(" ");
}

/** POSIX shell quoting for hook command lines (handles spaces, quotes, parens, $). */
function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export function shellCommandLine(argv: readonly string[]): string {
  return argv.map(shellQuote).join(" ");
}

// ------------------------------------------------------------------ json files

function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${basename(path)}-${process.pid}-${Date.now()}.tmp`);
  try {
    writeFileSync(temp, text, "utf8");
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function loadJson(path: string, snippet: Json): Json {
  let text: string;
  try {
    text = readFileSync(path, "utf8").replace(/^﻿/, "");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  if (!text.trim()) return {};
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new InstallError(
      `${path} is not plain JSON (${(error as Error).message}), so it was left ` +
        `untouched. Add this to it by hand:\n${JSON.stringify(snippet, null, 2)}`,
    );
  }
  if (!isObject(data))
    throw new InstallError(`${path} does not hold a JSON object; left untouched.`);
  return data;
}

function backup(path: string): void {
  if (existsSync(path)) copyFileSync(path, `${path}.bak`);
}

function writeJson(path: string, data: Json): void {
  backup(path);
  atomicWrite(path, `${JSON.stringify(data, null, 2)}\n`);
}

/** Set data[keys[0]]...[keys[-1]] = entry, keeping everything else. */
export function mergeJsonEntry(path: string, keys: string[], entry: Json): string {
  const snippet = keys.reduceRight<Json>((inner, key) => ({ [key]: inner }), entry);
  const data = loadJson(path, snippet);
  let node = data;
  for (const key of keys.slice(0, -1)) {
    node[key] ??= {};
    const child = node[key];
    if (!isObject(child))
      throw new InstallError(`${path}: "${key}" is not an object; left untouched.`);
    node = child;
  }
  const last = keys[keys.length - 1]!;
  const before = node[last];
  if (isDeepStrictEqual(before, entry)) return `${path}: already up to date`;
  node[last] = entry;
  writeJson(path, data);
  return `${path}: ${before === undefined ? "added" : "updated"} ${keys.join(".")}`;
}

/**
 * Add or update a hook group in a Claude/Codex/Gemini-style JSON hooks file, at
 * `rootKeys` (`["hooks", event]` in all three). Claude Code and Codex take the
 * timeout in seconds, Gemini CLI in milliseconds.
 */
export function addHookGroup(
  path: string,
  rootKeys: string[],
  matcher: string,
  command: string,
  verb: "orient" | "hook",
  timeoutUnit: "s" | "ms" = "s",
): string {
  const seconds = verb === "orient" ? 20 : 5;
  const hook = {
    type: "command",
    command,
    timeout: timeoutUnit === "ms" ? seconds * 1000 : seconds,
  };
  const group = matcher ? { matcher, hooks: [hook] } : { hooks: [hook] };
  const snippet = rootKeys.reduceRight<Json>((inner, key) => ({ [key]: inner }), [
    group,
  ] as unknown as Json);
  const data = loadJson(path, snippet);
  let container = data;
  for (const key of rootKeys.slice(0, -1)) {
    container[key] ??= {};
    const child = container[key];
    if (!isObject(child))
      throw new InstallError(`${path}: "${key}" is not an object; left untouched.`);
    container = child;
  }
  const event = rootKeys[rootKeys.length - 1]!;
  container[event] ??= [];
  const groups = container[event];
  if (!Array.isArray(groups)) {
    throw new InstallError(`${path}: "${rootKeys.join(".")}" is not a list; left untouched.`);
  }
  const verbPattern = new RegExp(`\\b${verb}\\b`);
  for (const existing of groups) {
    const items = isObject(existing) && Array.isArray(existing.hooks) ? existing.hooks : [];
    for (const item of items) {
      if (!isObject(item)) continue;
      const line = String(item.command ?? "");
      if (!line.includes(HOOK_MARKER) || !verbPattern.test(line)) continue;
      if (isObject(existing) && existing.matcher !== (matcher || undefined)) {
        // A user's other hooks must keep their original matcher.
        if (items.length === 1) {
          if (matcher) existing.matcher = matcher;
          else delete existing.matcher;
          item.command = command;
        } else {
          items.splice(items.indexOf(item), 1);
          groups.push(group);
        }
        writeJson(path, data);
        return `${path}: updated the ${event} hook`;
      }
      if (line === command) return `${path}: ${event} hook already present`;
      item.command = command;
      writeJson(path, data);
      return `${path}: updated the ${event} hook`;
    }
  }
  groups.push(group);
  writeJson(path, data);
  return `${path}: added a ${event} hook`;
}

/** Append a Claude Code SessionStart hook that prints the snapshot into context. */
export function addSessionHook(path: string, command: string): string {
  return addHookGroup(path, ["hooks", "SessionStart"], HOOK_MATCHER, command, "orient");
}

/** Add or update a hook entry in Cursor's `hooks.json` (`version: 1`, `hooks.<event>`). */
export function addCursorHook(
  path: string,
  event: string,
  command: string,
  verb: "orient" | "hook",
): string {
  const entry = { command, timeout: verb === "orient" ? 20 : 5 };
  const data = loadJson(path, { version: 1, hooks: { [event]: [entry] } });
  data.version ??= 1;
  data.hooks ??= {};
  if (!isObject(data.hooks)) {
    throw new InstallError(`${path}: "hooks" is not an object; left untouched.`);
  }
  data.hooks[event] ??= [];
  const list = data.hooks[event];
  if (!Array.isArray(list)) {
    throw new InstallError(`${path}: "hooks.${event}" is not a list; left untouched.`);
  }
  const verbPattern = new RegExp(`\\b${verb}\\b`);
  for (const item of list) {
    if (!isObject(item)) continue;
    const line = String(item.command ?? "");
    if (!line.includes(HOOK_MARKER) || !verbPattern.test(line)) continue;
    if (line === command) return `${path}: ${event} hook already present`;
    item.command = command;
    writeJson(path, data);
    return `${path}: updated the ${event} hook`;
  }
  list.push(entry);
  writeJson(path, data);
  return `${path}: added a ${event} hook`;
}

// ----------------------------------------------------------------------- skill

/** Write the bundled setup skill into a harness's skills directory. */
export function copySkill(destRoot: string): string {
  const target = join(destRoot, SKILL);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "SKILL.md"), skillText(), "utf8");
  return `${target}: skill copied`;
}

/** Write the tiny runtime trigger skill (lazy harnesses only: Antigravity, OpenCode). */
export function copyTriggerSkill(destRoot: string): string {
  const target = join(destRoot, TRIGGER_SKILL);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "SKILL.md"), triggerSkillText(), "utf8");
  return `${target}: trigger skill copied`;
}

// ------------------------------------------------------------------ harnesses

export interface PlanOptions {
  scope?: string;
  source?: string;
  runtime?: string;
  hook?: boolean;
  skill?: boolean;
  home?: string;
  cwd?: string;
  runner?: Runner;
  which?: Which;
}

/** The ordered steps an install would take. Nothing is done until a step is applied. */
export function plan(harness: string, options: PlanOptions = {}): Step[] {
  const { scope = "user", source, runtime, hook = false, skill = true } = options;
  const { runner = run, which = findOnPath } = options;
  if (!(HARNESSES as readonly string[]).includes(harness)) {
    throw new InstallError(`unknown harness "${harness}". Choose from: ${HARNESSES.join(", ")}`);
  }
  if (scope !== "user" && scope !== "project") {
    throw new InstallError('scope must be "user" or "project"');
  }
  const home = options.home ?? homeDir();
  const cwd = options.cwd ?? process.cwd();
  const user = scope === "user";
  const base = user ? home : cwd;
  const argv = serverCommand({ source, runtime, which });
  const [command, ...args] = argv as [string, ...string[]];
  const stdio = { type: "stdio", command, args };
  const bare = { command, args };
  let skillRoot = join(base, ".agents", "skills");
  let triggerSkillRoot: string | undefined;
  const steps: Step[] = [];

  const cli = async (cmd: string[], what: string, timeoutS = 60): Promise<string> => {
    const binary = which(cmd[0]!);
    if (!binary) {
      throw new InstallError(
        `\`${cmd[0]}\` is not on PATH. Run this yourself: ${commandLine(cmd)}`,
      );
    }
    const result = await runner([binary, ...cmd.slice(1)], { timeoutS });
    if (!ok(result)) {
      const detail = (result.err || result.out).trim().split(/\r?\n/).filter(Boolean).pop();
      throw new InstallError(`${what} failed: ${detail ?? `exit ${result.code}`}`);
    }
    return `${what}: done`;
  };
  const cliHas = async (cmd: string[]): Promise<boolean> => {
    const binary = which(cmd[0]!);
    return Boolean(binary) && ok(await runner([binary!, ...cmd.slice(1)], { timeoutS: 30 }));
  };
  const jsonStep = (path: string, keys: string[], entry: Json) => {
    steps.push({
      describe: `set ${keys.join(".")} in ${path} to ${JSON.stringify(entry)}`,
      apply: () => mergeJsonEntry(path, keys, entry),
    });
  };

  if (hook && !(HOOK_HARNESSES as readonly string[]).includes(harness)) {
    throw new InstallError(
      `--hook is supported for: ${HOOK_HARNESSES.join(", ")}. For other harnesses, ` +
        "call `construkt hook --client <harness>` from your plugin or lifecycle script.",
    );
  }

  const orientHook = (extra: string[]) =>
    shellCommandLine([
      ...serverCommand({ source, runtime, which, verb: "orient", forShell: true }),
      ...extra,
    ]);
  const bridgeHook = (extra: string[]) =>
    shellCommandLine([
      ...serverCommand({ source, runtime, which, verb: "hook", forShell: true }),
      ...extra,
    ]);

  if (harness === "claude-code") {
    skillRoot = join(base, ".claude", "skills");
    if (user) {
      const add = ["claude", "mcp", "add-json", "--scope", "user", NAME, JSON.stringify(stdio)];
      steps.push({
        describe: `run: ${commandLine(add)}`,
        apply: async () => {
          if (await cliHas(["claude", "mcp", "get", NAME])) {
            // `mcp get` also matches project/local entries, so ignore a missing user-scope entry.
            const binary = which("claude");
            if (binary) {
              await runner([binary, "mcp", "remove", "--scope", "user", NAME], { timeoutS: 30 });
            }
          }
          return cli(add, "claude mcp add-json");
        },
      });
    } else {
      jsonStep(join(cwd, ".mcp.json"), ["mcpServers", NAME], stdio);
    }
    if (hook) {
      const settings = join(base, ".claude", "settings.json");
      const startLine = orientHook(["--client", "claude-code-hook", "--hook-stdin"]);
      const preLine = bridgeHook(["--client", "claude-code"]);
      steps.push({
        describe: `add a SessionStart hook to ${settings} that runs: ${startLine}`,
        apply: () => addSessionHook(settings, startLine),
      });
      steps.push({
        describe: `add a PreToolUse hook to ${settings} that runs: ${preLine}`,
        apply: () =>
          addHookGroup(
            settings,
            ["hooks", "PreToolUse"],
            `mcp__${NAME}__(orient|walltime)`,
            preLine,
            "hook",
          ),
      });
    }
  }

  if (harness === "codex") {
    if (!user) throw new InstallError("codex has no project-level MCP config; use --scope user");
    const add = ["codex", "mcp", "add", NAME, "--", ...argv];
    // Codex reads CODEX_HOME when it is set, and refuses to run at all if that
    // folder does not exist yet (measured with 0.172.0 on Linux).
    const codexHome = (options.home ? undefined : process.env.CODEX_HOME) || join(home, ".codex");
    steps.push({
      describe: `run: ${commandLine(add)}`,
      apply: async () => {
        mkdirSync(codexHome, { recursive: true });
        // Codex rewrites its whole config file when it adds a server (key order
        // and number formats in other entries change), so keep a copy first.
        backup(join(codexHome, "config.toml"));
        if (await cliHas(["codex", "mcp", "get", NAME])) {
          await cli(["codex", "mcp", "remove", NAME], "remove the old entry");
        }
        return cli(add, "codex mcp add");
      },
    });
    if (hook) {
      const hooksFile = join(codexHome, "hooks.json");
      const startLine = orientHook(["--client", "codex-hook", "--hook-stdin"]);
      const preLine = bridgeHook(["--client", "codex"]);
      // Codex keeps events under "hooks" in hooks.json, and runs a new or changed
      // hook only after the user trusts it with /hooks.
      const trust = " (Codex runs it once you trust it with /hooks)";
      steps.push({
        describe: `add a SessionStart hook to ${hooksFile} that runs: ${startLine}${trust}`,
        apply: () =>
          `${addHookGroup(hooksFile, ["hooks", "SessionStart"], "", startLine, "orient")}${trust}`,
      });
      steps.push({
        describe: `add a PreToolUse hook to ${hooksFile} that runs: ${preLine}${trust}`,
        apply: () =>
          `${addHookGroup(hooksFile, ["hooks", "PreToolUse"], `mcp__${NAME}__(orient|walltime)`, preLine, "hook")}${trust}`,
      });
    }
  } else if (harness === "opencode") {
    const add = ["opencode", "mcp", "add", ...(user ? ["--global"] : []), NAME, "--", ...argv];
    // OpenCode keeps its config in ~/.config/opencode on every platform. Every
    // version seen keeps servers under mcp.<name>; only the CLI differs: 2.4.2
    // takes the command after --, while 1.18.30 has no --global and prompts instead.
    const configDir = user
      ? join(
          (options.home ? undefined : process.env.XDG_CONFIG_HOME) || join(home, ".config"),
          "opencode",
        )
      : cwd;
    // OpenCode hides MCP instructions/tools behind its search tool; keep the tiny
    // trigger inside OpenCode's own skills folder so it never leaks into Codex.
    triggerSkillRoot = user ? join(configDir, "skills") : join(cwd, ".opencode", "skills");
    const file =
      ["opencode.json", "opencode.jsonc"].map((name) => join(configDir, name)).find(existsSync) ??
      join(configDir, "opencode.json");
    const entry = { type: "local", command: argv, enabled: true };
    steps.push({
      describe: `run: ${commandLine(add)}, or where that OpenCode has no --global, set mcp.${NAME} in ${file}`,
      apply: async () => {
        const binary = which("opencode");
        const help = binary
          ? await runner([binary, "mcp", "add", "--help"], { timeoutS: 30 })
          : undefined;
        if (help && ok(help) && `${help.out}${help.err}`.includes("--global")) {
          return cli(add, "opencode mcp add");
        }
        return mergeJsonEntry(file, ["mcp", NAME], entry);
      },
    });
  } else if (harness === "gemini") {
    const settings = join(base, ".gemini", "settings.json");
    jsonStep(settings, ["mcpServers", NAME], bare);
    if (hook) {
      const preLine = bridgeHook(["--client", "gemini"]);
      steps.push({
        describe: `add a BeforeTool hook to ${settings} that runs: ${preLine}`,
        apply: () =>
          addHookGroup(
            settings,
            ["hooks", "BeforeTool"],
            `mcp_${NAME}_(orient|walltime)`,
            preLine,
            "hook",
            "ms",
          ),
      });
    }
  } else if (harness === "antigravity") {
    if (!user) throw new InstallError("antigravity is configured per user; use --scope user");
    // The CLI (agy) and the desktop app read this one file. Put the tiny runtime
    // trigger in Antigravity's own global skills folder so it never leaks into Codex.
    triggerSkillRoot = join(home, ".gemini", "config", "skills");
    const path = join(home, ".gemini", "config", "mcp_config.json");
    if (which("agy")) {
      const add = ["agy", "mcp", "add", NAME, "--", ...argv];
      steps.push({
        describe: `run: ${commandLine(add)}`,
        apply: () => {
          backup(path);
          return cli(add, "agy mcp add");
        },
      });
    } else {
      jsonStep(path, ["mcpServers", NAME], bare);
    }
  } else if (harness === "cline") {
    if (!user) throw new InstallError("cline is configured per user; use --scope user");
    const path = join(home, ".cline", "data", "settings", "cline_mcp_settings.json");
    if (which("cline")) {
      const add = ["cline", "mcp", "add", NAME, "--yes", "--", ...argv];
      steps.push({
        describe: `run: ${commandLine(add)}`,
        apply: () => {
          backup(path);
          return cli(add, "cline mcp add");
        },
      });
    } else {
      jsonStep(path, ["mcpServers", NAME], { transport: stdio });
    }
  } else if (harness === "cursor") {
    jsonStep(join(base, ".cursor", "mcp.json"), ["mcpServers", NAME], stdio);
    if (hook) {
      const hooksFile = join(base, ".cursor", "hooks.json");
      const startLine = orientHook([
        "--client",
        "cursor-hook",
        "--hook-stdin",
        "--hook-format",
        "cursor",
      ]);
      // Only sessionStart. Cursor's beforeMCPExecution cannot be limited to one
      // server: it would start construkt on every MCP call, and its answer is a
      // permission decision for each of them, which is not construkt's to make.
      steps.push({
        describe: `add a sessionStart hook to ${hooksFile} that runs: ${startLine}`,
        apply: () => addCursorHook(hooksFile, "sessionStart", startLine, "orient"),
      });
    }
  } else if (harness === "vscode") {
    if (user) {
      const entry = { ...stdio, tools: ["*"] };
      jsonStep(join(home, ".copilot", "mcp-config.json"), ["mcpServers", NAME], entry);
    } else {
      jsonStep(join(cwd, ".vscode", "mcp.json"), ["servers", NAME], stdio);
    }
  }

  if (skill) {
    steps.push({
      describe: `copy the ${SKILL} skill to ${join(skillRoot, SKILL)}`,
      apply: () => copySkill(skillRoot),
    });
    if (triggerSkillRoot) {
      const dest = triggerSkillRoot;
      steps.push({
        describe: `copy the ${TRIGGER_SKILL} trigger skill to ${join(dest, TRIGGER_SKILL)}`,
        apply: () => copyTriggerSkill(dest),
      });
    }
  }
  return steps;
}

/** Run (or with dryRun, only describe) the install. Returns report lines. */
export async function install(
  harness: string,
  options: PlanOptions & { dryRun?: boolean } = {},
): Promise<string[]> {
  const steps = plan(harness, options);
  if (options.dryRun) return steps.map((step) => `would ${step.describe}`);
  const report: string[] = [];
  for (const step of steps) report.push((await step.apply()) ?? step.describe);
  return report;
}
