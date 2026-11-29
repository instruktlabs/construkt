/**
 * Storage that is not mounted on any machine: a cloud drive, asked about through
 * rclone, which already speaks to the providers and already holds the sign-in.
 *
 * Like remote hosts, it is opt-in. Only the targets listed in the config are
 * asked, plus one an agent passes in to test. Asking costs a network round trip
 * of half a second to a few seconds, and a quota changes slowly, so answers are
 * kept for an hour by default. The server hands back a kept answer at once and
 * renews it in the background, so a snapshot waits on the network only the first
 * time a target is seen.
 */

import type { Config, StorageRemote } from "./config.ts";
import { STORAGE_TARGET_RE } from "./config.ts";
import type { Storage } from "./model.ts";
import { type Runner, type RunResult, run } from "./proc.ts";
import type { RemoteStore } from "./remotes.ts";
import { storageLine } from "./render.ts";
import type { Freshness } from "./snapshot.ts";
import { stamp } from "./timeinfo.ts";

const GIB = 1024 ** 3;
const MAX_PARALLEL = 8;
/** Transient failures (rate limits, expired tokens) must not be cached for an hour. */
const ERROR_CACHE_MAX_S = 60;

/** Anything that can test one unlisted storage target. */
export interface StorageDetector {
  detect(target: string, timeoutS?: number): Promise<Storage>;
}

/** The argv that asks rclone how full a target is. The target goes after `--`. */
export function aboutCommand(target: string, timeoutS: number): string[] {
  if (!STORAGE_TARGET_RE.test(target)) {
    throw new Error(`not a valid rclone remote: ${JSON.stringify(target)}`);
  }
  const limit = `${Math.max(1, Math.ceil(timeoutS))}s`;
  // One request and no retries inside rclone: measured with Google Drive, a
  // refused request comes back in 0.3 s, while rclone's own retries back off and
  // were still failing 30 s later. The prober starts again instead (see #ask).
  // biome-ignore format: one option per pair reads better
  return [
    "rclone", "about", "--json",
    "--contimeout", limit,
    "--timeout", limit,
    "--retries", "1",
    "--low-level-retries", "1",
    "--", target,
  ];
}

const RATE_LIMITED = "rate limited by the provider";
/** A provider refuses some requests as rate-limited; a new process is a new roll. */
const ATTEMPTS = 3;

/** Sizes from `rclone about --json`. Providers leave out what they do not track. */
export function parseAbout(text: string): Pick<Storage, "total_gb" | "used_gb" | "used_pct"> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return {};
  }
  if (typeof data !== "object" || data === null) return {};
  const bytes = (key: string) => {
    const value = (data as Record<string, unknown>)[key];
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  };
  const total = bytes("total");
  const free = bytes("free");
  // "used" leaves out what other services hold against the same quota (mail,
  // photos, the trash), so the space actually gone is the total minus what is free.
  const used = total !== undefined && free !== undefined ? total - free : bytes("used");
  const sizes: Pick<Storage, "total_gb" | "used_gb" | "used_pct"> = {};
  if (total !== undefined && total > 0) sizes.total_gb = total / GIB;
  if (used !== undefined) sizes.used_gb = used / GIB;
  if (total !== undefined && total > 0 && used !== undefined) {
    sizes.used_pct = Math.min(100, Math.max(0, Math.round((100 * used) / total)));
  }
  return sizes;
}

/** A short reason an agent can act on. */
export function classifyFailure(result: RunResult, timeoutS: number): string {
  if (result.missing) return "rclone not installed";
  if (result.timedOut) return `timeout ${timeoutS}s`;
  const err = result.err.toLowerCase();
  if (err.includes("didn't find section in config file")) return "no such rclone remote";
  if (err.includes("doesn't support about") || err.includes("about not supported")) {
    return "reports no quota";
  }
  if (/invalid_grant|token (?:has )?expired|couldn't fetch token|reauth|unauthorized/.test(err)) {
    return "sign-in expired";
  }
  if (/ratelimitexceeded|rate limit|too many requests|\b429\b/.test(err)) return RATE_LIMITED;
  if (/timeout|timed out|deadline exceeded/.test(err)) return `timeout ${timeoutS}s`;
  if (/no such host|dial tcp|network is unreachable/.test(err)) return "no network";
  // Anything else: pass on what rclone itself said, without its timestamp.
  const said = result.err
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/[\x00-\x1f\x7f]/g, "")
        .replace(/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d\s+/, "")
        .replace(/^(?:CRITICAL|ERROR|NOTICE)\s*:\s*/, "")
        .trim(),
    )
    .filter(Boolean)
    .pop();
  return said ? `rclone exit ${result.code}: ${said.slice(0, 100)}` : `rclone exit ${result.code}`;
}

/** 'gdrive:' -> 'gdrive', 'My Drive:backups' -> 'My-Drive': a config name for a target. */
export function suggestStoreName(target: string): string {
  const label = (target.split(":")[0] ?? "")
    .replace(/[^A-Za-z0-9_-]/g, "-")
    .replace(/^-+|-+$/g, "");
  return label.slice(0, 63) || "storage";
}

interface CacheEntry {
  key: string;
  checked: Date;
  storage: Storage;
}

/** The state store keeps hosts and storage in one table; this keeps their names apart. */
const row = (name: string) => `storage:${name}`;

export class StorageProber implements StorageDetector {
  readonly #runner: Runner;
  readonly #store: RemoteStore | undefined;
  readonly #background: boolean;
  readonly #pauseMs: number;
  readonly #cache = new Map<string, CacheEntry>();
  readonly #renewing = new Map<string, Promise<void>>();

  /**
   * `background` is for a long-lived server: a stale answer is returned at once
   * and renewed behind it. A one-shot command asks again instead, since it will
   * not be around to use a later answer.
   */
  constructor(
    runner: Runner = run,
    store?: RemoteStore,
    options: { background?: boolean; pauseMs?: number } = {},
  ) {
    this.#runner = runner;
    this.#store = store;
    this.#background = options.background ?? false;
    this.#pauseMs = options.pauseMs ?? 300;
  }

  async #ask(base: Storage, timeoutS: number): Promise<Storage> {
    let command: string[];
    try {
      command = aboutCommand(base.target, timeoutS);
    } catch (error) {
      return { ...base, up: false, error: (error as Error).message };
    }
    let result = await this.#runner(command, { timeoutS: timeoutS + 2 });
    let spentS = result.elapsedS;
    const failed = () => result.code !== 0 || result.timedOut || result.missing;
    for (let attempt = 1; attempt < ATTEMPTS && spentS < timeoutS; attempt++) {
      if (!failed() || classifyFailure(result, timeoutS) !== RATE_LIMITED) break;
      await new Promise((done) => setTimeout(done, this.#pauseMs));
      result = await this.#runner(command, { timeoutS: timeoutS + 2 });
      spentS += result.elapsedS + this.#pauseMs / 1000;
    }
    if (failed()) return { ...base, up: false, error: classifyFailure(result, timeoutS) };
    return {
      ...base,
      up: true,
      latency_ms: Math.round(result.elapsedS * 1000),
      ...parseAbout(result.out),
    };
  }

  /** Test a target that is not in the config. */
  detect(target: string, timeoutS = 10): Promise<Storage> {
    const name = suggestStoreName(target);
    return this.#ask({ name, target, via: "rclone", up: false, notes: "" }, timeoutS);
  }

  async #measure(entry: StorageRemote, key: string, cfg: Config, now: Date): Promise<Storage> {
    const base: Storage = {
      name: entry.name,
      target: entry.target,
      via: entry.via,
      up: false,
      notes: entry.notes,
    };
    const storage = await this.#ask(base, cfg.storage_timeout_s);
    storage.checked = stamp(now);
    if (storage.up) storage.last_seen = storage.checked;
    this.#cache.set(entry.name, { key, checked: now, storage });
    if (this.#store) {
      try {
        this.#store.remotePut(row(entry.name), key, now, storage.up, JSON.stringify(storage));
        if (!storage.up) storage.last_seen = this.#store.remoteGet(row(entry.name))?.last_seen;
      } catch {
        // state is optional
      }
    }
    return { ...storage };
  }

  #kept(name: string, key: string): CacheEntry | undefined {
    let entry = this.#cache.get(name);
    if (this.#store) {
      try {
        const saved = this.#store.remoteGet(row(name));
        const checked = saved ? new Date(saved.checked) : undefined;
        if (
          saved &&
          checked &&
          !Number.isNaN(checked.getTime()) &&
          (!entry || checked.getTime() > entry.checked.getTime())
        ) {
          const storage = { ...(JSON.parse(saved.payload) as Storage), last_seen: saved.last_seen };
          entry = { key: saved.key, checked, storage };
          this.#cache.set(name, entry);
        }
      } catch {
        // keep any in-memory entry
      }
    }
    return entry?.key === key ? entry : undefined;
  }

  /** `fresh` asks now and waits for the answer, even in a server with one kept. */
  async probe(
    entry: StorageRemote,
    cfg: Config,
    now: Date,
    options: Freshness = {},
  ): Promise<Storage> {
    const key = `${entry.via}:${entry.target}`;
    const kept =
      cfg.storage_cache_s > 0 && !options.fresh ? this.#kept(entry.name, key) : undefined;
    if (kept) {
      const age = (now.getTime() - kept.checked.getTime()) / 1000;
      const ttl = kept.storage.up
        ? cfg.storage_cache_s
        : Math.min(cfg.storage_cache_s, ERROR_CACHE_MAX_S);
      const fresh = age >= 0 && age < ttl;
      // In the server an expired answer, a failure included, is shown with its age
      // while it is asked again behind the call: a target that keeps failing (an
      // expired token, a machine that is off) must not stall every orient for its
      // timeout. A failure expires within a minute, so recovery shows up soon.
      if (!fresh && this.#background && !this.#renewing.has(entry.name)) {
        const renewal = this.#measure(entry, key, cfg, new Date())
          .then(() => {})
          .catch(() => {})
          .finally(() => this.#renewing.delete(entry.name));
        this.#renewing.set(entry.name, renewal);
      }
      if (fresh || this.#background) {
        return { ...kept.storage, notes: entry.notes, age_s: Math.max(0, Math.floor(age)) };
      }
    }
    return this.#measure(entry, key, cfg, now);
  }

  async probeAll(cfg: Config, now: Date, options: Freshness = {}): Promise<Storage[]> {
    const results = new Array<Storage>(cfg.stores.length);
    let next = 0;
    const worker = async () => {
      while (next < cfg.stores.length) {
        const index = next++;
        results[index] = await this.probe(cfg.stores[index]!, cfg, now, options);
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, cfg.stores.length) }, worker));
    return results;
  }

  /** Resolves when every background renewal now running has finished. */
  async settled(): Promise<void> {
    await Promise.all([...this.#renewing.values()]);
  }
}

/** Text for one tested target: is it answering, and how to add it. */
export async function storageReport(
  rawTarget: string,
  options: { prober: StorageDetector; timeoutS?: number },
): Promise<{ line: string; change?: Record<string, unknown>; storage?: Storage }> {
  const target = String(rawTarget).trim();
  if (!STORAGE_TARGET_RE.test(target)) {
    return {
      line: `${target || "(empty)"} - cannot test: must be an rclone remote such as "gdrive:"`,
    };
  }
  const storage = await options.prober.detect(target, options.timeoutS ?? 10);
  const line = storageLine(storage);
  if (!storage.up) return { line, storage };
  return { line, storage, change: { [`storage.remote.${storage.name}`]: { target } } };
}
