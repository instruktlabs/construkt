/**
 * Task names, notes and timing figures for the walltime log.
 *
 * Agents write task names and notes with no approval step, and later agents
 * read them, so both are cut to one short line with control characters removed.
 */

import type { TaskRun, TaskStat } from "./model.ts";

/** Who opened a run: the session id where the harness gives one, else the server process. */
export interface TaskOwner {
  owner: string;
  client?: string;
  model?: string;
}

/** What one orient call says about a task. `task` and `note` are already cleaned. */
export interface TaskEvent {
  task: string;
  note?: string;
  state?: TaskState;
  project?: string;
}

export interface TaskOutcome {
  action: "opened" | "continued" | "restarted" | "finished" | "dropped" | "none" | "off";
  run?: TaskRun;
  /** Row id of the run, so the section can leave the run it just closed out of `recent`. */
  id?: number;
}

export const TASK_MAX = 64;
export const NOTE_MAX = 120;
/** Median, min and max cover this many of a task's latest runs. */
export const STAT_WINDOW = 20;
/** An open run no call has touched for this long is deleted, never counted. */
export const STALE_OPEN_S = 7 * 24 * 3600;
/** At most this many open runs are kept, across every caller. */
export const OPEN_MAX = 200;

export const TASK_STATES = ["start", "done", "drop"] as const;
export type TaskState = (typeof TASK_STATES)[number];

/** One printable line: control characters and runs of spaces become one space. */
export function oneLine(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
  return text || undefined;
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

/** A run as read back for statistics, newest first. */
export interface FinishedRow {
  project?: string;
  key: string;
  task: string;
  ended: string;
  took_s: number;
}

/** Statistics for one task from its finished runs, given newest first. */
export function statOf(rows: FinishedRow[]): TaskStat {
  const window = rows.slice(0, STAT_WINDOW).map((row) => row.took_s);
  const first = rows[0]!;
  return {
    project: first.project,
    task: first.task,
    runs: rows.length,
    median_s: median(window),
    min_s: Math.min(...window),
    max_s: Math.max(...window),
    last: first.ended,
  };
}

/** Group finished runs (newest first) by project and task, keeping that order. */
export function groupRuns<T extends FinishedRow>(rows: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = groupId(row.project, row.key);
    const list = groups.get(id);
    if (list) list.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

export function groupId(project: string | undefined, key: string): string {
  return `${(project ?? "").toLowerCase()}\u0000${key}`;
}
