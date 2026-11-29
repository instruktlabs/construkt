/** Turn a Snapshot into the short labeled text an agent reads, or into JSON. */

import { shortSession } from "./caller.ts";
import type {
  Disk,
  Env,
  Gpu,
  History,
  ProcessLimits,
  Remote,
  Snapshot,
  Storage,
  TaskRun,
  TaskStat,
  User,
  Walltime,
  WalltimeReport,
} from "./model.ts";
import { toPlain } from "./model.ts";
import { placeText } from "./place.ts";
import { formatStamp } from "./timeinfo.ts";

export const SETUP_LINE =
  "setup: not configured yet - discover finds this user's other machines and storage, " +
  "and config_set writes what they approve";

/** In a machine made for one session, setting up here would be lost; say how to keep it. */
export const EPHEMERAL_SETUP_LINE =
  "setup: not configured - this machine is discarded after the session, so a config written " +
  "here is lost. To keep one, commit it to the repository and set CONSTRUKT_CONFIG to its " +
  "path where the server is registered";

// ------------------------------------------------------------------- helpers

const known = <T>(value: T | null | undefined): value is T => value !== undefined && value !== null;

function trim(value: number): string {
  const text = value.toFixed(1);
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}

/** 1 -> '1 core', 8 -> '8 cores'. */
function count(value: number, noun: string): string {
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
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

/** One disk inside a one-line host summary: '/ 473 GB, 72% used'. */
function diskBrief(disk: Disk): string {
  return `${disk.mount} ${fmtSize(disk.total_gb)}, ${disk.used_pct}% used`;
}

/** One disk on its own line: 'C: - NVMe SSD, 930 GB, 362 GB free (61% used)'. */
function diskDetail(disk: Disk): string {
  const kind = disk.kind ? `${disk.kind}, ` : "";
  const free = known(disk.free_gb) ? `, ${fmtSize(disk.free_gb)} free` : "";
  return `${disk.mount} - ${kind}${fmtSize(disk.total_gb)}${free} (${disk.used_pct}% used)`;
}

function disksDetail(disks: Disk[], indent: string): string[] {
  if (disks.length === 0) return [];
  return [`${indent}disks:`, ...disks.map((disk) => `${indent}  ${diskDetail(disk)}`)];
}

/** 'this process may use 2 CPUs and 2 GB - load 3%, 0.1 GB used (5%)'. */
function limitsText(limits: ProcessLimits): string {
  const caps: string[] = [];
  if (known(limits.cpus)) caps.push(`${trim(limits.cpus)} ${limits.cpus === 1 ? "CPU" : "CPUs"}`);
  if (known(limits.ram_gb)) caps.push(fmtSize(limits.ram_gb));
  let text = `this process may use ${caps.join(" and ")}`;
  const used: string[] = [];
  if (known(limits.load_pct)) used.push(`load ${limits.load_pct}%`);
  if (known(limits.ram_used_gb)) {
    const pct =
      known(limits.ram_gb) && limits.ram_gb > 0
        ? ` (${Math.round((100 * limits.ram_used_gb) / limits.ram_gb)}%)`
        : "";
    // A fresh sandbox often holds well under a gigabyte, which "0 GB" would hide.
    const amount =
      limits.ram_used_gb < 1
        ? `${Math.round(limits.ram_used_gb * 1024)} MB`
        : fmtSize(limits.ram_used_gb);
    used.push(`${amount} used${pct}`);
  }
  if (used.length > 0) text += ` - ${used.join(", ")}`;
  return text;
}

// ------------------------------------------------------------------ sections

function timeBlock(snap: Snapshot): string[] {
  const t = snap.time!;
  const zone = t.zone ? ` ${t.zone}` : "";
  return [`orient - ${t.weekday} ${t.date} ${t.time}${zone} (${t.utc_offset})`];
}

function envBlock(env: Env, detail = false): string[] {
  const lines = [`env: ${env.name} (this machine)`];
  if (env.place) lines.push(`  runs in: ${placeText(env.place)}`);
  const osParts = [env.os, env.arch].filter(Boolean);
  if (osParts.length > 0) lines.push(`  os: ${osParts.join(", ")}`);

  const cpu: string[] = env.cpu ? [env.cpu] : [];
  if (env.cores && env.threads)
    cpu.push(`${count(env.cores, "core")} / ${count(env.threads, "thread")}`);
  else if (env.threads) cpu.push(count(env.threads, "thread"));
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
  if (env.limits) lines.push(`  limits: ${limitsText(env.limits)}`);

  for (const gpu of env.gpus) lines.push(`  gpu: ${gpuLine(gpu)}`);
  if (env.gpus.length === 0 && env.gpu_note) lines.push(`  gpu: ${env.gpu_note}`);

  if (detail) {
    lines.push(...disksDetail(env.disks, "  "));
  } else if (env.disks.length > 0) {
    const parts = env.disks.map(
      (disk) =>
        `${disk.mount} ${fmtSize(disk.total_gb)} - ${disk.used_pct}% used` +
        (disk.kind ? ` (${disk.kind})` : ""),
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
    const disks = (remote.disks ?? []).slice(0, 3).map(diskBrief);
    if (disks.length > 0) line += ` - disk ${disks.join(" | ")}`;
  } else {
    line = `  ${remote.name} - unreachable (${how}, ${remote.error || "no answer"})`;
    if (remote.last_seen) line += ` - last seen ${formatStamp(remote.last_seen, zone)}`;
  }
  if (known(remote.age_s)) line += ` - checked ${fmtDuration(remote.age_s)} ago`;
  return [line, ...notes(remote.notes, "    ")];
}

/** A reachable host as a block of its own lines; an unreachable one stays one line. */
function remoteDetail(remote: Remote, zone: string): string[] {
  if (!remote.up) return remoteBlock(remote, zone);
  let head = `  ${remote.name} - up (${remote.via} ${remote.host}`;
  if (known(remote.latency_ms)) head += `, ${remote.latency_ms} ms`;
  head += ")";
  if (known(remote.age_s)) head += ` - checked ${fmtDuration(remote.age_s)} ago`;
  const lines = [head];
  if (remote.hostname) lines.push(`    hostname: ${remote.hostname}`);
  if (remote.os) lines.push(`    os: ${remote.os}`);
  const cpu = [remote.cpu, remote.threads ? count(remote.threads, "thread") : undefined]
    .filter(Boolean)
    .join(", ");
  const load = known(remote.load_pct) ? `load ${remote.load_pct}%` : "";
  if (cpu || load) lines.push(`    cpu: ${[cpu, load].filter(Boolean).join(" - ")}`);
  if (known(remote.ram_total_gb)) lines.push(`    ram: ${fmtSize(remote.ram_total_gb)}`);
  for (const gpu of remote.gpus ?? []) lines.push(`    gpu: ${gpuLine(gpu)}`);
  lines.push(...disksDetail(remote.disks ?? [], "    "));
  return [...lines, ...notes(remote.notes, "    ")];
}

/** The one-line summary of a host, as probe_host shows it. */
export function remoteLine(remote: Remote, zone = "auto"): string {
  return remoteBlock(remote, zone)[0]!.trim();
}

function remotesBlock(remotes: Remote[], zone: string, detail = false): string[] {
  const block = detail ? remoteDetail : remoteBlock;
  return ["reachable:", ...remotes.flatMap((remote) => block(remote, zone))];
}

function storageBlock(storage: Storage, zone: string): string[] {
  const how = `${storage.via} ${storage.target}`;
  let line: string;
  if (storage.up) {
    line = `  ${storage.name} - up (${how})`;
    if (known(storage.total_gb)) {
      line += ` - ${fmtSize(storage.total_gb)}`;
      if (known(storage.used_pct)) line += `, ${storage.used_pct}% used`;
    } else if (known(storage.used_gb)) {
      line += ` - ${fmtSize(storage.used_gb)} used, no quota reported`;
    } else {
      line += " - size not reported";
    }
  } else {
    line = `  ${storage.name} - unreachable (${how}, ${storage.error || "no answer"})`;
    if (storage.last_seen) line += ` - last seen ${formatStamp(storage.last_seen, zone)}`;
  }
  if (known(storage.age_s)) line += ` - checked ${fmtDuration(storage.age_s)} ago`;
  return [line, ...notes(storage.notes, "    ")];
}

/** The one-line summary of a storage target, as discover shows it. */
export function storageLine(storage: Storage, zone = "auto"): string {
  return storageBlock(storage, zone)[0]!.trim();
}

/** A storage target with its round trip and every size the provider gave. */
function storageDetail(storage: Storage, zone: string): string[] {
  if (!storage.up) return storageBlock(storage, zone);
  let head = `  ${storage.name} - up (${storage.via} ${storage.target}`;
  if (known(storage.latency_ms)) head += `, ${storage.latency_ms} ms`;
  head += ")";
  if (known(storage.age_s)) head += ` - checked ${fmtDuration(storage.age_s)} ago`;
  const sizes: string[] = [];
  if (known(storage.total_gb)) sizes.push(fmtSize(storage.total_gb));
  if (known(storage.used_gb)) {
    const pct = known(storage.used_pct) ? ` (${storage.used_pct}%)` : "";
    sizes.push(`${fmtSize(storage.used_gb)} used${pct}`);
  }
  if (known(storage.total_gb) && known(storage.used_gb)) {
    sizes.push(`${fmtSize(Math.max(0, storage.total_gb - storage.used_gb))} free`);
  }
  let size = sizes.length > 0 ? sizes.join(", ") : "not reported";
  if (!known(storage.total_gb) && known(storage.used_gb)) size += ", no quota reported";
  return [head, `    size: ${size}`, ...notes(storage.notes, "    ")];
}

function storagesBlock(storage: Storage[], zone: string, detail = false): string[] {
  const block = detail ? storageDetail : storageBlock;
  return ["storage:", ...storage.flatMap((item) => block(item, zone))];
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
    const meta: string[] = [];
    if (row.model) meta.push(row.model);
    if (row.session) meta.push(`session ${shortSession(row.session)}`);
    if (meta.length > 0) text += ` (${meta.join(", ")})`;
    lines.push(`  ${index === 0 ? "last" : "prev"}: ${text}`);
  });
  return lines;
}

export const WALLTIME_HINT = "pass task to orient with state start when work begins, then done";

/** 'release build', or 'kiln/release build' where the scope is wider than one project. */
function taskName(run: { project?: string; task: string }, scope: string | undefined): string {
  if (!run.project || (scope && run.project.toLowerCase() === scope.toLowerCase())) return run.task;
  return `${run.project}/${run.task}`;
}

/** '4 runs', or 'the last 20 of 31 runs' where the median covers fewer than were kept. */
function runsText(runs: number): string {
  if (runs === 1) return "1 run";
  return runs > 20 ? `the last 20 of ${runs} runs` : `${runs} runs`;
}

/** 'median 3m of 4 runs (2m to 5m)'; one run is only its time. */
function statText(stat: TaskStat, range = true): string {
  if (stat.runs === 1) return `${fmtDuration(stat.median_s)}, 1 run`;
  const spread =
    range && fmtDuration(stat.min_s) !== fmtDuration(stat.max_s)
      ? ` (${fmtDuration(stat.min_s)} to ${fmtDuration(stat.max_s)})`
      : "";
  return `median ${fmtDuration(stat.median_s)} of ${runsText(stat.runs)}${spread}`;
}

function scopeName(project: string | undefined): string {
  return project ?? "all projects (not in a repository)";
}

function walltimeBlock(wall: Walltime, zone: string): string[] {
  const scope = wall.project;
  if (wall.note) return [`walltime: ${wall.note}`];
  let head: string;
  if (wall.tasks > 0) {
    head = `walltime: ${scopeName(scope)} - ${count(wall.tasks, "task")} clocked by agents, times are rough`;
  } else if (wall.open.length > 0 || wall.finished) {
    head = `walltime: ${scopeName(scope)} - nothing clocked before`;
  } else {
    head = `walltime: ${scopeName(scope)} - nothing clocked yet; ${WALLTIME_HINT}`;
  }
  const lines = [head];
  for (const run of wall.open) {
    let line = `  now: ${taskName(run, scope)} - started ${formatStamp(run.started, zone)}`;
    if (known(run.age_s)) line += ` (${fmtDuration(run.age_s)} ago)`;
    if (run.note) line += ` - ${run.note}`;
    lines.push(line);
  }
  if (wall.finished) {
    const run = wall.finished;
    let line =
      `  done: ${taskName(run, scope)} - took ${fmtDuration(run.took_s ?? 0)}, ` +
      `started ${formatStamp(run.started, zone)}`;
    if (wall.same && wall.same.runs > 1) line += ` (${statText(wall.same, false)})`;
    lines.push(line);
  }
  for (const run of wall.recent) {
    let line = `  past: ${taskName(run, scope)} - ${fmtDuration(run.took_s ?? 0)}`;
    if (run.ended) line += `, done ${formatStamp(run.ended, zone)}`;
    if (known(run.runs) && known(run.median_s)) {
      line += ` (median ${fmtDuration(run.median_s)} of ${runsText(run.runs)})`;
    }
    lines.push(line);
  }
  if (wall.same && !wall.finished) {
    lines.push(
      `  same: ${taskName(wall.same, scope)} - ${statText(wall.same)}, ` +
        `last done ${formatStamp(wall.same.last, zone)}`,
    );
  }
  return lines;
}

function runLine(run: TaskRun, zone: string): string {
  let line = `    ${formatStamp(run.started, zone)} - ${fmtDuration(run.took_s ?? 0)}`;
  if (run.client) line += ` - ${run.client}`;
  if (run.model) line += ` (${run.model})`;
  if (run.note) line += ` - ${run.note}`;
  return line;
}

/** The walltime tool's answer: each task with what it took, and its runs when one was named. */
export function walltimeReport(report: WalltimeReport, zone = "auto"): string {
  const scope = report.project;
  const where = scope ?? "all projects";
  const rough = "clocked by agents from one orient call to another, so times are rough";
  const lines: string[] = [];
  if (report.total_tasks === 0) {
    lines.push(
      report.match
        ? `walltime: ${where} - no clocked task matches "${report.match}"`
        : `walltime: ${where} - nothing clocked yet; ${WALLTIME_HINT}`,
    );
  } else {
    const what = report.match
      ? `"${report.match}" matches ${count(report.total_tasks, "task")}, ${count(report.total_runs, "run")}`
      : `${count(report.total_tasks, "task")}, ${count(report.total_runs, "run")}`;
    lines.push(`walltime: ${where} - ${what}, ${rough}`);
  }
  for (const task of report.tasks) {
    lines.push(
      `  ${taskName(task, scope)} - ${statText(task)}, last done ${formatStamp(task.last, zone)}`,
    );
    for (const run of task.list ?? []) lines.push(runLine(run, zone));
    const hidden = task.runs - (task.list?.length ?? task.runs);
    if (task.list && hidden > 0) lines.push(`    and ${count(hidden, "earlier run")}`);
  }
  const more = report.total_tasks - report.tasks.length;
  if (more > 0) lines.push(`  and ${count(more, "more task")}; raise limit to see them`);
  if (report.others.length > 0) {
    const label = report.match ? "matching in other projects" : "other projects";
    const list = report.others.map((other) => `${other.project} (${count(other.tasks, "task")})`);
    lines.push(`${label}: ${list.join(", ")}`);
  }
  return lines.join("\n");
}

// -------------------------------------------------------------------- public

export interface RenderOptions {
  /** The long form: every disk on its own line with free space, each host as a block. */
  detail?: boolean;
}

export function renderText(snap: Snapshot, options: RenderOptions = {}): string {
  const detail = options.detail === true;
  const blocks: string[][] = [];
  if (snap.time) blocks.push(timeBlock(snap));
  if (snap.env) blocks.push(envBlock(snap.env, detail));
  if (snap.remotes && snap.remotes.length > 0) {
    blocks.push(remotesBlock(snap.remotes, snap.tz, detail));
  }
  if (snap.storage && snap.storage.length > 0) {
    blocks.push(storagesBlock(snap.storage, snap.tz, detail));
  }
  if (snap.user && (snap.user.name || snap.user.notes)) blocks.push(userBlock(snap.user));
  if (snap.history) blocks.push(historyBlock(snap.history, snap.tz));
  if (snap.walltime) blocks.push(walltimeBlock(snap.walltime, snap.tz));
  const tail = snap.notes.map((note) => `note: ${note}`);
  if (!snap.configured) tail.push(snap.ephemeral ? EPHEMERAL_SETUP_LINE : SETUP_LINE);
  if (tail.length > 0) blocks.push(tail);
  return blocks.map((block) => block.join("\n")).join("\n\n");
}

export function renderJson(snap: Snapshot): string {
  return JSON.stringify(toPlain(snap));
}
