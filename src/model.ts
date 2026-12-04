/**
 * Plain data that a snapshot is made of.
 *
 * Every measured field is optional. A value that could not be measured stays
 * undefined and the renderer leaves it out; nothing here is ever filled with a guess.
 * Field names are snake_case because they are the JSON output format.
 */

import type { Place } from "./place.ts";

export type { Place };

export const SECTIONS = [
  "time",
  "env",
  "remotes",
  "storage",
  "user",
  "history",
  "walltime",
] as const;
export type Section = (typeof SECTIONS)[number];

export interface TimeInfo {
  iso: string;
  weekday: string;
  date: string;
  time: string;
  zone: string;
  utc_offset: string;
  iana?: string;
}

export interface Gpu {
  name: string;
  vram_total_gb?: number;
  vram_used_gb?: number;
  util_pct?: number;
  note?: string;
}

export interface Disk {
  mount: string;
  total_gb: number;
  used_pct: number;
  /** Space this user can still write, which on Linux leaves out the blocks kept for root. */
  free_gb?: number;
  /** What it is, when that could be read: "NVMe SSD", "USB HDD", "network". */
  kind?: string;
}

/**
 * What this process may use, where that is less than the machine has: the CPU and
 * memory limits of a container, a CI job or a cloud agent's sandbox.
 */
export interface ProcessLimits {
  cpus?: number;
  ram_gb?: number;
  ram_used_gb?: number;
  /** Share of the CPU limit in use, over the same short sample as the machine's load. */
  load_pct?: number;
}

export interface Env {
  name: string;
  os?: string;
  arch?: string;
  cpu?: string;
  cores?: number;
  threads?: number;
  cpu_load_pct?: number;
  ram_total_gb?: number;
  ram_used_gb?: number;
  limits?: ProcessLimits;
  /** What kind of machine this is, when it is not an ordinary one. */
  place?: Place;
  gpus: Gpu[];
  gpu_note?: string;
  disks: Disk[];
  uptime_s?: number;
  notes: string;
}

export interface Remote {
  name: string;
  host: string;
  via: string;
  up: boolean;
  latency_ms?: number;
  error?: string;
  os?: string;
  cpu?: string;
  threads?: number;
  ram_total_gb?: number;
  load_pct?: number;
  gpus: Gpu[];
  disks: Disk[];
  /** What the machine calls itself, which tells two ssh names for one machine apart. */
  hostname?: string;
  notes: string;
  /** UTC ISO time this result was measured. */
  checked?: string;
  /** Seconds since `checked` when the result came from cache. */
  age_s?: number;
  /** UTC ISO time the host last answered. */
  last_seen?: string;
}

/** Storage that is not a mount on any machine: a cloud drive, reached through a client. */
export interface Storage {
  name: string;
  /** What the client is asked about, for example an rclone remote: "gdrive:". */
  target: string;
  via: string;
  up: boolean;
  latency_ms?: number;
  error?: string;
  total_gb?: number;
  used_gb?: number;
  used_pct?: number;
  notes: string;
  /** UTC ISO time this result was measured. */
  checked?: string;
  /** Seconds since `checked` when the result came from cache. */
  age_s?: number;
  /** UTC ISO time the storage last answered. */
  last_seen?: string;
}

export interface User {
  name: string;
  notes: string;
}

export interface HistoryRow {
  /** UTC ISO time of the call. */
  ts: string;
  client?: string;
  model?: string;
  session?: string;
  age_s?: number;
}

export interface History {
  count_24h: number;
  rows: HistoryRow[];
  note?: string;
}

/** "work" = repeatable command/workflow for medians; "milestone" = one-off session/turn note. */
export type TaskKind = "work" | "milestone";

/**
 * One run of a task an agent named in orient: from the call that opened it to
 * the call that said it was done. Times are UTC ISO.
 */
export interface TaskRun {
  device_id?: string;
  updated_age_s?: number;
  prior_median_s?: number;
  project?: string;
  task: string;
  /** Omitted for default repeatable "work" runs; set to "milestone" for one-off entries. */
  kind?: TaskKind;
  started: string;
  ended?: string;
  took_s?: number;
  /** Seconds since `started`, for a run that is still open. */
  age_s?: number;
  /** The latest one-line note; shown only to the caller that wrote it and in lookups. */
  note?: string;
  client?: string;
  model?: string;
  /** Finished runs of this task kept, and their median, when there is more than one. */
  runs?: number;
  median_s?: number;
}

/** What the finished runs of one task took. Median, min and max cover the last 20. */
export interface TaskStat {
  device_id?: string;
  project?: string;
  task: string;
  kind?: TaskKind;
  runs: number;
  median_s: number;
  min_s: number;
  max_s: number;
  /** UTC ISO time the latest run ended. */
  last: string;
}

/** The walltime section: this caller's open tasks and what earlier ones took. */
export interface Walltime {
  /** The project this call was filed under; undefined means every project. */
  project?: string;
  /** Distinct tasks with a finished run, in this project. */
  tasks: number;
  /** Finished milestone runs in scope, when any exist. */
  milestones?: number;
  open: TaskRun[];
  /** Fresh open runs belonging to this caller beyond the display cap. */
  open_more?: number;
  /** Caller's open runs untouched for over 24h (still open until 7d). */
  stale_open?: number;
  /** Fresh (<6h) open runs owned by other sessions on this machine. */
  elsewhere?: TaskRun[];
  /** Active other-session runs beyond those shown. */
  elsewhere_more?: number;
  /** The run this call closed. */
  finished?: TaskRun;
  /** The run this call dropped. */
  dropped?: TaskRun;
  recent: TaskRun[];
  /** Earlier runs of the task this call named, when they are not among `recent`. */
  same?: TaskStat;
  /** Established repeatable work tasks (runs >= 2) not currently shown in recent/finished. */
  known?: TaskStat[];
  note?: string;
}

/** One task in a lookup, with its runs when the lookup named a task. */
export type TaskSummary = (
  | TaskStat
  | {
      project?: string;
      task: string;
      kind: "milestone";
      runs: number;
      last: string;
      last_took_s: number;
      note?: string;
    }
) & { device_id?: string; list?: TaskRun[] };

/** What the walltime tool returns. */
export interface WalltimeReport {
  device_id?: string;
  project?: string;
  match?: string;
  kind?: TaskKind | "all";
  tasks: TaskSummary[];
  /** Matching tasks and runs in scope, including any not listed. */
  total_tasks: number;
  total_runs: number;
  /** Other projects with matching tasks, when the scope is one project. */
  others: { project: string; tasks: number }[];
}

export interface StatsCount {
  name: string;
  count: number;
}

/** Summary of persisted SQLite telemetry for `construkt stats`. */
export interface StatsReport {
  path: string;
  exists: boolean;
  schema_version: number;
  calls: {
    retained: number;
    sequence_high_water?: number;
    keep: number;
    last_24h: number;
    last_7d: number;
    earliest?: string;
    latest?: string;
    by_day: StatsCount[];
    by_client: StatsCount[];
    by_model: StatsCount[];
    by_version: StatsCount[];
    by_section: StatsCount[];
  };
  tasks: {
    total: number;
    sequence_high_water?: number;
    finished: number;
    keep: number;
    open: number;
    stale_open: number;
    work: number;
    milestones: number;
    distinct_work_keys: number;
    repeated_work_keys: number;
    by_project: StatsCount[];
    top_repeated: TaskStat[];
  };
}

export interface Snapshot {
  time?: TimeInfo;
  env?: Env;
  remotes?: Remote[];
  storage?: Storage[];
  /** Local disks attached when "storage" is explicitly requested without "env". */
  local_disks?: Disk[];
  user?: User;
  history?: History;
  walltime?: Walltime;
  configured: boolean;
  /** The machine is made for this session and discarded after it, so a config written here is lost. */
  ephemeral?: boolean;
  notes: string[];
  /** Zone used to print stored UTC times; a rendering hint, not part of the data. */
  tz: string;
  /** Sections explicitly requested by the caller; rendering hint, dropped in JSON. */
  explicit?: Section[];
}

export function newRemote(name: string, host: string, extra: Partial<Remote> = {}): Remote {
  return { name, host, via: "ssh", up: false, gpus: [], disks: [], notes: "", ...extra };
}

/** The JSON form: no unmeasured fields, floats rounded, rendering hints dropped. */
export function toPlain(snap: Snapshot): Record<string, unknown> {
  const { tz: _tz, explicit: _explicit, ...data } = snap;
  return prune(data) as Record<string, unknown>;
}

function prune(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(prune);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined && item !== null) out[key] = prune(item);
    }
    return out;
  }
  if (typeof value === "number" && !Number.isInteger(value)) return Math.round(value * 100) / 100;
  return value;
}
