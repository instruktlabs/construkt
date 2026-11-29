/** Where this runs (cloud agents, CI, containers, VMs) and the macOS specifics. */

import { describe, expect, test } from "bun:test";
import os from "node:os";
import { parseDiskutil } from "../src/drives.ts";
import { availableFromVmStat, disks, usedPct } from "../src/load.ts";
import { hostOf, kindOf, place, placeText, vmPlatform } from "../src/place.ts";
import { run } from "../src/proc.ts";
import { EPHEMERAL_SETUP_LINE, renderText, SETUP_LINE } from "../src/render.ts";
import { snapshot } from "../src/snapshot.ts";
import { cfg, env, fakeSystem, NOW, result, snap } from "./helpers.ts";

describe("who runs this machine", () => {
  test("each documented marker, by presence only", () => {
    expect(hostOf({ CLAUDE_CODE_REMOTE: "true" })).toEqual({
      host: "Claude Code cloud session",
      ephemeral: true,
    });
    expect(hostOf({ CLAUDE_CODE_REMOTE: "false" })).toEqual({});
    expect(hostOf({ COPILOT_AGENT_PROMPT: "fix the build" }).host).toBe(
      "GitHub Copilot cloud agent",
    );
    // What a real Copilot run had set: the session id and the token, no prompt.
    expect(hostOf({ COPILOT_AGENT_SESSION_ID: "6f4f45e8" }).host).toBe(
      "GitHub Copilot cloud agent",
    );
    expect(hostOf({ CURSOR_AGENT_SOCKET: "/run/cursor/api.sock" }).host).toBe("Cursor cloud agent");
    expect(hostOf({ CODESPACES: "true" })).toEqual({ host: "GitHub Codespace" });
    expect(hostOf({ GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" })).toEqual({
      host: "GitHub Actions runner",
      ephemeral: true,
    });
    // A self-hosted runner is somebody's own machine.
    expect(hostOf({ GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" })).toEqual({
      host: "GitHub Actions",
    });
    expect(hostOf({ CI: "true" })).toEqual({ host: "a CI job" });
    expect(hostOf({})).toEqual({});
  });
});

describe("what kind of machine it is", () => {
  const linux = (files: Record<string, string>, marks: string[] = []) => ({
    platform: "linux",
    read: async (path: string) => files[path],
    exists: (path: string) => marks.includes(path),
    environ: {},
  });
  const HYPERVISOR = "processor\t: 0\nflags\t\t: fpu vme hypervisor lahf_lm\n";

  test("containers, by their own marker files or Kubernetes", async () => {
    expect(await kindOf(linux({}, ["/.dockerenv"]))).toEqual({ kind: "container" });
    expect(await kindOf(linux({}, ["/run/.containerenv"]))).toEqual({ kind: "container" });
    expect(
      await kindOf({ ...linux({}), environ: { KUBERNETES_SERVICE_HOST: "10.0.0.1" } }),
    ).toEqual({
      kind: "container",
    });
  });

  test("WSL, by its kernel", async () => {
    const files = { "/proc/sys/kernel/osrelease": "6.6.87.2-microsoft-standard-WSL2\n" };
    expect(await kindOf(linux(files))).toEqual({ kind: "WSL" });
  });

  test("a virtual machine, by the CPU's hypervisor flag, named from its firmware", async () => {
    const ec2 = linux({
      "/proc/cpuinfo": HYPERVISOR,
      "/sys/class/dmi/id/sys_vendor": "Amazon EC2\n",
      "/sys/class/dmi/id/product_name": "m7i.xlarge\n",
    });
    expect(await kindOf(ec2)).toEqual({ kind: "virtual machine", platform: "Amazon EC2" });
    const azure = linux({
      "/proc/cpuinfo": HYPERVISOR,
      "/sys/class/dmi/id/sys_vendor": "Microsoft Corporation\n",
      "/sys/class/dmi/id/product_name": "Virtual Machine\n",
    });
    expect(await kindOf(azure)).toEqual({ kind: "virtual machine", platform: "Hyper-V" });
    // No firmware name readable: still a virtual machine, with no name made up.
    expect(await kindOf(linux({ "/proc/cpuinfo": HYPERVISOR }))).toEqual({
      kind: "virtual machine",
    });
    // ARM64 Linux has no x86 hypervisor flag in /proc/cpuinfo; known cloud DMI still detects the VM.
    const armEc2 = linux({
      "/proc/cpuinfo": "processor\t: 0\nFeatures\t: fp asimd evtstrm\n",
      "/sys/class/dmi/id/sys_vendor": "Amazon EC2\n",
      "/sys/class/dmi/id/product_name": "c7g.large\n",
    });
    expect(await kindOf(armEc2)).toEqual({ kind: "virtual machine", platform: "Amazon EC2" });
    // Physical hardware OEM firmware without hypervisor flag stays an ordinary machine.
    const bareMetal = linux({
      "/proc/cpuinfo": "processor\t: 0\nFeatures\t: fp asimd\n",
      "/sys/class/dmi/id/sys_vendor": "Lenovo\n",
      "/sys/class/dmi/id/product_name": "ThinkPad\n",
    });
    expect(await kindOf(bareMetal)).toEqual({});
  });

  test("an ordinary machine is nothing in particular", async () => {
    const laptop = linux({
      "/proc/cpuinfo": "flags\t\t: fpu vme sse sse2\n",
      "/proc/sys/kernel/osrelease": "7.3.6-1-cachyos\n",
    });
    expect(await kindOf(laptop)).toEqual({});
    expect(await place({ ...laptop, environ: {} })).toBeUndefined();
  });

  test("firmware names that are only placeholders are not reported", () => {
    expect(vmPlatform("QEMU", "Standard PC (Q35 + ICH9, 2009)")).toBe("QEMU");
    expect(vmPlatform("Google", "Google Compute Engine")).toBe("Google Compute Engine");
    expect(vmPlatform("innotek GmbH", "VirtualBox")).toBe("VirtualBox");
    expect(vmPlatform("To be filled by O.E.M.", "To be filled by O.E.M.")).toBeUndefined();
    expect(vmPlatform(undefined, undefined)).toBeUndefined();
  });

  test("macOS asks the kernel whether it runs under a hypervisor", async () => {
    const asked: string[][] = [];
    const runner = (out: string) => async (argv: readonly string[]) => {
      asked.push([...argv]);
      return result({ out });
    };
    expect(await kindOf({ platform: "darwin", runner: runner("1\n") })).toEqual({
      kind: "virtual machine",
    });
    expect(await kindOf({ platform: "darwin", runner: runner("0\n") })).toEqual({});
    expect(asked[0]).toEqual(["sysctl", "-n", "kern.hv_vmm_present"]);
    expect(await kindOf({ platform: "win32" })).toEqual({});
  });
});

describe("what the agent reads", () => {
  test("a cloud session says it is one, and what that means", () => {
    const where = {
      host: "Claude Code cloud session",
      ephemeral: true,
      kind: "virtual machine",
      platform: "Google Compute Engine",
    };
    expect(placeText(where)).toBe(
      "Claude Code cloud session, virtual machine (Google Compute Engine) - made for this session only; files outside the repository do not last",
    );
    expect(placeText({ kind: "container" })).toBe("container");
    const text = renderText(snap({ env: env({ name: "vm", place: where }) }));
    expect(text.split("\n")[1]).toStartWith(
      "  runs in: Claude Code cloud session, virtual machine",
    );
  });

  test("set-up advice changes where a config would not survive, and the clock zone is flagged", async () => {
    const options = { system: fakeSystem, now: NOW };
    const cloud = await snapshot(cfg(), ["time", "env"], {
      ...options,
      environ: { CLAUDE_CODE_REMOTE: "true" },
    });
    expect(cloud.ephemeral).toBe(true);
    expect(cloud.notes).toEqual([
      "time: this is the Claude Code cloud session's own zone, not necessarily the user's; time.timezone sets theirs",
    ]);
    const text = renderText(cloud);
    expect(text).toEndWith(EPHEMERAL_SETUP_LINE);
    expect(text).not.toContain(SETUP_LINE);

    // On an ordinary machine nothing changes, and a zone the owner set is not questioned.
    const desk = await snapshot(cfg(), ["time"], { ...options, environ: {} });
    expect(desk.ephemeral).toBeUndefined();
    expect(desk.notes).toEqual([]);
    expect(renderText(desk)).toEndWith(SETUP_LINE);
    const set = await snapshot(cfg({ timezone: "America/New_York" }), ["time"], {
      ...options,
      environ: { CLAUDE_CODE_REMOTE: "true" },
    });
    expect(set.notes).toEqual([]);
  });
});

// ------------------------------------------------------------------- macOS

const plist = (entries: Record<string, string | boolean>) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n${Object.entries(entries)
    .map(
      ([key, value]) =>
        `\t<key>${key}</key>\n\t${typeof value === "boolean" ? `<${value}/>` : `<string>${value}</string>`}`,
    )
    .join("\n")}\n</dict>\n</plist>\n`;

describe("macOS disks", () => {
  test("diskutil's plist gives the kind: solid state or not, and the bus", () => {
    expect(
      parseDiskutil(plist({ BusProtocol: "Apple Fabric", Internal: true, SolidState: true })),
    ).toBe("internal SSD");
    expect(
      parseDiskutil(plist({ BusProtocol: "PCI-Express", Internal: true, SolidState: true })),
    ).toBe("PCIe SSD");
    expect(parseDiskutil(plist({ BusProtocol: "USB", Internal: false, SolidState: false }))).toBe(
      "USB HDD",
    );
    expect(parseDiskutil(plist({ BusProtocol: "Thunderbolt", SolidState: true }))).toBe(
      "Thunderbolt SSD",
    );
    expect(parseDiskutil(plist({ BusProtocol: "SATA", SolidState: false }))).toBe("HDD");
    expect(parseDiskutil(plist({ BusProtocol: "Disk Image" }))).toBe("disk image");
    // A virtual machine's disk: whatever it says it is, and no more.
    expect(parseDiskutil(plist({ BusProtocol: "VirtIO", SolidState: true }))).toBe("SSD");
    expect(parseDiskutil(plist({ BusProtocol: "Apple Fabric" }))).toBeUndefined();
    expect(parseDiskutil("")).toBeUndefined();
  });

  test("memory free counts the speculative pages the kernel counts as free", () => {
    // The first lines of vm_stat on the macOS CI runner, 2026-11-28 (14 GiB of RAM).
    const vmStat = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                                    23643.",
      "Pages active:                                 410048.",
      "Pages inactive:                               244319.",
      "Pages speculative:                            176909.",
      "Pages throttled:                                   0.",
      "Pages wired down:                              61762.",
      "Pages purgeable:                                4702.",
    ].join("\n");
    const available = availableFromVmStat(vmStat)!;
    expect(available).toBe((23643 + 176909 + 244319) * 16384);
    const total = 15032385536;
    // In use: 7.2 GB, where leaving speculative pages out gave the 9.9 GB the runner printed.
    expect(Math.round(((total - available) / 1024 ** 3) * 10) / 10).toBe(7.2);
    expect(availableFromVmStat("Pages free: 10.")).toBeUndefined();
    expect(availableFromVmStat("")).toBeUndefined();
  });

  test("the startup disk's fullness counts every volume in its container", () => {
    // "/" on APFS: 460 GiB container, the sealed system volume holds about 10 GiB,
    // the container has 281 GiB free. The disk is 39% full, not 3%.
    const gib = 1024 ** 3 / 4096;
    const apfsRoot = { blocks: 460 * gib, bfree: 450 * gib, bavail: 281 * gib };
    expect(usedPct(apfsRoot, "darwin")).toBe(39);
    expect(usedPct(apfsRoot, "linux")).toBe(4);
    // ext4 with 5% kept for root: df counts that space as neither used nor free.
    const ext4 = { blocks: 100 * gib, bfree: 40 * gib, bavail: 35 * gib };
    expect(usedPct(ext4, "linux")).toBe(64);
  });

  test("Linux rounds up, as GNU df does; Windows rounds to the nearest point", () => {
    // The Copilot cloud runner's "/" in 1K blocks: 86.08% used, which df prints as 87%.
    const runner = { blocks: 75085112, bfree: 75085112 - 64615148, bavail: 10453580 };
    expect(usedPct(runner, "linux")).toBe(87);
    expect(usedPct(runner, "win32")).toBe(86);
    // A whole number stays put, and an empty disk is 0%.
    expect(usedPct({ blocks: 200, bfree: 100, bavail: 100 }, "linux")).toBe(50);
    expect(usedPct({ blocks: 200, bfree: 200, bavail: 200 }, "linux")).toBe(0);
    expect(usedPct({ blocks: 200, bfree: 199, bavail: 199 }, "linux")).toBe(1);
  });
});

/** What df says about "/", in 1K blocks: size, used, available. */
async function dfRoot(): Promise<{ size: number; used: number; avail: number } | undefined> {
  const out = await run(["df", "-Pk", "/"], { timeoutS: 5 });
  const cells = out.out.trim().split(/\r?\n/).pop()?.split(/\s+/) ?? [];
  const [size, used, avail] = cells.slice(1, 4).map(Number);
  return size && used !== undefined && avail !== undefined ? { size, used, avail } : undefined;
}

// Node's os.freemem() on macOS is the kernel's free_count, which includes the
// speculative pages; free plus speculative plus inactive can never be less.
test.skipIf(process.platform !== "darwin")(
  "this Mac's available memory includes all the kernel calls free",
  async () => {
    const out = await run(["vm_stat"], { timeoutS: 5 });
    const available = availableFromVmStat(out.out);
    expect(available).toBeDefined();
    // Memory moves between the two readings; a 5% margin covers that.
    expect(available!).toBeGreaterThanOrEqual(os.freemem() * 0.95);
    expect(available!).toBeLessThanOrEqual(os.totalmem());
  },
);

// Runs on the real machine: Linux and macOS in CI, and wherever the suite is run.
describe.skipIf(process.platform === "win32")("this machine's root disk, against df", () => {
  test("the percentage matches what the platform's own tools mean by it", async () => {
    const [disk] = await disks(["/"]);
    const df = await dfRoot();
    expect(disk).toBeDefined();
    expect(df).toBeDefined();
    // Linux: df's own figure, used over used plus available.
    // macOS: size minus available, since "used" there is only the system volume.
    const expected =
      process.platform === "darwin"
        ? (100 * (df!.size - df!.avail)) / df!.size
        : (100 * df!.used) / (df!.used + df!.avail);
    // The disk can change between the two readings, so allow a point either way.
    expect(Math.abs(disk!.used_pct - expected)).toBeLessThanOrEqual(1.5);
    expect(Math.abs(disk!.free_gb! - df!.avail / 1024 ** 2)).toBeLessThan(1);
  });
});
