/**
 * SQLite state shared by every harness on the machine.
 *
 * Two tables: the log of orient calls, and the last result per remote host (which
 * doubles as a cache across processes and as the source of "last seen").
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
import type { History } from "./model.ts";
import { stamp } from "./timeinfo.ts";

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
  takePendingContext(now: Date, client: string | undefined, maxAgeS = 10): Caller | undefined {
    const cutoff = stamp(new Date(now.getTime() - maxAgeS * 1000));
    const expiry = stamp(new Date(now.getTime() - 30_000));
    const family = normalizeFamily(client);
    let found: Caller | undefined;
    this.#write((db) => {
      query(db, "DELETE FROM pending_context WHERE ts < ?", (prune) => prune.run(expiry));
      const row = query(
        db,
        "SELECT id, client, model, session FROM pending_context " +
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
    });
    return found;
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
