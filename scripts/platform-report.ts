/**
 * What construkt reports on this machine, next to what the platform's own tools
 * say, for a person to compare. CI runs it on Linux, macOS and Windows after the
 * tests, so every change shows what an agent would read on each.
 *
 *   bun scripts/platform-report.ts [path/to/construkt.mjs]
 *
 * It uses a throwaway config and state folder, contacts no other machine, and
 * fails only if construkt itself fails.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type RunResult, run } from "../src/proc.ts";

const bundle = resolve(process.argv[2] ?? "dist/construkt.mjs");
const state = mkdtempSync(join(tmpdir(), "construkt-report-"));
const env = {
  ...process.env,
  CONSTRUKT_CONFIG: join(state, "config.toml"),
  CONSTRUKT_STATE: join(state, "history.db"),
};
let failed = false;

function show(label: string, result: RunResult, ms: number): void {
  console.log(
    `\n=== ${label} (${ms} ms, exit ${result.code}${result.timedOut ? ", timed out" : ""})`,
  );
  const text = `${result.out}${result.err}`.trimEnd();
  console.log(text || "(no output)");
}

async function step(label: string, argv: string[], options: { own?: boolean } = {}) {
  const start = performance.now();
  const result = await run(argv, { timeoutS: 60, env });
  show(label, result, Math.round(performance.now() - start));
  if (options.own && (result.code !== 0 || result.timedOut)) failed = true;
  return result;
}

const construkt = (runtime: string, ...args: string[]) => [runtime, bundle, ...args];

try {
  console.log(`platform ${process.platform} ${process.arch}, bun ${process.versions.bun ?? "-"}`);
  await step("orient, first call (bun)", construkt("bun", "orient", "--detail", "--no-log"), {
    own: true,
  });
  await step(
    "orient, second call (node): kinds asked in the background now show",
    construkt("node", "orient", "-s", "env", "--no-log"),
    { own: true },
  );
  await step(
    "orient as JSON, env only",
    construkt("bun", "orient", "-s", "env", "-f", "json", "--no-log"),
    { own: true },
  );
  await step("discover (reads local files, contacts nothing)", construkt("bun", "discover"), {
    own: true,
  });

  console.log("\n##### the platform's own figures, to compare with the above");
  if (process.platform === "linux") {
    await step("df", ["df", "-Pk", "/"]);
    await step("CPUs this process may use", ["nproc"]);
    await step("cgroup", [
      "sh",
      "-c",
      'cat /proc/self/cgroup; p=$(sed -n "s/^0:://p" /proc/self/cgroup); echo "cpu.max: $(cat /sys/fs/cgroup$p/cpu.max 2>&1)"; echo "memory.max: $(cat /sys/fs/cgroup$p/memory.max 2>&1)"',
    ]);
    await step("virtualization", [
      "sh",
      "-c",
      'echo "vendor: $(cat /sys/class/dmi/id/sys_vendor 2>&1)"; echo "product: $(cat /sys/class/dmi/id/product_name 2>&1)"; grep -m1 -o hypervisor /proc/cpuinfo || echo "no hypervisor flag"; command -v systemd-detect-virt >/dev/null && systemd-detect-virt',
    ]);
    await step("block devices", ["lsblk", "-d", "-o", "NAME,ROTA,TRAN,SIZE,MODEL"]);
  } else if (process.platform === "darwin") {
    await step("df: Used for / is only the sealed system volume", [
      "df",
      "-k",
      "/",
      "/System/Volumes/Data",
    ]);
    await step("diskutil info / (timed: construkt asks it in the background)", [
      "sh",
      "-c",
      "diskutil info -plist / | plutil -extract SolidState raw -o - - 2>&1; diskutil info / | grep -E 'Protocol|Solid State|Internal|Device Location|File System Personality'",
    ]);
    await step("sysctl", [
      "sysctl",
      "machdep.cpu.brand_string",
      "hw.physicalcpu",
      "hw.logicalcpu",
      "hw.memsize",
      "kern.hv_vmm_present",
    ]);
    await step("vm_stat: construkt counts free, speculative and inactive pages as available", [
      "vm_stat",
    ]);
    await step("sw_vers", ["sw_vers"]);
  } else if (process.platform === "win32") {
    await step("logical disks", [
      "powershell",
      "-NoProfile",
      "-Command",
      "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { '{0} {1:N0} GB, {2:N0}% used' -f $_.DeviceID, ($_.Size/1GB), (100*($_.Size-$_.FreeSpace)/$_.Size) }",
    ]);
    await step("physical disks", [
      "powershell",
      "-NoProfile",
      "-Command",
      "Get-PhysicalDisk | ForEach-Object { '{0} {1} {2}' -f $_.FriendlyName, $_.BusType, $_.MediaType }",
    ]);
  }

  console.log("\n##### what each installer would do here (dry run: nothing is written)");
  for (const harness of [
    "claude-code",
    "codex",
    "opencode",
    "cursor",
    "antigravity",
    "cline",
    "gemini",
    "vscode",
  ]) {
    await step(
      `install ${harness} --dry-run`,
      construkt("bun", "install", harness, "--dry-run", "--from", resolve(".")),
      { own: true },
    );
  }
  await step(
    "install claude-code --scope project --hook --dry-run",
    construkt(
      "bun",
      "install",
      "claude-code",
      "--scope",
      "project",
      "--hook",
      "--runtime",
      "node",
      "--dry-run",
    ),
    { own: true },
  );
} finally {
  rmSync(state, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
