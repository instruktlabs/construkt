/** Assemble a Snapshot, and the one `orient()` call the CLI and the server share. */

import { type Config, load as loadConfig } from "./config.ts";
import {
  type History,
  type Remote,
  SECTIONS,
  type Section,
  type Snapshot,
  type Storage,
  type Walltime,
  type WalltimeReport,
} from "./model.ts";
import { hostOf } from "./place.ts";
import { resolveProject } from "./project.ts";
import { renderJson, renderText, walltimeReport } from "./render.ts";
import { LocalSystem, type System } from "./system.ts";
import { nowInfo } from "./timeinfo.ts";
import {
  NOTE_MAX,
  oneLine,
  TASK_MAX,
  TASK_STATES,
  type TaskEvent,
  type TaskOutcome,
  type TaskOwner,
  type TaskState,
  taskKey,
} from "./walltime.ts";

/** `fresh` means: ask now, do not answer from what was measured earlier. */
export interface Freshness {
  fresh?: boolean;
}

export interface Prober {
  probeAll(cfg: Config, now: Date, options?: Freshness): Promise<Remote[]>;
}

/** Anything that can report on the storage targets in the config. */
export interface StorageChecker {
  probeAll(cfg: Config, now: Date, options?: Freshness): Promise<Storage[]>;
}

export interface CallLog {
  recent(now: Date, show: number): History;
  recordCall(
    now: Date,
    sections: string[],
    format: string,
    client: string | undefined,
    keep: number,
    meta?: { model?: string; session?: string },
  ): void;
  /** The task log; a store without it has no walltime section. */
  logTask?(now: Date, who: TaskOwner, event: TaskEvent, keep: number): TaskOutcome;
  walltime?(
    now: Date,
    who: TaskOwner,
    project: string | undefined,
    show: number,
    focus?: { key: string; skip?: number },
  ): Walltime;
  taskReport?(
    project: string | undefined,
    match: string | undefined,
    limit: number,
  ): WalltimeReport;
}

/** What the walltime section is read for: whose open runs, which project, which task. */
export interface WalltimeQuery {
  who: TaskOwner;
  project?: string;
  focus?: { key: string; skip?: number };
  /** Include the section even when `sections` leaves it out: the call named a task. */
  force?: boolean;
}

export interface SnapshotOptions {
  system?: System;
  now?: Date;
  prober?: Prober;
  storage?: StorageChecker;
  store?: CallLog;
  /** Re-measure hosts and storage instead of using kept answers. */
  fresh?: boolean;
  /** The environment variables that say who runs this machine; process.env by default. */
  environ?: Record<string, string | undefined>;
  walltime?: WalltimeQuery;
}

export interface OrientOptions extends SnapshotOptions {
  client?: string;
  model?: string;
  session?: string;
  cfg?: Config;
  /** The long text form: one line per disk with free space, one block per host. */
  detail?: boolean;
  /** Set false to leave this call out of the invocation log. */
  record?: boolean;
  /** The task or workflow this call starts, checks in on or finishes. */
  task?: string;
  /** One line on where the task stands. */
  note?: string;
  /** start, done or drop; a check-in when left out. */
  state?: string;
  /** The project to file the task under, in place of the detected one. */
  project?: string;
  /** Owner of open runs when there is no session id: one per server process. */
  instance?: string;
  /** The caller's working directory, where a hook reported it. */
  cwd?: string;
}

const isSection = (name: string): name is Section => (SECTIONS as readonly string[]).includes(name);

/** Returns the sections in their fixed order, and the unknown names that were ignored. */
export function pickSections(
  requested: Iterable<unknown> | null | undefined,
  cfg: Config,
): { chosen: Section[]; unknown: string[] } {
  const configured = SECTIONS.filter((section) => cfg.sections.includes(section));
  if (requested === undefined || requested === null) return { chosen: configured, unknown: [] };
  const wanted = [...requested].map((item) => String(item).trim().toLowerCase());
  const unknown = wanted.filter((item) => !isSection(item));
  const chosen = SECTIONS.filter((section) => wanted.includes(section));
  return { chosen: chosen.length > 0 ? chosen : configured, unknown };
}

function reason(error: unknown): string {
  const message = String((error as Error)?.message ?? error).trim();
  const text = message.split("\n")[0] || (error as Error)?.name || "error";
  return text.slice(0, 120);
}

export async function snapshot(
  cfg: Config,
  sections?: Iterable<unknown> | null,
  options: SnapshotOptions = {},
): Promise<Snapshot> {
  const now = options.now ?? new Date();
  const { chosen, unknown } = pickSections(sections, cfg);
  // Keys are listed in output order, which is also the JSON key order.
  const snap: Snapshot = {
    time: undefined,
    env: undefined,
    remotes: undefined,
    storage: undefined,
    user: undefined,
    history: undefined,
    walltime: undefined,
    configured: cfg.exists,
    ephemeral: undefined,
    notes: cfg.problems.map((problem) => `config: ${problem}`),
    tz: cfg.timezone,
  };
  if (unknown.length > 0) {
    snap.notes.push(
      `ignored unknown section(s) ${unknown.join(", ")}; valid: ${SECTIONS.join(", ")}`,
    );
  }

  const host = hostOf(options.environ);
  if (host.ephemeral) snap.ephemeral = true;

  if (chosen.includes("time")) {
    snap.time = nowInfo(cfg.timezone, now);
    // A cloud machine keeps its own zone (often UTC), not the user's.
    if (host.host && cfg.timezone === "auto") {
      snap.notes.push(
        `time: this is ${host.host === "a CI job" ? "the CI machine" : `the ${host.host}`}'s ` +
          "own zone, not necessarily the user's; time.timezone sets theirs",
      );
    }
  }

  // Remote probes wait on the network, so they run while the local machine is measured.
  const freshness = { fresh: options.fresh === true };
  const pending =
    chosen.includes("remotes") && cfg.hosts.length > 0 && options.prober
      ? options.prober.probeAll(cfg, now, freshness).then(
          (remotes) => ({ remotes }),
          (error: unknown) => ({ error }),
        )
      : undefined;

  const pendingStorage =
    chosen.includes("storage") && cfg.stores.length > 0 && options.storage
      ? options.storage.probeAll(cfg, now, freshness).then(
          (storage) => ({ storage }),
          (error: unknown) => ({ error }),
        )
      : undefined;

  if (chosen.includes("env")) snap.env = await (options.system ?? new LocalSystem()).env(cfg);
  if (chosen.includes("user")) snap.user = { name: cfg.user_name, notes: cfg.user_notes };
  if (chosen.includes("history") && options.store) {
    try {
      snap.history = options.store.recent(now, cfg.history_show);
    } catch (error) {
      // The log must never fail a snapshot.
      snap.history = { count_24h: 0, rows: [], note: `unavailable (${reason(error)})` };
    }
  }
  const wall = options.walltime;
  if (wall && (chosen.includes("walltime") || wall.force) && options.store?.walltime) {
    try {
      snap.walltime = options.store.walltime(
        now,
        wall.who,
        wall.project,
        cfg.walltime_show,
        wall.focus,
      );
    } catch (error) {
      snap.walltime = {
        project: wall.project,
        tasks: 0,
        open: [],
        recent: [],
        note: `unavailable (${reason(error)})`,
      };
    }
  }

  if (pending) {
    const result = await pending;
    if ("remotes" in result) snap.remotes = result.remotes;
    else snap.notes.push(`remotes: probe failed (${reason(result.error)})`);
  }
  if (pendingStorage) {
    const result = await pendingStorage;
    if ("storage" in result) snap.storage = result.storage;
    else snap.notes.push(`storage: check failed (${reason(result.error)})`);
  }
  return snap;
}

const isState = (value: string): value is TaskState =>
  (TASK_STATES as readonly string[]).includes(value);

/**
 * Apply the task this call names, if any, and say what the walltime section
 * should show. Like the call log, it never fails the call: problems become notes.
 */
function logTask(
  cfg: Config,
  wanted: unknown[] | null | undefined,
  now: Date,
  options: OrientOptions,
): { walltime?: WalltimeQuery & { outcome?: TaskOutcome }; notes: string[] } {
  const notes: string[] = [];
  const title = oneLine(options.task, TASK_MAX);
  const state = options.state?.trim().toLowerCase() || undefined;
  if (options.task !== undefined && !title) {
    notes.push("walltime: task must be a short line of text; nothing was logged");
  }
  if (!title && (state || options.note)) {
    notes.push("walltime: state and note only apply with task; ignored");
  }
  if (state && !isState(state)) {
    notes.push(`walltime: unknown state "${state}"; valid: ${TASK_STATES.join(", ")}`);
  }
  const store = options.store;
  const shown = pickSections(wanted, cfg).chosen.includes("walltime");
  if (!store?.walltime || (!shown && !title)) return { notes };

  const who: TaskOwner = {
    owner: options.session ?? options.instance ?? options.client ?? "unknown",
    client: options.client,
    model: options.model,
  };
  const project = resolveProject(options.project, options.cwd);
  const query: WalltimeQuery & { outcome?: TaskOutcome } = { who, project, force: Boolean(title) };
  if (!title || (state && !isState(state))) return { walltime: query, notes };

  if (store.logTask) {
    try {
      const event: TaskEvent = {
        task: title,
        note: oneLine(options.note, NOTE_MAX),
        state: state as TaskState | undefined,
        project,
      };
      query.outcome = store.logTask(now, who, event, cfg.walltime_keep);
    } catch (error) {
      notes.push(`walltime: task not logged (${reason(error)})`);
    }
  }
  const action = query.outcome?.action;
  if (action === "none" && (state === "done" || state === "drop")) {
    notes.push(
      `walltime: no open run of "${title}" to ${state === "drop" ? "drop" : "finish"}; ` +
        "nothing was recorded",
    );
  } else if (action === "none" && options.note) {
    // A progress note on a run that was never started; a bare name is only a look at its times.
    notes.push(`walltime: no open run of "${title}"; pass state start to begin timing it`);
  } else if (action === "off") {
    notes.push("walltime: not logged, because walltime.keep is 0");
  }
  query.focus = {
    key: taskKey(title),
    skip: action === "finished" ? query.outcome?.id : undefined,
  };
  return { walltime: query, notes };
}

/** The walltime tool and `construkt walltime`: what clocked tasks took, as text. */
export function walltimeLookup(
  store: CallLog | undefined,
  cfg: Config,
  args: { task?: string; project?: string; limit?: number; cwd?: string } = {},
): string {
  if (!store?.taskReport) return "walltime: unavailable (no task log here)";
  const every = args.project?.trim().toLowerCase() === "all";
  const project = every ? undefined : resolveProject(args.project, args.cwd);
  try {
    const report = store.taskReport(project, oneLine(args.task, TASK_MAX), args.limit ?? 20);
    return walltimeReport(report, cfg.timezone);
  } catch (error) {
    return `walltime: unavailable (${reason(error)})`;
  }
}

/** Measure, log the call, and return the snapshot as text or JSON text. */
export async function orient(
  sections?: Iterable<unknown> | null,
  format = "text",
  options: OrientOptions = {},
): Promise<string> {
  const cfg = options.cfg ?? loadConfig();
  const now = options.now ?? new Date();
  const wanted = sections === undefined || sections === null ? sections : [...sections];
  const { walltime, notes } = logTask(cfg, wanted, now, options);
  const snap = await snapshot(cfg, wanted, { ...options, now, walltime });
  if (walltime?.outcome?.action === "finished" && snap.walltime && !snap.walltime.note) {
    snap.walltime.finished = walltime.outcome.run;
  }
  snap.notes.push(...notes);
  if (options.record !== false && options.store) {
    try {
      const { chosen } = pickSections(wanted, cfg);
      if (options.model || options.session) {
        options.store.recordCall(now, chosen, format, options.client, cfg.history_keep, {
          model: options.model,
          session: options.session,
        });
      } else {
        options.store.recordCall(now, chosen, format, options.client, cfg.history_keep);
      }
    } catch {
      // A full disk or a locked file is not the agent's problem.
    }
  }
  return format === "json" ? renderJson(snap) : renderText(snap, { detail: options.detail });
}
