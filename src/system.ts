/** The local machine as one object, so tests can swap in a fake. */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { type Config, statePath } from "./config.ts";
import { driveKinds, driveSetKey, type Kinds } from "./drives.ts";
import { queryGpus } from "./gpu.ts";
import { cpuLoad, disks, memory, mountTable, uptimeS } from "./load.ts";
import type { Disk, Env } from "./model.ts";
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
}

/** Static specs are read once and cached; load is measured on every call. */
export class LocalSystem implements System {
  readonly #runner: Runner;
  readonly #cacheFile: string | null;
  #specs: Promise<StaticSpecs> | undefined;
  #kinds: { key: string; kinds: Kinds } | undefined;
  #refreshing: string | undefined;
  #pending: Promise<void> | undefined;

  /**
   * `cacheFile` remembers the physical core count between processes, because the
   * only way to ask Windows for it takes about a second. Pass null to skip it.
   */
  constructor(
    runner: Runner = run,
    cacheFile: string | null = join(dirname(statePath()), "specs.json"),
  ) {
    this.#runner = runner;
    this.#cacheFile = cacheFile;
  }

  specs(): Promise<StaticSpecs> {
    this.#specs ??= this.#readSpecs();
    return this.#specs;
  }

  /** Read every static spec now, so the first snapshot does not pay for it. */
  warm(cfg?: Config): void {
    this.specs().catch(() => {});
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
    try {
      mkdirSync(dirname(this.#cacheFile), { recursive: true });
      const merged = { ...this.#readCache(), ...patch };
      writeFileSync(this.#cacheFile, `${JSON.stringify(merged)}\n`, "utf8");
    } catch {
      // the cache is only a speed-up
    }
  }

  /**
   * What kind of disk each mount is.
   *
   * Windows can only be asked through PowerShell, which takes several seconds. A
   * snapshot never waits for that: it uses the answer kept from last time, and
   * when the set of disks has changed it asks again in the background, so the
   * next snapshot has it. Elsewhere it is a few file reads and is simply awaited.
   */
  async #driveKinds(list: Disk[]): Promise<Kinds> {
    if (list.length === 0) return {};
    const key = `${process.platform}|${driveSetKey(list)}`;
    if (this.#kinds?.key === key) return this.#kinds.kinds;
    if (process.platform !== "win32" || this.#cacheFile === null) {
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

  async env(cfg: Config): Promise<Env> {
    // The CPU sample comes first and alone: the child processes started below
    // would otherwise show up in the figure they are helping to report.
    const [load, diskList] = await Promise.all([cpuLoad(), disks(cfg.env_disks)]);
    const cpu = await specs.cpuName();
    const [machine, ram, gpu, kinds] = await Promise.all([
      this.specs(),
      memory(this.#runner),
      queryGpus(cfg.env_gpu, { runner: this.#runner, appleChip: specs.appleChip(cpu) }),
      this.#driveKinds(diskList),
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
