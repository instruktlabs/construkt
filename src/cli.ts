#!/usr/bin/env node
/**
 * Command line entry point: `construkt orient`, `construkt serve`, and friends.
 *
 * The same core answers the CLI and the MCP server, so a session start hook that
 * runs `construkt orient` prints exactly what the orient tool returns.
 */

import { parseArgs } from "node:util";
import { applyChanges, ConfigError, configPath, describe, load as loadConfig } from "./config.ts";
import { candidates, discover } from "./discover.ts";
import { Store } from "./history.ts";
import { HARNESSES, InstallError, install, RUNTIMES } from "./install.ts";
import { probeReport, SshProber } from "./remotes.ts";
import { serve } from "./server.ts";
import { orient } from "./snapshot.ts";
import { StorageProber } from "./storage.ts";
import { LocalSystem } from "./system.ts";
import { VERSION } from "./version.ts";

const USAGE = `usage: construkt <command> [options]

Tells an agent where it is running: machine, load, reachable hosts, user, date and local time.

commands:
  orient    print the snapshot
              -s, --sections <list>  comma separated: time,env,remotes,storage,user,history
              -f, --format <fmt>     text (default) or json
              --fresh                re-check hosts and storage instead of using kept answers
              --detail               every disk with free space, each host and target in full
              --client <name>        name recorded in the invocation log (default: cli)
              --no-log               do not record this call
  serve     run the MCP server over stdio
  probe <host>
            test whether a host is reachable over ssh
              --timeout <seconds>    connect timeout (default: 5)
  discover  list the ssh hosts and cloud storage that could be added to the config,
            from your ssh config, Tailscale and rclone; contacts nothing
              --test                 also test each one and print the change that adds it
  config path | show | set <key=value>...
            show or change the config file; a value is JSON or a plain string
  install <harness>
            register the server and copy the setup skill into a harness:
            ${HARNESSES.join(", ")}
              --scope <scope>        user (default) or project
              --from <source>        a checkout directory, a built bundle, or a package
                                     spec, instead of the published package
              --runtime <name>       ${RUNTIMES.join(" or ")} (default: bun when installed)
              --hook                 claude-code only: add a SessionStart hook that
                                     prints the snapshot
              --no-skill             do not copy the setup skill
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

async function cmdOrient(args: string[]): Promise<number> {
  const { values } = parse(args, {
    sections: { type: "string", short: "s" },
    format: { type: "string", short: "f", default: "text" },
    client: { type: "string", default: process.env.CONSTRUKT_CLIENT || "cli" },
    fresh: { type: "boolean", default: false },
    detail: { type: "boolean", default: false },
    "no-log": { type: "boolean", default: false },
  });
  if (values.format !== "text" && values.format !== "json") {
    throw new UsageError("--format must be text or json");
  }
  const sections = (values.sections ?? "").split(",").filter((item) => item.trim());
  const store = new Store();
  print(
    await orient(sections.length > 0 ? sections : undefined, values.format, {
      client: values.client,
      // A one-shot call waits for disk kinds, so its first output has them.
      system: new LocalSystem(undefined, undefined, { background: false }),
      store,
      prober: new SshProber(undefined, store),
      storage: new StorageProber(undefined, store),
      fresh: values.fresh,
      detail: values.detail,
      record: !values["no-log"],
    }),
  );
  return 0;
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
      case "orient":
        return await cmdOrient(rest);
      case "serve":
        if (rest.length > 0) throw new UsageError("serve takes no arguments");
        await serve();
        return 0;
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
