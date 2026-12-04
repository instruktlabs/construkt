/**
 * The one TOML config file: where it lives, how it is read, checked and edited.
 *
 * Reading never fails a snapshot: a broken file or a bad key becomes a line in
 * `Config.problems` and the default applies. Writing is strict: a change set that
 * does not validate is rejected whole and the file is left untouched.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { parse, patch, stringify } from "@decimalturn/toml-patch";
import { SECTIONS } from "./model.ts";
import { isValidZone } from "./timeinfo.ts";

export const APP = "construkt";
export const NOTES_MAX = 2000;
export const NAME_MAX = 64;
export const GPU_MODES = ["auto", "nvidia", "none"];
export const VIA_MODES = ["ssh"];
export const OS_KINDS = ["posix", "windows"] as const;
export const HOST_FIELDS = ["host", "via", "os", "notes"];
export const STORAGE_VIA = ["rclone"];
export const STORE_FIELDS = ["target", "via", "notes"];

export const REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
// An ssh destination: user@host, hostname, IP or alias. It must not be able to
// start with "-", which ssh would read as an option.
export const SSH_HOST_RE = /^[A-Za-z0-9_[][A-Za-z0-9_.@:[\]%-]{0,252}$/;
// An rclone remote, with an optional path: "gdrive:" or "gdrive:backups/2026". It
// must not be able to start with "-", which rclone would read as an option, and
// its name has two characters or more: rclone reads "C:" as a local drive.
export const STORAGE_TARGET_RE = /^[A-Za-z0-9_][A-Za-z0-9_ .+@-]{1,62}:[^\x00-\x1f\x7f]{0,200}$/;
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;
const hasControl = (text: string) => /[\x00-\x08\x0b-\x1f\x7f]/.test(text);

const HEADER = "# construkt configuration. Edit by hand or through the config_set tool.\n";

/** A requested change was refused. The message is safe to show an agent. */
export class ConfigError extends Error {}

export interface RemoteHost {
  name: string;
  host: string;
  via: string;
  os: string;
  notes: string;
}

/** Storage that is not mounted on any machine, reached through a client such as rclone. */
export interface StorageRemote {
  name: string;
  target: string;
  via: string;
  notes: string;
}

export interface Config {
  path: string;
  exists: boolean;
  env_name: string;
  env_notes: string;
  env_disks?: string[];
  env_gpu: string;
  user_name: string;
  user_notes: string;
  timezone: string;
  sections: string[];
  remotes_timeout_s: number;
  remotes_cache_s: number;
  hosts: RemoteHost[];
  storage_timeout_s: number;
  storage_cache_s: number;
  stores: StorageRemote[];
  history_keep: number;
  history_show: number;
  walltime_keep: number;
  walltime_show: number;
  lock: boolean;
  problems: string[];
}

export function defaults(path: string, overrides: Partial<Config> = {}): Config {
  return {
    path,
    exists: false,
    env_name: "",
    env_notes: "",
    env_gpu: "auto",
    user_name: "",
    user_notes: "",
    timezone: "auto",
    sections: [...SECTIONS],
    remotes_timeout_s: 2,
    remotes_cache_s: 60,
    hosts: [],
    storage_timeout_s: 5,
    storage_cache_s: 3600,
    stores: [],
    history_keep: 2000,
    history_show: 2,
    walltime_keep: 2000,
    walltime_show: 3,
    lock: false,
    problems: [],
    ...overrides,
  };
}

// --------------------------------------------------------------------- paths

/**
 * The home directory, read the way Node documents `os.homedir()`: USERPROFILE on
 * Windows, HOME elsewhere, then the account's own record. Bun on Linux and macOS
 * keeps the HOME it started with (measured with Bun 1.4.2: Node followed a change
 * made inside the process and Bun did not), so the variable is read here directly.
 */
export function homeDir(): string {
  const set = process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME;
  return set || os.homedir();
}

const home = homeDir;

/** Platform config directory, matching where earlier versions kept the file. */
export function configPath(): string {
  if (process.env.CONSTRUKT_CONFIG) return process.env.CONSTRUKT_CONFIG;
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || join(home(), "AppData", "Local");
    return join(base, APP, "config.toml");
  }
  if (process.platform === "darwin") {
    return join(home(), "Library", "Application Support", APP, "config.toml");
  }
  return join(process.env.XDG_CONFIG_HOME || join(home(), ".config"), APP, "config.toml");
}

export function statePath(): string {
  if (process.env.CONSTRUKT_STATE) return process.env.CONSTRUKT_STATE;
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || join(home(), "AppData", "Local");
    return join(base, APP, "history.db");
  }
  if (process.platform === "darwin") {
    return join(home(), "Library", "Application Support", APP, "history.db");
  }
  return join(process.env.XDG_STATE_HOME || join(home(), ".local", "state"), APP, "history.db");
}

// -------------------------------------------------------------------- schema

type Check = (value: unknown) => string | undefined;

const isInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value);
const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const shortText: Check = (value) => {
  if (typeof value !== "string") return "must be a string";
  if (value.length > NAME_MAX || value.includes("\n") || hasControl(value)) {
    return `must be one line of at most ${NAME_MAX} characters`;
  }
  return undefined;
};

const notes: Check = (value) => {
  if (typeof value !== "string") return "must be a string";
  if (value.length > NOTES_MAX) {
    return `must be at most ${NOTES_MAX} characters (got ${value.length})`;
  }
  if (hasControl(value)) return "must not contain control characters";
  return undefined;
};

const choice =
  (options: readonly string[]): Check =>
  (value) =>
    typeof value === "string" && options.includes(value)
      ? undefined
      : `must be one of: ${options.join(", ")}`;

const timezone: Check = (value) => {
  if (value === "auto") return undefined;
  if (typeof value !== "string") return 'must be "auto" or an IANA zone name';
  return isValidZone(value)
    ? undefined
    : `"${value}" is not a known IANA zone (example: "America/New_York")`;
};

const sections: Check = (value) => {
  const valid =
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => (SECTIONS as readonly unknown[]).includes(item));
  return valid ? undefined : `must be a non-empty list drawn from: ${SECTIONS.join(", ")}`;
};

const diskList: Check = (value) =>
  Array.isArray(value) &&
  value.every(
    (item) => typeof item === "string" && item && !item.includes("\n") && !hasControl(item),
  )
    ? undefined
    : "must be a list of mount points";

const numberRange =
  (low: number, high: number): Check =>
  (value) =>
    isNumber(value) && value >= low && value <= high
      ? undefined
      : `must be a number from ${low} to ${high}`;

const intRange =
  (low: number, high: number): Check =>
  (value) =>
    isInt(value) && value >= low && value <= high
      ? undefined
      : `must be a whole number from ${low} to ${high}`;

const bool: Check = (value) => (typeof value === "boolean" ? undefined : "must be true or false");

/** dotted key -> [Config field, validator] */
const SCALARS: Record<string, [keyof Config, Check]> = {
  "env.name": ["env_name", shortText],
  "env.notes": ["env_notes", notes],
  "env.disks": ["env_disks", diskList],
  "env.gpu": ["env_gpu", choice(GPU_MODES)],
  "user.name": ["user_name", shortText],
  "user.notes": ["user_notes", notes],
  "time.timezone": ["timezone", timezone],
  "output.sections": ["sections", sections],
  "remotes.timeout_s": ["remotes_timeout_s", numberRange(0.5, 30)],
  "remotes.cache_s": ["remotes_cache_s", numberRange(0, 3600)],
  "storage.timeout_s": ["storage_timeout_s", numberRange(1, 60)],
  "storage.cache_s": ["storage_cache_s", numberRange(0, 86400)],
  "history.keep": ["history_keep", intRange(0, 50000)],
  "history.show": ["history_show", intRange(0, 20)],
  "walltime.keep": ["walltime_keep", intRange(0, 50000)],
  "walltime.show": ["walltime_show", intRange(0, 20)],
  "server.lock": ["lock", bool],
};
const TABLES = [...new Set(Object.keys(SCALARS).map((key) => key.split(".")[0]!))];

type Table = Record<string, unknown>;
const isTable = (value: unknown): value is Table =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function checkHost(
  entry: unknown,
  index: number,
  seen: Set<string>,
): { host?: RemoteHost; problems: string[] } {
  let where = `remotes.host[${index}]`;
  if (!isTable(entry)) return { problems: [`${where}: must be a table`] };
  const problems = Object.keys(entry)
    .filter((key) => key !== "name" && !HOST_FIELDS.includes(key))
    .map((key) => `${where}.${key}: unknown key`);
  const name = entry.name;
  if (typeof name !== "string" || !REMOTE_NAME_RE.test(name)) {
    return { problems: [...problems, `${where}.name: must be letters, digits, '-' or '_'`] };
  }
  where = `remotes.host.${name}`;
  if (seen.has(name)) return { problems: [...problems, `${where}: duplicate name`] };
  const host = entry.host ?? name;
  if (typeof host !== "string" || !SSH_HOST_RE.test(host)) {
    problems.push(`${where}.host: must be an ssh alias, hostname or user@host`);
  }
  const via = entry.via ?? "ssh";
  if (typeof via !== "string" || !VIA_MODES.includes(via)) {
    problems.push(`${where}.via: must be one of: ${VIA_MODES.join(", ")}`);
  }
  const kind = entry.os ?? "posix";
  if (typeof kind !== "string" || !(OS_KINDS as readonly string[]).includes(kind)) {
    problems.push(`${where}.os: must be one of: ${OS_KINDS.join(", ")}`);
  }
  const hostNotes = entry.notes ?? "";
  const notesError = notes(hostNotes);
  if (notesError) problems.push(`${where}.notes: ${notesError}`);
  if (problems.length > 0) return { problems };
  seen.add(name);
  return {
    host: {
      name,
      host: host as string,
      via: via as string,
      os: kind as string,
      notes: (hostNotes as string).trim(),
    },
    problems: [],
  };
}

function checkStore(
  entry: unknown,
  index: number,
  seen: Set<string>,
): { store?: StorageRemote; problems: string[] } {
  let where = `storage.remote[${index}]`;
  if (!isTable(entry)) return { problems: [`${where}: must be a table`] };
  const problems = Object.keys(entry)
    .filter((key) => key !== "name" && !STORE_FIELDS.includes(key))
    .map((key) => `${where}.${key}: unknown key`);
  const name = entry.name;
  if (typeof name !== "string" || !REMOTE_NAME_RE.test(name)) {
    return { problems: [...problems, `${where}.name: must be letters, digits, '-' or '_'`] };
  }
  where = `storage.remote.${name}`;
  if (seen.has(name)) return { problems: [...problems, `${where}: duplicate name`] };
  const target = entry.target ?? `${name}:`;
  if (typeof target !== "string" || !STORAGE_TARGET_RE.test(target)) {
    problems.push(`${where}.target: must be an rclone remote such as "gdrive:"`);
  }
  const via = entry.via ?? "rclone";
  if (typeof via !== "string" || !STORAGE_VIA.includes(via)) {
    problems.push(`${where}.via: must be one of: ${STORAGE_VIA.join(", ")}`);
  }
  const storeNotes = entry.notes ?? "";
  const notesError = notes(storeNotes);
  if (notesError) problems.push(`${where}.notes: ${notesError}`);
  if (problems.length > 0) return { problems };
  seen.add(name);
  return {
    store: {
      name,
      target: target as string,
      via: via as string,
      notes: (storeNotes as string).trim(),
    },
    problems: [],
  };
}

/** Fill `cfg` from parsed TOML. Returns problems; bad keys keep their default. */
export function validate(data: unknown, cfg: Config): string[] {
  const problems: string[] = [];
  if (!isTable(data)) return ["config must be a TOML table"];
  for (const [table, body] of Object.entries(data)) {
    if (!TABLES.includes(table)) {
      problems.push(`${table}: unknown table`);
      continue;
    }
    if (!isTable(body)) {
      problems.push(`${table}: must be a table`);
      continue;
    }
    for (const [key, raw] of Object.entries(body)) {
      const dotted = `${table}.${key}`;
      if (dotted === "remotes.host") {
        if (!Array.isArray(raw)) {
          problems.push("remotes.host: must be an array of tables ([[remotes.host]])");
          continue;
        }
        const seen = new Set<string>();
        raw.forEach((entry, index) => {
          const checked = checkHost(entry, index, seen);
          problems.push(...checked.problems);
          if (checked.host) cfg.hosts.push(checked.host);
        });
        continue;
      }
      if (dotted === "storage.remote") {
        if (!Array.isArray(raw)) {
          problems.push("storage.remote: must be an array of tables ([[storage.remote]])");
          continue;
        }
        const seen = new Set<string>();
        raw.forEach((entry, index) => {
          const checked = checkStore(entry, index, seen);
          problems.push(...checked.problems);
          if (checked.store) cfg.stores.push(checked.store);
        });
        continue;
      }
      const spec = SCALARS[dotted];
      if (!spec) {
        problems.push(`${dotted}: unknown key`);
        continue;
      }
      // The TOML parser hands back big integers as bigint; config values are small.
      const value = typeof raw === "bigint" ? Number(raw) : raw;
      const error = spec[1](value);
      if (error) {
        problems.push(`${dotted}: ${error}`);
        continue;
      }
      (cfg as unknown as Table)[spec[0]] = typeof value === "string" ? value.trim() : value;
    }
  }
  return problems;
}

// ---------------------------------------------------------------------- load

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function firstLine(error: unknown): string {
  return String((error as Error)?.message ?? error).split("\n")[0] ?? "";
}

export function load(path: string = configPath()): Config {
  const cfg = defaults(path);
  let text: string | undefined;
  try {
    text = readText(path);
  } catch (error) {
    cfg.problems.push(`cannot read ${path}: ${firstLine(error)}`);
    return cfg;
  }
  if (text === undefined) return cfg;
  cfg.exists = true;
  let data: unknown;
  try {
    data = parse(text);
  } catch (error) {
    cfg.problems.push(`config is not valid TOML (${firstLine(error)}); using defaults`);
    return cfg;
  }
  cfg.problems.push(...validate(data, cfg));
  return cfg;
}

// ---------------------------------------------------------------------- edit

function clean(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(/\r\n/g, "\n").replace(CONTROL_RE, "").trim();
  }
  return value;
}

function show(value: unknown): string {
  if (value === undefined || value === null) return "(unset)";
  const text = (typeof value === "string" ? `"${value}"` : JSON.stringify(value)).replace(
    /\n/g,
    "\\n",
  );
  return text.length <= 70 ? text : `${text.slice(0, 67)}..."`;
}

export function settableKeys(): string[] {
  return [
    ...Object.keys(SCALARS).filter((key) => !key.startsWith("server.")),
    ...HOST_FIELDS.map((field) => `remotes.host.<name>.${field}`),
    ...STORE_FIELDS.map((field) => `storage.remote.<name>.${field}`),
  ];
}

/** One of the two lists of named entries in the file. */
interface ListSpec {
  table: string;
  list: string;
  fields: string[];
  /** What a new entry starts as, before the given fields are applied. */
  create(name: string): Table;
  what: string;
}

const HOST_LIST: ListSpec = {
  table: "remotes",
  list: "host",
  fields: HOST_FIELDS,
  create: (name) => ({ name, via: "ssh", host: name }),
  what: "remote",
};

const STORE_LIST: ListSpec = {
  table: "storage",
  list: "remote",
  fields: STORE_FIELDS,
  create: (name) => ({ name, via: "rclone", target: `${name}:` }),
  what: "storage",
};

function changeEntry(data: Table, key: string, value: unknown, spec: ListSpec): string {
  const prefix = `${spec.table}.${spec.list}`;
  const parts = key.split(".");
  const name = parts[2] ?? "";
  if ((parts.length !== 3 && parts.length !== 4) || !REMOTE_NAME_RE.test(name)) {
    throw new ConfigError(
      `${key}: use ${prefix}.<name> or ${prefix}.<name>.<field>, where <name> is ` +
        "letters, digits, '-' or '_'",
    );
  }
  const leaf = parts[3];
  if (leaf !== undefined && !spec.fields.includes(leaf)) {
    throw new ConfigError(`${key}: unknown field. Fields: ${spec.fields.join(", ")}`);
  }
  const remotes = isTable(data[spec.table]) ? (data[spec.table] as Table) : undefined;
  const hosts = Array.isArray(remotes?.[spec.list]) ? (remotes[spec.list] as Table[]) : undefined;
  const index = hosts ? hosts.findIndex((entry) => isTable(entry) && entry.name === name) : -1;

  if (leaf === undefined && value === null) {
    if (!hosts || index < 0) throw new ConfigError(`${key}: no ${spec.what} named ${name}`);
    hosts.splice(index, 1);
    return `${prefix}.${name}: removed`;
  }

  const table = remotes ?? {};
  data[spec.table] = table;
  const list = hosts ?? [];
  table[spec.list] = list;
  const created = index < 0;
  let entry: Table;
  if (created) {
    entry = spec.create(name);
    list.push(entry);
  } else {
    entry = list[index]!;
  }

  if (leaf === undefined) {
    if (!isTable(value)) {
      throw new ConfigError(`${key}: value must be an object of fields, or null to remove`);
    }
    for (const [field, fieldValue] of Object.entries(value)) {
      if (field === "name") continue;
      if (!spec.fields.includes(field)) throw new ConfigError(`${key}.${field}: unknown field`);
      if (fieldValue === null || fieldValue === undefined) delete entry[field];
      else entry[field] = clean(fieldValue);
    }
    return `${prefix}.${name}: ${created ? "added" : "updated"}`;
  }

  const before = created ? undefined : entry[leaf];
  if (value === null) delete entry[leaf];
  else entry[leaf] = value;
  return `${prefix}.${name}.${leaf}: ${created ? "added, " : ""}${show(before)} -> ${show(value)}`;
}

function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.config-${process.pid}-${Date.now()}.tmp`);
  try {
    writeFileSync(temp, text, "utf8");
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * Validate and write `changes` (dotted key -> value, null removes).
 *
 * Returns one human-readable line per change. Throws ConfigError, writing
 * nothing, if the file is locked, a key is unknown or the result is invalid.
 */
export function applyChanges(changes: unknown, path: string = configPath()): string[] {
  if (!isTable(changes) || Object.keys(changes).length === 0) {
    throw new ConfigError("changes must be a non-empty object of dotted keys to values");
  }
  const text = readText(path);
  let data: Table = {};
  if (text !== undefined) {
    try {
      const parsed: unknown = parse(text);
      if (isTable(parsed)) data = structuredClone(parsed);
    } catch (error) {
      throw new ConfigError(
        `${path} is not valid TOML and must be fixed by hand: ${firstLine(error)}`,
      );
    }
  }
  if (isTable(data.server) && data.server.lock === true) {
    throw new ConfigError(
      `config is locked (server.lock = true in ${path}); only the owner can edit it`,
    );
  }

  const report: string[] = [];
  for (const [key, raw] of Object.entries(changes)) {
    const value = clean(raw);
    if (key.startsWith("server.")) {
      throw new ConfigError(`${key}: can only be changed by editing ${path} by hand`);
    }
    if (Object.hasOwn(SCALARS, key)) {
      const [tableName, leaf] = key.split(".") as [string, string];
      const table = isTable(data[tableName]) ? data[tableName] : undefined;
      const before = table?.[leaf];
      if (value === null || value === undefined) {
        if (table) delete table[leaf];
      } else if (table) {
        table[leaf] = value;
      } else {
        data[tableName] = { [leaf]: value };
      }
      report.push(`${key}: ${show(before)} -> ${show(value)}`);
    } else if (key.startsWith("remotes.host.")) {
      report.push(changeEntry(data, key, value, HOST_LIST));
    } else if (key.startsWith("storage.remote.")) {
      report.push(changeEntry(data, key, value, STORE_LIST));
    } else {
      throw new ConfigError(`${key}: unknown key. Settable keys: ${settableKeys().join(", ")}`);
    }
  }

  const problems = validate(data, defaults(path));
  if (problems.length > 0) {
    throw new ConfigError(`nothing written; the result would be invalid: ${problems.join("; ")}`);
  }

  atomicWrite(path, text === undefined ? HEADER + stringify(data) : patch(text, data));
  if (text === undefined) report.push(`created ${path}`);
  return report;
}

/** Text for the config_get tool: where the file is and what is in it. */
export function describe(path: string = configPath()): string {
  const cfg = load(path);
  const lines = [`config file: ${cfg.path}`];
  if (!cfg.exists) lines.push("status: no config file yet; defaults are in use");
  else lines.push(cfg.lock ? "status: locked (config_set is disabled)" : "status: editable");
  if (cfg.exists && !cfg.env_notes && !cfg.user_name && !cfg.user_notes) {
    lines.push(
      "note: machine notes and user info are not set yet (env.notes, user.name, user.notes)",
    );
  }
  lines.push(...cfg.problems.map((problem) => `problem: ${problem}`));
  lines.push(
    "",
    "settable keys (config_set takes an object of these to values; null removes):",
    ...settableKeys().map((key) => `  ${key}`),
    "  remotes.host.<name> = null removes that remote",
    "  storage.remote.<name> = null removes that storage",
  );
  if (cfg.exists) {
    let body: string;
    try {
      body = (readText(path) ?? "").trimEnd();
    } catch (error) {
      body = `(unreadable: ${firstLine(error)})`;
    }
    lines.push("", "current file:", body);
  }
  return lines.join("\n");
}
