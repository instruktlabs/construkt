/**
 * The MCP surface, driven through the official client in both protocol eras.
 *
 * The server runs in this process behind the same `serveStdio` entry that
 * production uses, over a linked in-memory transport, so the machine and ssh can
 * be faked. tests/bundle.test.ts repeats the essentials against the real file.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { callerFromEnv, callerFromMeta, normalizeFamily, parseHookPayload } from "../src/caller.ts";
import { Store } from "../src/history.ts";
import type { Runner } from "../src/proc.ts";
import { SshProber } from "../src/remotes.ts";
import {
  buildServer,
  INSTRUCTIONS,
  loadSkillCatalog,
  ORIENT_DESCRIPTION,
  ORIENT_PROMPT,
  type ServerParts,
} from "../src/server.ts";
import { env, fakeSystem, result } from "./helpers.ts";

const ERAS = ["legacy", "auto"] as const;
type Era = (typeof ERAS)[number];

let dir: string;
const closers: (() => Promise<void>)[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "construkt-server-"));
  process.env.CONSTRUKT_CONFIG = join(dir, "config.toml");
  process.env.CONSTRUKT_STATE = join(dir, "history.db");
});

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => {});
  delete process.env.CONSTRUKT_CONFIG;
  delete process.env.CONSTRUKT_STATE;
  rmSync(dir, { recursive: true, force: true });
});

async function connect(mode: Era, parts: ServerParts = {}): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(() => buildServer({ system: fakeSystem, ...parts }), {
    transport: serverSide,
  });
  const client = new Client(
    { name: "test-harness", version: "1.0" },
    { versionNegotiation: { mode } },
  );
  await client.connect(clientSide);
  closers.push(async () => {
    await client.close();
    await handle.close();
  });
  return client;
}

interface TextResult {
  content: { type: string; text?: string }[];
  structuredContent?: unknown;
  isError?: boolean;
}

/** Call a tool and insist on the text-only contract. */
async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const reply = (await client.callTool({ name, arguments: args })) as TextResult;
  expect(reply.structuredContent).toBeUndefined();
  expect(reply.content.map((block) => block.type)).toEqual(["text"]);
  return { text: reply.content[0]!.text ?? "", isError: reply.isError === true };
}

const MAC_PROBE =
  "construkt_probe=1\nkernel=Darwin\nos=macOS 15.1\ncpu=Apple M4 Pro\nthreads=14\n" +
  "mem_total_kb=50331648\nload1=0.70\nconstrukt_probe_end=1\n";

const fakeSsh: Runner = async (argv) => {
  const host = argv[argv.indexOf("--") + 1];
  if (host === "mini") return result({ out: MAC_PROBE, elapsedS: 0.038 });
  return result({
    code: 255,
    err: "ssh: connect to host rack1 port 22: Connection timed out",
  });
};

describe.each(ERAS)("%s connection", (mode) => {
  test("the connection really is in the era under test", async () => {
    const client = await connect(mode);
    const version = client.getNegotiatedProtocolVersion();
    if (mode === "auto") expect(version).toBe("2026-07-28");
    else expect(version).toMatch(/^202[45]-/);
    expect(client.getServerVersion()?.name).toBe("construkt");
  });

  test("orient is listed with its description, hints and meta", async () => {
    const client = await connect(mode);
    expect(client.getInstructions()).toBe(INSTRUCTIONS);
    const { tools } = await client.listTools();
    const orient = tools.find((tool) => tool.name === "orient")!;
    expect(orient.description).toBe(ORIENT_DESCRIPTION);
    expect(orient.annotations?.readOnlyHint).toBe(true);
    expect(orient._meta?.["anthropic/alwaysLoad"]).toBe(true);
    expect(orient.outputSchema).toBeUndefined();
    expect(Object.keys(orient.inputSchema.properties ?? {}).sort()).toEqual([
      "detail",
      "format",
      "fresh",
      "note",
      "project",
      "sections",
      "state",
      "task",
    ]);
    expect(orient.inputSchema.required ?? []).toEqual([]);
  });

  test("orient passes fresh to the probers and detail to the text", async () => {
    const asked: unknown[] = [];
    const prober = Object.assign(new SshProber(fakeSsh), {
      probeAll: async (_cfg: unknown, _now: unknown, options?: { fresh?: boolean }) => {
        asked.push(options?.fresh);
        return [];
      },
    });
    const disks = [{ mount: "/", total_gb: 100, used_pct: 50, free_gb: 50 }];
    const system = { env: async () => env({ name: "box", disks }) };
    const client = await connect(mode, { prober, system });
    await call(client, "config_set", { changes: { "remotes.host.mini": { host: "mini" } } });
    await call(client, "orient", { sections: ["remotes"] });
    await call(client, "orient", { sections: ["remotes"], fresh: true });
    expect(asked).toEqual([false, true]);
    const brief = (await call(client, "orient", { sections: ["env"] })).text;
    const long = (await call(client, "orient", { sections: ["env"], detail: true })).text;
    expect(brief).toBe("env: box (this machine)\n  disk: / 100 GB - 50% used");
    expect(long).toBe("env: box (this machine)\n  disks:\n    / - 100 GB, 50 GB free (50% used)");
  });

  test("orient returns plain text only", async () => {
    const client = await connect(mode);
    const { text } = await call(client, "orient");
    expect(text).toStartWith("orient - ");
    expect(text).toContain("env: fakehost (this machine)");
  });

  test("orient narrows sections and returns json as text", async () => {
    const client = await connect(mode);
    const { text } = await call(client, "orient", { sections: ["env"], format: "json" });
    const data = JSON.parse(text);
    expect(data).not.toHaveProperty("time");
    expect(data.env.name).toBe("fakehost");
  });

  test("orient logs the calling client", async () => {
    const calls: unknown[] = [];
    const store = {
      recent: () => ({ count_24h: 0, rows: [] }),
      recordCall: (...args: unknown[]) => calls.push(args.slice(1, 4)),
    };
    const client = await connect(mode, { store });
    await call(client, "orient", { sections: ["time"] });
    expect(calls).toEqual([[["time"], "text", "test-harness"]]);
  });

  test("all six tools are text only and only config_set writes", async () => {
    const client = await connect(mode);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      "orient",
      "discover",
      "config_get",
      "config_set",
      "probe_host",
      "walltime",
    ]);
    expect(tools.every((tool) => tool.outputSchema === undefined)).toBe(true);
    expect(tools.map((tool) => tool.annotations?.readOnlyHint)).toEqual([
      true,
      true,
      true,
      false,
      true,
      true,
    ]);
    // Only orient is loaded up front; the lookup costs nothing until it is wanted.
    expect(tools.filter((tool) => tool._meta?.["anthropic/alwaysLoad"]).map((t) => t.name)).toEqual(
      ["orient"],
    );
    expect(tools.every((tool) => (tool.description ?? "").length < 4096)).toBe(true);
    expect(INSTRUCTIONS.length).toBeLessThan(512);
    const configSet = tools[3]!;
    expect(configSet.annotations?.destructiveHint).toBe(false);
    expect(configSet.annotations?.idempotentHint).toBe(true);
    expect(tools[1]!.annotations?.openWorldHint).toBe(true);
    expect(tools[4]!.annotations?.openWorldHint).toBe(true);
  });

  test("discover finds candidates, tests the named ones and proposes one change", async () => {
    // What the setup skill does: look, test, and hand the user one thing to agree to.
    const sshConfig =
      "Host mini studio\n  HostName 10.0.0.9\nHost rack1\nHost github.com\n  User git\n";
    const sources = {
      home: "/home/u",
      read: (path: string) =>
        path.replace(/\\/g, "/").endsWith(".ssh/config") ? sshConfig : undefined,
      runner: (async (argv) =>
        argv[0] === "rclone"
          ? result({ out: "gdrive: drive\n" })
          : result({ missing: true })) as Runner,
    };
    const storage = {
      probeAll: async () => [],
      detect: async (target: string) => ({
        name: "gdrive",
        target,
        via: "rclone",
        up: true,
        total_gb: 5120,
        used_pct: 5,
        notes: "",
      }),
    };
    const client = await connect(mode, { prober: new SshProber(fakeSsh), storage, sources });
    const say = async (args?: Record<string, unknown>) =>
      (await call(client, "discover", args)).text;

    const listed = await say();
    expect(listed).toContain("  mini -> 10.0.0.9 (also: studio)");
    expect(listed).toContain("  github.com - left out: a git host");
    expect(listed).toContain("  gdrive: (drive)");
    expect(listed).toContain("nothing was contacted");

    const tested = await say({ hosts: ["mini", "rack1"], storage: ["gdrive:"] });
    expect(tested).toContain("  mini - up (ssh mini, 38 ms) - macOS 15.1");
    expect(tested).toContain("  rack1 - unreachable");
    expect(tested).toContain("  gdrive - up (rclone gdrive:) - 5 TB, 5% used");
    const proposal = /config_set with changes (\{.*\})$/m.exec(tested)![1]!;
    expect(JSON.parse(proposal)).toEqual({
      "remotes.host.mini": { host: "mini", os: "posix" },
      "storage.remote.gdrive": { target: "gdrive:" },
    });
    expect(tested).toContain("not added: rack1 (");

    // The proposal is exactly what config_set accepts, and nothing was written before it.
    expect((await call(client, "config_get")).text).toContain("no config file yet");
    const written = (await call(client, "config_set", { changes: JSON.parse(proposal) })).text;
    expect(written).toContain("remotes.host.mini: added");
    expect(written).toContain("storage.remote.gdrive: added");
  });

  test("setup flow through the tools alone", async () => {
    // The whole product works for a harness that supports nothing but MCP tools.
    const client = await connect(mode, { prober: new SshProber(fakeSsh) });
    const say = async (name: string, args?: Record<string, unknown>) =>
      (await call(client, name, args)).text;

    expect(await say("orient")).toContain("setup: not configured yet");
    expect(await say("config_get")).toContain("no config file yet");

    const probed = await say("probe_host", { host: "mini" });
    expect(probed.split("\n")[0]).toStartWith("mini - up (ssh mini, 38 ms) - macOS 15.1");
    expect(probed).toContain('to add it: config_set with changes {"remotes.host.mini":');
    expect(await say("probe_host", { host: "rack1" })).toContain("unreachable");

    const written = await say("config_set", {
      changes: {
        "env.name": "forge",
        "user.name": "Matthew",
        "user.notes": "Prefers uv.",
        "remotes.host.mini": { host: "mini", os: "posix" },
        "remotes.host.rack1": { host: "rack1" },
      },
    });
    expect(written).toStartWith("config updated:");
    expect(written).toContain("remotes.host.mini: added");

    const text = await say("orient");
    expect(text).toContain("env: forge (this machine)");
    expect(text).toContain(
      "  mini - up (ssh mini, 38 ms) - macOS 15.1, Apple M4 Pro, 48 GB - load 5%",
    );
    expect(text).toContain("  rack1 - unreachable (ssh rack1, timeout 2s)");
    expect(text).toContain("user: Matthew\n  notes: Prefers uv.");
    expect(text).toContain("history: 1 call in the last 24h");
    expect(text).toContain("from test-harness");
    expect(text).not.toContain("setup:");
    expect(await say("config_get")).toContain('name = "forge"');
  });

  test("config_set errors are tool errors with a usable message", async () => {
    const client = await connect(mode);
    const refused = await call(client, "config_set", { changes: { "env.colour": "red" } });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("unknown key");

    expect((await call(client, "config_set", { changes: { "env.name": "forge" } })).isError).toBe(
      false,
    );
    const path = join(dir, "config.toml");
    appendFileSync(path, "\n[server]\nlock = true\n");
    const locked = await call(client, "config_set", { changes: { "env.name": "anvil" } });
    expect(locked.isError).toBe(true);
    expect(locked.text).toContain("locked");
    expect((await call(client, "config_get")).text).toContain("status: locked");
    expect(readFileSync(path, "utf8")).toContain('name = "forge"');
  });

  test("config_set handles null inside a remote object without crashing", async () => {
    const client = await connect(mode);
    const written = await call(client, "config_set", {
      changes: { "remotes.host.mini": { host: "mini", notes: null } },
    });
    expect(written.isError).toBe(false);
    expect(written.text).toContain("remotes.host.mini: added");
  });

  test("orient correlates PreToolUse hook context with the MCP call in history", async () => {
    const store = new Store(join(dir, "bridge.db"));
    store.recordPendingContext(new Date(), {
      client: "test-harness",
      model: "claude-opus-5.5",
      session: "348d1c5f-4185-4e04-90cf-e8f07a32eaab",
    });
    const client = await connect(mode, { store });
    await call(client, "orient", { sections: ["time"] });
    const second = (await call(client, "orient", { sections: ["history"] })).text;
    expect(second).toContain("from test-harness (claude-opus-5.5, session 348d1c5f)");
  });

  test("orient clocks a task from start to done and the walltime tool finds it", async () => {
    const client = await connect(mode, { instance: "proc-test" });
    const say = async (name: string, args: Record<string, unknown>) =>
      (await call(client, name, args)).text;
    const task = { sections: ["time"], task: "release build", project: "demo" };

    const started = await say("orient", { ...task, state: "start", note: "compiling" });
    expect(started).toContain("\n\nwalltime: demo - nothing clocked before\n  now: release build");
    expect(started).toContain("(0s ago) - compiling");
    const checked = await say("orient", { ...task, note: "packaging" });
    expect(checked).toContain(" - packaging");
    const done = await say("orient", { ...task, state: "done" });
    expect(done).toMatch(/\n {2}done: release build - took \d+s, started \d{4}-/);
    expect(done).not.toContain("now:");

    // A plain orient shows it as past work; the tool lists each run.
    expect(await say("orient", { sections: ["walltime"], project: "demo" })).toMatch(
      /^walltime: demo - 1 task clocked by agents, times are rough\n {2}past: release build - \d+s, done /,
    );
    const lookup = await say("walltime", { task: "BUILD", project: "demo" });
    expect(lookup).toMatch(/^walltime: demo - "build" matches 1 task, 1 run, clocked by agents/);
    expect(lookup).toMatch(/\n {4}\d{4}-.* - \d+s - test-harness - packaging$/);
    expect(await say("walltime", { project: "elsewhere" })).toBe(
      "walltime: elsewhere - nothing clocked yet; pass task to orient with state start when " +
        "work begins, then done\nother projects: demo (1 task)",
    );

    // Seen in a dogfood run: an agent named the task, with no state, only to see its times.
    const looked = await say("orient", task);
    expect(looked).toContain("\n  past: release build - ");
    expect(looked).not.toContain("now:");
    expect(looked).not.toContain("note:");
    expect(await say("orient", { ...task, state: "done" })).toContain(
      'note: walltime: no open run of "release build" to finish',
    );
    // A progress note says what it meant to do and how.
    expect(await say("orient", { ...task, note: "tests" })).toContain(
      'note: walltime: no open run of "release build"; pass state start to begin timing it',
    );
  });

  test("state without a task, or done with nothing open, is a note and not a failure", async () => {
    const client = await connect(mode, { instance: "proc-test" });
    const stray = (await call(client, "orient", { sections: ["time"], state: "done" })).text;
    expect(stray).toContain("note: walltime: state and note only apply with task; ignored");
    const unmatched = await call(client, "orient", {
      sections: ["time"],
      task: "never started",
      state: "done",
      project: "demo",
    });
    expect(unmatched.isError).toBe(false);
    expect(unmatched.text).toContain(
      'note: walltime: no open run of "never started" to finish; nothing was recorded',
    );
  });

  test("the working directory a hook reports decides the project", async () => {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(
      join(repo, ".git", "config"),
      '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:someone/hooked-repo.git\n',
    );
    const store = new Store(join(dir, "bridge.db"));
    store.recordPendingContext(new Date(), {
      client: "test-harness",
      session: "348d1c5f-4185-4e04-90cf-e8f07a32eaab",
      cwd: join(repo, "src"),
    });
    const client = await connect(mode, { store });
    const text = (
      await call(client, "orient", { sections: ["time"], task: "lint", state: "start" })
    ).text;
    expect(text).toContain("walltime: hooked-repo - nothing clocked before\n  now: lint");
  });

  test("a call with malformed arguments is refused, not guessed at", async () => {
    const client = await connect(mode);
    const attempt = async () => {
      const reply = (await client.callTool({
        name: "orient",
        arguments: { format: "yaml" },
      })) as TextResult;
      if (reply.isError) throw new Error(reply.content[0]?.text ?? "tool error");
      return reply;
    };
    expect(attempt()).rejects.toThrow();
  });

  test("setup skill is served as a resource and through the skills extension", async () => {
    const client = await connect(mode, { skills: await loadSkillCatalog() });
    const uri = "skill://construkt-setup/SKILL.md";
    const { resources } = await client.listResources();
    expect(resources.map((resource) => resource.uri)).toContain(uri);
    const read = await client.readResource({ uri });
    const body = (read.contents[0] as { text?: string }).text ?? "";
    expect(body).toStartWith(
      "---\nname: construkt-setup\ndescription: Call the orient tool before",
    );
    for (const tool of ["orient", "config_get", "probe_host", "config_set"]) {
      expect(body).toContain(`\`${tool}\``);
    }
    // The Skills extension exists only on 2026-07-28 connections. A handshake-era
    // client still gets the skill, as the plain resource read above.
    const skills = new SkillsClient(client);
    if (mode === "auto") {
      expect(skills.supported).toBe(true);
      const listing = await skills.list();
      expect(listing.skills.map((skill) => [skill.uri, skill.frontmatter.name])).toEqual([
        [uri, "construkt-setup"],
      ]);
    }
  });

  test("orient prompt is offered for slash commands", async () => {
    const client = await connect(mode);
    const { prompts } = await client.listPrompts();
    expect(prompts.map((prompt) => prompt.name)).toEqual(["orient"]);
    const prompt = await client.getPrompt({ name: "orient" });
    expect(prompt.messages).toEqual([
      { role: "user", content: { type: "text", text: ORIENT_PROMPT } },
    ]);
  });
});

describe("harness-agnostic caller identity", () => {
  test("parseHookPayload handles converged schemas and Windows UTF-8 BOM", () => {
    expect(
      parseHookPayload(
        '\ufeff{"session_id":"sess_123","model":"gpt-6.2-sol","hook_event_name":"PreToolUse","cwd":"/work"}',
      ),
    ).toEqual({
      client: undefined,
      model: "gpt-6.2-sol",
      session: "sess_123",
      cwd: "/work",
      tool: undefined,
      event: "PreToolUse",
    });
    expect(
      parseHookPayload(
        '{"conversationId":"conv_99","modelName":"gemini-4-neon","tool_name":"orient"}',
      ),
    ).toMatchObject({
      session: "conv_99",
      model: "gemini-4-neon",
      tool: "orient",
    });
    expect(parseHookPayload("not json")).toEqual({});
  });

  test("normalizeFamily, callerFromEnv and callerFromMeta resolve across harnesses", () => {
    expect(normalizeFamily("codex-mcp-client")).toBe("codex");
    expect(normalizeFamily("antigravity-client")).toBe("antigravity");
    expect(normalizeFamily("agy")).toBe("antigravity");
    expect(normalizeFamily("Cursor")).toBe("cursor");
    expect(callerFromEnv({ CODEX_THREAD_ID: "thr-42", CONSTRUKT_MODEL: "gpt-6.2-sol" })).toEqual({
      client: undefined,
      model: "gpt-6.2-sol",
      session: "thr-42",
    });
    // Never a guess: the configured default model, generic names and undocumented
    // variables are not read.
    expect(
      callerFromEnv({
        ANTHROPIC_MODEL: "claude-opus-5-5",
        MODEL_NAME: "resnet50",
        session_id: "job-7",
        CURSOR_SESSION_ID: "c-1",
      }),
    ).toEqual({ client: undefined, model: undefined, session: undefined });
    expect(
      callerFromMeta({ "vendor/sessionId": "s-99", "vendor/model": "claude-opus-5.5" }),
    ).toEqual({
      model: "claude-opus-5.5",
      session: "s-99",
    });
  });
});
