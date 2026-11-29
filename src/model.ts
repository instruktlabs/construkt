/**
 * Plain data that a snapshot is made of.
 *
 * Every measured field is optional. A value that could not be measured stays
 * undefined and the renderer leaves it out; nothing here is ever filled with a guess.
 * Field names are snake_case because they are the JSON output format.
 */

import type { Place } from "./place.ts";

export type { Place };

export const SECTIONS = ["time", "env", "remotes", "storage", "user", "history"] as const;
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

export interface Snapshot {
  time?: TimeInfo;
  env?: Env;
  remotes?: Remote[];
  storage?: Storage[];
  user?: User;
  history?: History;
  configured: boolean;
  /** The machine is made for this session and discarded after it, so a config written here is lost. */
  ephemeral?: boolean;
  notes: string[];
  /** Zone used to print stored UTC times; a rendering hint, not part of the data. */
  tz: string;
}

export function newRemote(name: string, host: string, extra: Partial<Remote> = {}): Remote {
  return { name, host, via: "ssh", up: false, gpus: [], disks: [], notes: "", ...extra };
}

/** The JSON form: no unmeasured fields, floats rounded, rendering hints dropped. */
export function toPlain(snap: Snapshot): Record<string, unknown> {
  const { tz: _tz, ...data } = snap;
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
