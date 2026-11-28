/** The local machine as one object, so tests can swap in a fake. */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { type Config, statePath } from "./config.ts";
import { queryGpus } from "./gpu.ts";
import { cpuLoad, disks, memory, uptimeS } from "./load.ts";
import type { Env } from "./model.ts";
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
  warm(): void {
    this.specs().catch(() => {});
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
    try {
      const cached = JSON.parse(readFileSync(this.#cacheFile, "utf8")) as Record<string, unknown>;
      if (cached.key === key && typeof cached.cores === "number" && cached.cores > 0) {
        return cached.cores;
      }
    } catch {
      // no cache yet, or an unreadable one: measure
    }
    const cores = await specs.physicalCores(this.#runner);
    if (cores !== undefined) {
      try {
        mkdirSync(dirname(this.#cacheFile), { recursive: true });
        writeFileSync(this.#cacheFile, `${JSON.stringify({ key, cores })}\n`, "utf8");
      } catch {
        // the cache is only a speed-up
      }
    }
    return cores;
  }

  async env(cfg: Config): Promise<Env> {
    // The CPU sample comes first and alone: the child processes started below
    // would otherwise show up in the figure they are helping to report.
    const [load, diskList] = await Promise.all([cpuLoad(), disks(cfg.env_disks)]);
    const cpu = await specs.cpuName();
    const [machine, ram, gpu] = await Promise.all([
      this.specs(),
      memory(this.#runner),
      queryGpus(cfg.env_gpu, { runner: this.#runner, appleChip: specs.appleChip(cpu) }),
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
      disks: diskList,
      uptime_s: uptimeS(),
      notes: cfg.env_notes,
    };
  }
}
