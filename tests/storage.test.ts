/** Disk kinds, disks on remote hosts, cloud storage, and finding candidates for the config. */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyChanges, ConfigError, load, settableKeys } from "../src/config.ts";
import {
  candidates,
  describeCandidates,
  discover,
  parseRcloneRemotes,
  parseSshConfig,
  parseTailscale,
  sshCandidates,
  testCandidates,
} from "../src/discover.ts";
import {
  blockDevice,
  deviceNumbers,
  driveSetKey,
  linuxKinds,
  parseMacMounts,
  parseWindowsDrives,
} from "../src/drives.ts";
import { Store } from "../src/history.ts";
import { mountTableFromProc } from "../src/load.ts";
import { newRemote, type Storage } from "../src/model.ts";
import type { Runner, RunResult } from "../src/proc.ts";
import { parseDiskLine, parseProbe, remoteFromFacts, SshProber } from "../src/remotes.ts";
import { renderText } from "../src/render.ts";
import { snapshot } from "../src/snapshot.ts";
import {
  aboutCommand,
  classifyFailure,
  parseAbout,
  StorageProber,
  suggestStoreName,
} from "../src/storage.ts";
import { LocalSystem } from "../src/system.ts";
import { cfg, env, fakeSystem, NOW, result, snap } from "./helpers.ts";

const temp = mkdtempSync(join(tmpdir(), "construkt-storage-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

// ---------------------------------------------------------------- disk kinds

describe("what kind of disk a mount is", () => {
  test("Windows: bus and media from the storage query, shares from the drive type", () => {
    const text =
      "drive=C:|NVMe|SSD\r\ndrive=D:|USB|HDD\r\ndrive=E:|SATA|Unspecified\r\nlogical=Z:|4\r\nlogical=F:|2\r\nlogical=D:|2\r\nnoise\r\n";
    expect(parseWindowsDrives(text)).toEqual({
      "C:": "NVMe SSD",
      "D:": "USB HDD",
      "E:": "SATA",
      "Z:": "network",
      "F:": "removable",
    });
    expect(parseWindowsDrives("")).toEqual({});
  });

  test("Linux: partitions map to their disk, and anything stacked on top is left unnamed", () => {
    expect(blockDevice("/dev/nvme0n1p2")).toBe("nvme0n1");
    expect(blockDevice("/dev/sda1")).toBe("sda");
    expect(blockDevice("/dev/sdb")).toBe("sdb");
    expect(blockDevice("/dev/mmcblk0p1")).toBe("mmcblk0");
    expect(blockDevice("/dev/mapper/vg-root")).toBeUndefined();
    expect(blockDevice("nas:/volume1")).toBeUndefined();
  });

  test("Linux: SSD or hard drive from sysfs, USB from the device path, shares from the filesystem", async () => {
    const files: Record<string, string> = {
      "/sys/block/nvme0n1/queue/rotational": "0",
      "/sys/block/sda/queue/rotational": "1",
      "/sys/block/sdb/queue/rotational": "1",
      "/sys/block/mmcblk0/queue/rotational": "0",
    };
    const links: Record<string, string> = {
      "/sys/block/sda":
        "/sys/devices/pci0000:00/0000:00:17.0/ata1/host0/target0:0:0/0:0:0:0/block/sda",
      "/sys/block/sdb": "/sys/devices/pci0000:00/0000:00:14.0/usb2/2-1/2-1:1.0/host4/block/sdb",
    };
    const sys = {
      read: async (path: string) => files[path],
      real: async (path: string) => links[path],
    };
    const kinds = await linuxKinds(
      [
        { mount: "/", device: "/dev/nvme0n1p2", fstype: "btrfs" },
        { mount: "/data", device: "/dev/sda1", fstype: "ext4" },
        { mount: "/mnt/backup", device: "/dev/sdb1", fstype: "ext4" },
        { mount: "/mnt/card", device: "/dev/mmcblk0p1", fstype: "vfat" },
        { mount: "/mnt/nas", device: "nas:/volume1", fstype: "nfs4" },
        { mount: "/mnt/lvm", device: "/dev/mapper/vg-data", fstype: "xfs" },
      ],
      sys,
    );
    expect(kinds).toEqual({
      "/": "NVMe SSD",
      "/data": "HDD",
      "/mnt/backup": "USB HDD",
      "/mnt/card": "SD card",
      "/mnt/nas": "network",
    });
  });

  test("Linux: a /dev/root is found by its device number, as on GitHub's and Azure's VMs", async () => {
    const nvme = "/sys/devices/pci0000:00/0000:00:01.0/nvme/nvme0/nvme0n1";
    const files: Record<string, string> = {
      "/proc/self/mountinfo": [
        "22 1 259:1 / / rw,relatime shared:1 - ext4 /dev/root rw",
        "23 22 8:0 / /scratch rw,relatime - ext4 /dev/root rw",
        "24 22 0:31 / /home rw,relatime - btrfs /dev/root rw",
        "25 22 254:0 / /mnt/my\\040crypt rw,relatime - ext4 /dev/root rw",
      ].join("\n"),
      [`${nvme}/nvme0n1p1/partition`]: "1",
      "/sys/block/nvme0n1/queue/rotational": "0",
      "/sys/block/sda/queue/rotational": "1",
    };
    const links: Record<string, string> = {
      "/sys/dev/block/259:1": `${nvme}/nvme0n1p1`,
      "/sys/dev/block/8:0":
        "/sys/devices/pci0000:00/0000:00:17.0/ata1/host0/target0:0:0/0:0:0:0/block/sda",
      "/sys/dev/block/254:0": "/sys/devices/virtual/block/dm-0",
    };
    const sys = {
      read: async (path: string) => files[path],
      real: async (path: string) => links[path],
    };
    const kinds = await linuxKinds(
      ["/", "/scratch", "/home", "/mnt/my crypt"].map((mount) => ({
        mount,
        device: "/dev/root",
        fstype: "ext4",
      })),
      sys,
    );
    // A partition maps to its disk and a whole disk to itself. A filesystem's own
    // number (btrfs) and a device-mapper disk name no single disk, so get no kind.
    expect(kinds).toEqual({ "/": "NVMe SSD", "/scratch": "HDD" });
  });

  test("Linux: a virtual disk is called one, whatever it claims about spinning", async () => {
    // sysfs pads SCSI model names with spaces; the reader trims them.
    const files: Record<string, string> = {
      "/sys/block/sda/device/model": "Virtual Disk", // Hyper-V, on a GitHub runner
      "/sys/block/sda/queue/rotational": "1",
      "/sys/block/nvme0n1/device/model": "MSFT NVMe Accelerator v1.0", // Azure, ditto
      "/sys/block/nvme0n1/queue/rotational": "0",
      "/sys/block/nvme1n1/device/model": "Amazon Elastic Block Store",
      "/sys/block/nvme1n1/queue/rotational": "0",
      "/sys/block/nvme2n1/device/model": "Samsung SSD 980 PRO 1TB",
      "/sys/block/nvme2n1/queue/rotational": "0",
      "/sys/block/vda/queue/rotational": "1",
      "/sys/block/sdb/device/model": "ST2000DM008-2FR1",
      "/sys/block/sdb/queue/rotational": "1",
    };
    const sys = { read: async (path: string) => files[path], real: async () => undefined };
    const disk = (mount: string, device: string) => ({ mount, device, fstype: "ext4" });
    const kinds = await linuxKinds(
      [
        disk("/", "/dev/sda1"),
        disk("/mnt/azure", "/dev/nvme0n1p1"),
        disk("/mnt/ebs", "/dev/nvme1n1"),
        disk("/fast", "/dev/nvme2n1p1"),
        disk("/qemu", "/dev/vda1"),
        disk("/xen", "/dev/xvda1"),
        disk("/data", "/dev/sdb1"),
      ],
      sys,
    );
    expect(kinds).toEqual({
      "/": "virtual disk",
      "/mnt/azure": "virtual disk",
      "/mnt/ebs": "virtual disk",
      "/fast": "NVMe SSD",
      "/qemu": "virtual disk",
      "/xen": "virtual disk",
      "/data": "HDD",
    });
  });

  test("Linux: device numbers come from mountinfo, the last mount at a point winning", () => {
    const numbers = deviceNumbers(
      [
        "22 1 259:2 / / rw - btrfs /dev/nvme0n1p2 rw",
        "30 22 8:17 / /mnt/my\\040disk rw - ext4 /dev/sdb1 rw",
        "31 22 8:1 / /data rw - ext4 /dev/sda1 rw",
        "32 31 8:33 / /data rw - ext4 /dev/sdc1 rw",
        "garbage",
      ].join("\n"),
    );
    expect(numbers).toEqual({ "/": "259:2", "/mnt/my disk": "8:17", "/data": "8:33" });
  });

  test("Linux: network shares are in the mount table even though their device is not a path", () => {
    const mounts = [
      "/dev/nvme0n1p2 / btrfs rw 0 0",
      "nas:/volume1 /mnt/nas nfs4 rw 0 0",
      "//nas/media /mnt/media cifs rw 0 0",
      "tmpfs /tmp tmpfs rw 0 0",
      "portal /run/user/1000/doc fuse.portal rw 0 0",
    ].join("\n");
    expect(mountTableFromProc(mounts).map((entry) => [entry.mount, entry.fstype])).toEqual([
      ["/", "btrfs"],
      ["/mnt/nas", "nfs4"],
      ["/mnt/media", "cifs"],
    ]);
  });

  test("Linux: in a container, its own root counts and the host's files under /etc do not", () => {
    // /proc/mounts inside rootless Docker on the laptop, with a volume added.
    const container = [
      "overlay / overlay rw,lowerdir=/home/u/.local/share/docker/snapshots/131/fs 0 0",
      "proc /proc proc rw 0 0",
      "tmpfs /dev tmpfs rw 0 0",
      "/dev/nvme0n1p2 /etc/hostname btrfs rw,subvol=/@home 0 0",
      "/dev/nvme0n1p2 /etc/hosts btrfs rw,subvol=/@home 0 0",
      "/dev/nvme0n1p2 /etc/resolv.conf btrfs rw,subvol=/@home 0 0",
      "/dev/nvme0n1p2 /work btrfs rw,subvol=/@home 0 0",
    ].join("\n");
    expect(mountTableFromProc(container).map((entry) => entry.mount)).toEqual(["/", "/work"]);
    // On a host, an overlay anywhere but "/" is someone else's container.
    const host = [
      "/dev/nvme0n1p2 / btrfs rw 0 0",
      "overlay /var/lib/docker/overlay2/abc/merged overlay rw 0 0",
      "overlay /mnt/build overlay rw 0 0",
    ].join("\n");
    expect(mountTableFromProc(host).map((entry) => entry.mount)).toEqual(["/"]);
  });

  test("macOS: shares are recognised from the mount list", () => {
    const text = [
      "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
      "//u@nas/media on /Volumes/media (smbfs, nodev, nosuid, mounted by u)",
      "nas:/vol on /Volumes/My Backups (nfs, nodev)",
    ].join("\n");
    expect(parseMacMounts(text)).toEqual({
      "/Volumes/media": "network",
      "/Volumes/My Backups": "network",
    });
  });

  test("the cache key changes when a disk is added or swapped", () => {
    const c = { mount: "C:", total_gb: 929.9, used_pct: 60 };
    const d = { mount: "D:", total_gb: 1863, used_pct: 82 };
    expect(driveSetKey([d, c])).toBe("C:=930,D:=1863");
    expect(driveSetKey([c])).not.toBe(driveSetKey([c, d]));
    expect(driveSetKey([c, { ...d, total_gb: 500 }])).not.toBe(driveSetKey([c, d]));
    expect(driveSetKey([{ ...c, used_pct: 99 }])).toBe(driveSetKey([c]));
  });

  test("the kind follows the usage figures in the text, and is left off when unknown", () => {
    const box = env({
      name: "box",
      disks: [
        { mount: "C:", total_gb: 930, used_pct: 60, kind: "NVMe SSD" },
        { mount: "D:", total_gb: 1863, used_pct: 82, kind: "USB HDD" },
        { mount: "E:", total_gb: 500, used_pct: 10 },
      ],
    });
    expect(renderText(snap({ env: box }))).toContain(
      "  disk: C: 930 GB - 60% used (NVMe SSD) | D: 1.8 TB - 82% used (USB HDD) | E: 500 GB - 10% used",
    );
  });

  // Only Windows is slow to ask, so only there is the answer fetched behind the snapshot.
  test.skipIf(process.platform !== "win32")(
    "Windows: a server never waits for kinds while a one-shot CLI awaits and prints them",
    async () => {
      const cacheFile = join(temp, "kinds", "specs.json");
      let asked = 0;
      const runner: Runner = async (argv) => {
        if (!argv.includes("-EncodedCommand")) return result({ out: "8" });
        asked++;
        await new Promise((done) => setTimeout(done, 50));
        return result({ out: "drive=C:|NVMe|SSD\n" });
      };
      const config = cfg({ env_gpu: "none", env_disks: ["C:\\"] });
      // Server mode (background: true): first call returns immediately without waiting.
      const serverSystem = new LocalSystem(runner, cacheFile, { background: true });
      expect((await serverSystem.env(config)).disks[0]).not.toHaveProperty("kind");
      await serverSystem.settled();
      expect((await serverSystem.env(config)).disks[0]!.kind).toBe("NVMe SSD");
      expect(JSON.parse(readFileSync(cacheFile, "utf8")).drives.kinds).toEqual({
        "C:": "NVMe SSD",
      });
      // Another process starts from the file and does not ask again.
      expect((await new LocalSystem(runner, cacheFile).env(config)).disks[0]!.kind).toBe(
        "NVMe SSD",
      );
      expect(asked).toBe(1);

      // One-shot CLI mode (background: false default): first call awaits and prints kinds.
      const cliCache = join(temp, "kinds-cli", "specs.json");
      const cliSystem = new LocalSystem(runner, cliCache);
      expect((await cliSystem.env(config)).disks[0]!.kind).toBe("NVMe SSD");
      expect(asked).toBe(2);
    },
  );
});

// ------------------------------------------------------------- remote disks

describe("disks on a remote host", () => {
  test("a probe's disk lines become sizes and a percentage", () => {
    expect(parseDiskLine("/|495911220|346591812|141337052")).toEqual({
      mount: "/",
      total_gb: 495911220 / 1024 ** 2,
      used_pct: 72, // 71.03%, which df rounds up
      free_gb: 141337052 / 1024 ** 2,
    });
    expect(parseDiskLine("C:|975000000|585000000|390000000")!.mount).toBe("C:");
    expect(parseDiskLine("/|0|0|0")).toBeUndefined();
    expect(parseDiskLine("garbage")).toBeUndefined();
  });

  test("each host's figure is worked out the way its own platform means it", () => {
    // A Mac's "/" is the sealed system volume: 10 GiB used of a 465 GiB container
    // that has 281 GiB free. The disk is 40% full, not 4%.
    const mac = "/|488245288|10485760|294649856";
    expect(parseDiskLine(mac, "Darwin")!.used_pct).toBe(40);
    expect(parseDiskLine(mac)!.used_pct).toBe(4);
    const facts = parseProbe(
      `construkt_probe=1\nkernel=Darwin\ndisk=${mac}\nconstrukt_probe_end=1\n`,
    )!;
    expect(facts.disks[0]!.used_pct).toBe(40);
    // The Copilot runner's "/", which GNU df calls 87% (86.08%, rounded up).
    expect(parseDiskLine("/|75085112|64615148|10453580", "Linux")!.used_pct).toBe(87);
    expect(parseDiskLine("C:|1000|861|139", "Windows")!.used_pct).toBe(86);
  });

  test("they ride along in the one ssh call, with the machine's own name", () => {
    const facts = parseProbe(
      "construkt_probe=1\nhostname=cachy.lan\nos=CachyOS Linux\nthreads=8\n" +
        "disk=/|495911220|346591812|141337052\ndisk=/data|1000|900|100\nconstrukt_probe_end=1\n",
    )!;
    expect(facts.disks.map((disk) => disk.mount)).toEqual(["/", "/data"]);
    const remote = remoteFromFacts(newRemote("hub", "direct"), facts, 0.25);
    expect(remote.hostname).toBe("cachy");
    expect(renderText(snap({ remotes: [remote] }))).toBe(
      "reachable:\n  hub - up (ssh direct, 250 ms) - CachyOS Linux - disk / 473 GB, 72% used | /data 0 GB, 90% used",
    );
  });

  test("fresh asks the host again even with a kept answer", async () => {
    let calls = 0;
    const ssh: Runner = async () => {
      calls++;
      return result({ out: "construkt_probe=1\nos=CachyOS Linux\nconstrukt_probe_end=1\n" });
    };
    const prober = new SshProber(ssh);
    const host = { name: "hub", host: "direct", via: "ssh", os: "posix", notes: "" };
    const config = cfg({ hosts: [host] });
    await prober.probeAll(config, NOW);
    expect((await prober.probeAll(config, NOW))[0]!.age_s).toBe(0);
    expect((await prober.probeAll(config, NOW, { fresh: true }))[0]!.age_s).toBeUndefined();
    expect(calls).toBe(2);
  });

  test("detail gives each reachable host a block, with every disk and its free space", () => {
    const facts = parseProbe(
      "construkt_probe=1\nhostname=cachy\nos=CachyOS Linux\ncpu=AMD Ryzen 7 3750H\nthreads=8\n" +
        "mem_total_kb=15728640\ncpu_pct=2\ndisk=/|495911220|346591812|141337052\nconstrukt_probe_end=1\n",
    )!;
    const remote = { ...remoteFromFacts(newRemote("hub", "direct"), facts, 0.27), age_s: 12 };
    const down = newRemote("rack1", "rack1", { error: "timeout 2s" });
    expect(renderText(snap({ remotes: [remote, down] }), { detail: true })).toBe(
      [
        "reachable:",
        "  hub - up (ssh direct, 270 ms) - checked 12s ago",
        "    hostname: cachy",
        "    os: CachyOS Linux",
        "    cpu: AMD Ryzen 7 3750H, 8 threads - load 2%",
        "    ram: 15 GB",
        "    disks:",
        "      / - 473 GB, 135 GB free (72% used)",
        "  rack1 - unreachable (ssh rack1, timeout 2s)",
      ].join("\n"),
    );
  });

  test("a result stored before disks existed still loads", async () => {
    const store = new Store(join(temp, "old-remote.db"));
    const old = '{"name":"mini","host":"mini","via":"ssh","up":true,"gpus":[],"notes":""}';
    store.remotePut("mini", "ssh:mini:posix", NOW, true, old);
    const prober = new SshProber(async () => result({ code: 255 }), store);
    const host = { name: "mini", host: "mini", via: "ssh", os: "posix", notes: "" };
    const remote = await prober.probe(host, cfg(), new Date(NOW.getTime() + 5000));
    expect(remote.up).toBe(true);
    expect(remote.disks).toEqual([]);
    expect(remote.age_s).toBe(5);
  });
});

// ------------------------------------------------------------ cloud storage

const DRIVE_ABOUT =
  '{"total":5497558138880,"used":209167572503,"trashed":5667,"other":48903297969,"free":5239487268408}';

describe("the config's storage list", () => {
  const path = join(temp, "config-storage.toml");

  test("a target is added, changed and removed like a remote host", () => {
    expect(
      applyChanges({ "storage.remote.gdrive": { target: "gdrive:", notes: "Archive." } }, path),
    ).toEqual(["storage.remote.gdrive: added", `created ${path}`]);
    expect(load(path).stores).toEqual([
      { name: "gdrive", target: "gdrive:", via: "rclone", notes: "Archive." },
    ]);
    expect(
      applyChanges({ "storage.remote.gdrive.target": "gdrive:backups/2026" }, path)[0],
    ).toContain('"gdrive:" -> "gdrive:backups/2026"');
    // A name alone is enough: the target defaults to the rclone remote of that name.
    applyChanges({ "storage.remote.box": {} }, path);
    expect(load(path).stores[1]).toMatchObject({ name: "box", target: "box:" });
    expect(applyChanges({ "storage.remote.box": null }, path)).toEqual([
      "storage.remote.box: removed",
    ]);
    expect(load(path).stores).toHaveLength(1);
    expect(load(path).problems).toEqual([]);
  });

  test("a target that could be read as an option, or anything else malformed, writes nothing", () => {
    const before = readFileSync(path, "utf8");
    const refuse = (changes: Record<string, unknown>) => {
      expect(() => applyChanges(changes, path)).toThrow(ConfigError);
      expect(readFileSync(path, "utf8")).toBe(before);
    };
    refuse({ "storage.remote.bad": { target: "--config=/etc/passwd" } });
    refuse({ "storage.remote.bad": { target: "no-colon" } });
    refuse({ "storage.remote.bad": { target: "ok:", via: "s3" } });
    refuse({ "storage.remote.bad": { target: "ok:", size: 5 } });
    refuse({ "storage.remote.gone": null });
    refuse({ "storage.cache_s": -1 });
  });

  test("its settings are listed, validated and read", () => {
    expect(settableKeys()).toContain("storage.remote.<name>.target");
    expect(settableKeys()).toContain("storage.cache_s");
    expect(cfg()).toMatchObject({ storage_timeout_s: 5, storage_cache_s: 3600, stores: [] });
    const hand = join(temp, "hand.toml");
    writeFileSync(
      hand,
      '[storage]\ntimeout_s = 9\n[[storage.remote]]\nname = "one"\n[[storage.remote]]\nname = "one"\n[[storage.remote]]\nname = "two"\nwhat = 1\n',
    );
    const loaded = load(hand);
    expect(loaded.storage_timeout_s).toBe(9);
    expect(loaded.stores.map((store) => store.name)).toEqual(["one"]);
    expect(loaded.problems).toEqual([
      "storage.remote.one: duplicate name",
      "storage.remote[2].what: unknown key",
    ]);
  });
});

describe("asking rclone how full a target is", () => {
  test("the target goes after --, and one that is not a remote is refused", () => {
    const argv = aboutCommand("gdrive:", 4.2);
    expect(argv.slice(0, 3)).toEqual(["rclone", "about", "--json"]);
    expect(argv.slice(-2)).toEqual(["--", "gdrive:"]);
    expect(argv[argv.indexOf("--timeout") + 1]).toBe("5s");
    expect(() => aboutCommand("--config=x", 5)).toThrow(/not a valid rclone remote/);
    expect(() => aboutCommand("C:\\Users", 5)).toThrow();
  });

  test("space gone is the total minus what is free, which counts what other services hold", () => {
    const sizes = parseAbout(DRIVE_ABOUT);
    expect(Math.round(sizes.total_gb!)).toBe(5120);
    expect(Math.round(sizes.used_gb!)).toBe(240); // 195 GB of files plus 45 GB elsewhere
    expect(sizes.used_pct).toBe(5);
    expect(parseAbout('{"used":1073741824}')).toEqual({ used_gb: 1 });
    expect(parseAbout('{"total":100,"used":25}')).toMatchObject({ used_pct: 25 });
    expect(parseAbout("{}")).toEqual({});
    expect(parseAbout("not json")).toEqual({});
  });

  test("failures are given as a reason an agent can act on", () => {
    const failed = (fields: Partial<RunResult>) =>
      classifyFailure(result({ code: 1, ...fields }), 5);
    expect(failed({ missing: true })).toBe("rclone not installed");
    expect(failed({ timedOut: true })).toBe("timeout 5s");
    expect(
      failed({
        err: '2026/11/28 15:45:35 CRITICAL: Failed to create file system for "x:": didn\'t find section in config file ("x")',
      }),
    ).toBe("no such rclone remote");
    expect(failed({ err: "  }\n]\n, rateLimitExceeded" })).toBe("rate limited by the provider");
    expect(failed({ err: "CRITICAL: s3 doesn't support about" })).toBe("reports no quota");
    expect(failed({ err: "couldn't fetch token: invalid_grant" })).toBe("sign-in expired");
    expect(failed({ err: "2026/11/28 10:00:00 ERROR : something odd happened" })).toBe(
      "rclone exit 1: something odd happened",
    );
    expect(failed({})).toBe("rclone exit 1");
  });

  test("a config name is suggested from the remote", () => {
    expect(suggestStoreName("gdrive:")).toBe("gdrive");
    expect(suggestStoreName("My Drive:backups/2026")).toBe("My-Drive");
    expect(suggestStoreName(":")).toBe("storage");
  });
});

describe("keeping storage answers", () => {
  const entry = { name: "gdrive", target: "gdrive:", via: "rclone", notes: "Archive." };
  const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
  function counted(reply: () => RunResult = () => result({ out: DRIVE_ABOUT, elapsedS: 0.5 })) {
    const calls: string[][] = [];
    const runner: Runner = async (argv) => {
      calls.push([...argv]);
      return reply();
    };
    return { calls, runner };
  }

  test("a fresh answer is reused, with its age, and the notes come from the config", async () => {
    const { calls, runner } = counted();
    const prober = new StorageProber(runner);
    const config = cfg({ stores: [entry] });
    const first = await prober.probe(entry, config, NOW);
    expect(first).toMatchObject({
      name: "gdrive",
      up: true,
      used_pct: 5,
      latency_ms: 500,
      notes: "Archive.",
    });
    expect(first.age_s).toBeUndefined();
    const second = await prober.probe({ ...entry, notes: "Changed." }, config, later(600));
    expect(second).toMatchObject({ up: true, age_s: 600, notes: "Changed." });
    expect(calls).toHaveLength(1);
  });

  test("a request the provider refuses as rate-limited is started again, three times at most", async () => {
    const refused = result({ code: 1, err: "  }\n]\n, rateLimitExceeded", elapsedS: 0.3 });
    const replies = [refused, refused, result({ out: DRIVE_ABOUT, elapsedS: 0.5 })];
    const lucky = counted(() => replies.shift()!);
    const prober = new StorageProber(lucky.runner, undefined, { pauseMs: 0 });
    expect(await prober.detect("gdrive:")).toMatchObject({
      up: true,
      used_pct: 5,
      latency_ms: 500,
    });
    expect(lucky.calls).toHaveLength(3);
    // rclone is told to ask once: its own retries were measured still failing 30 s later.
    expect(lucky.calls[0]![lucky.calls[0]!.indexOf("--low-level-retries") + 1]).toBe("1");

    const unlucky = counted(() => refused);
    const gaveUp = await new StorageProber(unlucky.runner, undefined, { pauseMs: 0 }).detect(
      "gdrive:",
    );
    expect(gaveUp).toMatchObject({ up: false, error: "rate limited by the provider" });
    expect(unlucky.calls).toHaveLength(3);
    // Any other failure is final at once.
    const expired = counted(() => result({ code: 1, err: "invalid_grant" }));
    await new StorageProber(expired.runner, undefined, { pauseMs: 0 }).detect("gdrive:");
    expect(expired.calls).toHaveLength(1);
  });

  test("a one-shot command asks again once the answer is stale", async () => {
    const { calls, runner } = counted();
    const prober = new StorageProber(runner);
    const config = cfg({ stores: [entry] });
    await prober.probe(entry, config, NOW);
    expect((await prober.probe(entry, config, later(3601))).age_s).toBeUndefined();
    expect(calls).toHaveLength(2);
    // And with the cache turned off, every call asks.
    await prober.probe(entry, cfg({ stores: [entry], storage_cache_s: 0 }), later(3602));
    expect(calls).toHaveLength(3);
  });

  test("a server hands back the stale answer at once and renews it behind the call", async () => {
    const { calls, runner } = counted();
    const prober = new StorageProber(runner, undefined, { background: true });
    const config = cfg({ stores: [entry] });
    await prober.probe(entry, config, NOW);
    const stale = await prober.probe(entry, config, later(7200));
    expect(stale).toMatchObject({ up: true, age_s: 7200 });
    await prober.settled();
    expect(calls).toHaveLength(2);
    // The renewed answer is dated when it was actually measured: now, not the fake clock.
    const renewed = await prober.probe(entry, config, new Date());
    expect(renewed.age_s).toBeLessThan(60);
    expect(calls).toHaveLength(2);
  });

  test("fresh waits for a new answer, even in a server that would hand back the kept one", async () => {
    const { calls, runner } = counted();
    const prober = new StorageProber(runner, undefined, { background: true });
    const config = cfg({ stores: [entry] });
    await prober.probe(entry, config, NOW);
    expect((await prober.probe(entry, config, later(60))).age_s).toBe(60);
    const now = await prober.probe(entry, config, later(61), { fresh: true });
    expect(now.age_s).toBeUndefined();
    expect(now.checked).toBe("2026-11-28T16:43:08+00:00");
    expect(calls).toHaveLength(2);
  });

  test("detail shows the round trip and every size the provider gave", () => {
    const base: Storage = {
      name: "gdrive",
      target: "gdrive:",
      via: "rclone",
      up: true,
      latency_ms: 550,
      total_gb: 5120,
      used_gb: 240,
      used_pct: 5,
      age_s: 2400,
      notes: "Archive.",
    };
    const bucket: Storage = {
      ...base,
      name: "b2",
      target: "b2:",
      total_gb: undefined,
      used_pct: undefined,
      used_gb: 1228.8,
      age_s: undefined,
      latency_ms: undefined,
      notes: "",
    };
    expect(renderText(snap({ storage: [base, bucket] }), { detail: true })).toBe(
      [
        "storage:",
        "  gdrive - up (rclone gdrive:, 550 ms) - checked 40m ago",
        "    size: 5 TB, 240 GB used (5%), 4.8 TB free",
        "    notes: Archive.",
        "  b2 - up (rclone b2:)",
        "    size: 1.2 TB used, no quota reported",
      ].join("\n"),
    );
  });

  test("answers are shared between processes, and a target that stops answering keeps its last seen time", async () => {
    const store = new Store(join(temp, "storage-shared.db"));
    const config = cfg({ stores: [entry] });
    await new StorageProber(counted().runner, store).probe(entry, config, NOW);
    const other = counted();
    const reused = await new StorageProber(other.runner, store).probe(entry, config, later(60));
    expect(reused).toMatchObject({ up: true, age_s: 60 });
    expect(other.calls).toHaveLength(0);

    const down = counted(() => result({ code: 1, err: "couldn't fetch token: invalid_grant" }));
    const gone = await new StorageProber(down.runner, store).probe(entry, config, later(4000));
    expect(gone).toMatchObject({
      up: false,
      error: "sign-in expired",
      last_seen: "2026-11-28T16:42:07+00:00",
    });
    // A host and a storage target may share a name without sharing a row.
    expect(store.remoteGet("gdrive")).toBeUndefined();
    // Pointing the name at another target does not reuse the old answer.
    const moved = counted();
    await new StorageProber(moved.runner, store).probe(
      { ...entry, target: "other:" },
      config,
      later(4001),
    );
    expect(moved.calls).toHaveLength(1);
  });

  test("cross-process --fresh beats stale in-memory cache, and failures expire in 60 s instead of 1 h", async () => {
    const store = new Store(join(temp, "storage-fresh.db"));
    const config = cfg({ stores: [entry] });
    const failing = counted(() => result({ code: 1, err: "invalid_grant" }));
    const serverProber = new StorageProber(failing.runner, store, {
      background: true,
      pauseMs: 0,
    });
    expect((await serverProber.probe(entry, config, NOW)).up).toBe(false);

    // Another process fixes auth and runs --fresh 10 s later.
    const cliProber = new StorageProber(counted().runner, store, { pauseMs: 0 });
    expect((await cliProber.probe(entry, config, later(10), { fresh: true })).up).toBe(true);

    // Running server sees the fresh SQLite result immediately instead of its stale failure.
    const seen = await serverProber.probe(entry, config, later(20));
    expect(seen).toMatchObject({ up: true, age_s: 10 });

    // A failure expires after 60 s, not an hour. The server shows it with its age
    // while asking again behind the call, so a target that keeps failing never
    // stalls a call; the call after that has the new answer.
    let attempt = 0;
    const recovering = new StorageProber(
      async () =>
        attempt++ === 0
          ? result({ code: 1, err: "invalid_grant" })
          : result({ out: DRIVE_ABOUT, elapsedS: 0.4 }),
      undefined,
      { background: true, pauseMs: 0 },
    );
    expect((await recovering.probe(entry, config, NOW)).up).toBe(false);
    expect((await recovering.probe(entry, config, later(30))).up).toBe(false);
    expect(attempt).toBe(1);
    expect(await recovering.probe(entry, config, later(61))).toMatchObject({
      up: false,
      age_s: 61,
    });
    await recovering.settled();
    expect(attempt).toBe(2);
    expect((await recovering.probe(entry, config, later(62))).up).toBe(true);

    // A one-shot call has no background, so it asks again in line once the minute is up.
    let cliAttempt = 0;
    const cli = new StorageProber(
      async () =>
        cliAttempt++ === 0
          ? result({ code: 1, err: "invalid_grant" })
          : result({ out: DRIVE_ABOUT, elapsedS: 0.4 }),
      undefined,
      { pauseMs: 0 },
    );
    expect((await cli.probe(entry, config, NOW)).up).toBe(false);
    expect((await cli.probe(entry, config, later(61))).up).toBe(true);
    expect(cliAttempt).toBe(2);
  });

  test("the snapshot has a storage section, and a failed check is a note, not an error", async () => {
    const config = cfg({ stores: [entry], exists: true });
    const up: Storage = {
      name: "gdrive",
      target: "gdrive:",
      via: "rclone",
      up: true,
      total_gb: 5120,
      used_pct: 5,
      age_s: 2400,
      notes: "Archive.",
    };
    const down: Storage = {
      name: "b2",
      target: "b2:",
      via: "rclone",
      up: false,
      error: "timeout 5s",
      last_seen: "2026-11-28T03:10:00+00:00",
      notes: "",
    };
    const made = await snapshot(config, ["storage"], {
      system: fakeSystem,
      now: NOW,
      storage: { probeAll: async () => [up, down] },
    });
    made.tz = "America/New_York";
    expect(renderText(made)).toBe(
      "storage:\n  gdrive - up (rclone gdrive:) - 5 TB, 5% used - checked 40m ago\n    notes: Archive.\n" +
        "  b2 - unreachable (rclone b2:, timeout 5s) - last seen 2026-11-27 22:10 EST",
    );
    const noQuota = {
      ...up,
      total_gb: undefined,
      used_pct: undefined,
      used_gb: 1228.8,
      age_s: undefined,
      notes: "",
    };
    expect(renderText(snap({ storage: [noQuota, { ...noQuota, used_gb: undefined }] }))).toBe(
      "storage:\n  gdrive - up (rclone gdrive:) - 1.2 TB used, no quota reported\n  gdrive - up (rclone gdrive:) - size not reported",
    );

    const broken = await snapshot(config, ["storage"], {
      now: NOW,
      storage: { probeAll: () => Promise.reject(new Error("boom")) },
    });
    expect(broken.storage).toBeUndefined();
    expect(broken.notes).toEqual(["storage: check failed (boom)"]);

    let asked = false;
    const quiet = {
      probeAll: async () => {
        asked = true;
        return [];
      },
    };
    await snapshot(config, ["time"], { now: NOW, storage: quiet });
    await snapshot(cfg(), ["storage"], { now: NOW, storage: quiet });
    expect(asked).toBe(false);
  });
});

// ---------------------------------------------------------------- discovery

const SSH_CONFIG = `
# my machines
Host hub laptop l
    HostName 100.99.1.2
    User matt
Host direct
  HostName=10.0.0.2
Host *.internal !bastion
  User deploy
Host *
  ServerAliveInterval 30
Host github.com
  User git
Host work
  HostName git.sr.ht
Match host special
  HostName 1.2.3.4
Include conf.d/extra
host phone
`;

describe("finding what could go in the config", () => {
  test("the ssh config gives one candidate per entry, with its other names", () => {
    const { hosts, includes } = parseSshConfig(SSH_CONFIG);
    expect(
      hosts.map((host) => [host.host, host.aliases, host.address, host.skip?.slice(0, 10)]),
    ).toEqual([
      ["hub", ["laptop", "l"], "100.99.1.2", undefined],
      ["direct", [], "10.0.0.2", undefined],
      ["github.com", [], undefined, "a git host"],
      ["work", [], "git.sr.ht", "a git host"],
      ["phone", [], undefined, undefined],
    ]);
    expect(hosts[0]!.user).toBe("matt");
    expect(includes).toEqual(["conf.d/extra"]);
    expect(parseSshConfig("").hosts).toEqual([]);
  });

  test("included files are followed, and a host is listed once", () => {
    const files: Record<string, string> = {
      "/home/u/.ssh/config": "Include conf.d/extra\nHost hub\n",
      "/home/u/.ssh/conf.d/extra": "Host rack1\n  HostName 10.1.1.1\nHost hub\n",
    };
    const read = (path: string) => files[path.replace(/\\/g, "/").replace(/^[A-Za-z]:/, "")];
    expect(sshCandidates("/home/u", read).map((host) => host.host)).toEqual(["hub", "rack1"]);
    expect(sshCandidates("/home/nobody", read)).toEqual([]);
  });

  test("Tailscale offers peers that are online, and says when it is signed out", () => {
    const status = JSON.stringify({
      BackendState: "Running",
      Peer: {
        a: { HostName: "Mini", DNSName: "mini.tail1234.ts.net.", OS: "macOS", Online: true },
        b: { HostName: "old", DNSName: "old.tail1234.ts.net.", OS: "linux", Online: false },
        c: { HostName: "iPhone", DNSName: "iphone.tail1234.ts.net.", OS: "iOS", Online: true },
      },
    });
    const { hosts, note } = parseTailscale(status);
    expect(note).toBeUndefined();
    expect(hosts.map((host) => [host.host, host.address, host.skip])).toEqual([
      ["mini", "mini.tail1234.ts.net", undefined],
      ["iphone", "iphone.tail1234.ts.net", "iOS does not offer ssh"],
    ]);
    expect(parseTailscale('{"BackendState":"NeedsLogin"}')).toEqual({
      hosts: [],
      note: "not signed in",
    });
    expect(parseTailscale("nope").note).toBe("status could not be read");
  });

  test("discovery distinguishes rclone timeout and a bounded final error line", async () => {
    const failed = await candidates(sources({ rclone: result({ code: 3, err: "first\nlast" }) }));
    expect(failed.notes).toContain("rclone: could not list its remotes (exit 3: last)");
    const slow = await candidates(sources({ rclone: result({ timedOut: true }) }));
    expect(slow.notes).toContain("rclone: timed out listing remotes (10s)");
  });

  test("rclone remotes are listed with their type", () => {
    expect(parseRcloneRemotes("gdrive:   drive\nMy Box: box\nplain:\n\n")).toEqual([
      { target: "gdrive:", type: "drive" },
      { target: "My Box:", type: "box" },
      { target: "plain:", type: undefined },
    ]);
  });

  const sources = (programs: Record<string, RunResult>) => ({
    home: "/home/u",
    read: (path: string) =>
      path.replace(/\\/g, "/").endsWith(".ssh/config")
        ? "Host mini\n  HostName mini.tail1234.ts.net\nHost direct\n"
        : undefined,
    runner: (async (argv) => programs[argv[0]!] ?? result({ missing: true })) as Runner,
  });

  test("sources are merged: a Tailscale peer the ssh config already names is one machine", async () => {
    const tailscale = result({
      out: JSON.stringify({
        BackendState: "Running",
        Peer: {
          a: { DNSName: "mini.tail1234.ts.net.", OS: "macOS", Online: true },
          b: { DNSName: "nas.tail1234.ts.net.", OS: "linux", Online: true },
        },
      }),
    });
    const found = await candidates(
      sources({ tailscale, rclone: result({ out: "gdrive: drive\n" }) }),
    );
    expect(found.hosts.map((host) => `${host.host}/${host.source}`)).toEqual([
      "mini/ssh config",
      "direct/ssh config",
      "nas/tailscale",
    ]);
    expect(found.stores).toEqual([{ target: "gdrive:", type: "drive" }]);
    expect(found.notes).toEqual([]);

    const bare = await candidates(
      sources({ tailscale: result({ out: '{"BackendState":"NeedsLogin"}' }) }),
    );
    expect(bare.notes).toEqual([
      "tailscale: not signed in",
      "rclone: not installed, so no cloud storage can be listed",
    ]);
    expect(bare.stores).toEqual([]);
  });

  test("the listing says what is new, what is already configured, and that nothing was contacted", async () => {
    const found = await candidates(
      sources({ rclone: result({ out: "gdrive: drive\nbox: box\n" }) }),
    );
    const config = cfg({
      hosts: [{ name: "hub", host: "direct", via: "ssh", os: "posix", notes: "" }],
      stores: [{ name: "archive", target: "gdrive:", via: "rclone", notes: "" }],
    });
    const text = describeCandidates(found, config, "matt");
    expect(text).toStartWith("account on this machine: matt\n");
    expect(text).toContain(
      "ssh hosts found (nothing was contacted):\n  mini -> mini.tail1234.ts.net\n",
    );
    expect(text).toContain('  direct - already in the config as "hub"');
    expect(text).toContain('  gdrive: (drive) - already in the config as "archive"');
    expect(text).toContain("  box: (box)\n");
    expect(text).toContain("leave out any machine that is not the user's own");
    const empty = describeCandidates({ hosts: [], stores: [], notes: [] }, cfg(), "");
    expect(empty).toContain("  none in ~/.ssh/config or Tailscale");
    expect(empty).toContain("cloud storage found (nothing was contacted):\n  none");
  });

  const probe = (hostname: string) =>
    `construkt_probe=1\nhostname=${hostname}\nos=CachyOS Linux\nthreads=8\nconstrukt_probe_end=1\n`;
  const ssh: Runner = async (argv) => {
    const host = argv[argv.indexOf("--") + 1]!;
    if (host === "hub" || host === "direct")
      return result({ out: probe("cachy"), elapsedS: host === "hub" ? 0.04 : 0.25 });
    if (host === "nas") return result({ out: probe("nas") });
    return result({ code: 255, err: "ssh: connect to host phone port 22: Connection timed out" });
  };
  const stores = {
    detect: async (target: string): Promise<Storage> =>
      target === "gdrive:"
        ? {
            name: "gdrive",
            target,
            via: "rclone",
            up: true,
            total_gb: 5120,
            used_pct: 5,
            notes: "",
          }
        : { name: "old", target, via: "rclone", up: false, error: "sign-in expired", notes: "" },
  };

  test("testing reports each one and proposes a single change, adding one machine once", async () => {
    const text = await testCandidates({
      hosts: ["hub", "direct", "nas", "phone", "hub", "-oProxyCommand=x"],
      storage: ["gdrive:", "old:", "bad"],
      prober: new SshProber(ssh),
      stores,
    });
    const lines = text.split("\n");
    expect(lines[0]).toBe("hosts:");
    expect(lines[1]).toStartWith("  hub - up (ssh hub, 40 ms) - CachyOS Linux");
    expect(lines[2]).toEndWith(" - the same machine as hub; not added twice");
    expect(lines[4]).toStartWith("  phone - unreachable (ssh phone, timeout 5s)");
    expect(lines[5]).toBe(
      "  -oProxyCommand=x - cannot test: must be an ssh alias, hostname or user@host",
    );
    expect(text).toContain("  gdrive - up (rclone gdrive:) - 5 TB, 5% used");
    expect(text).toContain("  old - unreachable (rclone old:, sign-in expired)");
    expect(text).toContain('  bad - cannot test: must be an rclone remote such as "gdrive:"');
    const proposal = /once the user has agreed: config_set with changes (\{.*\})$/m.exec(text)![1]!;
    expect(JSON.parse(proposal)).toEqual({
      "remotes.host.hub": { host: "hub", os: "posix" },
      "remotes.host.nas": { host: "nas", os: "posix" },
      "storage.remote.gdrive": { target: "gdrive:" },
    });
    expect(text).toEndWith("not added: phone (timeout 5s), old: (sign-in expired)");
  });

  test("the proposal is one config_set away from a working config, and nothing is written before it", async () => {
    const path = join(temp, "proposed.toml");
    const text = await testCandidates({
      hosts: ["nas"],
      storage: ["gdrive:"],
      prober: new SshProber(ssh),
      stores,
    });
    expect(load(path).exists).toBe(false);
    applyChanges(JSON.parse(/changes (\{.*\})$/m.exec(text)![1]!), path);
    const written = load(path);
    expect(written.problems).toEqual([]);
    expect(written.hosts[0]).toMatchObject({ name: "nas", host: "nas", os: "posix" });
    expect(written.stores[0]).toMatchObject({ name: "gdrive", target: "gdrive:", via: "rclone" });
  });

  test("it will not test a crowd, and says so when given nothing", async () => {
    const many = Array.from({ length: 17 }, (_unused, index) => `h${index}`);
    expect(await testCandidates({ hosts: many, prober: new SshProber(ssh), stores })).toStartWith(
      "cannot test: at most 16 hosts",
    );
    expect(await testCandidates({ prober: new SshProber(ssh), stores })).toBe(
      "nothing to test: pass hosts, storage or both",
    );
    // With nothing named, discover lists; with something named, it tests.
    const listed = await discover(cfg(), {
      sources: sources({}),
      account: "matt",
      prober: new SshProber(ssh),
      stores,
    });
    expect(listed).toContain("nothing was contacted");
    expect(
      await discover(cfg(), { hosts: ["nas"], prober: new SshProber(ssh), stores }),
    ).toStartWith("hosts:\n  nas - up");
  });

  test("colliding suggested names are disambiguated instead of silently overwriting each other", async () => {
    const dupSsh: Runner = async (argv) => {
      const host = argv[argv.indexOf("--") + 1]!;
      return result({ out: probe(host.includes("one") ? "box-one" : "box-two") });
    };
    const dupStores = {
      detect: async (target: string): Promise<Storage> => ({
        name: "gdrive",
        target,
        via: "rclone",
        up: true,
        total_gb: 100,
        used_pct: 10,
        notes: "",
      }),
    };
    const text = await testCandidates({
      hosts: ["u@box.one", "u@box.two"],
      storage: ["gdrive:work", "gdrive:archive"],
      prober: new SshProber(dupSsh),
      stores: dupStores,
    });
    const changes = JSON.parse(/config_set with changes (\{.*\})$/m.exec(text)![1]!);
    expect(Object.keys(changes)).toEqual([
      "remotes.host.box",
      "remotes.host.box-two",
      "storage.remote.gdrive",
      "storage.remote.gdrive-archive",
    ]);
  });
});
