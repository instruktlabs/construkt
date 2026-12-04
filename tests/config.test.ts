import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { applyChanges, ConfigError, configPath, describe, load, statePath } from "../src/config.ts";

const SPEC_CONFIG = `[env]
name = "forge"                 # defaults to the hostname
notes = "Primary workstation. Run GPU jobs here."
disks = ["/", "/data"]         # default: all real mounts
gpu = "auto"                   # auto | nvidia | none

[user]
name = "Matthew"
notes = """
Anything an agent should know about you.
"""

[time]
timezone = "auto"              # or an IANA name such as "America/New_York"

[output]
sections = ["time", "env", "remotes", "user", "history"]

[remotes]
timeout_s = 2
cache_s = 60

[[remotes.host]]
name = "mini"
via = "ssh"                    # uses your ssh config and agent
host = "mini"                  # ssh alias, hostname or Tailscale name
notes = "Mac mini, always on."

[[remotes.host]]
name = "rack1"
via = "ssh"
host = "rack1"

[history]
keep = 200                     # rows retained
show = 2                       # rows printed by orient

[server]
lock = false                   # true disables config_set
`;

const ENV_KEYS = ["CONSTRUKT_CONFIG", "CONSTRUKT_STATE"] as const;

let dir: string;
let path: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "construkt-"));
  path = join(dir, "nested", "config.toml");
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(dir, { recursive: true, force: true });
});

function write(target: string, text: string): void {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text, "utf8");
}

const read = (target: string) => readFileSync(target, "utf8");

const count = (text: string, needle: string) => text.split(needle).length - 1;

/** Runs `act`, which must throw a ConfigError, and returns its message. */
function refusal(act: () => unknown): string {
  try {
    act();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  throw new Error("expected a ConfigError, but nothing was thrown");
}

// ---------------------------------------------------------------------- load

test("walltime keep and show load, validate and can be set", () => {
  expect([load(path).walltime_keep, load(path).walltime_show]).toEqual([2000, 3]);
  write(path, "[walltime]\nkeep = 0\nshow = 99\n");
  const cfg = load(path);
  expect(cfg.walltime_keep).toBe(0);
  expect(cfg.problems).toEqual(["walltime.show: must be a whole number from 0 to 20"]);
  expect(applyChanges({ "walltime.show": 5 }, path)).toEqual(["walltime.show: 99 -> 5"]);
  expect(refusal(() => applyChanges({ "walltime.keep": -1 }, path))).toContain(
    "walltime.keep: must be a whole number from 0 to 50000",
  );
});

test("missing file gives defaults", () => {
  const cfg = load(path);
  expect([cfg.exists, cfg.problems, cfg.hosts]).toEqual([false, [], []]);
  expect([cfg.env_gpu, cfg.timezone, cfg.remotes_timeout_s, cfg.history_keep]).toEqual([
    "auto",
    "auto",
    2,
    2000,
  ]);
});

test("the spec example loads cleanly", () => {
  write(path, SPEC_CONFIG);
  const cfg = load(path);
  expect(cfg.problems).toEqual([]);
  expect(cfg.exists).toBe(true);
  expect(cfg.env_name).toBe("forge");
  expect(cfg.env_disks).toEqual(["/", "/data"]);
  expect(cfg.user_notes).toBe("Anything an agent should know about you.");
  expect(cfg.hosts.map((h) => [h.name, h.host, h.os, h.notes])).toEqual([
    ["mini", "mini", "posix", "Mac mini, always on."],
    ["rack1", "rack1", "posix", ""],
  ]);
});

test("bad values become problems and keep defaults", () => {
  write(
    path,
    '[env]\ngpu = "amd"\nextra = 1\n[remotes]\ntimeout_s = 900\n[bogus]\nx = 1\n' +
      '[history]\nkeep = true\n[time]\ntimezone = "Mars/Olympus"\n',
  );
  const cfg = load(path);
  expect(cfg.env_gpu).toBe("auto");
  expect(cfg.remotes_timeout_s).toBe(2);
  expect(cfg.history_keep).toBe(2000);
  const joined = cfg.problems.join("\n");
  for (const expected of [
    "env.gpu:",
    "env.extra: unknown key",
    "remotes.timeout_s:",
    "bogus:",
    "history.keep:",
    "time.timezone:",
  ]) {
    expect(joined).toContain(expected);
  }
});

test("invalid TOML is reported, not raised", () => {
  write(path, "[env\nname = ");
  const cfg = load(path);
  expect(cfg.exists).toBe(true);
  expect(cfg.problems[0]).toContain("not valid TOML");
});

test("env override sets the config path", () => {
  process.env.CONSTRUKT_CONFIG = join(dir, "x.toml");
  expect(configPath()).toBe(join(dir, "x.toml"));
});

test("env override sets the state path", () => {
  process.env.CONSTRUKT_STATE = join(dir, "x.db");
  expect(statePath()).toBe(join(dir, "x.db"));
});

for (const host of ["-oProxyCommand=evil", "a b", "host;rm", "", "$(x)", "a`b`"]) {
  const label = JSON.stringify(host);
  test(`ssh hosts that could inject options or commands are rejected (${label})`, () => {
    write(path, `[[remotes.host]]\nname = "x"\nhost = "${host}"\n`);
    const cfg = load(path);
    expect(cfg.hosts).toEqual([]);
    expect(cfg.problems[0]).toContain("remotes.host.x.host");
  });
}

// ---------------------------------------------------------------------- edit

test("first change creates the file", () => {
  const report = applyChanges(
    { "env.name": "forge", "user.notes": "Prefers uv.\nUses PowerShell." },
    path,
  );
  expect(report[0]).toBe('env.name: (unset) -> "forge"');
  expect(report.at(-1)).toBe(`created ${path}`);
  const cfg = load(path);
  expect(cfg.problems).toEqual([]);
  expect([cfg.env_name, cfg.user_notes]).toEqual(["forge", "Prefers uv.\nUses PowerShell."]);
});

test("comments and layout survive an edit", () => {
  write(path, SPEC_CONFIG);
  applyChanges({ "env.name": "anvil", "history.show": 3 }, path);
  const text = read(path);
  expect(text).toContain('name = "anvil"                 # defaults to the hostname');
  expect(text).toContain("show = 3                       # rows printed by orient");
  expect(count(text, "#")).toBe(count(SPEC_CONFIG, "#"));
  expect(load(path).problems).toEqual([]);
});

test("null removes a key", () => {
  write(path, SPEC_CONFIG);
  applyChanges({ "env.notes": null }, path);
  expect(load(path).env_notes).toBe("");
  expect(read(path)).not.toContain("Primary workstation");
});

const INVALID_CHANGES: [label: string, changes: Record<string, unknown>, message: string][] = [
  ["unknown scalar key", { "env.colour": "red" }, "unknown key"],
  ["value outside the choices", { "env.gpu": "amd" }, "must be one of"],
  ["negative count", { "history.keep": -1 }, "whole number"],
  ["notes too long", { "user.notes": "x".repeat(2001) }, "at most 2000"],
  ["server key", { "server.lock": true }, "by hand"],
  ["bad remote name", { "remotes.host.bad name.host": "h" }, "letters, digits"],
  ["unknown remote field", { "remotes.host.mini.colour": "red" }, "unknown field"],
  ["ssh option as host", { "remotes.host.mini.host": "-oProxyCommand=x" }, "ssh alias"],
  ["removing a missing remote", { "remotes.host.ghost": null }, "no remote named"],
  ["prototype key", { toString: null }, "unknown key"],
  ["control char in disks", { "env.disks": ["/\nbad"] }, "mount points"],
];

for (const [label, changes, message] of INVALID_CHANGES) {
  test(`invalid changes are refused and nothing is written (${label})`, () => {
    write(path, SPEC_CONFIG);
    const error = refusal(() => applyChanges({ "env.name": "should-not-land", ...changes }, path));
    expect(error).toContain(message);
    expect(read(path)).toBe(SPEC_CONFIG);
  });
}

test("an empty change set is refused", () => {
  expect(refusal(() => applyChanges({}, path))).toContain("non-empty");
  expect(existsSync(path)).toBe(false);
});

test("lock disables every change", () => {
  const locked = SPEC_CONFIG.replace("lock = false", "lock = true");
  write(path, locked);
  expect(refusal(() => applyChanges({ "env.name": "x" }, path))).toContain("locked");
  expect(read(path)).toBe(locked);
});

test("remotes can be added, changed and removed by name", () => {
  write(path, SPEC_CONFIG);
  const report = applyChanges(
    {
      "remotes.host.hub": { host: "user@hub.tail.ts.net", os: "windows" },
      "remotes.host.mini.notes": "Moved to the closet.",
      "remotes.host.rack1": null,
    },
    path,
  );
  expect(report).toEqual([
    "remotes.host.hub: added",
    'remotes.host.mini.notes: "Mac mini, always on." -> "Moved to the closet."',
    "remotes.host.rack1: removed",
  ]);
  const cfg = load(path);
  expect(cfg.problems).toEqual([]);
  expect(cfg.hosts.map((h) => [h.name, h.host, h.os, h.notes])).toEqual([
    ["mini", "mini", "posix", "Moved to the closet."],
    ["hub", "user@hub.tail.ts.net", "windows", ""],
  ]);
});

test("a single field creates a remote whose host defaults to its name", () => {
  applyChanges({ "remotes.host.mini.notes": "Always on." }, path);
  const host = load(path).hosts[0];
  expect([host?.name, host?.host, host?.via, host?.notes]).toEqual([
    "mini",
    "mini",
    "ssh",
    "Always on.",
  ]);
});

test("control characters are stripped from notes", () => {
  applyChanges({ "env.notes": "ok\x1b[31m red\x00" }, path);
  expect(load(path).env_notes).toBe("ok[31m red");
});

test("null fields inside a remote or storage object are omitted instead of crashing TOML", () => {
  applyChanges(
    {
      "remotes.host.mini": { host: "mini", notes: null },
      "storage.remote.gdrive": { target: "gdrive:", notes: null },
    },
    path,
  );
  const cfg = load(path);
  expect(cfg.problems).toEqual([]);
  expect(cfg.hosts[0]).toMatchObject({ name: "mini", host: "mini", notes: "" });
  expect(cfg.stores[0]).toMatchObject({ name: "gdrive", target: "gdrive:", notes: "" });
});

test("a failed write leaves no temp files", () => {
  write(path, SPEC_CONFIG);
  refusal(() => applyChanges({ "env.gpu": "amd" }, path));
  expect(readdirSync(dirname(path))).toEqual(["config.toml"]);
});

// ------------------------------------------------------------------ describe

test("describe reports path, state, keys and file", () => {
  let text = describe(path);
  expect(text).toContain(`config file: ${path}`);
  expect(text).toContain("no config file yet");
  expect(text).toContain("  user.notes");
  expect(text).not.toContain("server.lock");
  write(path, SPEC_CONFIG.replace("lock = false", "lock = true"));
  text = describe(path);
  expect(text).toContain("status: locked");
  expect(text).toContain('name = "forge"');
});
