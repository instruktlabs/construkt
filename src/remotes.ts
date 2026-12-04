/**
 * Reach the remote hosts the user listed, over the system ssh, and nothing else.
 *
 * One ssh call per host runs a small built-in probe script, so nothing needs to be
 * installed on the remote. ssh runs in BatchMode: it uses the user's existing keys,
 * agent and ssh config, and fails fast instead of prompting.
 *
 * The server never scans a network. It contacts only hosts from the config file,
 * plus any host an agent passes to `discover` or a user passes to `construkt probe`.
 */

import { type Config, OS_KINDS, type RemoteHost, SSH_HOST_RE } from "./config.ts";
import { parseNvidiaCsv } from "./gpu.ts";
import type { RemoteRow } from "./history.ts";
import { usedPct } from "./load.ts";
import { type Disk, type Gpu, newRemote, type Remote } from "./model.ts";
import probePs1 from "./probes/probe.ps1" with { type: "text" };
import probeSh from "./probes/probe.sh" with { type: "text" };
import { type Runner, type RunResult, run } from "./proc.ts";
import { remoteLine } from "./render.ts";
import type { Freshness } from "./snapshot.ts";
import { cleanCpuName } from "./specs.ts";
import { stamp } from "./timeinfo.ts";

/** Time allowed for the probe script itself, on top of the connect timeout. */
export const PROBE_BUDGET_S = 6;
/** Failures expire faster than healthy snapshots so a recovered host shows up promptly. */
const ERROR_CACHE_MAX_S = 30;
const MAX_PARALLEL = 16;
const KIB_PER_GIB = 1024 * 1024;

/** The part of the state store that remembers remote results. */
export interface RemoteStore {
  remoteGet(name: string): RemoteRow | undefined;
  remotePut(name: string, key: string, checked: Date, up: boolean, payload: string): void;
}

/** Anything that can test one unlisted host. */
export interface Detector {
  detect(host: string, timeoutS?: number): Promise<{ remote: Remote; kind?: string }>;
}

export function script(kind: string): string {
  return (kind === "windows" ? probePs1 : probeSh).replace(/\r\n/g, "\n");
}

/** Returns the argv and stdin. The host goes after `--` so it can never be an option. */
export function sshCommand(
  host: string,
  timeoutS: number,
  kind: string,
): { argv: string[]; input?: string } {
  if (!SSH_HOST_RE.test(host)) {
    throw new Error(`not a valid ssh destination: ${JSON.stringify(host)}`);
  }
  // biome-ignore format: one option per pair reads better
  const argv = [
    "ssh", "-T",
    "-o", "BatchMode=yes",
    "-o", `ConnectTimeout=${Math.max(1, Math.ceil(timeoutS))}`,
    "-o", "ConnectionAttempts=1",
    "--", host,
  ];
  if (kind === "windows") {
    // An encoded command survives any remote shell's quoting rules.
    const encoded = Buffer.from(script("windows"), "utf16le").toString("base64");
    argv.push(`powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`);
    return { argv };
  }
  argv.push("sh");
  return { argv, input: script("posix") };
}

export interface ProbeFacts {
  values: Record<string, string>;
  gpus: Gpu[];
  disks: Disk[];
}

/**
 * `mount|total|used|available` in KiB, as both probe scripts print it. The
 * kernel line comes first, so the figure is worked out as on that platform: on a
 * Mac, "/" is the sealed system volume and its "used" leaves out the user's data.
 */
export function parseDiskLine(value: string, kernel?: string): Disk | undefined {
  const cells = value.split("|");
  const [total, used, available] = cells.slice(-3).map(Number);
  const mount = cells.slice(0, -3).join("|").trim();
  if (!mount || !(total! > 0) || !(used! >= 0) || !(available! >= 0)) return undefined;
  const platform = kernel === "Darwin" ? "darwin" : kernel === "Windows" ? "win32" : "linux";
  return {
    mount,
    total_gb: total! / KIB_PER_GIB,
    used_pct: usedPct({ blocks: total!, bfree: total! - used!, bavail: available! }, platform),
    free_gb: available! / KIB_PER_GIB,
  };
}

/** Parse key=value lines. Undefined means the probe never ran to its start marker. */
export function parseProbe(text: string): ProbeFacts | undefined {
  const values: Record<string, string> = {};
  const gpuLines: string[] = [];
  const disks: Disk[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const at = line.indexOf("=");
    if (at < 0) continue;
    const key = line.slice(0, at);
    const value = line.slice(at + 1);
    if (key === "gpu") gpuLines.push(value);
    else if (key === "disk") {
      const disk = parseDiskLine(value, values.kernel);
      if (disk) disks.push(disk);
    } else if (value.trim()) values[key] = value.trim();
  }
  if (values.construkt_probe !== "1") return undefined;
  return { values, gpus: parseNvidiaCsv(gpuLines.join("\n")), disks };
}

function number(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** A short reason an agent can act on. */
export function classifyFailure(result: RunResult, timeoutS: number): string {
  const err = result.err.toLowerCase();
  if (result.missing) return "ssh not installed";
  if (result.timedOut || err.includes("timed out")) return `timeout ${timeoutS}s`;
  if (err.includes("permission denied")) return "auth failed";
  if (err.includes("host key verification failed")) return "host key not verified";
  if (err.includes("could not resolve hostname") || err.includes("name or service not known")) {
    return "unknown host";
  }
  if (err.includes("connection refused")) return "connection refused";
  if (err.includes("no route to host") || err.includes("network is unreachable")) {
    return "no route";
  }
  // Anything else: pass on what ssh itself said, so the reason can be acted on.
  const said = result.err
    .split(/\r?\n/)
    .map((line) => line.replace(/[\x00-\x1f\x7f]/g, "").trim())
    .filter(Boolean)
    .pop();
  if (said) return `ssh exit ${result.code}: ${said.slice(0, 100)}`;
  // Seen where a harness sandboxes its MCP servers and ssh is not allowed to run.
  return `ssh gave no output (exit ${result.code})`;
}

export function remoteFromFacts(base: Remote, facts: ProbeFacts, elapsedS: number): Remote {
  const { values } = facts;
  const remote: Remote = { ...base, up: true, latency_ms: Math.round(elapsedS * 1000) };
  remote.os = (values.os ?? "").replace(/\s+/g, " ").trim() || values.kernel;
  if (values.cpu) remote.cpu = cleanCpuName(values.cpu);
  const threads = number(values.threads);
  remote.threads = threads ? Math.trunc(threads) : undefined;
  const totalKb = number(values.mem_total_kb);
  remote.ram_total_gb = totalKb ? totalKb / KIB_PER_GIB : undefined;
  const cpuPct = number(values.cpu_pct);
  const load1 = number(values.load1);
  if (cpuPct !== undefined) {
    remote.load_pct = Math.round(cpuPct);
  } else if (load1 !== undefined && remote.threads) {
    // 1-minute load average as a share of the logical CPUs.
    remote.load_pct = Math.round((100 * load1) / remote.threads);
  }
  remote.gpus = facts.gpus;
  remote.disks = facts.disks;
  if (values.hostname) remote.hostname = values.hostname.split(".")[0];
  return remote;
}

function toPayload(remote: Remote): string {
  return JSON.stringify(remote);
}

/** Rebuild a stored result. Earlier versions wrote unmeasured fields as null. */
function fromPayload(payload: string): Remote {
  const strip = (item: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(item).filter(([, value]) => value !== null));
  const data = strip(JSON.parse(payload) as Record<string, unknown>);
  if (typeof data.name !== "string" || typeof data.host !== "string") {
    throw new Error("not a stored remote");
  }
  const gpus = Array.isArray(data.gpus) ? data.gpus.map((gpu) => strip(gpu) as unknown as Gpu) : [];
  const disks = Array.isArray(data.disks) ? (data.disks as Disk[]) : [];
  return { ...newRemote(data.name, data.host), ...(data as Partial<Remote>), gpus, disks };
}

interface CacheEntry {
  key: string;
  checked: Date;
  remote: Remote;
}

async function mapLimited<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export class SshProber {
  readonly #runner: Runner;
  readonly #store: RemoteStore | undefined;
  readonly #cache = new Map<string, CacheEntry>();

  constructor(runner: Runner = run, store?: RemoteStore) {
    this.#runner = runner;
    this.#store = store;
  }

  // ------------------------------------------------------------- one host

  /** `connected` is false when ssh itself failed. */
  async #runProbe(
    base: Remote,
    kind: string,
    timeoutS: number,
  ): Promise<{ remote: Remote; connected: boolean }> {
    let command: { argv: string[]; input?: string };
    try {
      command = sshCommand(base.host, timeoutS, kind);
    } catch (error) {
      return { remote: { ...base, up: false, error: (error as Error).message }, connected: false };
    }
    const result = await this.#runner(command.argv, {
      input: command.input,
      timeoutS: timeoutS + PROBE_BUDGET_S,
    });
    const facts = parseProbe(result.out);
    if (facts) return { remote: remoteFromFacts(base, facts, result.elapsedS), connected: true };
    if (result.missing || result.timedOut || result.code === 255) {
      const error = classifyFailure(result, timeoutS);
      return { remote: { ...base, up: false, error }, connected: false };
    }
    const shell = kind === "windows" ? "PowerShell" : "POSIX shell";
    return {
      remote: { ...base, up: false, error: `connected, but no ${shell}` },
      connected: true,
    };
  }

  /** Probe an unlisted host, trying each OS kind. `kind` is the one that worked. */
  async detect(host: string, timeoutS = 5): Promise<{ remote: Remote; kind?: string }> {
    const base = newRemote(suggestName(host), host);
    let last = base;
    let fallback: { remote: Remote; kind: string } | undefined;
    for (const kind of OS_KINDS) {
      const { remote, connected } = await this.#runProbe(base, kind, timeoutS);
      last = remote;
      if (remote.up) {
        // Git Bash / MSYS / Cygwin on a Windows host answers `sh`, but the native
        // Windows probe reads its real OS version, load and drives.
        if (kind === "posix" && /^(?:MINGW|MSYS|CYGWIN)/i.test(remote.os ?? "")) {
          fallback = { remote, kind };
          continue;
        }
        return { remote, kind };
      }
      if (!connected) break;
    }
    if (fallback) return fallback;
    return { remote: last };
  }

  // ----------------------------------------------------- configured hosts

  /** `fresh` asks the host now even when an answer from the last minute is kept. */
  async probe(host: RemoteHost, cfg: Config, now: Date, options: Freshness = {}): Promise<Remote> {
    const key = `${host.via}:${host.host}:${host.os}`;
    const cached = options.fresh
      ? undefined
      : this.#cached(host.name, key, cfg.remotes_cache_s, now);
    if (cached) return { ...cached, notes: host.notes };

    const base = newRemote(host.name, host.host, { via: host.via, notes: host.notes });
    const { remote } = await this.#runProbe(base, host.os, cfg.remotes_timeout_s);
    remote.checked = stamp(now);
    if (remote.up) remote.last_seen = remote.checked;
    this.#cache.set(host.name, { key, checked: now, remote });
    if (this.#store) {
      try {
        this.#store.remotePut(host.name, key, now, remote.up, toPayload(remote));
        if (!remote.up) remote.last_seen = this.#store.remoteGet(host.name)?.last_seen;
      } catch {
        // state is optional
      }
    }
    return { ...remote };
  }

  #cached(name: string, key: string, cacheS: number, now: Date): Remote | undefined {
    if (cacheS <= 0) return undefined;
    let entry = this.#cache.get(name);
    if (this.#store) {
      try {
        const row = this.#store.remoteGet(name);
        const checked = row ? new Date(row.checked) : undefined;
        if (
          row &&
          checked &&
          !Number.isNaN(checked.getTime()) &&
          (!entry || checked.getTime() > entry.checked.getTime())
        ) {
          const remote = { ...fromPayload(row.payload), last_seen: row.last_seen };
          entry = { key: row.key, checked, remote };
          this.#cache.set(name, entry);
        }
      } catch {
        // keep any in-memory entry
      }
    }
    if (!entry) return undefined;
    const ttl = entry.remote.up ? cacheS : Math.min(cacheS, ERROR_CACHE_MAX_S);
    const age = (now.getTime() - entry.checked.getTime()) / 1000;
    if (entry.key !== key || !(age >= 0 && age < ttl)) return undefined;
    return { ...entry.remote, age_s: Math.floor(age) };
  }

  probeAll(cfg: Config, now: Date, options: Freshness = {}): Promise<Remote[]> {
    return mapLimited(cfg.hosts, MAX_PARALLEL, (host) => this.probe(host, cfg, now, options));
  }
}

const HINTS: Record<string, (host: string) => string> = {
  "auth failed": (host) =>
    "ssh runs in batch mode and cannot ask for a password. The user needs a key or agent " +
    `set up so that \`ssh ${host}\` works without a prompt.`,
  "host key not verified": (host) =>
    `The user should run \`ssh ${host}\` once by hand to accept the host key.`,
  "unknown host": () =>
    "The name does not resolve. Check the ssh alias, hostname or Tailscale name.",
  "ssh not installed": () => "No ssh client was found on this machine.",
};

/** Text for `construkt probe`: is this host reachable, and how to add it. */
export async function probeReport(
  rawHost: string,
  options: { via?: string; prober: Detector; timeoutS?: number },
): Promise<string> {
  const host = String(rawHost).trim();
  const via = options.via ?? "ssh";
  if (via !== "ssh") return `cannot probe: via must be "ssh" (got "${via}")`;
  if (!SSH_HOST_RE.test(host)) {
    return "cannot probe: host must be an ssh alias, hostname or user@host";
  }
  const { remote, kind } = await options.prober.detect(host, options.timeoutS ?? 5);
  const lines = [remoteLine(remote)];
  if (kind) {
    const entry = JSON.stringify({ [`remotes.host.${remote.name}`]: { host, os: kind } });
    lines.push(`os kind: ${kind}`, `to add it: config_set with changes ${entry}`);
  } else {
    const hint = HINTS[remote.error ?? ""];
    if (hint) lines.push(hint(host));
    lines.push("not added: only reachable hosts should go in the config");
  }
  return lines.join("\n");
}

/** 'user@rack1.lan' -> 'rack1': a config name for a host an agent just probed. */
export function suggestName(host: string): string {
  let label = (host.split("@").pop() ?? "").replace(/^[[\]]+|[[\]]+$/g, "");
  // Keep a whole IP address; otherwise the first DNS label is the name.
  if (!/^(?:[0-9.]+|[0-9A-Fa-f:%]+)$/.test(label)) label = label.split(".")[0] ?? "";
  label = label.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+|-+$/g, "");
  return label || "remote";
}
