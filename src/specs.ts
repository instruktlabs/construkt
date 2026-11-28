/** Static facts about this machine: OS, architecture, CPU model, core counts. */

import { readFile } from "node:fs/promises";
import os from "node:os";
import { ok, type Runner, run } from "./proc.ts";

export function hostname(): string {
  return (os.hostname() || "unknown").split(".")[0] || "unknown";
}

export function arch(): string | undefined {
  const machine = os.arch();
  if (!machine) return undefined;
  return ({ x64: "x86_64", ia32: "x86" } as Record<string, string>)[machine] ?? machine;
}

/** Parse the KEY=value lines of /etc/os-release. */
export function parseOsRelease(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) out[match[1]!] = match[2]!.replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

export async function osName(runner: Runner = run): Promise<string | undefined> {
  try {
    if (process.platform === "win32") return os.version() || "Windows";
    if (process.platform === "darwin") {
      const result = await runner(["sw_vers", "-productVersion"], { timeoutS: 2 });
      return ok(result) && result.out.trim() ? `macOS ${result.out.trim()}` : "macOS";
    }
    const release = parseOsRelease(await readFile("/etc/os-release", "utf8").catch(() => ""));
    if (release.NAME && release.VERSION_ID) return `${release.NAME} ${release.VERSION_ID}`;
    return release.PRETTY_NAME || release.NAME || `${os.type()} ${os.release()}`.trim();
  } catch {
    return os.type() || undefined;
  }
}

/** 'Intel(R) Core(TM) i7-9700K CPU @ 3.60GHz' -> 'Intel Core i7-9700K'. */
export function cleanCpuName(raw: string): string {
  return raw
    .replace(/\((R|TM|tm|r)\)/g, "")
    .replace(/\s+@\s+[\d.]+\s*[GM]Hz/, "")
    .replace(/\s+\d+-Core Processor\b/, "")
    .replace(/\s+with Radeon\b.*$/i, "")
    .replace(/\s+(CPU|Processor)\b/, "")
    .replace(/\s+/g, " ")
    .trim();
}

export async function cpuName(): Promise<string | undefined> {
  let raw = os.cpus()[0]?.model?.trim();
  if (!raw && process.platform === "linux") {
    // ARM boards often leave the model blank and name the chip elsewhere.
    const info = await readFile("/proc/cpuinfo", "utf8").catch(() => "");
    raw = /^(?:Hardware|Model)\s*:\s*(.+)$/m.exec(info)?.[1]?.trim();
  }
  return raw ? cleanCpuName(raw) : undefined;
}

export function threads(): number | undefined {
  return os.cpus().length || undefined;
}

/** Count distinct (package, core) pairs in /proc/cpuinfo. */
export function coresFromCpuinfo(text: string): number | undefined {
  const seen = new Set<string>();
  let physical = "";
  for (const line of text.split(/\r?\n/)) {
    const [label, value] = line.split(":").map((cell) => cell.trim());
    if (label === "physical id") physical = value ?? "";
    else if (label === "core id") seen.add(`${physical}:${value}`);
  }
  return seen.size || undefined;
}

const WINDOWS_CORES = [
  "powershell",
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  "(Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum",
];

/**
 * Physical core count. Node has no API for it, so each platform is asked its own
 * way. The Windows query takes over a second, which is why LocalSystem caches it.
 */
export async function physicalCores(runner: Runner = run): Promise<number | undefined> {
  try {
    if (process.platform === "linux") {
      return coresFromCpuinfo(await readFile("/proc/cpuinfo", "utf8"));
    }
    const cmd =
      process.platform === "darwin"
        ? ["sysctl", "-n", "hw.physicalcpu"]
        : process.platform === "win32"
          ? WINDOWS_CORES
          : undefined;
    if (!cmd) return undefined;
    const result = await runner(cmd, { timeoutS: 8 });
    const count = Number.parseInt(result.out.trim(), 10);
    return ok(result) && count > 0 ? count : undefined;
  } catch {
    return undefined;
  }
}

/** The chip name doubles as the GPU model on Apple Silicon. */
export function appleChip(cpu: string | undefined): string | undefined {
  if (process.platform === "darwin" && os.arch() === "arm64" && cpu?.startsWith("Apple")) {
    return cpu;
  }
  return undefined;
}
