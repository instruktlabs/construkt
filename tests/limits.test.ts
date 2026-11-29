/** What a container or sandbox lets this process use, read from fake cgroup files. */

import { describe, expect, test } from "bun:test";
import {
  levels,
  limitedLoad,
  parseCpuMax,
  parseProcCgroup,
  processLimits,
  type ReadText,
} from "../src/limits.ts";
import { renderText } from "../src/render.ts";
import { limitsOf } from "../src/system.ts";
import { env, snap } from "./helpers.ts";

const GIB = 1024 ** 3;
const files =
  (map: Record<string, string>): ReadText =>
  async (path) =>
    map[path];
/** A 16 GB, 8-thread machine, like the laptop the real scope was measured on. */
const HOST = { hostThreads: 8, hostMemoryBytes: 16 * GIB, platform: "linux" };

describe("reading /proc/self/cgroup", () => {
  test("the v2 path and each v1 controller are found", () => {
    const text = "1:net_cls:/\n0::/user.slice/user-1000.slice/app.slice/run-p1.scope\n";
    expect(parseProcCgroup(text)).toEqual({
      v2: "/user.slice/user-1000.slice/app.slice/run-p1.scope",
      v1: { net_cls: "/" },
    });
    expect(parseProcCgroup("0::/\n").v2).toBe("/");
    expect(parseProcCgroup("12:cpu,cpuacct:/docker/abc\n4:memory:/docker/abc\n")).toEqual({
      v2: undefined,
      v1: { cpu: "/docker/abc", cpuacct: "/docker/abc", memory: "/docker/abc" },
    });
    expect(parseProcCgroup("")).toEqual({ v2: undefined, v1: {} });
  });

  test("every level from the group up to the root is visited", () => {
    expect(levels("/a/b/c")).toEqual(["/a/b/c", "/a/b", "/a", "/"]);
    expect(levels("/")).toEqual(["/"]);
  });

  test("cpu.max is a quota over a period, or no limit", () => {
    expect(parseCpuMax("200000 100000\n")).toBe(2);
    expect(parseCpuMax("50000 100000")).toBe(0.5);
    expect(parseCpuMax("max 100000")).toBeUndefined();
    expect(parseCpuMax(undefined)).toBeUndefined();
  });
});

describe("the limits that apply", () => {
  test("a systemd scope: the limits measured on the laptop, with memory in use less cache", async () => {
    const scope = "/sys/fs/cgroup/user.slice/user-1000.slice/app.slice/run-p1.scope";
    const read = files({
      "/proc/self/cgroup": "1:net_cls:/\n0::/user.slice/user-1000.slice/app.slice/run-p1.scope\n",
      [`${scope}/cpu.max`]: "200000 100000\n",
      [`${scope}/memory.max`]: "2147483648\n",
      [`${scope}/memory.current`]: String(600 * 1024 ** 2),
      [`${scope}/memory.stat`]: `anon 1000\ninactive_file ${100 * 1024 ** 2}\nactive_file 5\n`,
      "/sys/fs/cgroup/user.slice/cpu.max": "max 100000",
      "/sys/fs/cgroup/user.slice/memory.max": "max",
    });
    expect(await processLimits({ ...HOST, read, affinity: 8 })).toEqual({
      cpus: 2,
      memory_bytes: 2 * GIB,
      memory_used_bytes: 500 * 1024 ** 2,
      cpu_usage: { path: `${scope}/cpu.stat`, unit: "usec" },
    });
  });

  test("a container with its own cgroup namespace keeps its limits at the root", async () => {
    const read = files({
      "/proc/self/cgroup": "0::/\n",
      "/sys/fs/cgroup/cpu.max": "400000 100000",
      "/sys/fs/cgroup/memory.max": String(8 * GIB),
      "/sys/fs/cgroup/memory.current": String(GIB),
    });
    const limits = await processLimits({ ...HOST, read, affinity: 8 });
    expect(limits).toMatchObject({ cpus: 4, memory_bytes: 8 * GIB, memory_used_bytes: GIB });
  });

  test("a tighter limit higher up the tree wins", async () => {
    const read = files({
      "/proc/self/cgroup": "0::/outer/inner\n",
      "/sys/fs/cgroup/outer/inner/memory.max": String(12 * GIB),
      "/sys/fs/cgroup/outer/memory.max": String(4 * GIB),
      "/sys/fs/cgroup/outer/memory.current": String(GIB),
      "/sys/fs/cgroup/outer/inner/cpu.max": "100000 100000",
      "/sys/fs/cgroup/outer/cpu.max": "300000 100000",
    });
    const limits = await processLimits({ ...HOST, read, affinity: 8 });
    expect(limits).toMatchObject({ cpus: 1, memory_bytes: 4 * GIB, memory_used_bytes: GIB });
    expect(limits.cpu_usage?.path).toBe("/sys/fs/cgroup/outer/inner/cpu.stat");
  });

  test("a desktop session limits nothing, and a limit above what the machine has is no limit", async () => {
    const desktop = files({
      "/proc/self/cgroup": "0::/user.slice/user-1000.slice/session-2.scope\n",
      "/sys/fs/cgroup/user.slice/user-1000.slice/session-2.scope/memory.max": "max",
      "/sys/fs/cgroup/user.slice/cpu.max": "max 100000",
    });
    expect(await processLimits({ ...HOST, read: desktop, affinity: 8 })).toEqual({});
    const generous = files({
      "/proc/self/cgroup": "0::/\n",
      "/sys/fs/cgroup/memory.max": String(64 * GIB),
      "/sys/fs/cgroup/cpu.max": "1600000 100000",
    });
    expect(await processLimits({ ...HOST, read: generous, affinity: 8 })).toEqual({});
  });

  test("cgroup v1, as older hosts and some CI runners still have it", async () => {
    const read = files({
      "/proc/self/cgroup": "12:cpu,cpuacct:/docker/abc\n4:memory:/docker/abc\n",
      // Inside the container the groups are mounted at their own root.
      "/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us": "150000",
      "/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_period_us": "100000",
      "/sys/fs/cgroup/cpu,cpuacct/cpuacct.usage": "123456789",
      "/sys/fs/cgroup/memory/memory.limit_in_bytes": String(3 * GIB),
      "/sys/fs/cgroup/memory/memory.usage_in_bytes": String(GIB),
      "/sys/fs/cgroup/memory/memory.stat": `total_inactive_file ${512 * 1024 ** 2}\n`,
    });
    expect(await processLimits({ ...HOST, read, affinity: 8 })).toEqual({
      cpus: 1.5,
      memory_bytes: 3 * GIB,
      memory_used_bytes: 512 * 1024 ** 2,
      cpu_usage: { path: "/sys/fs/cgroup/cpu,cpuacct/cpuacct.usage", unit: "nsec" },
    });
    const unlimited = files({
      "/proc/self/cgroup": "4:memory:/\n",
      "/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712",
    });
    expect(await processLimits({ ...HOST, read: unlimited, affinity: 8 })).toEqual({});
  });

  test("hybrid cgroup v1+v2 falls back to v1 when v2 has no limits, and walks v1 ancestors", async () => {
    const hybrid = files({
      "/proc/self/cgroup":
        "12:cpu,cpuacct:/outer/inner\n4:memory:/outer/inner\n0::/system.slice/docker.scope\n",
      "/sys/fs/cgroup/cpu,cpuacct/outer/cpu.cfs_quota_us": "200000",
      "/sys/fs/cgroup/cpu,cpuacct/outer/cpu.cfs_period_us": "100000",
      "/sys/fs/cgroup/cpu,cpuacct/outer/cpuacct.usage": "50000000",
      "/sys/fs/cgroup/memory/outer/inner/memory.limit_in_bytes": "9223372036854771712",
      "/sys/fs/cgroup/memory/outer/memory.limit_in_bytes": String(2 * GIB),
      "/sys/fs/cgroup/memory/outer/memory.usage_in_bytes": String(512 * 1024 ** 2),
    });
    expect(await processLimits({ ...HOST, read: hybrid, affinity: 8 })).toEqual({
      cpus: 2,
      memory_bytes: 2 * GIB,
      memory_used_bytes: 512 * 1024 ** 2,
      cpu_usage: { path: "/sys/fs/cgroup/cpu,cpuacct/outer/cpuacct.usage", unit: "nsec" },
    });
  });

  test("CPUs it is pinned to count, even with no quota; and other systems are not read", async () => {
    const read = files({ "/proc/self/cgroup": "0::/\n" });
    expect(await processLimits({ ...HOST, read, affinity: 2 })).toEqual({ cpus: 2 });
    let asked = false;
    const spy: ReadText = async () => {
      asked = true;
      return undefined;
    };
    expect(await processLimits({ ...HOST, platform: "darwin", read: spy })).toEqual({});
    expect(asked).toBe(false);
  });
});

describe("load against the limit", () => {
  test("CPU time used over the window, as a share of the CPUs allowed", async () => {
    let calls = 0;
    // 150 ms of CPU time in a window of about 150 ms, with 2 CPUs allowed: about half.
    const read: ReadText = async () => `usage_usec ${calls++ === 0 ? 1_000_000 : 1_150_000}\n`;
    const pct = await limitedLoad({ path: "cpu.stat", unit: "usec" }, 2, 150, read);
    expect(pct).toBeGreaterThan(35);
    expect(pct).toBeLessThanOrEqual(50);
    expect(
      await limitedLoad({ path: "cpu.stat", unit: "usec" }, 2, 10, async () => undefined),
    ).toBeUndefined();
  });
});

describe("what the agent reads", () => {
  test("a limits line under the machine's own figures, only when something is limited", () => {
    const limits = limitsOf({ cpus: 2, memory_bytes: 2 * GIB, memory_used_bytes: 0.1 * GIB }, 3);
    expect(limits).toEqual({ cpus: 2, ram_gb: 2, ram_used_gb: 0.1, load_pct: 3 });
    const box = env({ name: "cloud", threads: 8, ram_total_gb: 15.4, ram_used_gb: 3.8, limits });
    expect(renderText(snap({ env: box }))).toBe(
      [
        "env: cloud (this machine)",
        "  cpu: 8 threads",
        "  ram: 15 GB - 3.8 GB used (25%)",
        "  limits: this process may use 2 CPUs and 2 GB - load 3%, 102 MB used (5%)",
      ].join("\n"),
    );
    const memoryOnly = env({ name: "ci", limits: limitsOf({ memory_bytes: 7 * GIB }) });
    expect(renderText(snap({ env: memoryOnly }))).toContain("  limits: this process may use 7 GB");
    expect(limitsOf({})).toBeUndefined();
    expect(renderText(snap({ env: env({ name: "desk" }) }))).not.toContain("limits");
  });
});
