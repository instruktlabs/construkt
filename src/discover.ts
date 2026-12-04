/**
 * Find what could go in the config, so that setting construkt up is a matter of
 * confirming a proposal rather than being asked for every value.
 *
 * Candidates come only from what the user has already set up on this machine:
 * their ssh config, their Tailscale network and their rclone remotes. Listing
 * them reads local files and asks local programs; it contacts nothing. Nothing
 * is tested until an agent names it, and nothing is written here at all.
 */

import { readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { type Config, homeDir, REMOTE_NAME_RE, SSH_HOST_RE } from "./config.ts";
import type { Remote } from "./model.ts";
import { ok, type Runner, run } from "./proc.ts";
import type { Detector } from "./remotes.ts";
import { remoteLine } from "./render.ts";
import { type StorageDetector, storageReport } from "./storage.ts";

export const MAX_HOSTS = 16;
export const MAX_STORAGE = 8;

export interface HostCandidate {
  /** The name to give ssh. */
  host: string;
  /** Other names the ssh config gives the same entry. */
  aliases: string[];
  /** Where it points, when the source says. */
  address?: string;
  user?: string;
  os?: string;
  source: "ssh config" | "tailscale";
  /** Set when it should not be offered, with the reason. */
  skip?: string;
}

export interface StoreCandidate {
  target: string;
  type?: string;
}

// ------------------------------------------------------------------ ssh config

const GIT_HOSTS =
  /(?:^|\.)(?:github\.com|gitlab\.com|bitbucket\.org|codeberg\.org|sr\.ht|dev\.azure\.com|visualstudio\.com)$/i;

/** Split one config line into its keyword and arguments; `Key=value` is allowed. */
function sshLine(raw: string): [string, string[]] | undefined {
  const line = raw.trim();
  if (!line || line.startsWith("#")) return undefined;
  const match = /^([A-Za-z]+)(?:\s*=\s*|\s+)(.*)$/.exec(line);
  if (!match) return undefined;
  const args = (match[2]!.match(/"[^"]*"|\S+/g) ?? []).map((arg) => arg.replace(/^"|"$/g, ""));
  return [match[1]!.toLowerCase(), args];
}

/** Host entries with a plain name, and the files the text includes. */
export function parseSshConfig(text: string): { hosts: HostCandidate[]; includes: string[] } {
  const hosts: HostCandidate[] = [];
  const includes: string[] = [];
  let current: HostCandidate | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const parsed = sshLine(raw);
    if (!parsed) continue;
    const [keyword, args] = parsed;
    if (keyword === "include") includes.push(...args);
    else if (keyword === "match") current = undefined;
    else if (keyword === "host") {
      // A pattern such as "*" or "!bastion" describes a group of hosts, not one machine.
      const names = args.filter((name) => !/[*?!]/.test(name) && SSH_HOST_RE.test(name));
      current = names.length
        ? { host: names[0]!, aliases: names.slice(1), source: "ssh config" }
        : undefined;
      if (current) hosts.push(current);
    } else if (current && keyword === "hostname" && args[0]) current.address = args[0];
    else if (current && keyword === "user" && args[0]) current.user = args[0];
  }
  for (const host of hosts) {
    if (
      host.user === "git" ||
      [host.host, host.address ?? ""].some((name) => GIT_HOSTS.test(name))
    ) {
      host.skip = "a git host, not a machine to run on";
    }
  }
  return { hosts, includes };
}

export type ReadText = (path: string) => string | undefined;

const readText: ReadText = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/** Files an Include names. Only a `*` in the last part of the path is expanded. */
function includedFiles(pattern: string, sshDir: string, home: string): string[] {
  let path = pattern.startsWith("~") ? join(home, pattern.slice(1)) : pattern;
  if (!isAbsolute(path)) path = join(sshDir, path);
  const leaf = path.split(/[\\/]/).pop() ?? "";
  if (!leaf.includes("*")) return [path];
  const shape = new RegExp(`^${leaf.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`);
  try {
    return readdirSync(dirname(path))
      .filter((name) => shape.test(name))
      .sort()
      .map((name) => join(dirname(path), name));
  } catch {
    return [];
  }
}

/** Every plain host in the user's ssh config, following Include one level down. */
export function sshCandidates(home = homeDir(), read: ReadText = readText): HostCandidate[] {
  const sshDir = join(home, ".ssh");
  const main = parseSshConfig(read(join(sshDir, "config")) ?? "");
  const hosts = [...main.hosts];
  for (const pattern of main.includes) {
    for (const file of includedFiles(pattern, sshDir, home)) {
      hosts.push(...parseSshConfig(read(file) ?? "").hosts);
    }
  }
  const seen = new Set<string>();
  return hosts.filter((host) => !seen.has(host.host) && Boolean(seen.add(host.host)));
}

// ------------------------------------------------------------------- tailscale

/** Online peers from `tailscale status --json`, or a note saying why there are none. */
export function parseTailscale(text: string): { hosts: HostCandidate[]; note?: string } {
  let data: { BackendState?: string; Peer?: Record<string, Record<string, unknown>> };
  try {
    data = JSON.parse(text);
  } catch {
    return { hosts: [], note: "status could not be read" };
  }
  if (data.BackendState !== "Running") return { hosts: [], note: "not signed in" };
  const hosts: HostCandidate[] = [];
  for (const peer of Object.values(data.Peer ?? {})) {
    if (peer.Online !== true) continue;
    const dns = String(peer.DNSName ?? "").replace(/\.$/, "");
    const host = (dns.split(".")[0] || String(peer.HostName ?? "")).toLowerCase();
    if (!SSH_HOST_RE.test(host)) continue;
    const system = typeof peer.OS === "string" ? peer.OS : undefined;
    const candidate: HostCandidate = {
      host,
      aliases: [],
      address: dns || undefined,
      os: system,
      source: "tailscale",
    };
    // Phones and tablets on Apple's systems cannot be reached over ssh.
    if (system && /^(ios|tvos)$/i.test(system)) candidate.skip = `${system} does not offer ssh`;
    hosts.push(candidate);
  }
  return { hosts };
}

// ---------------------------------------------------------------------- rclone

/** `gdrive:  drive` lines from `rclone listremotes --long`. */
export function parseRcloneRemotes(text: string): StoreCandidate[] {
  const stores: StoreCandidate[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^(.+?:)\s+(\S+)\s*$/.exec(line.trim()) ?? /^(.+?:)\s*$/.exec(line.trim());
    if (match) stores.push({ target: match[1]!, type: match[2] });
  }
  return stores;
}

// ------------------------------------------------------------------- the lists

export interface Candidates {
  hosts: HostCandidate[];
  stores: StoreCandidate[];
  notes: string[];
}

export interface Sources {
  home?: string;
  read?: ReadText;
  runner?: Runner;
}

/** Everything that could be offered. Reads local files and asks local programs only. */
export async function candidates(sources: Sources = {}): Promise<Candidates> {
  const runner = sources.runner ?? run;
  const notes: string[] = [];
  const hosts = sshCandidates(sources.home, sources.read);

  const [tailscale, rclone] = await Promise.all([
    runner(["tailscale", "status", "--json"], { timeoutS: 5 }),
    runner(["rclone", "listremotes", "--long"], { timeoutS: 10 }),
  ]);

  if (!tailscale.missing) {
    const peers = parseTailscale(tailscale.out);
    if (peers.note) notes.push(`tailscale: ${peers.note}`);
    // A peer the ssh config already names is one machine, not two.
    const known = new Set(
      hosts.flatMap((host) =>
        [host.host, ...host.aliases, host.address ?? ""].map((name) => name.toLowerCase()),
      ),
    );
    for (const peer of peers.hosts) {
      const names = [peer.host, peer.address ?? ""]
        .filter(Boolean)
        .map((name) => name.toLowerCase());
      if (!names.some((name) => known.has(name))) hosts.push(peer);
    }
  }

  let stores: StoreCandidate[] = [];
  if (rclone.missing) notes.push("rclone: not installed, so no cloud storage can be listed");
  else if (rclone.timedOut) notes.push("rclone: timed out listing remotes (10s)");
  else if (!ok(rclone)) {
    const detail = rclone.err
      .split(/\r?\n/)
      .map((line) => line.replace(/[\x00-\x1f\x7f]/g, "").trim())
      .filter(Boolean)
      .pop();
    const why = detail ? `exit ${rclone.code}: ${detail.slice(0, 100)}` : `exit ${rclone.code}`;
    notes.push(`rclone: could not list its remotes (${why})`);
  } else stores = parseRcloneRemotes(rclone.out);

  return { hosts, stores, notes };
}

function configuredHost(candidate: HostCandidate, cfg: Config): string | undefined {
  const names = new Set([candidate.host, ...candidate.aliases]);
  return cfg.hosts.find((host) => names.has(host.host))?.name;
}

/** Text for `discover` with nothing to test: what was found, and what to do with it. */
export function describeCandidates(found: Candidates, cfg: Config, account: string): string {
  const lines = [`account on this machine: ${account || "(unknown)"}`, ""];

  lines.push("ssh hosts found (nothing was contacted):");
  if (found.hosts.length === 0) lines.push("  none in ~/.ssh/config or Tailscale");
  for (const host of found.hosts) {
    let line = `  ${host.host}`;
    if (host.address && host.address !== host.host) line += ` -> ${host.address}`;
    const extra: string[] = [];
    if (host.aliases.length) extra.push(`also: ${host.aliases.join(", ")}`);
    if (host.os) extra.push(host.os);
    if (host.source === "tailscale") extra.push("from Tailscale");
    if (extra.length) line += ` (${extra.join("; ")})`;
    const already = configuredHost(host, cfg);
    if (host.skip) line += ` - left out: ${host.skip}`;
    else if (already) line += ` - already in the config as "${already}"`;
    lines.push(line);
  }

  lines.push("", "cloud storage found (nothing was contacted):");
  if (found.stores.length === 0) lines.push("  none");
  for (const store of found.stores) {
    const already = cfg.stores.find((entry) => entry.target === store.target)?.name;
    lines.push(
      `  ${store.target}${store.type ? ` (${store.type})` : ""}` +
        (already ? ` - already in the config as "${already}"` : ""),
    );
  }
  lines.push(...found.notes.map((note) => `note: ${note}`));
  lines.push(
    "",
    "next: call discover again with `hosts` and `storage` set to the ones to test. Testing " +
      "a host logs in over ssh and runs a short read-only script on it, so leave out any " +
      "machine that is not the user's own and ask them about it instead.",
  );
  return lines.join("\n");
}

// --------------------------------------------------------------------- testing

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

function uniqueKey(
  prefix: string,
  base: string,
  taken: Record<string, unknown>,
  hint?: string,
): string {
  if (!Object.hasOwn(taken, `${prefix}.${base}`)) return `${prefix}.${base}`;
  const cleanHint = (hint ?? "").replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+|-+$/g, "");
  if (cleanHint) {
    const named = `${base}-${cleanHint}`.slice(0, 63);
    if (REMOTE_NAME_RE.test(named) && !Object.hasOwn(taken, `${prefix}.${named}`)) {
      return `${prefix}.${named}`;
    }
  }
  for (let n = 2; n < 100; n++) {
    const candidate = `${base.slice(0, 60)}-${n}`;
    if (!Object.hasOwn(taken, `${prefix}.${candidate}`)) return `${prefix}.${candidate}`;
  }
  return `${prefix}.${base}`;
}

export interface TestOptions {
  hosts?: string[];
  storage?: string[];
  prober: Detector;
  stores: StorageDetector;
  timeoutS?: number;
  /** Local machine hostname, used to warn if a tested host appears to be this machine. */
  localHostname?: string;
}

/**
 * Test the named hosts and storage targets at once, and write out the one
 * config_set change that would add everything that answered. Writes nothing.
 */
export async function testCandidates(options: TestOptions): Promise<string> {
  const hosts = [...new Set((options.hosts ?? []).map((host) => String(host).trim()))];
  const targets = [...new Set((options.storage ?? []).map((target) => String(target).trim()))];
  if (hosts.length > MAX_HOSTS || targets.length > MAX_STORAGE) {
    return `cannot test: at most ${MAX_HOSTS} hosts and ${MAX_STORAGE} storage targets in one call`;
  }
  const timeoutS = options.timeoutS ?? 5;
  const localHost = (options.localHostname ?? os.hostname().split(".")[0] ?? "").toLowerCase();
  const changes: Record<string, unknown> = {};
  const left: string[] = [];
  const lines: string[] = [];

  const probed = await mapLimited(hosts, MAX_HOSTS, async (host) => {
    if (!SSH_HOST_RE.test(host)) return { host, invalid: true as const };
    return { host, ...(await options.prober.detect(host, timeoutS)) };
  });
  if (probed.length) lines.push("hosts:");
  // Two ssh names for one machine would otherwise be added, and probed, twice.
  const machines = new Map<string, Remote>();
  for (const result of probed) {
    if ("invalid" in result) {
      lines.push(
        `  ${result.host || "(empty)"} - cannot test: must be an ssh alias, hostname or user@host`,
      );
      continue;
    }
    const { remote, kind, host } = result;
    let line = `  ${remoteLine(remote)}`;
    if (!remote.up || !kind) {
      left.push(`${host} (${remote.error ?? "no answer"})`);
    } else {
      const twin = remote.hostname ? machines.get(remote.hostname.toLowerCase()) : undefined;
      if (twin) {
        line += ` - the same machine as ${twin.host}; not added twice`;
      } else {
        if (remote.hostname) machines.set(remote.hostname.toLowerCase(), remote);
        if (localHost && remote.hostname?.toLowerCase() === localHost) {
          line += " - note: same hostname as this machine";
        }
        const hostTail = (host.split("@").pop() ?? "").split(".")[1];
        const key = uniqueKey("remotes.host", remote.name, changes, hostTail);
        changes[key] = { host, os: kind };
      }
    }
    lines.push(line);
  }

  const stored = await mapLimited(targets, MAX_STORAGE, (target) =>
    storageReport(target, { prober: options.stores, timeoutS: Math.max(timeoutS, 10) }),
  );
  if (stored.length) lines.push("storage:");
  for (const result of stored) {
    lines.push(`  ${result.line}`);
    if (result.change && result.storage) {
      const pathHint = result.storage.target.slice(result.storage.target.indexOf(":") + 1);
      const key = uniqueKey("storage.remote", result.storage.name, changes, pathHint);
      changes[key] = { target: result.storage.target };
    } else if (result.change) {
      Object.assign(changes, result.change);
    } else if (result.storage) {
      left.push(`${result.storage.target} (${result.storage.error ?? "no answer"})`);
    }
  }

  if (Object.keys(changes).length > 0) {
    lines.push(
      "",
      "to add everything that answered, once the user has agreed: config_set with changes " +
        JSON.stringify(changes),
    );
  }
  if (left.length) lines.push(`not added: ${left.join(", ")}`);
  if (lines.length === 0) return "nothing to test: pass hosts, storage or both";
  return lines.join("\n");
}

/** The whole `discover` tool and command. */
export async function discover(
  cfg: Config,
  options: Partial<TestOptions> & { sources?: Sources; account?: string },
): Promise<string> {
  const testing = (options.hosts?.length ?? 0) + (options.storage?.length ?? 0) > 0;
  if (testing && options.prober && options.stores) {
    return testCandidates({ ...options, prober: options.prober, stores: options.stores });
  }
  let account = options.account;
  if (account === undefined) {
    try {
      account = os.userInfo().username;
    } catch {
      account = "";
    }
  }
  return describeCandidates(await candidates(options.sources), cfg, account);
}
