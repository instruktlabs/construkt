/** The local machine as one object, so tests can swap in a fake. */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { type Config, statePath } from "./config.ts";
import { driveKinds, driveSetKey, type Kinds } from "./drives.ts";
import { queryGpus } from "./gpu.ts";
import { type Limits, limitedLoad, processLimits } from "./limits.ts";
import { cpuLoad, disks, memory, mountTable, uptimeS } from "./load.ts";
import type { Disk, Env, ProcessLimits } from "./model.ts";
import { type Place, place } from "./place.ts";
import { type Runner, run } from "./proc.ts";
import * as specs from "./specs.ts";

export interface StaticSpecs {
  hostname: string;
  os?: string;
  arch?: string;
  cpu?: string;
  cores?: number;
  threads?: number;
}

/** Anything that can describe the machine a snapshot is taken on. */
export interface System {
  env(cfg: Config): Promise<Env>;
  /** Lightweight local disk query (skips CPU sample and nvidia-smi when implemented). */
  disksOnly?(cfg: Config): Promise<Disk[]>;
}

const GIB = 1024 ** 3;

/** The model's form of what processLimits found, or undefined when nothing is limited. */
export function limitsOf(found: Limits, loadPct?: number): ProcessLimits | undefined {
  const limits: ProcessLimits = {};
  if (found.cpus !== undefined) limits.cpus = found.cpus;
  if (found.memory_bytes !== undefined) limits.ram_gb = found.memory_bytes / GIB;
  if (found.memory_used_bytes !== undefined) limits.ram_used_gb = found.memory_used_bytes / GIB;
  if (loadPct !== undefined) limits.load_pct = loadPct;
  return Object.keys(limits).length > 0 ? limits : undefined;
}

/** Static specs are read once and cached; load is measured on every call. */
export class LocalSystem implements System {
  readonly #runner: Runner;
  readonly #cacheFile: string | null;
  readonly #background: boolean;
  readonly #abort = new AbortController();
  #specs: Promise<StaticSpecs> | undefined;
  #place: Promise<Place | undefined> | undefined;
  #kinds: { key: string; kinds: Kinds } | undefined;
  #refreshing: string | undefined;
  #pending: Promise<void> | undefined;

  /**
   * `cacheFile` remembers the physical core count between processes, because the
   * only way to ask Windows for it takes about a second. Pass null to skip it.
   *
   * `background` is for a long-lived server: slow drive-kind queries (Windows
   * PowerShell, macOS diskutil) run behind the snapshot instead of delaying it.
   * A one-shot CLI call awaits them so the first run prints the kinds it paid for.
   */
  constructor(
    runner: Runner = run,
    cacheFile: string | null = join(dirname(statePath()), "specs.json"),
    options: { background?: boolean } = {},
  ) {
    this.#runner = (cmd, opts) => runner(cmd, { signal: this.#abort.signal, ...opts });
    this.#cacheFile = cacheFile;
    this.#background = options.background ?? false;
  }

  /** Cancel any in-flight background or warm-up probes so a server can exit at once. */
  close(): void {
    this.#abort.abort();
  }

  specs(): Promise<StaticSpecs> {
    this.#specs ??= this.#readSpecs();
    return this.#specs;
  }

  /** What kind of machine this is. It cannot change while the process runs. */
  place(): Promise<Place | undefined> {
    this.#place ??= place({ runner: this.#runner }).catch(() => undefined);
    return this.#place;
  }

  /** Read every static spec now, so the first snapshot does not pay for it. */
  warm(cfg?: Config): void {
    this.specs().catch(() => {});
    this.place().catch(() => {});
    disks(cfg?.env_disks)
      .then((list) => this.#driveKinds(list))
      .catch(() => {});
  }

  #readCache(): Record<string, unknown> {
    if (!this.#cacheFile) return {};
    try {
      const data: unknown = JSON.parse(readFileSync(this.#cacheFile, "utf8"));
      return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
    } catch {
      return {}; // no cache yet, or an unreadable one: measure
    }
  }

  #writeCache(patch: Record<string, unknown>): void {
    if (!this.#cacheFile) return;
    const temp = join(
      dirname(this.#cacheFile),
      `.specs-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.tmp`,
    );
    try {
      mkdirSync(dirname(this.#cacheFile), { recursive: true });
      const merged = { ...this.#readCache(), ...patch };
      writeFileSync(temp, `${JSON.stringify(merged)}\n`, "utf8");
      renameSync(temp, this.#cacheFile);
    } catch {
      rmSync(temp, { force: true });
      // the cache is only a speed-up
    }
  }

  /**
   * What kind of disk each mount is.
   *
   * Windows can only be asked through PowerShell, which takes several seconds, and
   * macOS through diskutil, one process per disk. In a long-lived server
   * (`background: true`), a snapshot never waits for either: it uses the answer
   * kept from last time and refreshes in the background when the set of disks has
   * changed. A one-shot CLI run awaits the query when uncached so its first output
   * already includes the kinds. On Linux it is a few file reads and is always awaited.
   */
  async #driveKinds(list: Disk[]): Promise<Kinds> {
    if (list.length === 0) return {};
    const key = `${process.platform}|${driveSetKey(list)}`;
    if (this.#kinds?.key === key) return this.#kinds.kinds;
    const slow = process.platform === "win32" || process.platform === "darwin";
    if (!slow || this.#cacheFile === null) {
      const kinds = await driveKinds(list, { runner: this.#runner, mounts: await mountTable() });
      this.#kinds = { key, kinds };
      return kinds;
    }
    const saved = this.#readCache().drives as { key?: unknown; kinds?: unknown } | undefined;
    const cached =
      typeof saved?.key === "string" && typeof saved.kinds === "object" && saved.kinds !== null
        ? { key: saved.key, kinds: saved.kinds as Kinds }
        : this.#kinds;
    if (cached?.key === key) {
      this.#kinds = cached;
      return cached.kinds;
    }
    if (!this.#background) {
      const kinds = await driveKinds(list, { runner: this.#runner });
      if (Object.keys(kinds).length > 0) {
        this.#kinds = { key, kinds };
        this.#writeCache({ drives: { key, kinds } });
      }
      return kinds;
    }
    this.#refreshKinds(list, key);
    // Until that answers, keep what is still true: a disk whose letter and size are unchanged.
    const unchanged = new Set((cached?.key.split("|").pop() ?? "").split(","));
    const kept: Kinds = {};
    for (const disk of list) {
      const kind = cached?.kinds[disk.mount];
      if (kind && unchanged.has(driveSetKey([disk]))) kept[disk.mount] = kind;
    }
    return kept;
  }

  #refreshKinds(list: Disk[], key: string): void {
    if (this.#refreshing === key) return;
    this.#refreshing = key;
    this.#pending = driveKinds(list, { runner: this.#runner })
      .then((kinds) => {
        // An empty answer is a failed query, which is worth asking again later.
        if (Object.keys(kinds).length === 0) return;
        this.#kinds = { key, kinds };
        this.#writeCache({ drives: { key, kinds } });
      })
      .catch(() => {})
      .finally(() => {
        this.#refreshing = undefined;
      });
  }

  /** Resolves when a background query for drive kinds, if one is running, has finished. */
  settled(): Promise<void> {
    return this.#pending ?? Promise.resolve();
  }

  async #readSpecs(): Promise<StaticSpecs> {
    const [osName, cpu] = await Promise.all([specs.osName(this.#runner), specs.cpuName()]);
    const threads = specs.threads();
    return {
      hostname: specs.hostname(),
      os: osName,
      arch: specs.arch(),
      cpu,
      cores: await this.#cores(cpu, threads),
      threads,
    };
  }

  async #cores(cpu: string | undefined, threads: number | undefined): Promise<number | undefined> {
    if (process.platform !== "win32" || !this.#cacheFile) {
      return specs.physicalCores(this.#runner);
    }
    // The count can only change with the hardware, so it is keyed on the hardware.
    const key = [process.platform, os.release(), cpu, threads].join("|");
    const cached = this.#readCache();
    if (cached.key === key && typeof cached.cores === "number" && cached.cores > 0) {
      return cached.cores;
    }
    const cores = await specs.physicalCores(this.#runner);
    if (cores !== undefined) this.#writeCache({ key, cores });
    return cores;
  }

  /** Local disks with cached/detected kinds, without paying for a CPU sample or nvidia-smi. */
  async disksOnly(cfg: Config): Promise<Disk[]> {
    const diskList = await disks(cfg.env_disks);
    const kinds = await this.#driveKinds(diskList);
    return diskList.map((disk) =>
      kinds[disk.mount] ? { ...disk, kind: kinds[disk.mount] } : disk,
    );
  }

  async env(cfg: Config): Promise<Env> {
    // A handful of file reads, needed before the sample so the limited group's
    // CPU time can be counted over the same window.
    const found = await processLimits().catch(
      () => ({}) as Awaited<ReturnType<typeof processLimits>>,
    );
    // The CPU sample comes first and alone: the child processes started below
    // would otherwise show up in the figure they are helping to report.
    const [load, diskList, limitedPct] = await Promise.all([
      cpuLoad(),
      disks(cfg.env_disks),
      found.cpu_usage && found.cpus ? limitedLoad(found.cpu_usage, found.cpus) : undefined,
    ]);
    const cpu = await specs.cpuName();
    const [machine, ram, gpu, kinds, where] = await Promise.all([
      this.specs(),
      memory(this.#runner),
      queryGpus(cfg.env_gpu, { runner: this.#runner, appleChip: specs.appleChip(cpu) }),
      this.#driveKinds(diskList),
      this.place(),
    ]);
    return {
      name: cfg.env_name || machine.hostname,
      os: machine.os,
      arch: machine.arch,
      cpu: machine.cpu,
      cores: machine.cores,
      threads: machine.threads,
      cpu_load_pct: load,
      ram_total_gb: ram.total,
      ram_used_gb: ram.used,
      limits: limitsOf(found, limitedPct),
      place: where,
      gpus: gpu.gpus,
      gpu_note: gpu.note,
      disks: diskList.map((disk) =>
        kinds[disk.mount] ? { ...disk, kind: kinds[disk.mount] } : disk,
      ),
      uptime_s: uptimeS(),
      notes: cfg.env_notes,
    };
  }
}
