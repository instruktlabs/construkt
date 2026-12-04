import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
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
  const legacy = new Database(path);
  legacy.exec(
    "CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, sections TEXT, format TEXT, client TEXT)",
  );
  legacy.exec("INSERT INTO calls(ts,sections,format) VALUES ('2000-01-01','time','text')");
  legacy.close();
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
  expect(readdirSync(dir).filter((n) => n.endsWith(".bak"))).toEqual(["shared.db.v0.bak"]);
  const backup = new Database(`${path}.v0.bak`, { readonly: true });
  expect(backup.query("SELECT count(*) AS n FROM calls").get()).toEqual({ n: 1 });
  backup.close();
}, 120_000);

// --------------------------------------------------------------------- tasks

const ME = { owner: "sess-me", client: "claude-code" };
const OTHER = { owner: "sess-other", client: "codex" };

test("a run is timed from start to done, by the same caller only", () => {
  const store = new Store(join(dir, "t.db"));
  const start = { task: "Release Build", state: "start" as const, project: "demo" };
  expect(store.logTask(NOW, ME, start, 500).action).toBe("opened");
  // Another session finishing the same name does not close my run.
  const theirs = store.logTask(at(MINUTE), OTHER, { ...start, state: "done" }, 500);
  expect(theirs.action).toBe("none");
  const done = store.logTask(
    at(12 * MINUTE + 5 * SECOND),
    ME,
    { task: "release  build", state: "done", project: "DEMO" },
    500,
  );
  expect(done.action).toBe("finished");
  expect(done.run).toMatchObject({ task: "release  build", took_s: 725, started: stamp(NOW) });

  const wall = store.walltime(at(HOUR), ME, "demo", 3);
  expect(wall.tasks).toBe(1);
  expect(wall.open).toEqual([]);
  expect(wall.recent).toEqual([
    {
      project: "demo",
      task: "release  build",
      started: stamp(NOW),
      ended: stamp(at(12 * MINUTE + 5 * SECOND)),
      took_s: 725,
    },
  ]);
});

test("only start opens a run; a check-in keeps its start; start restarts; drop discards", () => {
  const store = new Store(join(dir, "t.db"));
  const task = { task: "tests", project: "demo" };
  // Naming a task without a state, say to see its times, starts no clock.
  expect(store.logTask(at(-MINUTE), ME, task, 500).action).toBe("none");
  expect(store.walltime(NOW, ME, "demo", 3).open).toEqual([]);
  expect(store.logTask(NOW, ME, { ...task, state: "start", note: "unit" }, 500).action).toBe(
    "opened",
  );
  const again = store.logTask(at(3 * MINUTE), ME, task, 500);
  expect(again).toMatchObject({
    action: "continued",
    run: { started: stamp(NOW), age_s: 180, note: "unit" },
  });
  const open = store.walltime(at(4 * MINUTE), ME, "demo", 3).open;
  expect(open).toEqual([
    { project: "demo", task: "tests", started: stamp(NOW), age_s: 240, note: "unit" },
  ]);
  // Others do not see my open runs.
  expect(store.walltime(at(4 * MINUTE), OTHER, "demo", 3).open).toEqual([]);

  expect(store.logTask(at(5 * MINUTE), ME, { ...task, state: "start" }, 500).action).toBe(
    "restarted",
  );
  expect(store.walltime(at(5 * MINUTE), ME, "demo", 3).open[0]?.started).toBe(
    stamp(at(5 * MINUTE)),
  );
  expect(store.logTask(at(6 * MINUTE), ME, { ...task, state: "drop" }, 500).action).toBe("dropped");
  expect(store.logTask(at(7 * MINUTE), ME, { ...task, state: "drop" }, 500).action).toBe("none");
  const wall = store.walltime(at(8 * MINUTE), ME, "demo", 3);
  expect([wall.open, wall.recent, wall.tasks]).toEqual([[], [], 0]);
});

test("projects keep their own runs, and no project means every project", () => {
  const store = new Store(join(dir, "t.db"));
  for (const project of ["alpha", "beta", undefined]) {
    store.logTask(NOW, ME, { task: "check", state: "start", project }, 500);
    store.logTask(at(MINUTE), ME, { task: "check", state: "done", project }, 500);
  }
  expect(store.walltime(at(HOUR), ME, "alpha", 5).recent.map((run) => run.project)).toEqual([
    "alpha",
  ]);
  const everything = store.walltime(at(HOUR), ME, undefined, 5);
  expect(everything.tasks).toBe(3);
  expect(everything.recent.map((run) => run.project ?? "-").sort()).toEqual(["-", "alpha", "beta"]);
});

test("median, min and max come from the latest 20 runs of a task", () => {
  const store = new Store(join(dir, "t.db"));
  const minutes = [30, 2, 3, 4, 5]; // the 30-minute run is the oldest
  minutes.forEach((length, index) => {
    const begin = at(index * HOUR);
    store.logTask(begin, ME, { task: "check", state: "start", project: "demo" }, 500);
    store.logTask(
      new Date(begin.getTime() + length * MINUTE),
      ME,
      { task: "check", state: "done", project: "demo" },
      500,
    );
  });
  const report = store.taskReport("demo", undefined, 20);
  expect(report.tasks[0]).toMatchObject({
    task: "check",
    runs: 5,
    median_s: 240,
    min_s: 120,
    max_s: 1800,
  });
  const wall = store.walltime(at(DAY), ME, "demo", 2);
  expect(wall.recent.map((run) => [run.took_s, run.runs, run.median_s])).toEqual([
    [300, 5, 240],
    [240, 5, 240],
  ]);
});

test("the section adds what the named task took before when it is not among the rows", () => {
  const store = new Store(join(dir, "t.db"));
  const clock = (task: string, begin: Date, minutes: number) => {
    store.logTask(begin, ME, { task, state: "start", project: "demo" }, 500);
    return store.logTask(
      new Date(begin.getTime() + minutes * MINUTE),
      ME,
      { task, state: "done", project: "demo" },
      500,
    );
  };
  clock("deploy", NOW, 10);
  clock("lint", at(HOUR), 1);
  const named = store.walltime(at(2 * HOUR), ME, "demo", 1, { key: "deploy" });
  expect(named.recent.map((run) => run.task)).toEqual(["lint"]);
  expect(named.same).toMatchObject({ task: "deploy", runs: 1, median_s: 600 });
  expect(store.walltime(at(2 * HOUR), ME, "demo", 2, { key: "deploy" }).same).toBeUndefined();

  // The run a call just closed is left out of the rows and reported with its history.
  const finished = clock("deploy", at(3 * HOUR), 20);
  const after = store.walltime(at(4 * HOUR), ME, "demo", 3, { key: "deploy", skip: finished.id });
  expect(after.recent.map((run) => run.took_s)).toEqual([60, 600]);
  expect(after.same).toMatchObject({ runs: 2, median_s: 900 });
});

test("finished runs are pruned to keep; stale open runs vanish; keep 0 turns it off", () => {
  const store = new Store(join(dir, "t.db"));
  for (let n = 0; n < 5; n++) {
    store.logTask(at(n * HOUR), ME, { task: `t${n}`, state: "start" }, 3);
    store.logTask(at(n * HOUR + MINUTE), ME, { task: `t${n}`, state: "done" }, 3);
  }
  expect(store.taskReport(undefined, undefined, 20).tasks.map((task) => task.task)).toEqual([
    "t4",
    "t3",
    "t2",
  ]);
  store.logTask(at(DAY), ME, { task: "forgotten", state: "start" }, 3);
  expect(store.walltime(at(DAY + HOUR), ME, undefined, 3).open).toHaveLength(1);
  // Untouched for a week: deleted on the next write, and never shown, never counted.
  expect(store.walltime(at(9 * DAY), ME, undefined, 3).open).toEqual([]);
  store.logTask(at(9 * DAY), ME, { task: "forgotten", state: "done" }, 3);
  expect(store.taskReport(undefined, "forgotten", 20).total_tasks).toBe(0);

  expect(store.logTask(at(10 * DAY), ME, { task: "x" }, 0).action).toBe("off");
  expect(store.taskReport(undefined, undefined, 20).total_runs).toBe(0);
});

test("the lookup matches part of a name, lists runs, and names other projects", () => {
  const store = new Store(join(dir, "t.db"));
  const clock = (task: string, project: string, begin: Date, note?: string) => {
    const end = new Date(begin.getTime() + 2 * MINUTE);
    store.logTask(begin, ME, { task, state: "start", project, note }, 500);
    store.logTask(end, ME, { task, state: "done", project }, 500);
  };
  clock("release build", "demo", NOW, "packaging");
  clock("release build", "demo", at(HOUR));
  clock("docs build", "demo", at(2 * HOUR));
  clock("lint", "demo", at(3 * HOUR));
  clock("build", "Kiln", at(4 * HOUR));

  const report = store.taskReport("demo", "Build", 2);
  expect(report.match).toBe("build");
  expect([report.total_tasks, report.total_runs]).toEqual([2, 3]);
  expect(report.tasks.map((task) => [task.task, task.list?.length])).toEqual([
    ["docs build", 1],
    ["release build", 1],
  ]);
  expect(report.tasks[1]!.list![0]).toMatchObject({ client: "claude-code", took_s: 120 });
  expect(report.others).toEqual([{ project: "Kiln", tasks: 1 }]);
  expect(store.taskReport(undefined, "build", 20).others).toEqual([]);
});

test("an unusable state file makes the section say so and never fails orient", async () => {
  const blocked = join(dir, "state-is-a-directory");
  mkdirSync(blocked);
  const text = await orient(["time"], "text", {
    cfg: cfg(),
    system: fakeSystem,
    now: NOW,
    store: new Store(blocked),
    task: "build",
    state: "start",
  });
  expect(text).toStartWith("orient - ");
  expect(text).toContain("\nwalltime: unavailable (");
  expect(text).toContain("note: walltime: task not logged (");
});

test("orient files a task under the repository it runs in, or the project it names", async () => {
  const repo = join(dir, "checkout");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const store = new Store(join(dir, "t.db"));
  const options = { cfg: cfg(), system: fakeSystem, store, session: "sess-1", client: "cli" };
  const first = await orient(["time"], "text", {
    ...options,
    now: NOW,
    task: "check",
    state: "start",
    cwd: join(repo, "deep", "er"),
  });
  expect(first).toContain(
    "walltime: checkout - nothing clocked before\n  now: check - started 2026-11-28 11:42 EST (0s ago)",
  );
  const done = await orient(["time"], "text", {
    ...options,
    now: at(4 * MINUTE),
    task: "check",
    state: "done",
    cwd: repo,
  });
  expect(done).toContain("\n  done: check - took 4m, started 2026-11-28 11:42 EST");
  // The same name under another project is another task.
  const named = await orient(["walltime"], "text", {
    ...options,
    now: at(5 * MINUTE),
    project: "other",
    cwd: repo,
  });
  expect(named).toBe(
    "walltime: other - nothing clocked yet; pass task to orient with state start when work begins, then done",
  );
});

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
    cwd: "/work",
  });
  // Claimed once: a second call sees nothing.
  expect(store.takePendingContext(at(3 * SECOND), "codex-mcp-client")).toBeUndefined();
  // Stale tickets (>10 s) are ignored.
  store.recordPendingContext(NOW, { client: "cursor", session: "old_sess" });
  expect(store.takePendingContext(at(15 * SECOND), "Cursor")).toBeUndefined();
});

test("failed migration rolls back DDL; retry keeps the old snapshot and future schemas block pruning", () => {
  const path = join(dir, "legacy.db");
  const db = new Database(path);
  db.exec(
    "CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, sections TEXT, format TEXT, client TEXT)",
  );
  db.exec("INSERT INTO calls(ts,sections,format) VALUES ('2000-01-01','time','text')");
  // A legacy object of the wrong type makes ALTER TABLE fail after the calls columns were added.
  db.exec("CREATE VIEW tasks AS SELECT id FROM calls");
  const store = new Store(path);
  expect(() => store.recordCall(NOW, [], "text", "test", 2)).toThrow();
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 0 });
  expect(
    db.query("SELECT name FROM pragma_table_info('calls') WHERE name='version'").get(),
  ).toBeNull();
  expect(existsSync(`${path}.v0.bak`)).toBe(true);
  db.exec("DROP VIEW tasks");
  store.recordCall(NOW, [], "text", "test", 2);
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
  db.exec("PRAGMA user_version=3");
  expect(() => store.recordCall(NOW, [], "text", "test", 0)).toThrow(/newer/);
  expect(store.stats(NOW, { historyKeep: 0, walltimeKeep: 0 }).calls.retained).toBe(2);
  db.close();
});

test("kind belongs to a run and only prior work forms its outlier baseline", async () => {
  const store = new Store(join(dir, "runs.db"));
  const task = { task: "build", project: "demo" };
  for (const [start, seconds] of [
    [0, 60],
    [100, 120],
    [300, 271],
  ] as const) {
    store.logTask(at(start * SECOND), ME, { ...task, state: "start" }, 100);
    const done = store.logTask(at((start + seconds) * SECOND), ME, { ...task, state: "done" }, 100);
    expect(done.run?.prior_median_s).toBe(seconds === 271 ? 90 : undefined);
  }
  store.logTask(at(HOUR), ME, { ...task, state: "start", kind: "milestone" }, 100);
  for (const state of ["done", "drop", undefined] as const) {
    expect(store.logTask(at(HOUR + SECOND), ME, { ...task, state, kind: "work" }, 100).action).toBe(
      "conflict",
    );
  }
  store.logTask(at(HOUR + MINUTE), ME, { ...task, state: "done", note: "handoff" }, 100);
  const milestone = store.taskReport("demo", "build", 5, "milestone").tasks[0];
  expect(milestone).toMatchObject({ last_took_s: 60, note: "handoff", kind: "milestone" });
  expect(milestone).not.toHaveProperty("median_s");
  const wall = store.walltime(at(2 * HOUR), ME, "demo", 0);
  expect(wall.known?.[0]).toMatchObject({ runs: 3, median_s: 120 });
  const out = await orient(["walltime"], "text", {
    cfg: cfg({ walltime_show: 0 }),
    store,
    now: at(2 * HOUR),
    project: "demo",
  });
  expect(out).toContain("call walltime");
});

test("open and elsewhere summaries use update age, caps and distinct time boundaries", () => {
  const store = new Store(join(dir, "ages.db"));
  for (let i = 0; i < 7; i++)
    store.logTask(at(-DAY), ME, { task: `own ${i}`, state: "start" }, 100);
  store.logTask(at(-DAY - SECOND), ME, { task: "stale", state: "start" }, 100);
  store.logTask(at(-6 * HOUR), OTHER, { task: "boundary", state: "start" }, 100);
  for (let i = 0; i < 4; i++)
    store.logTask(at(-5 * HOUR), OTHER, { task: `other ${i}`, state: "start" }, 100);
  store.logTask(at(-MINUTE), OTHER, { task: "other 0" }, 100);
  const wall = store.walltime(NOW, ME, undefined, 1);
  expect(wall.open).toHaveLength(5);
  expect(wall).toMatchObject({ open_more: 2, stale_open: 1, elsewhere_more: 1 });
  expect(wall.elsewhere?.[0]).toMatchObject({ task: "other 0", updated_age_s: 60, age_s: 18000 });
});

test("overlapping hook tickets are claimed by matching session or left untouched", () => {
  const store = new Store(join(dir, "hooks.db"));
  for (const session of ["a", "b"])
    store.recordPendingContext(NOW, { client: "codex", session, cwd: session });
  expect(store.takePendingContext(NOW, "codex")).toBeUndefined();
  expect(store.takePendingContext(NOW, "codex", 10, "a")?.cwd).toBe("a");
  expect(store.takePendingContext(NOW, "codex", 10, "b")?.cwd).toBe("b");
});

test("a truncated drop note fits the limit and drop is visible", async () => {
  const store = new Store(join(dir, "drop.db"));
  const args = { cfg: cfg(), store, project: "demo", task: "checkpoint", now: NOW };
  await orient(["walltime"], "text", { ...args, state: "start", kind: "milestone" });
  const text = await orient(["walltime"], "text", {
    ...args,
    state: "drop",
    note: "sample ".repeat(42),
  });
  expect(text).toContain("dropped: checkpoint [milestone]");
  expect(text).toContain("sample...");
  expect(text).toContain("note shortened to 240");
  expect(store.taskReport("demo", undefined, 5).total_runs).toBe(0);
});
