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

import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { type Caller, normalizeFamily } from "./caller.ts";
import { statePath } from "./config.ts";
import type { History, TaskRun, TaskSummary, Walltime, WalltimeReport } from "./model.ts";
import { stamp } from "./timeinfo.ts";
import {
  type FinishedRow,
  groupId,
  groupRuns,
  OPEN_MAX,
  STALE_OPEN_S,
  statOf,
  type TaskEvent,
  type TaskOutcome,
  type TaskOwner,
  taskKey,
} from "./walltime.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    sections TEXT NOT NULL,
    format TEXT NOT NULL,
    client TEXT,
    model TEXT,
    session TEXT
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
    note TEXT,
    owner TEXT NOT NULL,
    client TEXT,
    model TEXT,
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

type DatabaseClass = new (path: string) => Database;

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
    started: String(row.started),
    ended: String(row.ended ?? ""),
    took_s: Number(row.took_s ?? 0),
    note: text(row.note),
    client: text(row.client),
    model: text(row.model),
  };
}

const FINISHED_COLUMNS = "id, project, key, title, note, client, model, started, ended, took_s";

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

  #migrate(db: Database): void {
    const columns = new Set(
      query(db, "PRAGMA table_info(calls)", (info) => info.all()).map((row) => String(row.name)),
    );
    if (!columns.has("model")) db.exec("ALTER TABLE calls ADD COLUMN model TEXT");
    if (!columns.has("session")) db.exec("ALTER TABLE calls ADD COLUMN session TEXT");
  }

  #open(): Database {
    const Database = databaseClass();
    // Recover if the state file or its folder was deleted while a server was running.
    if (this.#ready && !existsSync(this.path)) this.#ready = false;
    if (!this.#ready) mkdirSync(dirname(this.path), { recursive: true });
    const db = new Database(this.path);
    try {
      db.exec(`PRAGMA busy_timeout = ${this.#busyMs}`);
      if (!this.#ready) {
        try {
          db.exec("PRAGMA journal_mode = WAL");
        } catch {
          // some filesystems cannot do WAL; the default journal still works
        }
        db.exec(SCHEMA);
        this.#migrate(db);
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
    meta?: { model?: string; session?: string },
  ): void {
    this.#write((db) => {
      if (keep > 0) {
        query(
          db,
          "INSERT INTO calls (ts, sections, format, client, model, session) VALUES (?, ?, ?, ?, ?, ?)",
          (insert) =>
            insert.run(
              stamp(now),
              sections.join(","),
              format,
              client ?? null,
              meta?.model ?? null,
              meta?.session ?? null,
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
  ): (Caller & { cwd?: string }) | undefined {
    const cutoff = stamp(new Date(now.getTime() - maxAgeS * 1000));
    const expiry = stamp(new Date(now.getTime() - 30_000));
    const family = normalizeFamily(client);
    let found: (Caller & { cwd?: string }) | undefined;
    this.#write((db) => {
      query(db, "DELETE FROM pending_context WHERE ts < ?", (prune) => prune.run(expiry));
      const row = query(
        db,
        "SELECT id, client, model, session, cwd FROM pending_context " +
          "WHERE ts >= ? AND (? IS NULL OR family IS NULL OR family = ?) " +
          "ORDER BY id DESC LIMIT 1",
        (select) => select.get(cutoff, family ?? null, family ?? null),
      );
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
    const key = taskKey(event.task);
    const project = event.project ?? null;
    const when = stamp(now);
    let outcome: TaskOutcome = { action: "none" };
    this.#write((db) => {
      const stale = stamp(new Date(now.getTime() - STALE_OPEN_S * 1000));
      query(db, "DELETE FROM tasks WHERE ended IS NULL AND updated < ?", (prune) =>
        prune.run(stale),
      );
      if (keep <= 0) {
        query(db, "DELETE FROM tasks", (prune) => prune.run());
        outcome = { action: "off" };
        return;
      }
      const open = query(
        db,
        "SELECT id, started, note FROM tasks WHERE ended IS NULL AND owner = ? AND key = ? " +
          "AND project IS ? ORDER BY id DESC LIMIT 1",
        (select) => select.get(who.owner, key, project),
      );
      const remove = (id: Value) =>
        query(db, "DELETE FROM tasks WHERE id = ?", (del) => del.run(id));
      const insert = (): number => {
        query(
          db,
          "INSERT INTO tasks (project, key, title, note, owner, client, model, started, updated) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          (add) =>
            add.run(
              project,
              key,
              event.task,
              event.note ?? null,
              who.owner,
              who.client ?? null,
              who.model ?? null,
              when,
              when,
            ),
        );
        return Number(query(db, "SELECT last_insert_rowid() AS id", (last) => last.get())?.id);
      };
      const opened = (action: TaskOutcome["action"]): TaskOutcome => ({
        action,
        id: insert(),
        run: {
          project: event.project,
          task: event.task,
          started: when,
          age_s: 0,
          note: event.note,
        },
      });

      if (event.state === "start") {
        if (open) remove(open.id!);
        outcome = opened(open ? "restarted" : "opened");
      } else if (event.state === "drop") {
        if (open) {
          remove(open.id!);
          outcome = { action: "dropped" };
        }
      } else if (event.state === "done") {
        if (open) {
          const started = String(open.started);
          const took = secondsBetween(started, now);
          query(
            db,
            "UPDATE tasks SET title = ?, note = COALESCE(?, note), updated = ?, ended = ?, " +
              "took_s = ? WHERE id = ?",
            (update) => update.run(event.task, event.note ?? null, when, when, took, open.id!),
          );
          outcome = {
            action: "finished",
            id: Number(open.id),
            run: {
              project: event.project,
              task: event.task,
              started,
              ended: when,
              took_s: took,
              note: event.note ?? text(open.note),
            },
          };
        }
      } else if (open) {
        // A check-in only continues a run. With nothing open it records nothing, so naming a
        // task just to see what it took before never starts a clock.
        const started = String(open.started);
        query(
          db,
          "UPDATE tasks SET title = ?, note = COALESCE(?, note), updated = ? WHERE id = ?",
          (update) => update.run(event.task, event.note ?? null, when, open.id!),
        );
        outcome = {
          action: "continued",
          id: Number(open.id),
          run: {
            project: event.project,
            task: event.task,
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
    });
    return outcome;
  }

  #finished(db: Database, project: string | undefined): TaskRow[] {
    const rows =
      project === undefined
        ? query(
            db,
            `SELECT ${FINISHED_COLUMNS} FROM tasks WHERE ended IS NOT NULL ` +
              "ORDER BY ended DESC, id DESC",
            (select) => select.all(),
          )
        : query(
            db,
            `SELECT ${FINISHED_COLUMNS} FROM tasks WHERE ended IS NOT NULL AND project = ? ` +
              "ORDER BY ended DESC, id DESC",
            (select) => select.all(project),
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
    focus?: { key: string; skip?: number },
  ): Walltime {
    return this.#use((db) => {
      const stale = stamp(new Date(now.getTime() - STALE_OPEN_S * 1000));
      const open = query(
        db,
        "SELECT project, title, note, started FROM tasks WHERE ended IS NULL AND owner = ? " +
          "AND updated >= ? ORDER BY updated DESC, id DESC LIMIT 3",
        (select) => select.all(who.owner, stale),
      ).map(
        (row): TaskRun => ({
          project: text(row.project),
          task: String(row.title),
          started: String(row.started),
          age_s: secondsBetween(String(row.started), now),
          note: text(row.note),
        }),
      );
      const rows = this.#finished(db, project);
      const groups = groupRuns(rows);
      const shown = rows.filter((row) => row.id !== focus?.skip).slice(0, Math.max(0, show));
      const recent = shown.map((row): TaskRun => {
        const runs = groups.get(groupId(row.project, row.key))!;
        const run: TaskRun = {
          project: row.project,
          task: row.task,
          started: row.started,
          ended: row.ended,
          took_s: row.took_s,
        };
        if (runs.length > 1) {
          const stat = statOf(runs);
          run.runs = stat.runs;
          run.median_s = stat.median_s;
        }
        return run;
      });
      const result: Walltime = { project, tasks: groups.size, open, recent };
      if (focus) {
        const id = groupId(project, focus.key);
        const runs = groups.get(id);
        const visible = shown.some((row) => groupId(row.project, row.key) === id);
        if (runs && (focus.skip !== undefined || !visible)) result.same = statOf(runs);
      }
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
  ): WalltimeReport {
    const needle = match ? taskKey(match) : undefined;
    const rows = this.#use((db) => this.#finished(db, undefined)).filter(
      (row) => !needle || row.key.includes(needle),
    );
    const inScope =
      project === undefined ? rows : rows.filter((row) => sameProject(row.project, project));
    const groups = [...groupRuns(inScope).values()];
    let budget = Math.max(0, limit);
    const tasks = groups.slice(0, Math.max(1, limit)).map((runs): TaskSummary => {
      const summary: TaskSummary = statOf(runs);
      if (needle && budget > 0) {
        summary.list = runs.slice(0, budget).map((row) => ({
          started: row.started,
          ended: row.ended,
          took_s: row.took_s,
          task: row.task,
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
        count.get(id)!.keys.add(row.key);
      }
      for (const { name, keys } of count.values()) others.push({ project: name, tasks: keys.size });
      others.sort((a, b) => b.tasks - a.tasks || a.project.localeCompare(b.project));
    }
    return {
      project,
      match: needle,
      tasks: groups.length > 0 ? tasks : [],
      total_tasks: groups.length,
      total_runs: inScope.length,
      others,
    };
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
