/**
 * The MCP surface, driven through the official client in both protocol eras.
 *
 * The server runs in this process behind the same `serveStdio` entry that
 * production uses, over a linked in-memory transport, so the machine and ssh can
 * be faked. tests/bundle.test.ts repeats the essentials against the real file.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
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
import { fakeSystem, result } from "./helpers.ts";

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
    expect(Object.keys(orient.inputSchema.properties ?? {}).sort()).toEqual(["format", "sections"]);
    expect(orient.inputSchema.required ?? []).toEqual([]);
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

  test("all four tools are text only and only config_set writes", async () => {
    const client = await connect(mode);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      "orient",
      "config_get",
      "config_set",
      "probe_host",
    ]);
    expect(tools.every((tool) => tool.outputSchema === undefined)).toBe(true);
    expect(tools.map((tool) => tool.annotations?.readOnlyHint)).toEqual([true, true, false, true]);
    expect(tools.every((tool) => (tool.description ?? "").length < 4096)).toBe(true);
    const configSet = tools[2]!;
    expect(configSet.annotations?.destructiveHint).toBe(false);
    expect(configSet.annotations?.idempotentHint).toBe(true);
    expect(tools[3]!.annotations?.openWorldHint).toBe(true);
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
