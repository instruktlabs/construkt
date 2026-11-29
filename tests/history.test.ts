import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type Config, defaults } from "../src/config.ts";
import { Store } from "../src/history.ts";
import type { Env } from "../src/model.ts";
import { orient } from "../src/snapshot.ts";
import type { System } from "../src/system.ts";
import { stamp } from "../src/timeinfo.ts";

const NOW = new Date(Date.UTC(2026, 10, 28, 16, 42, 7));
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** NOW shifted by `offsetMs` (negative for the past). */
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);

const fakeSystem: System = {
  env: async (): Promise<Env> => ({ name: "fakehost", gpus: [], disks: [], notes: "" }),
};

function cfg(overrides: Partial<Config> = {}): Config {
  return defaults("unused", { exists: true, timezone: "America/New_York", ...overrides });
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "construkt-"));
});

afterEach(() => {
  // No retries: a closed store must have released its file, on every runtime.
  rmSync(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ call log

test("recent counts the last day and returns newest first", () => {
  const store = new Store(join(dir, "h.db"));
  store.recordCall(at(-2 * DAY), ["time"], "text", "cursor", 200);
  store.recordCall(at(-(17 * HOUR + 2 * MINUTE)), ["time"], "text", "codex", 200);
  store.recordCall(at(-(2 * HOUR + 27 * MINUTE)), ["time"], "text", "claude-code", 200);
  const history = store.recent(NOW, 2);
  expect(history.count_24h).toBe(2);
  expect(history.rows.map((row) => [row.client, row.age_s])).toEqual([
    ["claude-code", 8820],
    ["codex", 61320],
  ]);
});

test("log is pruned to keep, and zero keeps nothing", () => {
  const store = new Store(join(dir, "h.db"));
  for (let minute = 0; minute < 10; minute++) {
    store.recordCall(at(minute * MINUTE), ["time"], "text", `c${minute}`, 3);
  }
  expect(store.recent(at(HOUR), 20).rows.map((row) => row.client)).toEqual(["c9", "c8", "c7"]);
  store.recordCall(at(HOUR), ["time"], "text", "x", 0);
  expect(store.recent(at(HOUR), 20).rows).toEqual([]);
});

test("orient reads the log before adding its own call", async () => {
  const store = new Store(join(dir, "h.db"));
  const first = await orient(["history"], "text", {
    cfg: cfg(),
    system: fakeSystem,
    now: NOW,
    store,
    client: "a",
  });
  expect(first).toBe("history: no earlier calls on this machine");
  const later = at(2 * HOUR + 27 * MINUTE);
  const second = await orient(["history"], "text", {
    cfg: cfg(),
    system: fakeSystem,
    now: later,
    store,
    client: "b",
  });
  expect(second).toBe(
    "history: 1 call in the last 24h\n  last: 2026-11-28 11:42 EST (2h 27m ago) from a",
  );
  expect(store.recent(later, 5).rows.map((row) => row.client)).toEqual(["b", "a"]);
});

test("history show limits the rows printed", async () => {
  const store = new Store(join(dir, "h.db"));
  for (let minute = 0; minute < 5; minute++) {
    store.recordCall(at(minute * MINUTE), ["time"], "text", "c", 200);
  }
  const text = await orient(["history"], "text", {
    cfg: cfg({ history_show: 3 }),
    system: fakeSystem,
    store,
    now: at(HOUR),
  });
  const lines = text.split("\n");
  expect(lines[0]).toBe("history: 5 calls in the last 24h");
  expect(lines.slice(1).map((line) => line.split(":")[0]?.trim())).toEqual([
    "last",
    "prev",
    "prev",
  ]);
});

test("an unusable state file never fails the call", async () => {
  const blocked = join(dir, "state-is-a-directory");
  mkdirSync(blocked);
  const text = await orient(undefined, "text", {
    cfg: cfg(),
    system: fakeSystem,
    now: NOW,
    store: new Store(blocked),
  });
  expect(text).toContain("env: fakehost (this machine)");
  expect(text).toContain("history: unavailable (");
});

test("no record flag leaves the log untouched", async () => {
  const store = new Store(join(dir, "h.db"));
  await orient(undefined, "text", {
    cfg: cfg(),
    system: fakeSystem,
    now: NOW,
    store,
    record: false,
  });
  expect(store.recent(NOW, 5).rows).toEqual([]);
});

const HISTORY_MODULE = pathToFileURL(join(import.meta.dir, "..", "src", "history.ts")).href;

const WRITER = `
import { Store } from ${JSON.stringify(HISTORY_MODULE)};

const [path, client] = process.argv.slice(-2);
const store = new Store(path, 20);
for (let n = 0; n < 40; n++) {
  store.recordCall(new Date(), ["time"], "text", client, 1000);
  store.recent(new Date(), 2);
}
`;

test("several harness processes can share one state file", async () => {
  const path = join(dir, "shared.db");
  const writers = [0, 1, 2].map((n) =>
    Bun.spawn([process.execPath, "-e", WRITER, path, `harness-${n}`], {
      stdout: "ignore",
      stderr: "pipe",
    }),
  );
  const errors = await Promise.all(writers.map((writer) => new Response(writer.stderr).text()));
  const codes = await Promise.all(writers.map((writer) => writer.exited));
  expect(codes, errors.join("\n")).toEqual([0, 0, 0]);
  const history = new Store(path).recent(new Date(), 20);
  expect(history.count_24h).toBe(120);
}, 120_000);

// ------------------------------------------------------------------- remotes

test("a remote that was never checked has no row", () => {
  expect(new Store(join(dir, "h.db")).remoteGet("rack1")).toBeUndefined();
});

test("last seen is kept while a remote is down and its key is unchanged", () => {
  const store = new Store(join(dir, "h.db"));
  store.remotePut("rack1", "ssh:rack1", NOW, true, '{"cpu":"x"}');
  expect(store.remoteGet("rack1")).toEqual({
    key: "ssh:rack1",
    checked: stamp(NOW),
    up: true,
    payload: '{"cpu":"x"}',
    last_seen: "2026-11-28T16:42:07+00:00",
  });

  // Another process shares the row through the state file. A day later the host is down.
  const other = new Store(join(dir, "h.db"));
  other.remotePut("rack1", "ssh:rack1", at(DAY), false, '{"error":"timeout 2s"}');
  expect(other.remoteGet("rack1")).toEqual({
    key: "ssh:rack1",
    checked: stamp(at(DAY)),
    up: false,
    payload: '{"error":"timeout 2s"}',
    last_seen: "2026-11-28T16:42:07+00:00",
  });

  store.remotePut("rack1", "ssh:rack1", at(2 * DAY), true, "{}");
  expect(store.remoteGet("rack1")?.last_seen).toBe(stamp(at(2 * DAY)));
});

test("last seen is reset when the key changes, as the new destination never answered", () => {
  const store = new Store(join(dir, "h.db"));
  store.remotePut("box", "ssh:old", NOW, true, "{}");
  store.remotePut("box", "ssh:new", at(MINUTE), false, "{}");
  const row = store.remoteGet("box");
  expect([row?.key, row?.up, row?.checked]).toEqual(["ssh:new", false, stamp(at(MINUTE))]);
  expect(row?.last_seen).toBeUndefined();
});

test("store recovers if its database file or folder is deleted while running", () => {
  const folder = join(dir, "ephemeral");
  const dbPath = join(folder, "h.db");
  const store = new Store(dbPath);
  store.recordCall(NOW, ["time"], "text", "claude-code", 200);
  expect(store.recent(NOW, 2).count_24h).toBe(1);

  rmSync(folder, { recursive: true, force: true });
  expect(store.recent(NOW, 2).count_24h).toBe(0);
  store.recordCall(NOW, ["time"], "text", "codex", 200, {
    model: "gpt-6.2-sol",
    session: "sess_12345678",
  });
  const history = store.recent(NOW, 2);
  expect(history.count_24h).toBe(1);
  expect(history.rows[0]).toMatchObject({
    client: "codex",
    model: "gpt-6.2-sol",
    session: "sess_12345678",
  });
});

test("pending hook context matches by harness family, expires, and is claimed once", () => {
  const store = new Store(join(dir, "hook.db"));
  store.recordPendingContext(NOW, {
    client: "codex",
    model: "gpt-6.2-sol",
    session: "sess_abc123",
    cwd: "/work",
  });
  // Different harness does not steal Codex's ticket.
  expect(store.takePendingContext(at(2 * SECOND), "claude-code")).toBeUndefined();
  // Codex's MCP client name ("codex-mcp-client") shares the "codex" family.
  expect(store.takePendingContext(at(2 * SECOND), "codex-mcp-client")).toEqual({
    client: "codex",
    model: "gpt-6.2-sol",
    session: "sess_abc123",
  });
  // Claimed once: a second call sees nothing.
  expect(store.takePendingContext(at(3 * SECOND), "codex-mcp-client")).toBeUndefined();
  // Stale tickets (>10 s) are ignored.
  store.recordPendingContext(NOW, { client: "cursor", session: "old_sess" });
  expect(store.takePendingContext(at(15 * SECOND), "Cursor")).toBeUndefined();
});
