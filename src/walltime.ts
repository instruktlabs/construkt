/**
 * Task names, notes and timing figures for the walltime log.
 *
 * Agents write task names and notes with no approval step, and later agents
 * read them, so both are cut to one short line with control characters removed.
 */

import type { TaskKind, TaskRun, TaskStat } from "./model.ts";

/** Who opened a run: the session id where the harness gives one, else the server process. */
export interface TaskOwner {
  device?: string;
  eventId?: string;
  owner: string;
  client?: string;
  model?: string;
  version?: string;
}

/** What one orient call says about a task. `task` and `note` are already cleaned. */
export interface TaskEvent {
  task: string;
  kind?: TaskKind;
  note?: string;
  state?: TaskState;
  project?: string;
}

export interface TaskOutcome {
  action:
    | "opened"
    | "continued"
    | "restarted"
    | "finished"
    | "dropped"
    | "none"
    | "off"
    | "conflict";
  run?: TaskRun;
  /** Row id of the run, so the section can leave the run it just closed out of `recent`. */
  id?: number;
}

export const TASK_MAX = 64;
export const NOTE_MAX = 240;
/** Median, min and max cover this many of a task's latest runs. */
export const STAT_WINDOW = 20;
/** An open run no call has touched for this long is deleted, never counted. */
export const STALE_OPEN_S = 7 * 24 * 3600;
/** Open runs untouched longer than this collapse into a single stale summary line. */
export const STALE_SHOW_S = 24 * 3600;
/** Other sessions' open runs updated within this window appear in the `elsewhere:` line. */
export const OTHER_OPEN_S = 6 * 3600;
/** Caller's fresh open runs shown before printing `and N more open`. */
export const OPEN_SHOW = 5;
/** Other-session active runs shown on the compact `elsewhere:` line. */
export const OTHER_SHOW = 3;
/** Established repeatable work keys surfaced inline to cut name drift. */
export const KNOWN_SHOW = 4;
/** Flag finished repeatable work runs exceeding this multiple of their median. */
export const OUTLIER_FACTOR = 3;
export const OUTLIER_MIN_MEDIAN_S = 60;
/** At most this many open runs are kept, across every caller. */
export const OPEN_MAX = 200;

export const TASK_STATES = ["start", "done", "drop"] as const;
export type TaskState = (typeof TASK_STATES)[number];

export const TASK_KINDS = ["work", "milestone"] as const;
export type TaskKindFilter = TaskKind | "all";
export const TASK_KIND_FILTERS = ["work", "milestone", "all"] as const;

export function normalizeKind(value: unknown): TaskKind {
  return value === "milestone" ? "milestone" : "work";
}

function collapseLine(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** One printable line: control characters and runs of spaces become one space. */
export function oneLine(value: unknown, max: number): string | undefined {
  const text = collapseLine(value).slice(0, max).trim();
  return text || undefined;
}

/**
 * Clean a note to one printable line of at most `max` chars. When longer, cut
 * at a nearby word boundary and append `...` instead of slicing mid-word.
 */
export function truncateNote(
  value: unknown,
  max = NOTE_MAX,
): { text?: string; truncated: boolean } {
  const clean = collapseLine(value);
  if (!clean) return { truncated: false };
  if (clean.length <= max) return { text: clean, truncated: false };
  if (max <= 3) return { text: clean.slice(0, max), truncated: true };
  const budget = max - 3;
  const head = clean.slice(0, budget);
  const lastSpace = head.lastIndexOf(" ");
  const cut =
    lastSpace > 0 && clean[budget] !== " "
      ? head.slice(0, lastSpace)
      : head.replace(/[\uD800-\uDBFF]$/, "").trimEnd();
  return { text: `${cut || head.trimEnd()}...`, truncated: true };
}

/** What makes two names the same task: case and spacing do not count. */
export function taskKey(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ");
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return Math.floor((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/** True when a finished repeatable work run is suspiciously longer than its median. */
export function isOutlier(
  tookS: number | undefined,
  medianS: number | undefined,
  runs: number | undefined,
): boolean {
  if (tookS === undefined || medianS === undefined || runs === undefined) return false;
  return runs >= 2 && medianS >= OUTLIER_MIN_MEDIAN_S && tookS > OUTLIER_FACTOR * medianS;
}

/** The reference window ends immediately before the run being evaluated. */
export function outlierBaseline(took: number, prior: number[]): number | undefined {
  if (prior.length < 2) return undefined;
  const baseline = median(prior);
  return isOutlier(took, baseline, prior.length) ? baseline : undefined;
}

/** A run as read back for statistics, newest first. */
export interface FinishedRow {
  device_id?: string;
  project?: string;
  key: string;
  task: string;
  kind?: TaskKind;
  ended: string;
  took_s: number;
}

/** Statistics for one task from its finished runs, given newest first. */
export function statOf(rows: FinishedRow[]): TaskStat {
  const window = rows.slice(0, STAT_WINDOW).map((row) => row.took_s);
  const first = rows[0]!;
  const stat: TaskStat = {
    project: first.project,
    task: first.task,
    runs: rows.length,
    median_s: median(window),
    min_s: Math.min(...window),
    max_s: Math.max(...window),
    last: first.ended,
  };
  if (first.device_id) stat.device_id = first.device_id;
  if (first.kind === "milestone") stat.kind = "milestone";
  return stat;
}

/** Group finished runs (newest first) by project, kind and task, keeping that order. */
export function groupRuns<T extends FinishedRow>(rows: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const base = groupId(row.project, row.key, row.kind);
    const id = row.device_id ? JSON.stringify([row.device_id, base]) : base;
    const list = groups.get(id);
    if (list) list.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

export function groupId(project: string | undefined, key: string, kind: TaskKind = "work"): string {
  const base = `${(project ?? "").toLowerCase()}\u0000${key}`;
  return kind === "milestone" ? `${base}\u0000milestone` : base;
}
