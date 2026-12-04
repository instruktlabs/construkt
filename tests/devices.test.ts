import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaults } from "../src/config.ts";
import { coordinator, invite } from "../src/coordinator.ts";
import { Store } from "../src/history.ts";

test("Node enrollment accepts an invitation arriving later on stdin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "construkt-enroll-"));
  const store = new Store(join(dir, "state.db"));
  const server = coordinator(defaults("", { env_name: "primary" }), store);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = String((server.address() as AddressInfo).port);
  const profile = join(dir, "device.json");
  const child = spawn(
    "node",
    [
      join(import.meta.dir, "../dist/construkt.mjs"),
      "connect",
      "--enroll",
      "--port",
      port,
      "--profile",
      profile,
    ],
    { stdio: ["pipe", "ignore", "pipe"], windowsHide: true },
  );
  const exit = new Promise<number | null>((ok, fail) => {
    child.once("error", fail);
    child.once("exit", ok);
  });
  const device = { id: "peer-test", label: "test" };
  const code = invite(store, device);
  const send = setTimeout(() => child.stdin.end(`${code}\n`), 250);
  try {
    expect(await exit).toBe(0);
    expect(JSON.parse(readFileSync(profile, "utf8")).device).toEqual(device);
  } finally {
    clearTimeout(send);
    child.kill();
    await new Promise<void>((ok) => {
      server.close(() => ok());
      server.closeAllConnections();
    });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("forwarded ports, scoped pairing, directed observations and retry receipts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "construkt-peer-"));
  const store = new Store(join(dir, "state.db"));
  const cfg = defaults("", { env_name: "primary" });
  const env = { name: "primary-native", notes: "private", gpus: [], disks: [] };
  const server = coordinator(cfg, store, { env: async () => env });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  const request = (path: string, input: unknown, token = "", host = "127.0.0.1:41234") =>
    fetch(`http://127.0.0.1:${port}/v1/${path}`, {
      method: "POST",
      headers: { host, "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(input),
    });
  type Replies = {
    pair: { token: string; device: { id: string; label: string } };
    orient: {
      receipt: { action: string };
      env: { notes?: string };
      walltime: { elsewhere: { device_id: string }[] };
    };
    walltime: { walltime: { total_runs: number } };
  };
  async function call<K extends keyof Replies>(
    path: K,
    input: unknown,
    token?: string,
  ): Promise<Replies[K]> {
    const res = await request(path, input, token);
    expect(res.status).toBe(200);
    return (await res.json()) as Replies[K];
  }
  try {
    const d = { id: "peer-mini", label: "mini" };
    const code = invite(store, d);
    expect((await request("pair", { code }, "", "example.invalid")).status).toBe(403);
    const pair = await call("pair", { code });
    expect(pair.device).toEqual(d);
    expect((await request("pair", { code })).status).toBe(403);
    const payload = {
      session: "shared-session",
      project: "game",
      sample: { ...env, name: "mini-native" },
    };
    const local = await call("pair", { code: invite(store, { id: "local", label: "primary" }) });
    const task = { ...payload, task: "build", state: "start", event_id: randomUUID() };
    const start = await call("orient", task, pair.token);
    expect(start.receipt.action).toBe("opened");
    expect(start.env.notes).toBeUndefined();
    expect((await call("orient", task, pair.token)).receipt).toEqual(start.receipt);
    expect((await request("orient", { ...task, state: "done" }, pair.token)).status).toBe(409);
    expect(
      (await call("orient", { ...task, state: "done", event_id: randomUUID() }, local.token))
        .receipt.action,
    ).toBe("none");
    expect((await request("orient", { ...task, device: "primary" }, pair.token)).status).toBe(400);
    expect((await request("orient", { ...payload, device_id: "local" }, pair.token)).status).toBe(
      400,
    );
    const primary = await call("orient", { ...payload, device: "primary" }, pair.token);
    expect(primary).toMatchObject({
      running_on: d,
      subject: { id: "local" },
      project: "game",
      env: { name: "primary-native" },
      source: "live",
    });
    store.observeDevice(d.id, JSON.stringify(payload.sample), Date.now() - 62000);
    const cache = await call("orient", { ...payload, device: "mini" }, local.token);
    expect(cache).toMatchObject({
      source: "cached",
      observation: { freshness: "stale" },
      env: { name: "mini-native" },
    });
    expect(cache.walltime.elsewhere[0]?.device_id).toBe(d.id);
    const finish = { ...task, state: "done", event_id: randomUUID() };
    const done = await call("orient", finish, pair.token);
    expect(done.receipt.action).toBe("finished");
    expect((await call("orient", finish, pair.token)).receipt).toEqual(done.receipt);
    const report = await call(
      "walltime",
      { session: "shared-session", project: "game" },
      local.token,
    );
    expect(report.walltime.total_runs).toBe(0);
    const peerReport = await call(
      "walltime",
      { session: "other", project: "game", match: "build" },
      pair.token,
    );
    expect(peerReport.walltime).toMatchObject({
      device_id: d.id,
      tasks: [{ device_id: d.id, list: [{ device_id: d.id }] }],
    });
    store.revokeDevice(d.id);
    expect((await request("orient", payload, pair.token)).status).toBe(403);
    const renewed = await call("pair", { code: invite(store, d) });
    expect(renewed.device).toEqual(d);
    expect(
      (await call("walltime", { session: "other", project: "game" }, renewed.token)).walltime
        .total_runs,
    ).toBe(1);
  } finally {
    await new Promise<void>((ok) => {
      server.close(() => ok());
      server.closeAllConnections();
    });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schema 2 rows retain local ownership and the verified pre-upgrade copy", () => {
  const dir = mkdtempSync(join(tmpdir(), "construkt-schema-"));
  const path = join(dir, "history.db");
  try {
    const db = new Database(path);
    db.exec(
      "CREATE TABLE calls(id INTEGER PRIMARY KEY,ts TEXT,sections TEXT,format TEXT,client TEXT,model TEXT,session TEXT,version TEXT);CREATE TABLE tasks(id INTEGER PRIMARY KEY,project TEXT,key TEXT,title TEXT,kind TEXT,note TEXT,owner TEXT,client TEXT,model TEXT,version TEXT,started TEXT,updated TEXT,ended TEXT,took_s INTEGER);INSERT INTO tasks VALUES(1,'game','build','build','work',NULL,'agent',NULL,NULL,'0.3.0','2020','2020','2020',12);PRAGMA user_version=2;",
    );
    db.close();
    const store = new Store(path);
    expect(store.taskReport("game", "build", 5).tasks[0]).toMatchObject({ median_s: 12 });
    expect(store.taskReport("game", "build", 5, "all", "peer-mini").total_runs).toBe(0);
    const backup = new Database(`${path}.v2.bak`, { readonly: true });
    expect(backup.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
    expect(backup.query("SELECT took_s FROM tasks").get()).toEqual({ took_s: 12 });
    backup.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
