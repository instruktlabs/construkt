/**
 * The CPU and memory this process may actually use, where that is less than the
 * machine has.
 *
 * In a container (a cloud agent's sandbox, a CI job, Docker), /proc/meminfo and
 * the CPU list describe the host. The limits are in the process's cgroup: measured
 * in a scope limited to 2 CPUs and 2 GB on a 16 GB, 8-thread laptop, Node and Bun
 * both reported 8 CPUs and 15 GB, while cpu.max said 2 and memory.max 2 GB. Limits
 * can be set on any ancestor group, so every level from the process's own group up
 * to the root is read and the tightest one wins.
 *
 * Linux only, with cgroup v2 and a v1 fallback. Nothing here runs a program.
 */

import { readFile } from "node:fs/promises";
import os from "node:os";

const ROOT = "/sys/fs/cgroup";
/** cgroup v1 writes "no limit" as a huge number near 2^63. */
const V1_UNLIMITED = 2 ** 60;

export type ReadText = (path: string) => Promise<string | undefined>;

const readText: ReadText = (path) => readFile(path, "utf8").catch(() => undefined);

export interface Limits {
  /** CPUs this process may keep busy: the CPU quota, or the CPUs it may run on. */
  cpus?: number;
  memory_bytes?: number;
  /** Memory the limited group holds, not counting cache the kernel can drop. */
  memory_used_bytes?: number;
  /** Where to read CPU time used, to work out load against the quota. */
  cpu_usage?: { path: string; unit: "usec" | "nsec" };
}

/** The lines of /proc/self/cgroup: the v2 path and each v1 controller's path. */
export function parseProcCgroup(text: string): { v2?: string; v1: Record<string, string> } {
  const v1: Record<string, string> = {};
  let v2: string | undefined;
  for (const line of text.split("\n")) {
    const match = /^(\d+):([^:]*):(.*)$/.exec(line.trim());
    if (!match) continue;
    const [, id, controllers, path] = match as unknown as [string, string, string, string];
    if (id === "0" && controllers === "") v2 = path || "/";
    else for (const name of controllers.split(",")) if (name) v1[name] = path || "/";
  }
  return { v2, v1 };
}

/** '/a/b/c' -> ['/a/b/c', '/a/b', '/a', '/']. */
export function levels(path: string): string[] {
  const parts = path.split("/").filter(Boolean);
  const out: string[] = [];
  for (let count = parts.length; count >= 0; count--)
    out.push(`/${parts.slice(0, count).join("/")}`);
  return out;
}

const dirOf = (base: string, level: string) => (level === "/" ? base : `${base}${level}`);

/** 'max 100000' -> undefined, '200000 100000' -> 2. */
export function parseCpuMax(text: string | undefined): number | undefined {
  const [quota, period] = (text ?? "").trim().split(/\s+/);
  const q = Number(quota);
  const p = Number(period);
  return quota !== "max" && q > 0 && p > 0 ? q / p : undefined;
}

function bytes(text: string | undefined, unlimited = Number.POSITIVE_INFINITY): number | undefined {
  const value = Number((text ?? "").trim());
  return (text ?? "").trim() !== "max" && value > 0 && value < unlimited ? value : undefined;
}

function statValue(text: string | undefined, key: string): number | undefined {
  const value = new RegExp(`^${key}\\s+(\\d+)$`, "m").exec(text ?? "")?.[1];
  return value === undefined ? undefined : Number(value);
}

async function v2Limits(path: string, read: ReadText): Promise<Limits> {
  const limits: Limits = {};
  let memoryDir: string | undefined;
  for (const level of levels(path)) {
    const dir = dirOf(ROOT, level);
    const cpus = parseCpuMax(await read(`${dir}/cpu.max`));
    if (cpus !== undefined && (limits.cpus === undefined || cpus < limits.cpus)) {
      limits.cpus = cpus;
      limits.cpu_usage = { path: `${dir}/cpu.stat`, unit: "usec" };
    }
    const memory = bytes(await read(`${dir}/memory.max`));
    if (
      memory !== undefined &&
      (limits.memory_bytes === undefined || memory < limits.memory_bytes)
    ) {
      limits.memory_bytes = memory;
      memoryDir = dir;
    }
  }
  if (memoryDir) {
    const current = bytes(await read(`${memoryDir}/memory.current`));
    const inactive = statValue(await read(`${memoryDir}/memory.stat`), "inactive_file") ?? 0;
    if (current !== undefined) limits.memory_used_bytes = Math.max(0, current - inactive);
  }
  return limits;
}

/** v1 groups are usually mounted at the container's own root; walk up every level. */
async function v1Limits(paths: Record<string, string>, read: ReadText): Promise<Limits> {
  const limits: Limits = {};
  // A controller is mounted under its own name, or several under one joined name
  // ("cpu,cpuacct"), usually with symlinks for each; every spelling is tried.
  const dirsFor = (controller: string, mounts: string[]) => {
    const path = paths[controller] ?? "/";
    return levels(path).flatMap((level) => mounts.map((mount) => dirOf(`${ROOT}/${mount}`, level)));
  };
  const cpuMounts = ["cpu", "cpu,cpuacct", "cpuacct,cpu"];
  const acctMounts = ["cpuacct", "cpu,cpuacct", "cpuacct,cpu"];
  if (paths.cpu !== undefined) {
    for (const dir of dirsFor("cpu", cpuMounts)) {
      const quota = await read(`${dir}/cpu.cfs_quota_us`);
      const period = quota !== undefined ? await read(`${dir}/cpu.cfs_period_us`) : undefined;
      const q = Number(quota?.trim());
      const p = Number(period?.trim());
      if (q > 0 && p > 0) {
        const cpus = q / p;
        if (limits.cpus === undefined || cpus < limits.cpus) {
          limits.cpus = cpus;
          if (paths.cpuacct !== undefined) {
            for (const acctDir of dirsFor("cpuacct", acctMounts)) {
              if ((await read(`${acctDir}/cpuacct.usage`)) !== undefined) {
                limits.cpu_usage = { path: `${acctDir}/cpuacct.usage`, unit: "nsec" };
                break;
              }
            }
          }
        }
      }
    }
  }
  if (paths.memory !== undefined) {
    let memoryDir: string | undefined;
    for (const dir of dirsFor("memory", ["memory"])) {
      const limit = bytes(await read(`${dir}/memory.limit_in_bytes`), V1_UNLIMITED);
      if (
        limit !== undefined &&
        (limits.memory_bytes === undefined || limit < limits.memory_bytes)
      ) {
        limits.memory_bytes = limit;
        memoryDir = dir;
      }
    }
    if (memoryDir) {
      const usage = bytes(await read(`${memoryDir}/memory.usage_in_bytes`));
      const inactive =
        statValue(await read(`${memoryDir}/memory.stat`), "total_inactive_file") ?? 0;
      if (usage !== undefined) limits.memory_used_bytes = Math.max(0, usage - inactive);
    }
  }
  return limits;
}

/**
 * The limits that apply to this process, keeping only those below what the machine
 * has: a 64 GB limit on a 16 GB machine limits nothing.
 */
export async function processLimits(
  options: {
    read?: ReadText;
    platform?: string;
    hostThreads?: number;
    hostMemoryBytes?: number;
    /** CPUs this process may be scheduled on (its affinity). */
    affinity?: number;
  } = {},
): Promise<Limits> {
  const { read = readText, platform = process.platform } = options;
  const hostThreads = options.hostThreads ?? os.cpus().length;
  const hostMemory = options.hostMemoryBytes ?? os.totalmem();
  const affinity = options.affinity ?? os.availableParallelism?.();
  if (platform !== "linux") return {};
  const parsed = parseProcCgroup((await read("/proc/self/cgroup")) ?? "");
  const v2 = parsed.v2 !== undefined ? await v2Limits(parsed.v2, read) : {};
  const needV1 =
    Object.keys(parsed.v1).length > 0 && (v2.cpus === undefined || v2.memory_bytes === undefined);
  const v1 = needV1 ? await v1Limits(parsed.v1, read) : {};
  const found: Limits = {
    cpus: v2.cpus ?? v1.cpus,
    cpu_usage: v2.cpus !== undefined ? v2.cpu_usage : v1.cpu_usage,
    memory_bytes: v2.memory_bytes ?? v1.memory_bytes,
    memory_used_bytes: v2.memory_bytes !== undefined ? v2.memory_used_bytes : v1.memory_used_bytes,
  };
  const limits: Limits = {};
  // A process pinned to fewer CPUs than its quota cannot use the quota.
  let cpus = found.cpus;
  if (affinity !== undefined && affinity > 0 && (cpus === undefined || affinity < cpus)) {
    cpus = affinity;
  }
  if (cpus !== undefined && hostThreads > 0 && cpus < hostThreads) {
    limits.cpus = Math.round(cpus * 100) / 100;
    if (found.cpu_usage && found.cpus !== undefined && found.cpus <= cpus) {
      limits.cpu_usage = found.cpu_usage;
    }
  }
  if (found.memory_bytes !== undefined && (!(hostMemory > 0) || found.memory_bytes < hostMemory)) {
    limits.memory_bytes = found.memory_bytes;
    limits.memory_used_bytes = found.memory_used_bytes;
  }
  return limits;
}

/** CPU time the limited group has used so far, in microseconds. */
export async function cpuUsageUs(
  usage: NonNullable<Limits["cpu_usage"]>,
  read: ReadText = readText,
): Promise<number | undefined> {
  const text = await read(usage.path);
  if (usage.unit === "usec") return statValue(text, "usage_usec");
  const ns = Number((text ?? "").trim());
  return ns > 0 ? ns / 1000 : undefined;
}

/** Load against the limit over a short window: 100% means the quota is used up. */
export async function limitedLoad(
  usage: NonNullable<Limits["cpu_usage"]>,
  cpus: number,
  intervalMs = 150,
  read: ReadText = readText,
): Promise<number | undefined> {
  const start = performance.now();
  const before = await cpuUsageUs(usage, read);
  await new Promise((resolve) => setTimeout(resolve, intervalMs));
  const after = await cpuUsageUs(usage, read);
  const elapsedUs = (performance.now() - start) * 1000;
  if (before === undefined || after === undefined || !(elapsedUs > 0) || !(cpus > 0)) {
    return undefined;
  }
  return Math.round(100 * Math.min(1, Math.max(0, (after - before) / (elapsedUs * cpus))));
}
