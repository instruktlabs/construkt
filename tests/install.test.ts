import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import { join, resolve } from "node:path";
import {
  addHookGroup,
  addSessionHook,
  HARNESSES,
  InstallError,
  install,
  mergeJsonEntry,
  serverCommand,
  shellCommandLine,
} from "../src/install.ts";
import type { Runner } from "../src/proc.ts";
import { result } from "./helpers.ts";

/** Every program is "installed"; nothing is looked up on the real PATH. */
const which = (name: string) => `/bin/${name}`;
const onlyNode = (name: string) => (name === "bun" ? undefined : `/bin/${name}`);
const nothing = () => undefined;

const BUNX = { command: "bunx", args: ["@instruktlabs/construkt", "serve"] };

/** Records harness CLI calls. `known` lists servers that `mcp get` should find. */
function fakeCli(known: string[] = []): { runner: Runner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: Runner = async (argv) => {
    const args = argv.slice(1);
    calls.push(args);
    if (args[0] === "mcp" && args[1] === "get") {
      return result({ code: known.includes(args[2] ?? "") ? 0 : 1 });
    }
    if (args.includes("--help")) return result({ out: OPENCODE_2_HELP });
    return result();
  };
  return { runner, calls: calls as string[][] };
}

/** What `opencode mcp add --help` prints, in part, by version. */
const OPENCODE_2_HELP =
  "USAGE\n  opencode mcp add [flags] <name> [<command...>]\nFLAGS\n  --global  Write to the global config";
const OPENCODE_1_HELP =
  "opencode mcp add [name]\n\nOptions:\n  --url  URL for a remote MCP server\n  --env  environment variable";

/** fakeCli's calls without the --help probes, which only decide how to install. */
const added = (calls: string[][]) => calls.filter((args) => !args.includes("--help"));

let tmp: string;
let home: string;
let cwd: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "construkt-"));
  home = join(tmp, "home");
  cwd = join(tmp, "project");
  mkdirSync(home);
  mkdirSync(cwd);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// biome-ignore lint/suspicious/noExplicitAny: tests reach into parsed JSON files freely
function read(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** A checkout directory that has been built: it holds dist/construkt.mjs. */
function builtCheckout(): { dir: string; bundle: string } {
  const dir = join(tmp, "checkout");
  mkdirSync(join(dir, "dist"), { recursive: true });
  const bundle = join(resolve(dir), "dist", "construkt.mjs");
  writeFileSync(bundle, "// stand-in bundle\n", "utf8");
  return { dir, bundle };
}

// ----------------------------------------------------------------- the command

describe("the server command", () => {
  test("default command is the published package through bunx", () => {
    expect(serverCommand({ which })).toEqual(["bunx", "@instruktlabs/construkt", "serve"]);
  });

  test("without bun the published package goes through npx", () => {
    const npx = process.platform === "win32" ? ["cmd", "/c", "npx"] : ["npx"];
    expect(serverCommand({ which: onlyNode })).toEqual([
      ...npx,
      "-y",
      "@instruktlabs/construkt",
      "serve",
    ]);
  });

  test("a directory source runs that checkout's bundle", () => {
    const { dir, bundle } = builtCheckout();
    expect(serverCommand({ source: dir, which })).toEqual(["bun", bundle, "serve"]);
    expect(serverCommand({ source: dir, verb: "orient", which: onlyNode })).toEqual([
      "node",
      bundle,
      "orient",
    ]);
  });

  test("a directory without a bundle says how to build it", () => {
    const dir = join(tmp, "unbuilt");
    mkdirSync(dir);
    expect(() => serverCommand({ source: dir, which })).toThrow(InstallError);
    expect(() => serverCommand({ source: dir, which })).toThrow("bun run build");
  });

  test("any other source goes through --package", () => {
    const url = "git+https://github.com/instruktlabs/construkt";
    expect(serverCommand({ source: url, which })).toEqual([
      "bunx",
      "--package",
      url,
      "construkt",
      "serve",
    ]);
    expect(serverCommand({ source: url, which: onlyNode }).slice(-5)).toEqual([
      "-y",
      "--package",
      url,
      "construkt",
      "serve",
    ]);
  });

  test("for a shell the bundle path is written with forward slashes, and npx skips cmd /c", () => {
    const { dir, bundle } = builtCheckout();
    const [runtime, path, verb] = serverCommand({ source: dir, forShell: true, which });
    expect([runtime, verb]).toEqual(["bun", "serve"]);
    expect(path).not.toContain("\\");
    expect(path).toBe(bundle.replaceAll("\\", "/"));
    // Git Bash mangles `/c` to `C:/`, so shell hooks invoke `npx` directly even on Windows.
    expect(serverCommand({ runtime: "node", verb: "orient", forShell: true, which })).toEqual([
      "npx",
      "-y",
      "@instruktlabs/construkt",
      "orient",
    ]);
    expect(shellCommandLine(["bun", "/Users/O'Brien (1)/$dir/construkt.mjs", "orient"])).toBe(
      "bun '/Users/O'\\''Brien (1)/$dir/construkt.mjs' orient",
    );
  });

  test("an explicit runtime is honored", () => {
    const { dir, bundle } = builtCheckout();
    expect(serverCommand({ source: dir, runtime: "node", which })).toEqual([
      "node",
      bundle,
      "serve",
    ]);
    expect(serverCommand({ runtime: "node", which }).slice(-4)).toEqual([
      "npx",
      "-y",
      "@instruktlabs/construkt",
      "serve",
    ]);
    expect(serverCommand({ runtime: "bun", which: nothing })).toEqual([
      "bunx",
      "@instruktlabs/construkt",
      "serve",
    ]);
  });

  test("an unknown runtime is refused", () => {
    expect(() => serverCommand({ runtime: "deno", which })).toThrow(InstallError);
  });
});

// ------------------------------------------------------------------ json files

describe("json files", () => {
  test("json merge keeps everything else and writes a backup", () => {
    const path = join(tmp, "mcp.json");
    const original = { mcpServers: { other: { command: "x", args: [] } }, theme: "dark" };
    writeFileSync(path, JSON.stringify(original), "utf8");
    const entry = { command: "bunx", args: ["@instruktlabs/construkt", "serve"] };

    expect(mergeJsonEntry(path, ["mcpServers", "construkt"], entry)).toContain(
      "added mcpServers.construkt",
    );
    expect(read(path)).toEqual({
      mcpServers: { other: { command: "x", args: [] }, construkt: entry },
      theme: "dark",
    });
    expect(read(join(tmp, "mcp.json.bak"))).toEqual(original);
    expect(mergeJsonEntry(path, ["mcpServers", "construkt"], entry)).toContain(
      "already up to date",
    );
  });

  test("a file with comments is left alone and the snippet is given", () => {
    const path = join(tmp, "settings.json");
    const text = '{\n  // my comment\n  "mcpServers": {}\n}\n';
    writeFileSync(path, text, "utf8");

    let caught: unknown;
    try {
      mergeJsonEntry(path, ["mcpServers", "construkt"], { command: "bunx" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(InstallError);
    const message = (caught as InstallError).message;
    expect(message).toContain("by hand");
    expect(message).toContain('"construkt"');
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(existsSync(join(tmp, "settings.json.bak"))).toBe(false);
  });

  test("session hook is appended without disturbing existing hooks", () => {
    const path = join(tmp, "settings.json");
    const mine = { matcher: "", hooks: [{ type: "command", command: "notify.ps1" }] };
    writeFileSync(path, JSON.stringify({ hooks: { SessionStart: [mine], Stop: [mine] } }), "utf8");
    const command = "bunx @instruktlabs/construkt orient --client claude-code-hook";

    expect(addSessionHook(path, command)).toContain("added");
    const data = read(path);
    expect(data.hooks.Stop).toEqual([mine]);
    expect(data.hooks.SessionStart[0]).toEqual(mine);
    expect(data.hooks.SessionStart[1]).toEqual({
      matcher: "startup|resume|clear|compact",
      hooks: [{ type: "command", command, timeout: 20 }],
    });

    // Running it again changes nothing; a new command replaces the old one in place.
    expect(addSessionHook(path, command)).toContain("already present");
    const changed = "node /opt/construkt/dist/construkt.mjs orient --client claude-code-hook";
    expect(addSessionHook(path, changed)).toContain("updated");
    const groups = read(path).hooks.SessionStart;
    expect(groups).toHaveLength(2);
    expect(groups[0]).toEqual(mine);
    expect(groups[1].hooks).toEqual([{ type: "command", command: changed, timeout: 20 }]);
  });
});

// ------------------------------------------------------------------- harnesses

describe("harnesses", () => {
  test("dry run describes every harness and touches nothing", async () => {
    const cli = fakeCli();
    for (const harness of HARNESSES) {
      const lines = await install(harness, { dryRun: true, runner: cli.runner, which, home, cwd });
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.every((line) => line.startsWith("would "))).toBe(true);
      expect(lines.some((line) => line.includes("construkt-setup"))).toBe(true);
    }
    expect(cli.calls).toEqual([]);
    expect(readdirSync(home)).toEqual([]);
    expect(readdirSync(cwd)).toEqual([]);
  });

  test("claude code uses its own cli and replaces an old entry", async () => {
    const cli = fakeCli(["construkt"]);
    await install("claude-code", { runner: cli.runner, which, home, cwd });

    expect(cli.calls[0]).toEqual(["mcp", "get", "construkt"]);
    expect(cli.calls[1]).toEqual(["mcp", "remove", "--scope", "user", "construkt"]);
    expect(cli.calls[2]?.slice(0, 5)).toEqual(["mcp", "add-json", "--scope", "user", "construkt"]);
    expect(JSON.parse(cli.calls[2]![5]!)).toEqual({ type: "stdio", ...BUNX });
    const skill = join(home, ".claude", "skills", "construkt-setup", "SKILL.md");
    expect(readFileSync(skill, "utf8")).toStartWith("---\nname: construkt-setup\n");
  });

  test("the harness cli is called by the path it was found at", async () => {
    const argvs: string[][] = [];
    const runner: Runner = async (argv) => {
      argvs.push([...argv]);
      return result({ out: argv.includes("--help") ? OPENCODE_2_HELP : "" });
    };
    await install("opencode", { runner, which, home, cwd, skill: false });
    expect(argvs).toEqual([
      ["/bin/opencode", "mcp", "add", "--help"],
      [
        "/bin/opencode",
        "mcp",
        "add",
        "--global",
        "construkt",
        "--",
        "bunx",
        "@instruktlabs/construkt",
        "serve",
      ],
    ]);
  });

  test("an OpenCode whose add command cannot take one gets the entry in its config file", async () => {
    // OpenCode 1.18.30 has no --global and asks for the command interactively.
    const calls: string[][] = [];
    const runner: Runner = async (argv) => {
      calls.push(argv.slice(1));
      return result({ out: argv.includes("--help") ? OPENCODE_1_HELP : "" });
    };
    const report = await install("opencode", { runner, which, home, cwd, skill: false });
    expect(calls).toEqual([["mcp", "add", "--help"]]);
    const file = join(home, ".config", "opencode", "opencode.json");
    expect(read(file).mcp.construkt).toEqual({
      type: "local",
      command: ["bunx", "@instruktlabs/construkt", "serve"],
      enabled: true,
    });
    expect(report[0]).toContain(file);

    // An existing .jsonc is kept, edited in place, and its other servers survive.
    rmSync(file);
    const jsonc = join(home, ".config", "opencode", "opencode.jsonc");
    writeFileSync(jsonc, JSON.stringify({ mcp: { other: { type: "local", command: ["x"] } } }));
    await install("opencode", { runner, which: withoutHarnessClis, home, cwd, skill: false });
    expect(Object.keys(read(jsonc).mcp)).toEqual(["other", "construkt"]);
    expect(existsSync(`${jsonc}.bak`)).toBe(true);
    expect(existsSync(file)).toBe(false);

    // A .jsonc with comments is refused cleanly without creating a stray .bak file.
    rmSync(`${jsonc}.bak`);
    const commented = '{\n  // user comment\n  "mcp": {}\n}\n';
    writeFileSync(jsonc, commented);
    await expect(
      install("opencode", { runner, which: withoutHarnessClis, home, cwd, skill: false }),
    ).rejects.toBeInstanceOf(InstallError);
    expect(readFileSync(jsonc, "utf8")).toBe(commented);
    expect(existsSync(`${jsonc}.bak`)).toBe(false);
  });

  test("codex gets the folder it is pointed at, which it will not create itself", async () => {
    const cli = fakeCli();
    await install("codex", { runner: cli.runner, which, home, cwd, skill: false });
    expect(existsSync(join(home, ".codex"))).toBe(true);
  });

  test("claude code project scope writes mcp json and hooks", async () => {
    const runner = fakeCli().runner;
    await install("claude-code", { scope: "project", hook: true, runner, which, home, cwd });

    expect(read(join(cwd, ".mcp.json")).mcpServers.construkt.command).toBe("bunx");
    const settings = read(join(cwd, ".claude", "settings.json"));
    const startHook = settings.hooks.SessionStart[0].hooks[0];
    expect(startHook.command).toBe(
      "bunx @instruktlabs/construkt orient --client claude-code-hook --hook-stdin",
    );
    const preHook = settings.hooks.PreToolUse[0];
    expect(preHook.matcher).toBe("mcp__construkt__(orient|walltime)");
    expect(preHook.hooks[0].command).toBe("bunx @instruktlabs/construkt hook --client claude-code");
    expect(existsSync(join(cwd, ".claude", "skills", "construkt-setup", "SKILL.md"))).toBe(true);
  });

  test("codex, cursor and gemini get their native hook schemas with --hook", async () => {
    const cli = fakeCli();
    await install("codex", { hook: true, runner: cli.runner, which, home, cwd, skill: false });
    // Codex keeps events under "hooks" in hooks.json, with timeouts in seconds.
    const codexHooks = read(join(home, ".codex", "hooks.json")).hooks;
    expect(codexHooks.SessionStart[0].hooks[0].command).toBe(
      "bunx @instruktlabs/construkt orient --client codex-hook --hook-stdin",
    );
    expect(codexHooks.PreToolUse[0].matcher).toBe("mcp__construkt__(orient|walltime)");
    expect(codexHooks.PreToolUse[0].hooks[0]).toMatchObject({
      command: "bunx @instruktlabs/construkt hook --client codex",
      timeout: 5,
    });

    await install("cursor", {
      scope: "project",
      hook: true,
      runner: cli.runner,
      which,
      home,
      cwd,
      skill: false,
    });
    const cursorHooks = read(join(cwd, ".cursor", "hooks.json"));
    expect(cursorHooks.version).toBe(1);
    expect(cursorHooks.hooks.sessionStart[0].command).toBe(
      "bunx @instruktlabs/construkt orient --client cursor-hook --hook-stdin --hook-format cursor",
    );
    // No beforeMCPExecution: Cursor runs it for every server's tools, and wants a
    // permission answer for each, which is not construkt's to give.
    expect(cursorHooks.hooks).not.toHaveProperty("beforeMCPExecution");

    await install("gemini", {
      scope: "project",
      hook: true,
      runner: cli.runner,
      which,
      home,
      cwd,
      skill: false,
    });
    const geminiSettings = read(join(cwd, ".gemini", "settings.json"));
    expect(geminiSettings.hooks.BeforeTool[0].matcher).toBe("mcp_construkt_(orient|walltime)");
    // Gemini CLI takes the timeout in milliseconds.
    expect(geminiSettings.hooks.BeforeTool[0].hooks[0]).toMatchObject({
      command: "bunx @instruktlabs/construkt hook --client gemini",
      timeout: 5000,
    });
  });

  test("claude code user install succeeds even if mcp get matched a project entry", async () => {
    const calls: string[][] = [];
    const runner: Runner = async (argv) => {
      const args = argv.slice(1);
      calls.push(args);
      if (args[1] === "remove") return result({ code: 1, err: "No user-scoped MCP server found" });
      return result();
    };
    await install("claude-code", { runner, which, home, cwd, skill: false });
    expect(calls.map((c) => c[1])).toEqual(["get", "remove", "add-json"]);
  });

  test("codex and opencode use their own add commands", async () => {
    const cli = fakeCli();
    const options = { runner: cli.runner, which, home, cwd };
    await install("codex", options);
    await install("opencode", options);
    await install("opencode", { ...options, scope: "project", skill: false });

    expect(added(cli.calls)).toEqual([
      ["mcp", "get", "construkt"],
      ["mcp", "add", "construkt", "--", "bunx", "@instruktlabs/construkt", "serve"],
      ["mcp", "add", "--global", "construkt", "--", "bunx", "@instruktlabs/construkt", "serve"],
      ["mcp", "add", "construkt", "--", "bunx", "@instruktlabs/construkt", "serve"],
    ]);
    expect(existsSync(join(home, ".agents", "skills", "construkt-setup", "SKILL.md"))).toBe(true);
  });

  // Bun is installed, but no harness has a command line tool of its own.
  const withoutHarnessClis = (name: string) =>
    name === "bun" || name === "bunx" ? which(name) : undefined;

  const shapes: [string, string, string, string, Record<string, unknown>][] = [
    ["cursor", "user", ".cursor/mcp.json", "mcpServers", { type: "stdio" }],
    ["cursor", "project", ".cursor/mcp.json", "mcpServers", { type: "stdio" }],
    ["gemini", "user", ".gemini/settings.json", "mcpServers", {}],
    ["antigravity", "user", ".gemini/config/mcp_config.json", "mcpServers", {}],
    ["vscode", "user", ".copilot/mcp-config.json", "mcpServers", { type: "stdio", tools: ["*"] }],
    ["vscode", "project", ".vscode/mcp.json", "servers", { type: "stdio" }],
  ];

  test.each(shapes)(
    "%s at %s scope gets the documented entry shape in %s",
    async (harness, scope, file, key, extra) => {
      const runner = fakeCli().runner;
      await install(harness, { scope, runner, which: withoutHarnessClis, home, cwd });
      const base = scope === "user" ? home : cwd;
      expect(read(join(base, file))[key].construkt).toEqual({ ...BUNX, ...extra });
    },
  );

  test("antigravity and cline use their own add commands when their cli is installed", async () => {
    const cli = fakeCli();
    const options = { runner: cli.runner, which, home, cwd };
    await install("antigravity", options);
    await install("cline", options);

    expect(cli.calls).toEqual([
      ["mcp", "add", "construkt", "--", "bunx", "@instruktlabs/construkt", "serve"],
      ["mcp", "add", "construkt", "--yes", "--", "bunx", "@instruktlabs/construkt", "serve"],
    ]);
    // Both share the setup manual. Antigravity also gets its runtime trigger.
    expect(existsSync(join(home, ".agents", "skills", "construkt-setup", "SKILL.md"))).toBe(true);
    expect(
      existsSync(join(home, ".gemini", "config", "skills", "construkt-orient", "SKILL.md")),
    ).toBe(true);
  });

  test("cline without its cli gets an entry in its settings file", async () => {
    await install("cline", { runner: fakeCli().runner, which: withoutHarnessClis, home, cwd });
    const settings = read(join(home, ".cline", "data", "settings", "cline_mcp_settings.json"));
    expect(settings.mcpServers.construkt).toEqual({ transport: { ...BUNX, type: "stdio" } });
  });

  test("antigravity and cline have no project scope", async () => {
    for (const harness of ["antigravity", "cline"]) {
      const attempt = install(harness, { scope: "project", which, home, cwd });
      await expect(attempt).rejects.toThrow("use --scope user");
    }
  });

  test("a missing harness cli gives the command to run by hand", async () => {
    const cli = fakeCli();
    const attempt = install("codex", { runner: cli.runner, which: nothing, home, cwd });
    await expect(attempt).rejects.toBeInstanceOf(InstallError);
    await expect(attempt).rejects.toThrow("Run this yourself: codex mcp add construkt");
    expect(cli.calls).toEqual([]);
  });

  test("unsupported combinations are refused before anything changes", async () => {
    const refused: [string, { scope?: string; hook?: boolean }][] = [
      ["codex", { scope: "project" }],
      ["vscode", { hook: true }],
      ["nope", {}],
    ];
    for (const [harness, options] of refused) {
      const attempt = install(harness, { ...options, runner: fakeCli().runner, which, home, cwd });
      await expect(attempt).rejects.toBeInstanceOf(InstallError);
    }
    expect(readdirSync(home)).toEqual([]);
  });

  test("from a checkout is used for both server and hook", async () => {
    const { dir, bundle } = builtCheckout();
    const runner = fakeCli().runner;
    await install("claude-code", {
      scope: "project",
      hook: true,
      source: dir,
      runner,
      which,
      home,
      cwd,
    });

    const entry = read(join(cwd, ".mcp.json")).mcpServers.construkt;
    expect(entry).toEqual({ type: "stdio", command: "bun", args: [bundle, "serve"] });
    const settings = read(join(cwd, ".claude", "settings.json"));
    const command: string = settings.hooks.SessionStart[0].hooks[0].command;
    expect(command).toStartWith("bun ");
    expect(command).toEndWith(" orient --client claude-code-hook --hook-stdin");
    // Claude Code runs hooks through Git Bash on Windows, which strips backslashes.
    expect(command).not.toContain("\\");
    expect(command).toContain(bundle.replaceAll("\\", "/"));
  });
});

test("upgrading the owned matcher preserves unrelated hooks and is idempotent", () => {
  const path = join(tmp, "hooks.json");
  const command = "bunx @instruktlabs/construkt hook --client codex";
  const old = "mcp__construkt__orient";
  const matcher = "mcp__construkt__(orient|walltime)";
  writeFileSync(
    path,
    JSON.stringify({
      hooks: { PreToolUse: [{ matcher: old, hooks: [{ command }, { command: "custom audit" }] }] },
    }),
  );
  for (let i = 0; i < 2; i++) addHookGroup(path, ["hooks", "PreToolUse"], matcher, command, "hook");
  expect(
    read(path).hooks.PreToolUse.map((g: { matcher: string; hooks: { command: string }[] }) => [
      g.matcher,
      g.hooks.map((h) => h.command),
    ]),
  ).toEqual([
    [old, ["custom audit"]],
    [matcher, [command]],
  ]);
});
test("runtime skill installs only in the lazy harness's own skills directory", async () => {
  const opts = { home, cwd, runner: fakeCli().runner, which: () => undefined };
  for (const [harness, scope, dest] of [
    ["antigravity", "user", join(home, ".gemini", "config", "skills")],
    ["opencode", "project", join(cwd, ".opencode", "skills")],
    ["opencode", "user", join(home, ".config", "opencode", "skills")],
  ] as const) {
    const trigger = join(dest, "construkt-orient", "SKILL.md");
    await install(harness, { ...opts, scope, dryRun: true });
    expect(existsSync(trigger)).toBe(false);
    await install(harness, { ...opts, scope, skill: false });
    expect(existsSync(trigger)).toBe(false);
    await install(harness, { ...opts, scope });
    expect(readFileSync(trigger, "utf8")).toContain("name: construkt-orient");
  }
  expect(existsSync(join(home, ".agents", "skills", "construkt-orient"))).toBe(false);
});
