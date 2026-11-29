/** Assemble a Snapshot, and the one `orient()` call the CLI and the server share. */

import { type Config, load as loadConfig } from "./config.ts";
import {
  type History,
  type Remote,
  SECTIONS,
  type Section,
  type Snapshot,
  type Storage,
} from "./model.ts";
import { hostOf } from "./place.ts";
import { renderJson, renderText } from "./render.ts";
import { LocalSystem, type System } from "./system.ts";
import { nowInfo } from "./timeinfo.ts";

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

/** Measure, log the call, and return the snapshot as text or JSON text. */
export async function orient(
  sections?: Iterable<unknown> | null,
  format = "text",
  options: OrientOptions = {},
): Promise<string> {
  const cfg = options.cfg ?? loadConfig();
  const now = options.now ?? new Date();
  const wanted = sections === undefined || sections === null ? sections : [...sections];
  const snap = await snapshot(cfg, wanted, { ...options, now });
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
