/** Live measurements: CPU load, memory, disk usage, uptime. */

import { readdir, readFile, stat, statfs } from "node:fs/promises";
import os from "node:os";
import { type MountEntry, NETWORK_FS, unescapeMount } from "./drives.ts";
import type { Disk } from "./model.ts";
import { ok, type Runner, run } from "./proc.ts";

const GIB = 1024 ** 3;

// Filesystems that are not storage a job could use.
// biome-ignore format: a compact list reads better
const PSEUDO_FS = new Set([
  "autofs", "binfmt_misc", "bpf", "cgroup", "cgroup2", "configfs", "debugfs", "devfs", "devpts",
  "devtmpfs", "efivarfs", "fusectl", "hugetlbfs", "mqueue", "nsfs", "overlay", "proc", "pstore",
  "ramfs", "rpc_pipefs", "securityfs", "squashfs", "sysfs", "tmpfs", "tracefs",
]);
// /etc/ is for the files Docker mounts into a container from the host's disk
// (/etc/hostname, /etc/hosts, /etc/resolv.conf): files, not somewhere to write.
// biome-ignore format: a compact list reads better
const SKIP_MOUNT_PREFIXES = [
  "/snap/", "/boot/", "/run/", "/dev/", "/sys/", "/proc/", "/var/lib/docker/", "/etc/",
];
// A container's own root: an overlay on the host's disk, and where a job writes.
const OVERLAY_FS = new Set(["overlay", "fuse.fuse-overlayfs"]);

function cpuTimes(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    for (const value of Object.values(cpu.times)) total += value;
    idle += cpu.times.idle;
  }
  return { idle, total };
}

/** Percentage over a short sample, so it means "right now". */
export async function cpuLoad(intervalMs = 150): Promise<number | undefined> {
  try {
    const before = cpuTimes();
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    const after = cpuTimes();
    const total = after.total - before.total;
    if (total <= 0) return undefined;
    const busy = 1 - (after.idle - before.idle) / total;
    return Math.round(100 * Math.min(1, Math.max(0, busy)));
  } catch {
    return undefined;
  }
}

/** Bytes of memory a new process could use, which is more than the "free" figure. */
async function availableBytes(runner: Runner): Promise<number> {
  if (process.platform === "linux") {
    const info = await readFile("/proc/meminfo", "utf8").catch(() => "");
    const kb = /^MemAvailable:\s+(\d+)\s*kB/m.exec(info)?.[1];
    if (kb) return Number(kb) * 1024;
  }
  if (process.platform === "darwin") {
    const result = await runner(["vm_stat"], { timeoutS: 2 });
    const usable = ok(result) ? availableFromVmStat(result.out) : undefined;
    if (usable !== undefined) return usable;
  }
  return os.freemem();
}

/**
 * Bytes a new process could use, from `vm_stat`: free, speculative and inactive pages.
 *
 * The kernel counts speculative pages as free (XNU's vm_stats():
 * `free_count = vm_page_free_count + speculative_count`), and vm_stat prints them
 * apart, taking them out of "Pages free" (`free_count - speculative_count`), so
 * both lines are needed. Leaving them out overstated memory in use by 2.7 GB of
 * 14 GB on a macOS CI runner. Inactive pages can be reused as well.
 */
export function availableFromVmStat(text: string): number | undefined {
  const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  const pages = (label: string) => {
    const value = new RegExp(`^${label}:\\s+(\\d+)`, "m").exec(text)?.[1];
    return value === undefined ? undefined : Number(value);
  };
  const free = pages("Pages free");
  if (!(pageSize > 0) || free === undefined) return undefined;
  const usable = free + (pages("Pages speculative") ?? 0) + (pages("Pages inactive") ?? 0);
  return usable > 0 ? usable * pageSize : undefined;
}

/** Total and used memory in GiB, where used is total minus available. */
export async function memory(runner: Runner = run): Promise<{ total?: number; used?: number }> {
  try {
    const total = os.totalmem();
    if (!(total > 0)) return {};
    const available = Math.min(total, await availableBytes(runner));
    return { total: total / GIB, used: (total - available) / GIB };
  } catch {
    return {};
  }
}

export function uptimeS(): number | undefined {
  const seconds = os.uptime();
  return seconds >= 0 ? Math.floor(seconds) : undefined;
}

/** Real mounts from the text of /proc/mounts, one per device, network shares included. */
export function mountTableFromProc(text: string): MountEntry[] {
  const entries: MountEntry[] = [];
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    const [device, rawMount, fstype] = line.split(" ");
    if (!device || !rawMount || !fstype) continue;
    const mount = unescapeMount(rawMount);
    const kind = fstype.toLowerCase();
    const containerRoot = mount === "/" && OVERLAY_FS.has(kind);
    // A share is named host:/path or //host/share, so it is known by its filesystem.
    const real = device.startsWith("/") || NETWORK_FS.has(kind);
    if (!containerRoot && (PSEUDO_FS.has(kind) || !real)) continue;
    if (
      mount === "/boot" ||
      SKIP_MOUNT_PREFIXES.some((prefix) => mount.startsWith(prefix)) ||
      seen.has(device)
    ) {
      continue;
    }
    seen.add(device);
    entries.push({ mount, device, fstype: kind });
  }
  return entries;
}

/** Real mount points from the text of /proc/mounts, one per device. */
export function mountsFromProc(text: string): string[] {
  return mountTableFromProc(text).map((entry) => entry.mount);
}

/** The mounts behind the default disk list, where the platform has a table to read. */
export async function mountTable(): Promise<MountEntry[]> {
  if (process.platform !== "linux") return [];
  return mountTableFromProc(await readFile("/proc/mounts", "utf8").catch(() => ""));
}
async function defaultMounts(): Promise<string[]> {
  if (process.platform === "win32") {
    return Array.from({ length: 26 }, (_unused, index) => `${String.fromCharCode(65 + index)}:\\`);
  }
  if (process.platform === "linux") {
    const mounts = mountsFromProc(await readFile("/proc/mounts", "utf8").catch(() => ""));
    return mounts.length > 0 ? mounts : ["/"];
  }
  if (process.platform === "darwin") {
    // "/" plus other volumes; /Volumes also holds a link back to the boot disk.
    const root = await stat("/");
    const mounts = ["/"];
    for (const name of await readdir("/Volumes").catch(() => [] as string[])) {
      const path = `/Volumes/${name}`;
      const info = await stat(path).catch(() => undefined);
      if (info?.isDirectory() && info.dev !== root.dev) mounts.push(path);
    }
    return mounts;
  }
  return ["/"];
}

/** 'C:\', 'c:/', 'c:' -> 'C:'. */
function label(mount: string): string {
  return process.platform === "win32" && /^[A-Za-z]:[\\/]?$/.test(mount)
    ? mount.slice(0, 2).toUpperCase()
    : mount;
}

/**
 * How full a filesystem is, as its own tools say it.
 *
 * Elsewhere this is df's figure: used over used plus what an ordinary user may
 * still write, so blocks kept for root do not count as free. On macOS the startup
 * disk is an APFS container shared by several volumes, and "/" is the small sealed
 * system volume: its used blocks are about 10 GB, while the free blocks are the
 * whole container's. Only size minus free says how full that disk is.
 *
 * GNU df rounds up, so a disk it calls 87% full is 87% here too, not 86%.
 * Windows has no df to agree with, so it rounds to the nearest point.
 */
export function usedPct(
  stats: { blocks: number; bfree: number; bavail: number },
  platform: string,
): number {
  if (platform === "darwin") {
    return Math.round((100 * Math.max(0, stats.blocks - stats.bavail)) / stats.blocks);
  }
  const used = stats.blocks - stats.bfree;
  const reachable = used + stats.bavail;
  if (!(reachable > 0)) return 0;
  if (platform === "win32") return Math.round((100 * used) / reachable);
  // Whole numbers, as df does it, so no float error can tip the figure a point.
  const scaled = 100 * used;
  const rest = scaled % reachable;
  return (scaled - rest) / reachable + (rest > 0 ? 1 : 0);
}

async function usage(mount: string): Promise<Disk | undefined> {
  // An empty card reader or a dead network drive can hang; do not wait on it.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), 750);
  });
  try {
    const stats = await Promise.race([statfs(mount), timeout]);
    if (!stats || !(stats.blocks > 0)) return undefined;
    return {
      mount: label(mount),
      total_gb: (stats.blocks * stats.bsize) / GIB,
      used_pct: usedPct(stats, process.platform),
      free_gb: (stats.bavail * stats.bsize) / GIB,
    };
  } catch {
    return undefined; // unmounted, denied or no such drive
  } finally {
    clearTimeout(timer);
  }
}

export async function disks(selected?: string[]): Promise<Disk[]> {
  try {
    const mounts = selected ?? (await defaultMounts());
    const results = await Promise.all(mounts.map(usage));
    return results.filter((disk): disk is Disk => disk !== undefined);
  } catch {
    return [];
  }
}
