import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { configPath, homeDir } from "../src/config.ts";
import { parseNvidiaCsv, queryGpus } from "../src/gpu.ts";
import { disks, mountsFromProc } from "../src/load.ts";
import { run, shimCommand, which } from "../src/proc.ts";
import { orient, pickSections, snapshot } from "../src/snapshot.ts";
import { cleanCpuName, coresFromCpuinfo, parseOsRelease } from "../src/specs.ts";
import { LocalSystem } from "../src/system.ts";
import { formatStamp, nowInfo, pickZoneLabel, stamp, zoneNames } from "../src/timeinfo.ts";
import { PACKAGE, VERSION } from "../src/version.ts";
import { cfg, fakeSystem, NOW, result } from "./helpers.ts";

test("the home directory follows the environment, even when it changes in this process", () => {
  // Bun keeps the HOME it started with on Linux and macOS, where Node follows a
  // change; a trial driver that relocates a home relies on the change being seen.
  const key = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const saved = process.env[key];
  const elsewhere = join(tmpdir(), "construkt-home-elsewhere");
  try {
    process.env[key] = elsewhere;
    expect(homeDir()).toBe(elsewhere);
    if (process.platform === "darwin") expect(configPath().startsWith(elsewhere)).toBe(true);
    delete process.env[key];
    expect(homeDir()).toBe(os.homedir());
  } finally {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  }
});

test("the version and package constants match package.json", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  expect(VERSION).toBe(manifest.version);
  expect(PACKAGE).toBe(manifest.name);
  expect(Object.keys(manifest.bin)).toEqual(["construkt"]);
});

// ---------------------------------------------------------------------- time

test("time uses a real zone abbreviation and offset", () => {
  const info = nowInfo("America/New_York", NOW);
  expect([info.weekday, info.date, info.time]).toEqual(["Sat", "2026-11-28", "11:42:07"]);
  expect([info.zone, info.utc_offset, info.iana]).toEqual(["EST", "UTC-05:00", "America/New_York"]);
  expect(info.iso).toBe("2026-11-28T11:42:07-05:00");
});

test("time handles half-hour and positive offsets, and UTC itself", () => {
  expect(nowInfo("Asia/Kolkata", NOW).utc_offset).toBe("UTC+05:30");
  expect(nowInfo("UTC", NOW).utc_offset).toBe("UTC+00:00");
  expect(nowInfo("UTC", NOW).iso).toBe("2026-11-28T16:42:07+00:00");
});

test("summer time gets its own abbreviation and offset", () => {
  const info = nowInfo("America/New_York", new Date("2026-07-04T16:00:00Z"));
  expect([info.zone, info.utc_offset, info.time]).toEqual(["EDT", "UTC-04:00", "12:00:00"]);
});

test("zones outside North America get an abbreviation where one exists", () => {
  const zones = ["Europe/London", "Europe/Berlin", "Australia/Sydney"];
  expect(zones.map((zone) => nowInfo(zone, NOW).zone)).toEqual(["GMT", "CET", "AEDT"]);
});

test("a zone with no English abbreviation shows its offset and no made-up name", () => {
  const info = nowInfo("Asia/Tokyo", NOW);
  expect(info.utc_offset).toBe("UTC+09:00");
  expect(["", "JST"]).toContain(info.zone);
  expect(zoneNames(NOW, "Asia/Tokyo")).toHaveLength(6);
});

test("the abbreviation is picked from what the locales say, never built", () => {
  expect(pickZoneLabel(["GMT+1", "CET", "GMT+1"])).toBe("CET");
  expect(pickZoneLabel(["GMT+11", "GMT+11", "AEDT"])).toBe("AEDT");
  expect(pickZoneLabel(["GMT+9", "GMT+9"])).toBe("");
  expect(pickZoneLabel(["GMT-5", "GMT-5"])).toBe("");
  // macOS reports London in winter this way; a zero offset from GMT is GMT.
  expect(pickZoneLabel(["GMT+0", "GMT+0"])).toBe("GMT");
  expect(pickZoneLabel(["GMT+05:30", "IST"])).toBe("IST");
  expect(pickZoneLabel(["", ""])).toBe("");
  expect(pickZoneLabel([])).toBe("");
});

test("auto zone resolves on this machine", () => {
  const info = nowInfo("auto");
  expect(info.utc_offset.startsWith("UTC")).toBe(true);
  expect(info.zone).not.toContain(" "); // never "Eastern Standard Time"
});

test("an unknown zone name falls back to the system zone", () => {
  expect(nowInfo("Not/AZone", NOW).iana).toBe(nowInfo("auto", NOW).iana);
});

test("stored stamps are UTC, sortable and print in the local zone", () => {
  expect(stamp(NOW)).toBe("2026-11-28T16:42:07+00:00");
  expect(formatStamp("2026-11-28T03:10:00+00:00", "America/New_York")).toBe("2026-11-27 22:10 EST");
  // A zone with no English abbreviation still carries its UTC offset.
  expect(formatStamp("2026-11-28T00:15:00+00:00", "Asia/Tokyo")).toMatch(
    /^2026-11-28 09:15 (?:JST|UTC\+09:00)$/,
  );
  expect(formatStamp("not a time", "America/New_York")).toBe("not a time");
});

// --------------------------------------------------------------------- specs

test.each([
  ["AMD Ryzen 7 3700X 8-Core Processor", "AMD Ryzen 7 3700X"],
  ["Intel(R) Core(TM) i7-9700K CPU @ 3.60GHz", "Intel Core i7-9700K"],
  ["AMD Ryzen 9 7950X 16-Core Processor            ", "AMD Ryzen 9 7950X"],
  ["Apple M4 Pro", "Apple M4 Pro"],
  ["AMD Ryzen 7 3750H with Radeon Vega Mobile Gfx", "AMD Ryzen 7 3750H"],
])("cpu name %p is cleaned to %p", (raw, clean) => {
  expect(cleanCpuName(raw)).toBe(clean);
});

test("os-release values are unquoted", () => {
  const release = parseOsRelease('NAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\n# comment\n');
  expect(release).toEqual({ NAME: "Ubuntu", VERSION_ID: "24.04", ID: "ubuntu" });
});

test("physical cores are counted per package, not per thread", () => {
  const thread = (physical: number, core: number) =>
    `processor\t: 0\nphysical id\t: ${physical}\ncore id\t\t: ${core}\n`;
  const text = [thread(0, 0), thread(0, 0), thread(0, 1), thread(1, 0), thread(1, 1)].join("\n");
  expect(coresFromCpuinfo(text)).toBe(4);
  expect(coresFromCpuinfo("processor\t: 0\nmodel name\t: ARM\n")).toBeUndefined();
});

test("local system measures this machine", async () => {
  const system = new LocalSystem(undefined, null);
  const measured = await system.env(cfg({ env_gpu: "none" }));
  expect(measured.name).toBeTruthy();
  expect(measured.os).toBeTruthy();
  expect(measured.threads).toBeGreaterThanOrEqual(1);
  expect(measured.ram_total_gb).toBeGreaterThan(0);
  expect(measured.ram_used_gb).toBeGreaterThan(0);
  expect(measured.ram_used_gb).toBeLessThanOrEqual(measured.ram_total_gb!);
  expect(measured.cpu_load_pct).toBeGreaterThanOrEqual(0);
  expect(measured.cpu_load_pct).toBeLessThanOrEqual(100);
  expect(measured.disks.length).toBeGreaterThan(0);
  expect(measured.gpus).toEqual([]);
  expect(measured.gpu_note).toBeUndefined();
  expect(measured.uptime_s).toBeGreaterThan(0);
}, 20_000);

test("a missing core count is not replaced with a guess", async () => {
  const system = new LocalSystem(async () => result({ missing: true }), null);
  const specs = await system.specs();
  if (process.platform === "linux") return; // read from /proc, not from a command
  expect(specs.cores).toBeUndefined();
  expect(specs.threads).toBeGreaterThanOrEqual(1);
});

test("programs are found on PATH, and missing ones are not", () => {
  expect(which("bun") ?? which("node")).toBeTruthy();
  expect(which("definitely-not-a-real-program-7f3a")).toBeUndefined();
});

test("run honors an AbortSignal and Windows .cmd shims refuse multiline arguments", async () => {
  const controller = new AbortController();
  controller.abort();
  const cancelled = await run([process.execPath, "-e", "setTimeout(() => {}, 5000)"], {
    signal: controller.signal,
  });
  expect(cancelled.code).toBeNull();
  expect(cancelled.timedOut).toBe(false);
  if (process.platform === "win32") {
    expect(() => shimCommand(["tool.cmd", "line1\nline2"])).toThrow(/multiline/);
  }
});

// ----------------------------------------------------------------------- gpu

test("nvidia csv is parsed and bad cells stay unmeasured", () => {
  const text = "NVIDIA GeForce RTX 3070, 8192, 2110, 41\nTesla T4, 15360, [N/A], [N/A]\n\n";
  expect(parseNvidiaCsv(text)).toEqual([
    {
      name: "NVIDIA GeForce RTX 3070",
      vram_total_gb: 8,
      vram_used_gb: 2110 / 1024,
      util_pct: 41,
    },
    { name: "Tesla T4", vram_total_gb: 15, vram_used_gb: undefined, util_pct: undefined },
  ]);
});

test("gpu query reports why nothing was measured", async () => {
  const timedOut = async () => result({ code: null, timedOut: true });
  const failed = async () => result({ code: 9, err: "driver not loaded" });
  const missing = async () => result({ code: null, missing: true });
  expect(await queryGpus("nvidia", { runner: timedOut })).toEqual({
    gpus: [],
    note: "nvidia-smi timed out",
  });
  expect(await queryGpus("nvidia", { runner: failed })).toEqual({
    gpus: [],
    note: "nvidia-smi failed (exit 9)",
  });
  expect(await queryGpus("none", { runner: failed })).toEqual({ gpus: [] });
  expect((await queryGpus("auto", { runner: missing })).note).toBe("none detected (no nvidia-smi)");
  expect((await queryGpus("nvidia", { runner: missing })).note).toBe("nvidia-smi not found");
});

test("an apple chip is reported as the gpu without running anything", async () => {
  const never = async () => {
    throw new Error("should not run");
  };
  expect(await queryGpus("auto", { runner: never, appleChip: "Apple M4 Pro" })).toEqual({
    gpus: [{ name: "Apple M4 Pro", note: "utilization unavailable" }],
  });
});

// ---------------------------------------------------------------------- disks

test("explicit disk list skips missing mounts and normalizes Windows drive labels", async () => {
  expect(await disks(["/definitely/not/a/mount/point"])).toEqual([]);
  if (process.platform === "win32") {
    const found = await disks(["c:\\", "C:/", "c:"]);
    expect(found.map((d) => d.mount)).toEqual(["C:", "C:", "C:"]);
  }
});

test("pseudo filesystems and duplicate devices are not listed as disks", () => {
  const mounts = [
    "sysfs /sys sysfs rw 0 0",
    "/dev/nvme0n1p2 / ext4 rw 0 0",
    "/dev/nvme0n1p1 /boot/efi vfat rw 0 0",
    "/dev/nvme0n1p3 /bootstrap ext4 rw 0 0",
    "tmpfs /run tmpfs rw 0 0",
    "/dev/sda1 /data ext4 rw 0 0",
    "/dev/sda1 /mnt/data-again ext4 rw 0 0",
    "/dev/loop3 /snap/core/1 squashfs ro 0 0",
    "/dev/sdb1 /mnt/my\\040drive ext4 rw 0 0",
  ].join("\n");
  expect(mountsFromProc(mounts)).toEqual(["/", "/bootstrap", "/data", "/mnt/my drive"]);
});

// ------------------------------------------------------------------ snapshot

test("sections keep fixed order and ignore unknown names", () => {
  expect(pickSections(["user", "TIME", "bogus"], cfg())).toEqual({
    chosen: ["time", "user"],
    explicit: ["time", "user"],
    unknown: ["bogus"],
  });
  expect(pickSections(undefined, cfg({ sections: ["env", "time"] }))).toEqual({
    chosen: ["time", "env"],
    unknown: [],
  });
  expect(pickSections(["bogus"], cfg()).chosen).toEqual([
    "time",
    "env",
    "remotes",
    "storage",
    "user",
    "history",
    "walltime",
  ]);
});

test("snapshot narrows to requested sections", async () => {
  const snap = await snapshot(cfg(), ["env"], { system: fakeSystem, now: NOW });
  expect(snap.time).toBeUndefined();
  expect(snap.user).toBeUndefined();
  expect(snap.env?.name).toBe("fakehost");
});

test("orient works with no config file", async () => {
  const text = await orient(undefined, "text", { cfg: cfg(), system: fakeSystem, now: NOW });
  expect(text.split("\n")[0]).toStartWith("orient - Sat 2026-11-28");
  expect(text).toContain("env: fakehost (this machine)");
  expect(text).toContain("setup: not configured yet");
});

test("orient json is valid and reports unknown sections", async () => {
  const options = { cfg: cfg(), system: fakeSystem, now: NOW };
  const data = JSON.parse(await orient(["env", "nope"], "json", options));
  expect(data.env.cpu).toBe("Test CPU");
  expect(data.configured).toBe(false);
  expect(data.notes[0]).toContain("nope");
  expect(Object.keys(data)).toEqual(["env", "configured", "notes"]);
});

test("config problems surface as notes", async () => {
  const broken = cfg({ exists: true, problems: ["env.gpu: bad"] });
  const text = await orient(undefined, "text", { cfg: broken, system: fakeSystem, now: NOW });
  expect(text).toContain("note: config: env.gpu: bad");
  expect(text).not.toContain("setup:");
});

test("a failing call log or prober never fails the snapshot", async () => {
  const store = {
    recent() {
      throw new Error("database is locked");
    },
    recordCall() {
      throw new Error("disk full");
    },
  };
  const prober = {
    async probeAll(): Promise<never> {
      throw new Error("ssh exploded");
    },
  };
  const host = { name: "mini", host: "mini", via: "ssh", os: "posix", notes: "" };
  const text = await orient(undefined, "text", {
    cfg: cfg({ exists: true, hosts: [host] }),
    system: fakeSystem,
    now: NOW,
    store,
    prober,
  });
  expect(text).toContain("history: unavailable (database is locked)");
  expect(text).toContain("note: remotes: probe failed (ssh exploded)");
  expect(text).toContain("env: fakehost (this machine)");
});

test("orient records the call with its sections, format and client", async () => {
  const calls: unknown[] = [];
  const store = {
    recent: () => ({ count_24h: 0, rows: [] }),
    recordCall: (...args: unknown[]) => calls.push(args.slice(1)),
  };
  const options = { cfg: cfg(), system: fakeSystem, now: NOW, store };
  await orient(["time"], "json", { ...options, client: "codex" });
  await orient(["time"], "text", { ...options, record: false });
  expect(calls).toEqual([[["time"], "json", "codex", 2000]]);
});

test("explicit storage uses only the disk probe and empty sections are visible in text", async () => {
  const system = {
    env: async () => {
      throw Error("full env must not run");
    },
    disksOnly: async () => [{ mount: "/", total_gb: 10, free_gb: 2, used_pct: 80 }],
  };
  const opts = { cfg: cfg(), system, record: false };
  const report = await orient(["storage", "user", "remotes"], "text", opts);
  for (const text of [
    "storage:",
    "2 GB free",
    "reachable: none configured",
    "user: not configured",
  ])
    expect(report).toContain(text);
  const result = JSON.parse(await orient(["storage"], "json", opts));
  expect(result.local_disks[0].free_gb).toBe(2);
  expect(result).not.toHaveProperty("explicit");
  expect(result).not.toHaveProperty("env");
});
