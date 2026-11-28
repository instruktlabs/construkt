/** Turn a Snapshot into the short labeled text an agent reads, or into JSON. */

import type { Env, Gpu, History, Remote, Snapshot, User } from "./model.ts";
import { toPlain } from "./model.ts";
import { formatStamp } from "./timeinfo.ts";

export const SETUP_LINE =
  "setup: not configured yet - config_get, probe_host and config_set can set the " +
  "machine name, user notes and remote hosts";

// ------------------------------------------------------------------- helpers

const known = <T>(value: T | null | undefined): value is T => value !== undefined && value !== null;

function trim(value: number): string {
  const text = value.toFixed(1);
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}

/** 64 -> '64 GB', 1.2 -> '1.2 GB', 1843 -> '1.8 TB'. */
export function fmtSize(gb: number): string {
  if (gb >= 1000) return `${trim(gb / 1024)} TB`;
  if (gb < 10) return `${trim(gb)} GB`;
  return `${Math.round(gb)} GB`;
}

/** The number part only, for 'vram 1.2 / 24 GB'. */
export function fmtAmount(gb: number): string {
  return fmtSize(gb).split(" ")[0]!;
}

export function fmtDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m`;
  return `${total % 60}s`;
}

function notes(text: string | undefined, indent = "  "): string[] {
  const lines = (text ?? "")
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => line.trimEnd());
  if (lines.length === 0) return [];
  return [`${indent}notes: ${lines[0]}`, ...lines.slice(1).map((line) => `${indent}  ${line}`)];
}

function gpuLine(gpu: Gpu): string {
  let head = gpu.name;
  if (known(gpu.vram_total_gb)) head += ` ${fmtSize(gpu.vram_total_gb)}`;
  if (gpu.note) return `${head} (${gpu.note})`;
  const live: string[] = [];
  if (known(gpu.util_pct)) live.push(`util ${gpu.util_pct}%`);
  if (known(gpu.vram_used_gb) && known(gpu.vram_total_gb)) {
    live.push(`vram ${fmtAmount(gpu.vram_used_gb)} / ${fmtSize(gpu.vram_total_gb)}`);
  }
  return live.length > 0 ? `${head} - ${live.join(", ")}` : head;
}

/** Same facts as gpuLine, bracketed so they fit inside a one-line host summary. */
function gpuBrief(gpu: Gpu): string {
  const line = gpuLine(gpu);
  const at = line.indexOf(" - ");
  return at < 0 ? line : `${line.slice(0, at)} (${line.slice(at + 3)})`;
}

// ------------------------------------------------------------------ sections

function timeBlock(snap: Snapshot): string[] {
  const t = snap.time!;
  const zone = t.zone ? ` ${t.zone}` : "";
  return [`orient - ${t.weekday} ${t.date} ${t.time}${zone} (${t.utc_offset})`];
}

function envBlock(env: Env): string[] {
  const lines = [`env: ${env.name} (this machine)`];
  const osParts = [env.os, env.arch].filter(Boolean);
  if (osParts.length > 0) lines.push(`  os: ${osParts.join(", ")}`);

  const cpu: string[] = env.cpu ? [env.cpu] : [];
  if (env.cores && env.threads) cpu.push(`${env.cores} cores / ${env.threads} threads`);
  else if (env.threads) cpu.push(`${env.threads} threads`);
  let cpuText = cpu.join(", ");
  if (known(env.cpu_load_pct)) {
    const load = `load ${env.cpu_load_pct}%`;
    cpuText = cpuText ? `${cpuText} - ${load}` : load;
  }
  if (cpuText) lines.push(`  cpu: ${cpuText}`);

  if (known(env.ram_total_gb)) {
    let ram = fmtSize(env.ram_total_gb);
    if (known(env.ram_used_gb) && env.ram_total_gb > 0) {
      const pct = Math.round((100 * env.ram_used_gb) / env.ram_total_gb);
      ram += ` - ${fmtSize(env.ram_used_gb)} used (${pct}%)`;
    }
    lines.push(`  ram: ${ram}`);
  }

  for (const gpu of env.gpus) lines.push(`  gpu: ${gpuLine(gpu)}`);
  if (env.gpus.length === 0 && env.gpu_note) lines.push(`  gpu: ${env.gpu_note}`);

  if (env.disks.length > 0) {
    const parts = env.disks.map(
      (disk) => `${disk.mount} ${fmtSize(disk.total_gb)} - ${disk.used_pct}% used`,
    );
    lines.push(`  disk: ${parts.join(" | ")}`);
  }
  if (known(env.uptime_s)) lines.push(`  uptime: ${fmtDuration(env.uptime_s)}`);
  lines.push(...notes(env.notes));
  return lines;
}

function remoteBlock(remote: Remote, zone: string): string[] {
  let how = `${remote.via} ${remote.host}`;
  let line: string;
  if (remote.up) {
    if (known(remote.latency_ms)) how += `, ${remote.latency_ms} ms`;
    line = `  ${remote.name} - up (${how})`;
    const facts = [remote.os, remote.cpu].filter((fact): fact is string => Boolean(fact));
    if (known(remote.ram_total_gb)) facts.push(fmtSize(remote.ram_total_gb));
    facts.push(...(remote.gpus ?? []).map(gpuBrief));
    if (facts.length > 0) line += ` - ${facts.join(", ")}`;
    if (known(remote.load_pct)) line += ` - load ${remote.load_pct}%`;
  } else {
    line = `  ${remote.name} - unreachable (${how}, ${remote.error || "no answer"})`;
    if (remote.last_seen) line += ` - last seen ${formatStamp(remote.last_seen, zone)}`;
  }
  if (known(remote.age_s)) line += ` - checked ${fmtDuration(remote.age_s)} ago`;
  return [line, ...notes(remote.notes, "    ")];
}

/** The one-line summary of a host, as probe_host shows it. */
export function remoteLine(remote: Remote, zone = "auto"): string {
  return remoteBlock(remote, zone)[0]!.trim();
}

function remotesBlock(remotes: Remote[], zone: string): string[] {
  return ["reachable:", ...remotes.flatMap((remote) => remoteBlock(remote, zone))];
}

function userBlock(user: User): string[] {
  return [`user: ${user.name || "(name not set)"}`, ...notes(user.notes)];
}

function historyBlock(history: History, zone: string): string[] {
  if (history.note) return [`history: ${history.note}`];
  if (!history.count_24h && history.rows.length === 0) {
    return ["history: no earlier calls on this machine"];
  }
  const plural = history.count_24h === 1 ? "call" : "calls";
  const lines = [`history: ${history.count_24h} ${plural} in the last 24h`];
  history.rows.forEach((row, index) => {
    let text = formatStamp(row.ts, zone);
    if (index === 0 && known(row.age_s)) text += ` (${fmtDuration(row.age_s)} ago)`;
    if (row.client) text += ` from ${row.client}`;
    lines.push(`  ${index === 0 ? "last" : "prev"}: ${text}`);
  });
  return lines;
}

// -------------------------------------------------------------------- public

export function renderText(snap: Snapshot): string {
  const blocks: string[][] = [];
  if (snap.time) blocks.push(timeBlock(snap));
  if (snap.env) blocks.push(envBlock(snap.env));
  if (snap.remotes && snap.remotes.length > 0) blocks.push(remotesBlock(snap.remotes, snap.tz));
  if (snap.user && (snap.user.name || snap.user.notes)) blocks.push(userBlock(snap.user));
  if (snap.history) blocks.push(historyBlock(snap.history, snap.tz));
  const tail = snap.notes.map((note) => `note: ${note}`);
  if (!snap.configured) tail.push(SETUP_LINE);
  if (tail.length > 0) blocks.push(tail);
  return blocks.map((block) => block.join("\n")).join("\n\n");
}

export function renderJson(snap: Snapshot): string {
  return JSON.stringify(toPlain(snap));
}
