/**
 * SQLite state shared by every harness on the machine.
 *
 * The log of orient calls; the last result per remote host (which doubles as a
 * cache across processes and as the source of "last seen"); short-lived hook
 * context; and the tasks agents name in orient, with how long each run took.
 *
 * Each harness runs its own server process against this one file, so every
 * operation opens its own short-lived connection in WAL mode with a busy timeout.
 * Callers treat any failure here as "history unavailable", never as an error.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { type Caller, normalizeFamily } from "./caller.ts";
import { statePath } from "./config.ts";
import type {
  History,
  StatsCount,
  StatsReport,
  TaskKind,
  TaskRun,
  TaskSummary,
  Walltime,
  WalltimeReport,
} from "./model.ts";
import { stamp } from "./timeinfo.ts";
import { VERSION } from "./version.ts";
import {
  type FinishedRow,
  groupId,
  groupRuns,
  KNOWN_SHOW,
  normalizeKind,
  OPEN_MAX,
  OPEN_SHOW,
  OTHER_OPEN_S,
  OTHER_SHOW,
  outlierBaseline,
  STALE_OPEN_S,
  STALE_SHOW_S,
  STAT_WINDOW,
  statOf,
  type TaskEvent,
  type TaskKindFilter,
  type TaskOutcome,
  type TaskOwner,
  taskKey,
} from "./walltime.ts";

/**
 * Current SQLite schema version stored in `PRAGMA user_version`.
 *
 * Legacy v0.1/v0.2 databases have `user_version = 0`. Upgrading a populated
 * database writes a one-time backup (`<path>.v<old>.bak`) and runs additive
 * migrations only — historical rows are never dropped or truncated.
 */
export const SCHEMA_VERSION = 3;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY, label TEXT NOT NULL UNIQUE COLLATE NOCASE,
    credential TEXT UNIQUE, invitation TEXT UNIQUE, expires INTEGER,
    sample TEXT, seen INTEGER
);
CREATE TABLE IF NOT EXISTS device_events (
    device_id TEXT NOT NULL, event TEXT NOT NULL, request TEXT NOT NULL, result TEXT NOT NULL,
    ts INTEGER NOT NULL, PRIMARY KEY(device_id,event)
);
CREATE TABLE IF NOT EXISTS calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    sections TEXT NOT NULL,
    format TEXT NOT NULL,
    client TEXT,
    model TEXT,
    session TEXT,
    version TEXT
);
CREATE TABLE IF NOT EXISTS remotes (
    name TEXT PRIMARY KEY,
    key TEXT NOT NULL,
    checked TEXT NOT NULL,
    up INTEGER NOT NULL,
    payload TEXT NOT NULL,
    last_seen TEXT
);
CREATE TABLE IF NOT EXISTS pending_context (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    family TEXT,
    client TEXT,
    model TEXT,
    session TEXT,
    cwd TEXT
);
CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT COLLATE NOCASE,
    key TEXT NOT NULL,
    title TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'work',
    note TEXT,
    owner TEXT NOT NULL,
    client TEXT,
    model TEXT,
    version TEXT,
    started TEXT NOT NULL,
    updated TEXT NOT NULL,
    ended TEXT,
    took_s INTEGER
);
`;

type Value = string | number | bigint | null;
type Row = Record<string, Value>;

interface Statement {
  run(...values: Value[]): unknown;
  get(...values: Value[]): Row | null | undefined;
  all(...values: Value[]): Row[];
  /** Only Bun's statements have this, and there it is needed to release the file. */
  finalize?(): void;
}

interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}

type DatabaseClass = new (
  path: string,
  options?: { readonly?: boolean; readOnly?: boolean },
) => Database;

let sqlite: DatabaseClass | undefined;

/**
 * The runtime's built-in SQLite: `node:sqlite` on Node, `bun:sqlite` on Bun. Bun
 * also has `node:sqlite`, but there a closed database keeps its file open until
 * the statements are garbage collected. Loaded on first use so that a runtime
 * without either still starts, and only loses the history section.
 */
function databaseClass(): DatabaseClass {
  if (sqlite) return sqlite;
  const load = createRequire(import.meta.url);
  // Node 22 announces that its module is experimental on every load.
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (String(warning).includes("SQLite")) return;
    (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    const onBun = typeof process.versions.bun === "string";
    const module = load(onBun ? "bun:sqlite" : "node:sqlite") as Record<string, DatabaseClass>;
    sqlite = onBun ? module.Database : module.DatabaseSync;
    if (!sqlite) throw new Error("no database class");
    return sqlite;
  } catch {
    throw new Error("this runtime has no built-in SQLite");
  } finally {
    process.emitWarning = emit;
  }
}

/** Prepare, use and release one statement. */
function query<T>(db: Database, sql: string, use: (statement: Statement) => T): T {
  const statement = db.prepare(sql);
  try {
    return use(statement);
  } finally {
    statement.finalize?.();
  }
}

const text = (value: Value | undefined): string | undefined =>
  value === null || value === undefined || `${value}` === "" ? undefined : `${value}`;

interface TaskRow extends FinishedRow {
  id: number;
  kind: TaskKind;
  started: string;
  note?: string;
  client?: string;
  model?: string;
}

function taskRow(row: Row): TaskRow {
  return {
    id: Number(row.id),
    project: text(row.project),
    key: String(row.key),
    task: String(row.title),
    kind: normalizeKind(text(row.kind)),
    started: String(row.started),
    ended: String(row.ended ?? ""),
    took_s: Number(row.took_s ?? 0),
    note: text(row.note),
    client: text(row.client),
    model: text(row.model),
  };
}

const FINISHED_COLUMNS =
  "id, project, key, title, kind, note, client, model, started, ended, took_s";

function maybeKind(kind: TaskKind): { kind: TaskKind } | Record<string, never> {
  return kind === "milestone" ? { kind: "milestone" } : {};
}

function priorMedian(rows: TaskRow[], index: number): number | undefined {
  const prior = rows.slice(index + 1, index + 1 + STAT_WINDOW).map((r) => r.took_s);
  return outlierBaseline(rows[index]!.took_s, prior);
}

function sortCounts(counts: Map<string, number>, limit?: number): StatsCount[] {
  const list = [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return limit === undefined ? list : list.slice(0, limit);
}

const sameProject = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();

function secondsBetween(from: string, to: Date): number {
  const elapsed = Math.floor((to.getTime() - new Date(from).getTime()) / 1000);
  return Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
}

export interface RemoteRow {
  key: string;
  checked: string;
  up: boolean;
  payload: string;
  last_seen?: string;
}

export class Store {
  readonly path: string;
  readonly #busyMs: number;
  #ready = false;

  constructor(path: string = statePath(), busyTimeoutS = 2) {
    this.path = path;
    this.#busyMs = Math.round(busyTimeoutS * 1000);
  }

  #version(db: Database): number {
    return Number(query(db, "PRAGMA user_version", (s) => s.get())?.user_version);
  }

  #readOnly(): Database {
    const Sqlite = databaseClass();
    return new Sqlite(this.path, process.versions.bun ? { readonly: true } : { readOnly: true });
  }

  // The migration holds BEGIN IMMEDIATE on another connection throughout this snapshot.
  #backupBeforeMigrate(fromVersion: number): void {
    const dest = `${this.path}.v${fromVersion}.bak`;
    const temp = `${dest}.${randomUUID()}.tmp`;
    try {
      const reader = this.#readOnly();
      try {
        query(reader, "VACUUM INTO ?", (s) => s.run(temp));
      } finally {
        reader.close();
      }
      const backup = new Store(temp).#readOnly();
      try {
        if (
          this.#version(backup) !== fromVersion ||
          query(backup, "PRAGMA integrity_check", (s) => s.get())?.integrity_check !== "ok"
        ) {
          throw new Error("snapshot verification failed");
        }
      } finally {
        backup.close();
      }
      // Preserve a previous snapshot after an interrupted upgrade or a restored database.
      renameSync(temp, existsSync(dest) ? `${dest}.${randomUUID()}.bak` : dest);
    } catch (error) {
      throw new Error(`history backup failed; migration stopped: ${error}`);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  #tableColumns(db: Database, table: string): Set<string> {
    return new Set(
      query(db, `PRAGMA table_info(${table})`, (info) => info.all()).map((row) => String(row.name)),
    );
  }

  #migrate(db: Database): void {
    const current = this.#version(db);
    if (current >= SCHEMA_VERSION) return;
    const tables = query(
      db,
      "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      (s) => s.all(),
    );
    if (tables.length && this.path !== ":memory:") this.#backupBeforeMigrate(current);
    db.exec(SCHEMA);
    const callsCols = this.#tableColumns(db, "calls");
    const tasksCols = this.#tableColumns(db, "tasks");
    if (!callsCols.has("model")) db.exec("ALTER TABLE calls ADD COLUMN model TEXT");
    if (!callsCols.has("session")) db.exec("ALTER TABLE calls ADD COLUMN session TEXT");
    if (!callsCols.has("version")) db.exec("ALTER TABLE calls ADD COLUMN version TEXT");
    if (!tasksCols.has("kind")) {
      db.exec("ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'work'");
    }
    if (!tasksCols.has("version")) db.exec("ALTER TABLE tasks ADD COLUMN version TEXT");
    for (const [table, cols] of [
      ["calls", callsCols],
      ["tasks", tasksCols],
    ] as const) {
      if (!cols.has("device_id"))
        db.exec(`ALTER TABLE ${table} ADD COLUMN device_id TEXT NOT NULL DEFAULT 'local'`);
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  #open(): Database {
    const Database = databaseClass();
    // Recover if the state file or its folder was deleted while a server was running.
    if (this.#ready && !existsSync(this.path)) this.#ready = false;
    if (!this.#ready) mkdirSync(dirname(this.path), { recursive: true });
    const db = new Database(this.path);
    try {
      db.exec(`PRAGMA busy_timeout = ${this.#busyMs}`);
      if (!this.#ready && this.#version(db) <= SCHEMA_VERSION) {
        if (this.#version(db) < SCHEMA_VERSION) {
          db.exec("BEGIN IMMEDIATE");
          try {
            this.#migrate(db);
            db.exec("COMMIT");
          } catch (error) {
            db.exec("ROLLBACK");
            throw new Error(`history migration stopped: ${error}`);
          }
        }
        try {
          db.exec("PRAGMA journal_mode = WAL");
        } catch {
          // some filesystems cannot do WAL; the default journal still works
        }
        this.#ready = true;
      }
    } catch (error) {
      db.close();
      throw error;
    }
    return db;
  }

  #use<T>(work: (db: Database) => T): T {
    const runOnce = () => {
      const db = this.#open();
      try {
        return work(db);
      } finally {
        db.close();
      }
    };
    try {
      return runOnce();
    } catch (error) {
      const msg = String((error as Error)?.message ?? error);
      if (this.#ready && /no such (table|column)|unable to open database/i.test(msg)) {
        this.#ready = false;
        return runOnce();
      }
      throw error;
    }
  }

  #write(work: (db: Database) => void): void {
    this.#use((db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        if (this.#version(db) > SCHEMA_VERSION)
          throw new Error("newer history schema; writes disabled");
        work(db);
        db.exec("COMMIT");
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // the transaction is already gone
        }
        throw error;
      }
    });
  }

  // --------------------------------------------------------------- call log

  recordCall(
    now: Date,
    sections: string[],
    format: string,
    client: string | undefined,
    keep: number,
    meta?: { model?: string; session?: string; version?: string; device?: string },
  ): void {
    this.#write((db) => {
      if (keep > 0) {
        query(
          db,
          "INSERT INTO calls (ts, sections, format, client, model, session, version, device_id) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          (insert) =>
            insert.run(
              stamp(now),
              sections.join(","),
              format,
              client ?? null,
              meta?.model ?? null,
              meta?.session ?? null,
              meta?.version ?? VERSION,
              meta?.device ?? "local",
            ),
        );
      }
      query(
        db,
        "DELETE FROM calls WHERE id NOT IN (SELECT id FROM calls ORDER BY id DESC LIMIT ?)",
        (prune) => prune.run(Math.max(0, keep)),
      );
    });
  }

  recent(now: Date, show: number): History {
    const dayAgo = stamp(new Date(now.getTime() - 24 * 3600 * 1000));
    return this.#use((db) => {
      const count = query(db, "SELECT COUNT(*) AS n FROM calls WHERE ts >= ?", (select) =>
        select.get(dayAgo),
      );
      const rows = query(
        db,
        "SELECT ts, client, model, session FROM calls ORDER BY id DESC LIMIT ?",
        (select) => select.all(Math.max(0, show)),
      );
      return {
        count_24h: Number(count?.n ?? 0),
        rows: rows.map((row) => {
          const ts = String(row.ts);
          const age = Math.floor((now.getTime() - new Date(ts).getTime()) / 1000);
          const entry: History["rows"][number] = {
            ts,
            client: row.client === null || row.client === undefined ? undefined : `${row.client}`,
            age_s: Number.isFinite(age) ? Math.max(0, age) : undefined,
          };
          if (row.model !== null && row.model !== undefined && `${row.model}`) {
            entry.model = `${row.model}`;
          }
          if (row.session !== null && row.session !== undefined && `${row.session}`) {
            entry.session = `${row.session}`;
          }
          return entry;
        }),
      };
    });
  }

  // ------------------------------------------------------ hook context bridge

  /** Record short-lived session/model metadata from a PreToolUse/BeforeTool hook. */
  recordPendingContext(now: Date, ctx: Caller & { cwd?: string }): void {
    const expiry = stamp(new Date(now.getTime() - 30_000));
    const family = normalizeFamily(ctx.client);
    this.#write((db) => {
      query(db, "DELETE FROM pending_context WHERE ts < ?", (prune) => prune.run(expiry));
      query(
        db,
        "INSERT INTO pending_context (ts, family, client, model, session, cwd) VALUES (?, ?, ?, ?, ?, ?)",
        (insert) =>
          insert.run(
            stamp(now),
            family ?? null,
            ctx.client ?? null,
            ctx.model ?? null,
            ctx.session ?? null,
            ctx.cwd ?? null,
          ),
      );
    });
  }

  /** Atomically claim the newest fresh hook context matching this harness family, if any. */
  takePendingContext(
    now: Date,
    client: string | undefined,
    maxAgeS = 10,
    session?: string,
  ): (Caller & { cwd?: string }) | undefined {
    const cutoff = stamp(new Date(now.getTime() - maxAgeS * 1000));
    const expiry = stamp(new Date(now.getTime() - 30_000));
    const family = normalizeFamily(client);
    let found: (Caller & { cwd?: string }) | undefined;
    this.#write((db) => {
      query(db, "DELETE FROM pending_context WHERE ts < ?", (prune) => prune.run(expiry));
      const candidates = query(
        db,
        "SELECT id, client, model, session, cwd FROM pending_context WHERE ts >= ? " +
          "AND (? IS NULL OR family IS NULL OR family = ?) AND (? IS NULL OR session = ?) ORDER BY id DESC",
        (select) =>
          select.all(cutoff, family ?? null, family ?? null, session ?? null, session ?? null),
      );
      // Ambiguous tickets cannot safely attribute a directory; leave them for identifiable calls.
      if (
        new Set(candidates.map((r) => JSON.stringify([r.session, r.cwd, r.model, r.client])))
          .size !== 1
      )
        return;
      const row = candidates[0];
      if (!row) return;
      query(db, "DELETE FROM pending_context WHERE id = ?", (del) => del.run(row.id!));
      found = {
        client: row.client === null || row.client === undefined ? undefined : String(row.client),
        model: row.model === null || row.model === undefined ? undefined : String(row.model),
        session:
          row.session === null || row.session === undefined ? undefined : String(row.session),
      };
      const cwd = text(row.cwd);
      if (cwd) found.cwd = cwd;
    });
    return found;
  }

  // ------------------------------------------------------------------ tasks

  /**
   * Apply what one orient call says about a task: `start` opens (or restarts) this
   * owner's run of it, `done` finishes it, `drop` discards it, and no state continues
   * an open run. Prunes stale open runs and finished runs past `keep`.
   */
  logTask(now: Date, who: TaskOwner, event: TaskEvent, keep: number): TaskOutcome {
    const device = who.device ?? "local";
    let outcome: TaskOutcome = { action: "none" };
    this.#write((db) => {
      const request = JSON.stringify([
        who.owner,
        event.task,
        event.project,
        event.kind,
        event.state,
        event.note,
      ]);
      if (who.eventId) {
        const cached = query(
          db,
          "SELECT request,result FROM device_events WHERE device_id=? AND event=?",
          (q) => q.get(device, who.eventId!),
        );
        if (cached) {
          if (cached.request !== request)
            throw new Error("event id was reused for a different request");
          outcome = JSON.parse(String(cached.result));
          return;
        }
      }
      outcome = this.#applyTask(db, now, who, event, keep);
      if (who.device && outcome.run) outcome.run.device_id = who.device;
      if (who.eventId) {
        query(db, "DELETE FROM device_events WHERE ts < ?", (q) => q.run(now.getTime() - 86400000));
        query(
          db,
          "INSERT INTO device_events (device_id,event,request,result,ts) VALUES (?,?,?,?,?)",
          (q) => q.run(device, who.eventId!, request, JSON.stringify(outcome), now.getTime()),
        );
      }
    });
    return outcome;
  }

  #applyTask(db: Database, now: Date, who: TaskOwner, event: TaskEvent, keep: number): TaskOutcome {
    const device = who.device ?? "local";
    const key = taskKey(event.task);
    const project = event.project ?? null;
    const when = stamp(now);
    let outcome: TaskOutcome = { action: "none" };
    const stale = stamp(new Date(now.getTime() - STALE_OPEN_S * 1000));
    query(db, "DELETE FROM tasks WHERE ended IS NULL AND updated < ?", (prune) => prune.run(stale));
    if (keep <= 0) {
      query(db, "DELETE FROM tasks", (prune) => prune.run());
      return { action: "off" };
    }
    const open = query(
      db,
      "SELECT id, kind, started, note FROM tasks WHERE ended IS NULL AND owner = ? AND device_id = ? AND key = ? " +
        "AND project IS ? ORDER BY id DESC LIMIT 1",
      (select) => select.get(who.owner, device, key, project),
    );
    const remove = (id: Value) => query(db, "DELETE FROM tasks WHERE id = ?", (del) => del.run(id));
    const openKind = open ? normalizeKind(text(open.kind)) : undefined;
    const insert = (kind: TaskKind): number => {
      query(
        db,
        "INSERT INTO tasks (project, key, title, kind, note, owner, client, model, version, device_id, started, updated) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (add) =>
          add.run(
            project,
            key,
            event.task,
            kind,
            event.note ?? null,
            who.owner,
            who.client ?? null,
            who.model ?? null,
            who.version ?? VERSION,
            device,
            when,
            when,
          ),
      );
      return Number(query(db, "SELECT last_insert_rowid() AS id", (last) => last.get())?.id);
    };
    const opened = (action: TaskOutcome["action"], kind: TaskKind): TaskOutcome => ({
      action,
      id: insert(kind),
      run: {
        project: event.project,
        task: event.task,
        ...maybeKind(kind),
        started: when,
        age_s: 0,
        note: event.note,
      },
    });

    if (openKind && event.kind && event.kind !== openKind && event.state !== "start") {
      return { action: "conflict" };
    }
    if (event.state === "start") {
      if (open) remove(open.id!);
      const kind = event.kind ?? "work";
      outcome = opened(open ? "restarted" : "opened", kind);
    } else if (event.state === "drop") {
      if (open) {
        const started = String(open.started);
        const kind = openKind ?? "work";
        remove(open.id!);
        outcome = {
          action: "dropped",
          id: Number(open.id),
          run: {
            project: event.project,
            task: event.task,
            ...maybeKind(kind),
            started,
            age_s: secondsBetween(started, now),
            note: event.note ?? text(open.note),
          },
        };
      }
    } else if (event.state === "done") {
      if (open) {
        const started = String(open.started);
        const took = secondsBetween(started, now);
        const kind = openKind ?? "work";
        query(
          db,
          "UPDATE tasks SET title = ?, kind = ?, note = COALESCE(?, note), updated = ?, ended = ?, " +
            "took_s = ? WHERE id = ?",
          (update) => update.run(event.task, kind, event.note ?? null, when, when, took, open.id!),
        );
        const previous =
          kind === "work"
            ? query(
                db,
                "SELECT took_s FROM tasks WHERE device_id = ? AND project IS ? AND key = ? AND kind = 'work' AND ended IS NOT NULL AND id != ? ORDER BY ended DESC, id DESC LIMIT ?",
                (q) =>
                  q.all(device, project, key, open.id!, STAT_WINDOW).map((r) => Number(r.took_s)),
              )
            : [];
        outcome = {
          action: "finished",
          id: Number(open.id),
          run: {
            project: event.project,
            task: event.task,
            ...maybeKind(kind),
            started,
            ended: when,
            took_s: took,
            prior_median_s: outlierBaseline(took, previous),
            note: event.note ?? text(open.note),
          },
        };
      }
    } else if (open) {
      // A check-in only continues a run. With nothing open it records nothing, so naming a
      // task just to see what it took before never starts a clock.
      const started = String(open.started);
      const kind = openKind ?? "work";
      query(
        db,
        "UPDATE tasks SET title = ?, kind = ?, note = COALESCE(?, note), updated = ? WHERE id = ?",
        (update) => update.run(event.task, kind, event.note ?? null, when, open.id!),
      );
      outcome = {
        action: "continued",
        id: Number(open.id),
        run: {
          project: event.project,
          task: event.task,
          ...maybeKind(kind),
          started,
          age_s: secondsBetween(started, now),
          note: event.note ?? text(open.note),
        },
      };
    }

    query(
      db,
      "DELETE FROM tasks WHERE ended IS NOT NULL AND id NOT IN " +
        "(SELECT id FROM tasks WHERE ended IS NOT NULL ORDER BY ended DESC, id DESC LIMIT ?)",
      (prune) => prune.run(keep),
    );
    query(
      db,
      "DELETE FROM tasks WHERE ended IS NULL AND id NOT IN " +
        "(SELECT id FROM tasks WHERE ended IS NULL ORDER BY updated DESC, id DESC LIMIT ?)",
      (prune) => prune.run(OPEN_MAX),
    );
    return outcome;
  }

  #finished(db: Database, project: string | undefined, device = "local"): TaskRow[] {
    const rows =
      project === undefined
        ? query(
            db,
            `SELECT ${FINISHED_COLUMNS} FROM tasks WHERE device_id = ? AND ended IS NOT NULL ` +
              "ORDER BY ended DESC, id DESC",
            (select) => select.all(device),
          )
        : query(
            db,
            `SELECT ${FINISHED_COLUMNS} FROM tasks WHERE device_id = ? AND ended IS NOT NULL AND project = ? ` +
              "ORDER BY ended DESC, id DESC",
            (select) => select.all(device, project),
          );
    return rows.map(taskRow);
  }

  /**
   * The walltime section: the owner's open runs (any project), and the latest
   * finished runs of `project` (every project when undefined). `focus` is the
   * task this call named; `skip` is the run it just closed.
   */
  walltime(
    now: Date,
    who: TaskOwner,
    project: string | undefined,
    show: number,
    focus?: { key: string; kind?: TaskKind; skip?: number },
  ): Walltime {
    return this.#use((db) => {
      const expireCutoff = stamp(new Date(now.getTime() - STALE_OPEN_S * 1000));
      const staleCutoff = stamp(new Date(now.getTime() - STALE_SHOW_S * 1000));
      const otherCutoff = stamp(new Date(now.getTime() - OTHER_OPEN_S * 1000));

      const ownRows = query(
        db,
        "SELECT project, title, kind, note, started, updated FROM tasks " +
          "WHERE ended IS NULL AND owner = ? AND device_id = ? AND updated >= ? ORDER BY updated DESC, id DESC",
        (select) => select.all(who.owner, who.device ?? "local", expireCutoff),
      );
      const freshOwn = ownRows.filter((row) => String(row.updated) >= staleCutoff);
      const staleOwnCount = ownRows.length - freshOwn.length;
      const open = freshOwn.slice(0, OPEN_SHOW).map(
        (row): TaskRun => ({
          device_id: who.device,
          project: text(row.project),
          task: String(row.title),
          ...maybeKind(normalizeKind(text(row.kind))),
          started: String(row.started),
          age_s: secondsBetween(String(row.started), now),
          note: text(row.note),
        }),
      );

      const otherRows = query(
        db,
        "SELECT project, title, kind, client, device_id, started, updated FROM tasks " +
          "WHERE ended IS NULL AND (owner != ? OR device_id != ?) AND updated > ? ORDER BY updated DESC, id DESC",
        (select) => select.all(who.owner, who.device ?? "local", otherCutoff),
      );
      const elsewhere = otherRows.slice(0, OTHER_SHOW).map(
        (row): TaskRun => ({
          project: text(row.project),
          task: String(row.title),
          ...maybeKind(normalizeKind(text(row.kind))),
          client: text(row.client),
          ...(who.device ? { device_id: String(row.device_id) } : {}),
          updated_age_s: secondsBetween(String(row.updated), now),
          started: String(row.started),
          age_s: secondsBetween(String(row.started), now),
        }),
      );

      const rows = this.#finished(db, project, who.device);
      const workRows = rows.filter((row) => row.kind === "work");
      const milestoneRows = rows.filter((row) => row.kind === "milestone");
      const workGroups = groupRuns(workRows);
      const allGroups = groupRuns(rows);
      const shown = rows.filter((row) => row.id !== focus?.skip).slice(0, Math.max(0, show));
      const recent = shown.map((row): TaskRun => {
        const run: TaskRun = {
          device_id: who.device,
          project: row.project,
          task: row.task,
          ...maybeKind(row.kind),
          started: row.started,
          ended: row.ended,
          ...(row.kind === "milestone" ? { note: row.note } : {}),
          took_s: row.took_s,
        };
        if (row.kind === "work") {
          const runs = workGroups.get(groupId(row.project, row.key, "work"))!;
          run.prior_median_s = priorMedian(runs, runs.indexOf(row));
          if (runs.length > 1) {
            const stat = statOf(runs);
            run.runs = stat.runs;
            run.median_s = stat.median_s;
          }
        }
        return run;
      });

      const result: Walltime = { project, tasks: allGroups.size, open, recent };
      if (milestoneRows.length > 0) result.milestones = milestoneRows.length;
      if (freshOwn.length > OPEN_SHOW) result.open_more = freshOwn.length - OPEN_SHOW;
      if (staleOwnCount > 0) result.stale_open = staleOwnCount;
      if (elsewhere.length > 0) result.elsewhere = elsewhere;
      if (otherRows.length > OTHER_SHOW) result.elsewhere_more = otherRows.length - OTHER_SHOW;

      const visibleWorkIds = new Set(
        shown
          .filter((row) => row.kind === "work")
          .map((row) => groupId(row.project, row.key, "work")),
      );
      if (focus && (focus.kind ?? "work") === "work") {
        const id = groupId(project, focus.key, "work");
        const runs = workGroups.get(id);
        if (runs && (focus.skip !== undefined || !visibleWorkIds.has(id))) {
          result.same = statOf(runs);
          visibleWorkIds.add(id);
        }
      }

      // Surface established repeatable "work" keys not already visible so agents reuse names.
      const repeated = [...workGroups.entries()]
        .filter(([id, runs]) => runs.length >= 2 && !visibleWorkIds.has(id))
        .map(([, runs]) => statOf(runs))
        .sort((a, b) => b.runs - a.runs || b.last.localeCompare(a.last))
        .slice(0, KNOWN_SHOW);
      if (repeated.length > 0) result.known = repeated;

      return result;
    });
  }

  /**
   * The walltime tool: tasks whose name contains `match` (all when undefined), in
   * `project` (every project when undefined). With a match, each task lists its
   * runs, at most `limit` run lines in all; without one, at most `limit` tasks.
   */
  taskReport(
    project: string | undefined,
    match: string | undefined,
    limit: number,
    kindFilter: TaskKindFilter = "all",
    device?: string,
  ): WalltimeReport {
    const needle = match ? taskKey(match) : undefined;
    const rows = this.#use((db) => this.#finished(db, undefined, device)).filter(
      (row) =>
        (!needle || row.key.includes(needle)) && (kindFilter === "all" || row.kind === kindFilter),
    );
    const inScope =
      project === undefined ? rows : rows.filter((row) => sameProject(row.project, project));
    const groups = [...groupRuns(inScope).values()];
    let budget = Math.max(0, limit);
    const tasks = groups.slice(0, Math.max(1, limit)).map((runs): TaskSummary => {
      const latest = runs[0]!;
      const summary: TaskSummary =
        latest.kind === "milestone"
          ? {
              project: latest.project,
              task: latest.task,
              kind: "milestone",
              runs: runs.length,
              last: latest.ended,
              last_took_s: latest.took_s,
              note: latest.note,
            }
          : statOf(runs);
      if (device) summary.device_id = device;
      if (needle && budget > 0) {
        summary.list = runs.slice(0, budget).map((row, index) => ({
          device_id: device,
          prior_median_s: row.kind === "work" ? priorMedian(runs, index) : undefined,
          started: row.started,
          ended: row.ended,
          ...(row.kind === "milestone" ? { note: row.note } : {}),
          took_s: row.took_s,
          task: row.task,
          ...maybeKind(row.kind),
          project: row.project,
          note: row.note,
          client: row.client,
          model: row.model,
        }));
        budget -= summary.list.length;
      }
      return summary;
    });
    const others: WalltimeReport["others"] = [];
    if (project !== undefined) {
      const count = new Map<string, { name: string; keys: Set<string> }>();
      for (const row of rows) {
        if (!row.project || sameProject(row.project, project)) continue;
        const id = row.project.toLowerCase();
        if (!count.has(id)) count.set(id, { name: row.project, keys: new Set() });
        count.get(id)!.keys.add(`${row.kind}\u0000${row.key}`);
      }
      for (const { name, keys } of count.values()) others.push({ project: name, tasks: keys.size });
      others.sort((a, b) => b.tasks - a.tasks || a.project.localeCompare(b.project));
    }
    return {
      device_id: device,
      project,
      match: needle,
      kind: kindFilter === "all" ? undefined : kindFilter,
      tasks: groups.length > 0 ? tasks : [],
      total_tasks: groups.length,
      total_runs: inScope.length,
      others,
    };
  }

  // ------------------------------------------------------------------ stats

  /** Read-only telemetry summary of persisted calls and tasks for `construkt stats`. */
  stats(now: Date, limits: { historyKeep: number; walltimeKeep: number }): StatsReport {
    if (this.path !== ":memory:" && !existsSync(this.path)) {
      return {
        path: this.path,
        exists: false,
        schema_version: 0,
        calls: {
          retained: 0,
          keep: limits.historyKeep,
          last_24h: 0,
          last_7d: 0,
          by_day: [],
          by_client: [],
          by_model: [],
          by_version: [],
          by_section: [],
        },
        tasks: {
          total: 0,
          finished: 0,
          keep: limits.walltimeKeep,
          open: 0,
          stale_open: 0,
          work: 0,
          milestones: 0,
          distinct_work_keys: 0,
          repeated_work_keys: 0,
          by_project: [],
          top_repeated: [],
        },
      };
    }
    const dayAgo = stamp(new Date(now.getTime() - 24 * 3600 * 1000));
    const weekAgo = stamp(new Date(now.getTime() - 7 * 24 * 3600 * 1000));
    const staleCutoff = stamp(new Date(now.getTime() - STALE_SHOW_S * 1000));
    const db = this.#readOnly();
    try {
      db.exec("BEGIN");
      const schemaVersion = Number(
        query(db, "PRAGMA user_version", (s) => s.get())?.user_version ?? 0,
      );
      let callsSeq: number | undefined;
      let tasksSeq: number | undefined;
      try {
        for (const row of query(db, "SELECT name, seq FROM sqlite_sequence", (s) => s.all())) {
          if (row.name === "calls") callsSeq = Number(row.seq);
          if (row.name === "tasks") tasksSeq = Number(row.seq);
        }
      } catch {
        // sqlite_sequence is created only after the first AUTOINCREMENT insert
      }

      const callCols = this.#tableColumns(db, "calls");
      const optional = (col: string) => (callCols.has(col) ? col : `NULL AS ${col}`);
      const callRows = query(
        db,
        `SELECT ts, sections, client, ${optional("model")}, ${optional("version")} FROM calls ORDER BY id ASC`,
        (s) => s.all(),
      );
      let last24 = 0;
      let last7 = 0;
      const byDay = new Map<string, number>();
      const byClient = new Map<string, number>();
      const byModel = new Map<string, number>();
      const byVersion = new Map<string, number>();
      const bySection = new Map<string, number>();
      const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);
      for (const row of callRows) {
        const ts = String(row.ts);
        if (ts >= dayAgo) last24++;
        if (ts >= weekAgo) last7++;
        bump(byDay, ts.slice(0, 10));
        bump(byClient, text(row.client) ?? "(unknown)");
        bump(byModel, text(row.model) ?? "(unset)");
        bump(byVersion, text(row.version) ?? "(unknown)");
        for (const sec of String(row.sections)
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)) {
          bump(bySection, sec);
        }
      }
      const recentDays = [...byDay.entries()]
        .sort((a, b) => b[0].localeCompare(a[0]))
        .slice(0, 7)
        .reverse()
        .map(([name, count]) => ({ name, count }));

      const taskCols = this.#tableColumns(db, "tasks");
      const allTasks =
        taskCols.size === 0
          ? []
          : query(
              db,
              `SELECT id, project, key, title, ${taskCols.has("device_id") ? "device_id" : "'local' AS device_id"}, ${taskCols.has("kind") ? "kind" : "'work' AS kind"}, updated, ended, took_s FROM tasks ORDER BY ended DESC, id DESC`,
              (s) => s.all(),
            );
      let finished = 0;
      let open = 0;
      let staleOpen = 0;
      let workCount = 0;
      let milestoneCount = 0;
      const byProject = new Map<string, number>();
      const finishedWork: FinishedRow[] = [];
      for (const row of allTasks) {
        const proj = text(row.project) ?? "(no project)";
        const kind = normalizeKind(text(row.kind));
        bump(byProject, proj);
        if (kind === "milestone") milestoneCount++;
        else workCount++;
        const ended = text(row.ended);
        if (ended) {
          finished++;
          if (kind === "work") {
            finishedWork.push({
              device_id: String(row.device_id),
              project: text(row.project),
              key: String(row.key),
              task: String(row.title),
              kind: "work",
              ended,
              took_s: Number(row.took_s ?? 0),
            });
          }
        } else {
          open++;
          if (String(row.updated) < staleCutoff) staleOpen++;
        }
      }
      const workGroups = groupRuns(finishedWork);
      const repeated = [...workGroups.values()]
        .filter((runs) => runs.length >= 2)
        .map((runs) => statOf(runs))
        .sort((a, b) => b.runs - a.runs || b.last.localeCompare(a.last));

      return {
        path: this.path,
        exists: true,
        schema_version: schemaVersion,
        calls: {
          retained: callRows.length,
          sequence_high_water: callsSeq,
          keep: limits.historyKeep,
          last_24h: last24,
          last_7d: last7,
          earliest: callRows.length ? String(callRows[0]!.ts) : undefined,
          latest: callRows.length ? String(callRows[callRows.length - 1]!.ts) : undefined,
          by_day: recentDays,
          by_client: sortCounts(byClient),
          by_model: sortCounts(byModel),
          by_version: sortCounts(byVersion),
          by_section: sortCounts(bySection),
        },
        tasks: {
          total: allTasks.length,
          sequence_high_water: tasksSeq,
          finished,
          keep: limits.walltimeKeep,
          open,
          stale_open: staleOpen,
          work: workCount,
          milestones: milestoneCount,
          distinct_work_keys: workGroups.size,
          repeated_work_keys: repeated.length,
          by_project: sortCounts(byProject),
          top_repeated: repeated.slice(0, 10),
        },
      };
    } finally {
      db.close();
    }
  }

  ensureCoordinator(label: string): void {
    this.#write((db) =>
      query(
        db,
        "INSERT INTO devices(id,label) VALUES('local',?) ON CONFLICT(id) DO UPDATE SET label=excluded.label",
        (q) => q.run(label),
      ),
    );
  }

  inviteDevice(id: string, label: string, digest: string, expires: number): void {
    this.#write((db) =>
      query(
        db,
        "INSERT INTO devices(id,label,invitation,expires) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET label=excluded.label, invitation=excluded.invitation, expires=excluded.expires",
        (q) => q.run(id, label, digest, expires),
      ),
    );
  }
  redeemDevice(invitation: string, digest: string, now: number) {
    let device: { id: string; label: string } | undefined;
    this.#write((db) => {
      const row = query(db, "SELECT id,label FROM devices WHERE invitation=? AND expires>?", (q) =>
        q.get(invitation, now),
      );
      if (!row) return;
      query(db, "UPDATE devices SET credential=?,invitation=NULL,expires=NULL WHERE id=?", (q) =>
        q.run(digest, row.id!),
      );
      device = { id: String(row.id), label: String(row.label) };
    });
    return device;
  }
  revokeDevice(id: string): void {
    this.#write((db) =>
      query(db, "UPDATE devices SET credential=NULL,invitation=NULL,expires=NULL WHERE id=?", (q) =>
        q.run(id),
      ),
    );
  }
  deviceForCredential(digest: string) {
    return this.#use((db) => {
      const row = query(db, "SELECT id,label FROM devices WHERE credential=?", (q) =>
        q.get(digest),
      );
      return row ? { id: String(row.id), label: String(row.label) } : undefined;
    });
  }
  observeDevice(id: string, sample: string, now: number): void {
    this.#write((db) =>
      query(db, "UPDATE devices SET sample=?,seen=? WHERE id=?", (q) => q.run(sample, now, id)),
    );
  }
  deviceInventory() {
    return this.#use((db) =>
      query(db, "SELECT id,label,sample,seen FROM devices ORDER BY label", (q) => q.all()).map(
        (row) => ({
          id: String(row.id),
          label: String(row.label),
          sample: text(row.sample),
          seen: row.seen === null ? undefined : Number(row.seen),
        }),
      ),
    );
  }

  // ---------------------------------------------------------------- remotes

  remoteGet(name: string): RemoteRow | undefined {
    const row = this.#use((db) =>
      query(
        db,
        "SELECT key, checked, up, payload, last_seen FROM remotes WHERE name = ?",
        (select) => select.get(name),
      ),
    );
    if (!row) return undefined;
    return {
      key: String(row.key),
      checked: String(row.checked),
      up: Number(row.up) !== 0,
      payload: String(row.payload),
      last_seen:
        row.last_seen === null || row.last_seen === undefined ? undefined : String(row.last_seen),
    };
  }

  remotePut(name: string, key: string, checked: Date, up: boolean, payload: string): void {
    const when = stamp(checked);
    this.#write((db) => {
      query(
        db,
        "INSERT INTO remotes (name, key, checked, up, payload, last_seen) " +
          "VALUES (?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(name) DO UPDATE SET key = excluded.key, checked = excluded.checked, " +
          "up = excluded.up, payload = excluded.payload, " +
          // Keep the old "last seen" only while the entry still means the same host.
          "last_seen = CASE WHEN excluded.last_seen IS NOT NULL THEN excluded.last_seen " +
          "WHEN remotes.key = excluded.key THEN remotes.last_seen ELSE NULL END",
        (upsert) => upsert.run(name, key, when, up ? 1 : 0, payload, up ? when : null),
      );
    });
  }
}
