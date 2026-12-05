#!/usr/bin/env node

/**
 * Command line entry point: `construkt orient`, `construkt serve`, and friends.
 *
 * The same core answers the CLI and the MCP server, so a session start hook that
 * runs `construkt orient` prints exactly what the orient tool returns.
 */

import { parseArgs } from "node:util";
import { callerFromEnv, mergeCaller, parseHookPayload } from "./caller.ts";
import { applyChanges, ConfigError, configPath, describe, load as loadConfig } from "./config.ts";
import { deviceCommand } from "./connect.ts";
import { candidates, discover } from "./discover.ts";
import { Store } from "./history.ts";
import { HARNESSES, HOOK_HARNESSES, InstallError, install, RUNTIMES } from "./install.ts";
import { probeReport, SshProber } from "./remotes.ts";
import { serve } from "./server.ts";
import { orient, statsLookup, walltimeLookup } from "./snapshot.ts";
import { StorageProber } from "./storage.ts";
import { LocalSystem } from "./system.ts";
import { VERSION } from "./version.ts";
import { TASK_KIND_FILTERS, TASK_KINDS, TASK_STATES } from "./walltime.ts";

const USAGE = `usage: construkt <command> [options]

Tells an agent where it is running: machine, load, reachable hosts, user, date and local time.

commands:
  coordinator serve [--port N] | invite <name|--local> | revoke <name|--local>
            run a private loopback coordinator or manage a device credential
  connect --profile PATH [--enroll --port N]
            serve device-aware MCP over stdio, or enroll with a code on stdin
  orient    print the snapshot
              -s, --sections <list>  comma separated: time,env,remotes,storage,user,history,
                                     walltime (storage without env includes local disks)
              -f, --format <fmt>     text (default) or json
              --fresh                re-check hosts and storage instead of using kept answers
              --detail               every disk with free space, each host and target in full
              --task <name>          the development task to clock: start, check in on, finish
              --kind <kind>          milestone (a specific task) or work (default, a repeated workflow)
              --state <state>        start, done or drop (default: check in)
              --note <text>          one line (up to 240 chars) on status or drop reason
              --project <name>       file the task under this project, not the detected one
              --client <name>        harness/client name in the invocation log (default: cli)
              --model <name>         active model name recorded in the invocation log
              --session <id>         session ID recorded in the invocation log
              --hook-stdin           read session_id/model JSON from stdin (lifecycle hooks)
              --hook-format <fmt>    text (default) or cursor (JSON additional_context)
              --no-log               do not record this call
  serve     run the MCP server over stdio
              --client <name>        fallback harness/client name when MCP omits clientInfo
              --model <name>         default model name recorded in the invocation log
              --session <id>         default session ID recorded in the invocation log
  hook      record PreToolUse/BeforeTool hook context from stdin JSON for the next orient/walltime call
              --client <name>        harness name (claude-code, codex, cursor, gemini, ...)
              --model <name>         active model name (overrides stdin)
              --session <id>         active session ID (overrides stdin)
  walltime [task]
            how long clocked tasks took; with a name, every run of the tasks it matches
              --project <name>       a project, or all (default: this repository's)
              --kind <kind>          work, milestone, or all (default)
              --limit <n>            at most this many tasks, or runs (default: 20)
  stats     summarize persisted call history, clients, sections and repeated task medians
              -f, --format <fmt>     text (default) or json
  probe <host>
            test whether a host is reachable over ssh
              --timeout <seconds>    connect timeout (default: 5)
  discover  list the ssh hosts and cloud storage that could be added to the config,
            from your ssh config, Tailscale and rclone; contacts nothing
              --test                 also test each one and print the change that adds it
  config path | show | set <key=value>...
            show or change the config file; a value is JSON or a plain string
  install <harness>
            register the server and copy skills into a harness:
            ${HARNESSES.join(", ")}
              --scope <scope>        user (default) or project
              --from <source>        a checkout directory, a built bundle, or a package
                                     spec, instead of the published package
              --runtime <name>       ${RUNTIMES.join(" or ")} (default: bun when installed)
              --hook                 add lifecycle hooks (${HOOK_HARNESSES.join(", ")})
              --no-skill             do not copy skill files
              --dry-run              print what would change, do nothing

  -h, --help      show this help
  -V, --version   show the version
`;

class UsageError extends Error {}

const print = (text: string) => process.stdout.write(`${text}\n`);
const complain = (text: string) => process.stderr.write(`${text}\n`);

function parse<T extends NonNullable<Parameters<typeof parseArgs>[0]>["options"]>(
  args: string[],
  options: T,
  allowPositionals = false,
) {
  try {
    return parseArgs({ args, options, allowPositionals, strict: true });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

/** Read piped stdin up to 64 KiB with a short deadline so an interactive TTY never hangs. */
function readHookStdin(timeoutMs = 250): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.removeListener("data", onData);
      process.stdin.removeListener("end", finish);
      process.stdin.removeListener("error", finish);
      process.stdin.pause();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total <= 65_536) chunks.push(buf);
      else finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    process.stdin.on("data", onData);
    process.stdin.once("end", finish);
    process.stdin.once("error", finish);
    process.stdin.resume();
  });
}

async function cmdOrient(args: string[]): Promise<number> {
  const { values } = parse(args, {
    sections: { type: "string", short: "s" },
    format: { type: "string", short: "f", default: "text" },
    client: { type: "string" },
    model: { type: "string" },
    session: { type: "string" },
    "hook-stdin": { type: "boolean", default: false },
    "hook-format": { type: "string", default: "text" },
    fresh: { type: "boolean", default: false },
    detail: { type: "boolean", default: false },
    "no-log": { type: "boolean", default: false },
    task: { type: "string" },
    kind: { type: "string" },
    state: { type: "string" },
    note: { type: "string" },
    project: { type: "string" },
  });
  if (values.format !== "text" && values.format !== "json") {
    throw new UsageError("--format must be text or json");
  }
  if (values.state !== undefined && !(TASK_STATES as readonly string[]).includes(values.state)) {
    throw new UsageError(`--state must be one of: ${TASK_STATES.join(", ")}`);
  }
  if (values.kind !== undefined && !(TASK_KINDS as readonly string[]).includes(values.kind)) {
    throw new UsageError(`--kind must be one of: ${TASK_KINDS.join(", ")}`);
  }
  if (values["hook-format"] !== "text" && values["hook-format"] !== "cursor") {
    throw new UsageError("--hook-format must be text or cursor");
  }
  const hook = values["hook-stdin"] ? parseHookPayload(await readHookStdin()) : undefined;
  const caller = mergeCaller(
    { client: values.client, model: values.model, session: values.session },
    hook,
    callerFromEnv(),
    { client: "cli" },
  );
  const sections = (values.sections ?? "").split(",").filter((item) => item.trim());
  const store = new Store();
  const output = await orient(sections.length > 0 ? sections : undefined, values.format, {
    client: caller.client,
    model: caller.model,
    session: caller.session,
    // A one-shot call waits for disk kinds, so its first output has them.
    system: new LocalSystem(undefined, undefined, { background: false }),
    store,
    prober: new SshProber(undefined, store),
    storage: new StorageProber(undefined, store),
    fresh: values.fresh,
    detail: values.detail,
    record: !values["no-log"],
    task: values.task,
    kind: values.kind,
    state: values.state,
    note: values.note,
    project: values.project,
    cwd: hook?.cwd,
  });
  print(
    values["hook-format"] === "cursor" ? JSON.stringify({ additional_context: output }) : output,
  );
  return 0;
}

async function cmdServe(args: string[]): Promise<number> {
  const { values } = parse(args, {
    client: { type: "string" },
    model: { type: "string" },
    session: { type: "string" },
  });
  const caller = mergeCaller({
    client: values.client,
    model: values.model,
    session: values.session,
  });
  await serve(caller);
  return 0;
}

async function cmdHook(args: string[]): Promise<number> {
  const { values } = parse(args, {
    client: { type: "string" },
    model: { type: "string" },
    session: { type: "string" },
  });
  const payload = parseHookPayload(await readHookStdin());
  const caller = mergeCaller(
    { client: values.client, model: values.model, session: values.session },
    payload,
    callerFromEnv(),
  );
  if (caller.client || caller.model || caller.session) {
    try {
      new Store().recordPendingContext(new Date(), { ...caller, cwd: payload.cwd });
    } catch {
      // Never block an agent tool call if the state store is unavailable.
    }
  }
  // An empty object: the hook only records, and never decides whether the tool may run.
  print("{}");
  return 0;
}

function cmdWalltime(args: string[]): number {
  const { values, positionals } = parse(
    args,
    {
      project: { type: "string" },
      kind: { type: "string", default: "all" },
      limit: { type: "string", default: "20" },
    },
    true,
  );
  const limit = Number(values.limit);
  if (
    positionals.length > 1 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    !(TASK_KIND_FILTERS as readonly string[]).includes(values.kind)
  ) {
    throw new UsageError(
      "usage: construkt walltime [task] [--project <name|all>] [--kind <work|milestone|all>] [--limit <n>]",
    );
  }
  print(
    walltimeLookup(new Store(), loadConfig(), {
      task: positionals[0],
      project: values.project,
      kind: values.kind,
      limit,
    }),
  );
  return 0;
}

function cmdStats(args: string[]): number {
  const { values } = parse(args, { format: { type: "string", short: "f", default: "text" } });
  if (values.format !== "text" && values.format !== "json") {
    throw new UsageError("--format must be text or json");
  }
  try {
    print(statsLookup(new Store(), loadConfig(), { format: values.format }));
    return 0;
  } catch (error) {
    const message = `stats: unavailable (${error instanceof Error ? error.message : error})`;
    complain(values.format === "json" ? JSON.stringify({ error: message }) : message);
    return 1;
  }
}

async function cmdProbe(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, { timeout: { type: "string", default: "5" } }, true);
  const timeoutS = Number(values.timeout);
  if (positionals.length !== 1 || !(timeoutS > 0)) {
    throw new UsageError("usage: construkt probe <host> [--timeout <seconds>]");
  }
  const report = await probeReport(positionals[0]!, { prober: new SshProber(), timeoutS });
  print(report);
  return report.split("\n")[0]!.includes(" - up (") ? 0 : 1;
}

async function cmdDiscover(args: string[]): Promise<number> {
  const { values } = parse(args, { test: { type: "boolean", default: false } });
  const cfg = loadConfig();
  if (!values.test) {
    print(await discover(cfg, {}));
    return 0;
  }
  // Typed by the person whose machines these are, so every candidate is tested.
  const found = await candidates();
  const listed = new Set(cfg.hosts.map((host) => host.host));
  const hosts = found.hosts
    .filter((host) => !host.skip && ![host.host, ...host.aliases].some((name) => listed.has(name)))
    .map((host) => host.host);
  const storage = found.stores
    .filter((store) => !cfg.stores.some((entry) => entry.target === store.target))
    .map((store) => store.target);
  if (hosts.length + storage.length === 0) {
    print("nothing new to test: every host and storage found is already in the config");
    return 0;
  }
  print(
    await discover(cfg, { hosts, storage, prober: new SshProber(), stores: new StorageProber() }),
  );
  return 0;
}

function cmdConfig(args: string[]): number {
  const [action, ...pairs] = args;
  if (action === "path" && pairs.length === 0) {
    print(configPath());
    return 0;
  }
  if (action === "show" && pairs.length === 0) {
    print(describe());
    return 0;
  }
  if (action !== "set" || pairs.length === 0) {
    throw new UsageError("usage: construkt config path | show | set <key=value>...");
  }
  const changes: Record<string, unknown> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at < 0) throw new UsageError(`expected key=value, got: ${pair}`);
    const raw = pair.slice(at + 1);
    try {
      changes[pair.slice(0, at).trim()] = JSON.parse(raw);
    } catch {
      changes[pair.slice(0, at).trim()] = raw;
    }
  }
  try {
    print(applyChanges(changes).join("\n"));
    return 0;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    complain(`refused: ${error.message}`);
    return 1;
  }
}

async function cmdInstall(args: string[]): Promise<number> {
  const { values, positionals } = parse(
    args,
    {
      scope: { type: "string", default: "user" },
      from: { type: "string" },
      runtime: { type: "string" },
      hook: { type: "boolean", default: false },
      "no-skill": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
    true,
  );
  if (positionals.length !== 1) {
    throw new UsageError(`usage: construkt install <harness>, one of: ${HARNESSES.join(", ")}`);
  }
  try {
    const report = await install(positionals[0]!, {
      dryRun: values["dry-run"],
      scope: values.scope,
      source: values.from,
      runtime: values.runtime,
      hook: values.hook,
      skill: !values["no-skill"],
    });
    print(report.join("\n"));
    if (!values["dry-run"]) {
      print("Restart the harness, or reconnect its MCP servers, to pick up the change.");
    }
    return 0;
  } catch (error) {
    if (!(error instanceof InstallError)) throw error;
    complain(`not installed: ${error.message}`);
    return 1;
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "coordinator":
      case "connect":
        try {
          return await deviceCommand(command, rest);
        } catch (e) {
          complain(String(e));
          return 1;
        }
      case "orient":
        return await cmdOrient(rest);
      case "serve":
        return await cmdServe(rest);
      case "hook":
        return await cmdHook(rest);
      case "walltime":
        return cmdWalltime(rest);
      case "stats":
        return cmdStats(rest);
      case "probe":
        return await cmdProbe(rest);
      case "discover":
        return await cmdDiscover(rest);
      case "config":
        return cmdConfig(rest);
      case "install":
        return await cmdInstall(rest);
      case "-V":
      case "--version":
        print(`construkt ${VERSION}`);
        return 0;
      case "-h":
      case "--help":
        print(USAGE);
        return 0;
      default:
        complain(command ? `unknown command: ${command}\n\n${USAGE}` : USAGE);
        return 2;
    }
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    complain(error.message);
    return 2;
  }
}

// Set rather than call exit, so pending output is flushed and the server keeps running.
process.exitCode = await main();
