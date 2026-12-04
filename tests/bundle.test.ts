/**
 * The shipped file, `dist/construkt.mjs`, run as a real process on Node and on Bun.
 *
 * Nothing is faked here: the machine is measured, the protocol goes over real
 * pipes, and the official client talks to it in both protocol eras.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { bundledPackages, notices } from "../scripts/notices.ts";
import { which } from "../src/proc.ts";
import { INSTRUCTIONS } from "../src/server.ts";
import { VERSION } from "../src/version.ts";

const BUNDLE = resolve(import.meta.dir, "..", "dist", "construkt.mjs");
const RUNTIMES = ["node", "bun"] as const;
const ERAS = ["legacy", "auto"] as const;
const MODERN = "2026-07-28";

if (!existsSync(BUNDLE)) throw new Error(`${BUNDLE} is missing; run: bun run build`);

let dir: string;
const closers: (() => Promise<void>)[] = [];

beforeEach(() => {
  // Resolved, because the child reports its working directory with links followed
  // (on macOS the temp directory sits behind one).
  dir = realpathSync(mkdtempSync(join(tmpdir(), "construkt-bundle-")));
});

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => {});
  // The server process has just exited; give Windows a moment to let go of its files.
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

/** The real executable: the tests run on Bun, and an npm-installed bun is a shim. */
function program(runtime: string): string {
  return runtime === "bun" ? process.execPath : which(runtime)!;
}

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.CONSTRUKT_CONFIG = join(dir, "config.toml");
  env.CONSTRUKT_STATE = join(dir, "history.db");
  // A harness running these tests puts its own session id here; the server would adopt it.
  for (const key of [
    "CONSTRUKT_SESSION",
    "CLAUDE_CODE_SESSION_ID",
    "COPILOT_AGENT_SESSION_ID",
    "CODEX_THREAD_ID",
    "OPENCODE_SESSION_ID",
    "GEMINI_SESSION_ID",
  ]) {
    delete env[key];
  }
  return env;
}

interface Exit {
  code: number | null;
  out: string;
  err: string;
  ms: number;
}

/** Run the bundle to completion, optionally feeding stdin and then closing it. */
function runBundle(runtime: string, args: string[], input?: string): Promise<Exit> {
  const started = performance.now();
  return new Promise((done, fail) => {
    const child = spawn(program(runtime), [BUNDLE, ...args], {
      env: childEnv(),
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    child.on("error", fail);
    child.on("close", (code) => done({ code, out, err, ms: performance.now() - started }));
    child.stdin.end(input ?? "");
  });
}

/** Send requests to `serve` one at a time, waiting for each answer, then close stdin. */
function converse(runtime: string, requests: object[]): Promise<Exit & { replies: unknown[] }> {
  const started = performance.now();
  return new Promise((done, fail) => {
    const child = spawn(program(runtime), [BUNDLE, "serve"], {
      env: childEnv(),
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const pending = [...requests];
    const replies: unknown[] = [];
    let out = "";
    let err = "";
    let seen = 0;
    const next = () => {
      const request = pending.shift();
      if (request) child.stdin.write(`${JSON.stringify(request)}\n`);
      else child.stdin.end();
    };
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      const lines = out.split("\n").slice(0, -1);
      while (seen < lines.length) {
        replies.push(JSON.parse(lines[seen++]!));
        next();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    child.on("error", fail);
    child.on("close", (code) => done({ code, out, err, replies, ms: performance.now() - started }));
    next();
  });
}

async function connect(runtime: string, mode: (typeof ERAS)[number]): Promise<Client> {
  const transport = new StdioClientTransport({
    command: program(runtime),
    args: [BUNDLE, "serve"],
    env: childEnv(),
    cwd: dir,
    stderr: "pipe",
  });
  const client = new Client(
    { name: "bundle-test", version: "1.0" },
    { versionNegotiation: { mode } },
  );
  await client.connect(transport);
  closers.push(() => client.close());
  return client;
}

interface TextResult {
  content: { type: string; text?: string }[];
  structuredContent?: unknown;
  isError?: boolean;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const reply = (await client.callTool({ name, arguments: args })) as TextResult;
  expect(reply.structuredContent).toBeUndefined();
  expect(reply.content.map((block) => block.type)).toEqual(["text"]);
  return reply.content[0]!.text ?? "";
}

const modernMeta = {
  "io.modelcontextprotocol/protocolVersion": MODERN,
  "io.modelcontextprotocol/clientInfo": { name: "raw-wire", version: "1.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

describe.each(RUNTIMES)("on %s", (runtime) => {
  // A machine without one of the runtimes still tests the other. CI has both.
  const present = runtime === "bun" || Boolean(which(runtime));
  if (!present && process.env.CI) throw new Error(`${runtime} is not on PATH`);
  const it = test.skipIf(!present);

  describe.each(ERAS)("%s connection", (mode) => {
    it("serves the whole surface and measures the real machine", async () => {
      const client = await connect(runtime, mode);
      const version = client.getNegotiatedProtocolVersion();
      if (mode === "auto") expect(version).toBe(MODERN);
      else expect(version).not.toBe(MODERN);
      expect(client.getServerVersion()).toMatchObject({ name: "construkt", version: VERSION });
      expect(client.getInstructions()).toBe(INSTRUCTIONS);

      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual([
        "orient",
        "discover",
        "config_get",
        "config_set",
        "walltime",
      ]);
      expect(tools[0]!.annotations?.readOnlyHint).toBe(false);
      expect(tools[0]!._meta?.["anthropic/alwaysLoad"]).toBe(true);
      expect(tools.every((tool) => tool.outputSchema === undefined)).toBe(true);

      const first = await call(client, "orient");
      expect(first).toMatch(
        /^orient - \w{3} \d{4}-\d\d-\d\d \d\d:\d\d:\d\d .*\(UTC[+-]\d\d:\d\d\)\n/,
      );
      // A virtual machine (as CI runners are) or a container adds a runs-in line first.
      expect(first).toMatch(/\nenv: \S.* \(this machine\)\n( {2}runs in: .+\n)? {2}os: /);
      expect(first).toMatch(/\n {2}cpu: .*load \d+%/);
      expect(first).toMatch(/\n {2}ram: \d/);
      expect(first).toContain("history: no earlier calls on this machine");
      expect(first).toContain("setup: not configured yet");
      expect(first.length).toBeLessThan(2000);

      const written = await call(client, "config_set", { changes: { "env.name": "forge" } });
      expect(written).toContain('env.name: (unset) -> "forge"');
      const second = await call(client, "orient", { sections: ["env", "history"] });
      expect(second).toStartWith("env: forge (this machine)");
      expect(second).toContain("history: 1 call in the last 24h");
      expect(second).toMatch(/\n {2}last: .* from bundle-test/);
      expect(second).not.toContain("setup:");

      const data = JSON.parse(await call(client, "orient", { sections: ["time"], format: "json" }));
      expect(Object.keys(data)).toEqual(["time", "configured", "notes"]);

      // The client sends no session id, so the server process owns the run.
      const started = await call(client, "orient", {
        sections: ["time"],
        task: "Bundle Build",
        state: "start",
      });
      expect(started).toContain("walltime: all projects (not in a repository) - nothing clocked");
      expect(started).toMatch(/\n {2}now: Bundle Build - started .* \(0s ago\)/);
      const done = await call(client, "orient", {
        sections: ["time"],
        task: "bundle build",
        state: "done",
      });
      expect(done).toMatch(/\n {2}done: bundle build - took \d+s, started /);
      expect(await call(client, "walltime", { task: "build" })).toMatch(
        /^walltime: all projects - "build" matches 1 task, 1 run, .*\n {2}bundle build - \d+s, 1 run/,
      );

      const { prompts } = await client.listPrompts();
      expect(prompts.map((prompt) => prompt.name)).toEqual(["orient"]);
      const skill = await client.readResource({ uri: "skill://construkt-setup/SKILL.md" });
      expect((skill.contents[0] as { text?: string }).text).toStartWith(
        "---\nname: construkt-setup\n",
      );
    }, 30_000);
  });

  it("answers a handshake on the wire, keeps stdout clean and exits when stdin closes", async () => {
    const run = await converse(runtime, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "raw-wire", version: "1.0" },
        },
      },
    ]);
    expect(run.code).toBe(0);
    expect(run.err).toBe("");
    expect(run.replies).toHaveLength(1);
    const reply = run.replies[0] as { id: number; result: Record<string, unknown> };
    expect(reply.id).toBe(1);
    expect(reply.result.protocolVersion).toBe("2025-06-18");
    expect(reply.result.instructions).toBe(INSTRUCTIONS);
    expect(reply.result.serverInfo).toMatchObject({ name: "construkt", version: VERSION });
    // Loose on purpose: this guards against a slow start, not against a slow runner.
    expect(run.ms).toBeLessThan(5000);
  }, 30_000);

  it("answers a 2026-07-28 request with no handshake at all", async () => {
    const run = await converse(runtime, [
      { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: modernMeta } },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "orient", arguments: { sections: ["time", "history"] }, _meta: modernMeta },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "orient", arguments: { sections: ["history"] }, _meta: modernMeta },
      },
      ...["start", "done"].map((state, index) => ({
        jsonrpc: "2.0",
        id: 4 + index,
        method: "tools/call",
        params: {
          name: "orient",
          arguments: { sections: ["time"], task: "wire build", state },
          _meta: modernMeta,
        },
      })),
    ]);
    expect(run.code).toBe(0);
    expect(run.err).toBe("");
    const [discover, first, second, , finished] = run.replies as {
      result: Record<string, unknown>;
    }[];
    expect(JSON.stringify(discover!.result)).toContain(MODERN);
    const text = (reply: { result: Record<string, unknown> }) =>
      (reply.result.content as { text: string }[])[0]!.text;
    expect(first!.result).not.toHaveProperty("structuredContent");
    expect(text(first!)).toStartWith("orient - ");
    // The client named itself only in the request's _meta, and the log has it.
    expect(text(second!)).toMatch(/history: 1 call in the last 24h\n {2}last: .* from raw-wire/);
    // Each request of this era may get its own built server; the run still belongs to the process.
    expect(text(finished!)).toMatch(/\n {2}done: wire build - took \d+s/);
  }, 30_000);

  it("prints the same snapshot from the command line", async () => {
    const text = await runBundle(runtime, ["orient", "--client", "hook-test"]);
    expect(text.code).toBe(0);
    expect(text.err).toBe("");
    expect(text.out).toStartWith("orient - ");
    expect(text.out).toMatch(/\nenv: \S.* \(this machine\)\n/);
    expect(text.out.length).toBeLessThan(10_000); // Claude Code's cap on hook output

    const json = await runBundle(runtime, [
      "orient",
      "-f",
      "json",
      "-s",
      "env,history",
      "--no-log",
    ]);
    const data = JSON.parse(json.out);
    expect(data.env.threads).toBeGreaterThanOrEqual(1);
    expect(data.history).toMatchObject({ count_24h: 1, rows: [{ client: "hook-test" }] });
    expect(data).not.toHaveProperty("time");

    const again = await runBundle(runtime, ["orient", "-s", "history", "--no-log"]);
    expect(again.out).toContain("history: 1 call in the last 24h");
  }, 30_000);

  it("clocks a task across command-line calls and looks it up", async () => {
    const task = ["orient", "-s", "time", "--task", "cli build", "--project", "demo"];
    const start = await runBundle(runtime, [...task, "--state", "start", "--note", "compiling"]);
    expect(start.out).toMatch(
      /\nwalltime: demo - nothing clocked before\n {2}now: cli build - .* - compiling/,
    );
    const done = await runBundle(runtime, [...task, "--state", "done"]);
    expect(done.out).toMatch(/\n {2}done: cli build - took \d+s, started /);
    const bad = await runBundle(runtime, [...task, "--state", "finish"]);
    expect([bad.code, bad.err.trim()]).toEqual([2, "--state must be one of: start, done, drop"]);

    const lookup = await runBundle(runtime, ["walltime", "build", "--project", "demo"]);
    expect(lookup.code).toBe(0);
    expect(lookup.out).toMatch(/^walltime: demo - "build" matches 1 task, 1 run, /);
    expect(lookup.out).toMatch(/\n {4}\d{4}-\d\d-\d\d \d\d:\d\d .* - \d+s - cli - compiling\n?$/);
    const elsewhere = await runBundle(runtime, ["walltime"]);
    expect(elsewhere.out).toContain("walltime: all projects - 1 task, 1 run");
  }, 30_000);

  it("edits and shows the config from the command line", async () => {
    const path = await runBundle(runtime, ["config", "path"]);
    expect(path.out.trim()).toBe(join(dir, "config.toml"));

    const set = await runBundle(runtime, ["config", "set", "env.name=forge", "history.show=3"]);
    expect(set.code).toBe(0);
    expect(set.out).toContain('env.name: (unset) -> "forge"');
    expect(set.out).toContain("history.show: (unset) -> 3");
    expect(readFileSync(join(dir, "config.toml"), "utf8")).toContain('name = "forge"');

    const refused = await runBundle(runtime, ["config", "set", "env.colour=red"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("refused: env.colour: unknown key");

    const show = await runBundle(runtime, ["config", "show"]);
    expect(show.out).toContain("status: editable");
    expect(show.out).toContain("show = 3");
  }, 30_000);

  it("reports usage errors, the version and a dry-run install plan", async () => {
    expect((await runBundle(runtime, ["--version"])).out.trim()).toBe(`construkt ${VERSION}`);
    const unknown = await runBundle(runtime, ["frobnicate"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("unknown command: frobnicate");
    const badFlag = await runBundle(runtime, ["orient", "--format", "yaml"]);
    expect(badFlag.code).toBe(2);
    expect((await runBundle(runtime, [])).code).toBe(2);

    const args = ["install", "cursor", "--scope", "project", "--dry-run", "--from", BUNDLE];
    const plan = await runBundle(runtime, args);
    expect(plan.code).toBe(0);
    expect(plan.out).toContain(`would set mcpServers.construkt in ${join(dir, ".cursor")}`);
    expect(plan.out).toContain("would copy the construkt-setup skill to");
    expect(existsSync(join(dir, ".cursor"))).toBe(false);

    const hook = await runBundle(runtime, ["install", "vscode", "--hook", "--dry-run"]);
    expect(hook.code).toBe(1);
    expect(hook.err).toContain("--hook is supported for:");
  }, 30_000);

  it("bridges PreToolUse hook stdin metadata into the next MCP orient call", async () => {
    const hooked = await runBundle(
      runtime,
      ["hook", "--client", "cursor"],
      '{"session_id":"sess-bridge-99","model":"claude-opus-5.5"}',
    );
    expect(hooked.code).toBe(0);
    // The hook only records; it never answers whether the tool may run.
    expect(hooked.out.trim()).toBe("{}");

    const run = await converse(runtime, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "orient",
          arguments: { sections: ["time"] },
          _meta: {
            ...modernMeta,
            "io.modelcontextprotocol/clientInfo": { name: "Cursor", version: "3.32" },
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "orient",
          arguments: { sections: ["history"] },
          _meta: {
            ...modernMeta,
            "io.modelcontextprotocol/clientInfo": { name: "Cursor", version: "3.32" },
          },
        },
      },
    ]);
    expect(run.code).toBe(0);
    const second = run.replies[1] as { result: { content: { text: string }[] } };
    expect(second.result.content[0]!.text).toContain(
      "from Cursor (claude-opus-5.5, session sess-bridge-99)",
    );
  }, 30_000);

  it("refuses to probe something that is not a host name", async () => {
    const probe = await runBundle(runtime, ["probe", "bad host;rm"]);
    expect(probe.code).toBe(1);
    expect(probe.out).toContain("cannot probe: host must be an ssh alias");
  }, 30_000);
});

test("THIRD_PARTY_NOTICES.md covers every package in the bundle and is current", () => {
  const bundle = readFileSync(BUNDLE, "utf8");
  expect(bundledPackages(bundle)).toContain("node_modules/@modelcontextprotocol/server");
  const file = readFileSync(resolve(import.meta.dir, "..", "THIRD_PARTY_NOTICES.md"), "utf8");
  // A stale file means a dependency changed: `bun run notices` writes it again.
  expect(file.replace(/\r\n/g, "\n")).toBe(notices(bundle));
});

for (const runtime of RUNTIMES) {
  test(`${runtime} stats reports absent state without creating it and returns JSON errors`, async () => {
    const state = join(dir, "history.db");
    const first = await runBundle(runtime, ["stats", "-f", "json"]);
    expect(first.code).toBe(0);
    expect(JSON.parse(first.out).exists).toBe(false);
    expect(existsSync(state)).toBe(false);
    writeFileSync(state, "invalid SQLite content");
    const invalid = await runBundle(runtime, ["stats", "-f", "json"]);
    expect(invalid.code).toBe(1);
    expect(JSON.parse(invalid.err).error).toContain("unavailable");
  }, 30_000);
}
