/**
 * What kind of thing each mounted disk is: an internal SSD, a USB hard drive, a
 * network share. A job that needs fast scratch space should not land on a USB
 * disk, and the usage figures alone do not tell them apart.
 *
 * A kind is reported only where the platform says it outright. Anything else is
 * left without one.
 */

import { readFile, realpath } from "node:fs/promises";
import type { Disk } from "./model.ts";
import { ok, type Runner, run } from "./proc.ts";

/** Mount label, as it appears in `Disk.mount`, to its kind. */
export type Kinds = Record<string, string>;

/** Filesystems that live on another machine. */
// biome-ignore format: a compact list reads better
export const NETWORK_FS = new Set([
  "9p", "afpfs", "ceph", "cifs", "davfs", "fuse.rclone", "fuse.sshfs", "glusterfs", "nfs", "nfs4",
  "smb3", "smbfs", "sshfs", "webdav",
]);

// ------------------------------------------------------------------- Windows

// Sent encoded, so nothing in it has to survive command-line quoting.
const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$physical = @{}
Get-PhysicalDisk | ForEach-Object { $physical[[string]$_.DeviceId] = $_ }
Get-Partition | Where-Object DriveLetter | ForEach-Object {
  $disk = $physical[[string]$_.DiskNumber]
  "drive=$($_.DriveLetter):|$($disk.BusType)|$($disk.MediaType)"
}
Get-CimInstance Win32_LogicalDisk | Where-Object { $_.DriveType -eq 4 -or $_.DriveType -eq 2 } |
  ForEach-Object { "logical=$($_.DeviceID)|$($_.DriveType)" }
`;

export function windowsCommand(): string[] {
  const encoded = Buffer.from(WINDOWS_SCRIPT, "utf16le").toString("base64");
  return ["powershell", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded];
}

/** `drive=D:|USB|HDD` and `logical=Z:|4` lines to kinds. */
export function parseWindowsDrives(text: string): Kinds {
  const kinds: Kinds = {};
  const logical: Kinds = {};
  for (const raw of text.split(/\r?\n/)) {
    const [key, value] = raw.trim().split("=", 2);
    const cells = (value ?? "").split("|").map((cell) => cell.trim());
    const letter = cells[0]?.toUpperCase();
    if (!letter || !/^[A-Z]:$/.test(letter)) continue;
    if (key === "drive") {
      const bus = cells[1] && cells[1] !== "Unknown" ? cells[1] : "";
      const media = cells[2] === "SSD" || cells[2] === "HDD" ? cells[2] : "";
      const kind = [bus, media].filter(Boolean).join(" ");
      if (kind) kinds[letter] = kind;
    } else if (key === "logical") {
      logical[letter] = cells[1] === "4" ? "network" : "removable";
    }
  }
  // A mapped share has no partition; a card reader has one only while a card is in.
  for (const [letter, kind] of Object.entries(logical)) kinds[letter] ??= kind;
  return kinds;
}

// --------------------------------------------------------------------- Linux

export interface MountEntry {
  mount: string;
  device: string;
  fstype: string;
}

/** '/dev/nvme0n1p2' -> 'nvme0n1', '/dev/sda1' -> 'sda'. Undefined for LVM, RAID and the like. */
export function blockDevice(device: string): string | undefined {
  const name = /^\/dev\/([A-Za-z0-9]+)$/.exec(device)?.[1];
  if (!name) return undefined;
  const numbered = /^((?:nvme\d+n\d+)|(?:mmcblk\d+))(?:p\d+)?$/.exec(name);
  if (numbered) return numbered[1];
  return /^((?:sd|vd|hd|xvd)[a-z]+)\d*$/.exec(name)?.[1];
}

/** /proc/mounts writes a space in a mount point as \040, and so on. */
export function unescapeMount(path: string): string {
  return path.replace(/\\(\d{3})/g, (_all, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

/**
 * Mount point to its device number ("259:1"), from /proc/self/mountinfo. Where
 * two mounts share a point the later one is the one in use, so it wins.
 */
export function deviceNumbers(mountinfo: string): Record<string, string> {
  const numbers: Record<string, string> = {};
  for (const line of mountinfo.split("\n")) {
    const fields = line.split(" ");
    const number = fields[2];
    const mount = fields[4];
    if (number && mount && /^\d+:\d+$/.test(number)) numbers[unescapeMount(mount)] = number;
  }
  return numbers;
}

export interface SysReader {
  read(path: string): Promise<string | undefined>;
  real(path: string): Promise<string | undefined>;
}

/**
 * The whole disk behind a device number: a partition's parent, or the device
 * itself. Needed where the mount table names no disk, as with the /dev/root of
 * GitHub's Ubuntu runners and other cloud VMs. Device mapper, RAID and loop
 * devices stack on other disks, so they get no name, as in blockDevice.
 */
async function diskOfNumber(number: string, sys: SysReader): Promise<string | undefined> {
  const path = await sys.real(`/sys/dev/block/${number}`);
  if (!path) return undefined; // 0:N is a filesystem's own number (btrfs, overlay), not a disk
  const parts = path.split("/").filter(Boolean);
  const partition = (await sys.read(`${path}/partition`)) !== undefined;
  const name = partition ? parts.at(-2) : parts.at(-1);
  return name && /^(nvme\d+n\d+|mmcblk\d+|(sd|vd|hd|xvd)[a-z]+)$/.test(name) ? name : undefined;
}

const sysfs: SysReader = {
  read: (path) =>
    readFile(path, "utf8").then(
      (text) => text.trim(),
      () => undefined,
    ),
  real: (path) => realpath(path).catch(() => undefined),
};

/**
 * Disks a hypervisor or cloud presents, by the model the guest sees. What such a
 * disk reports says nothing of the storage behind it: Hyper-V's disks claim to
 * spin, and AWS's NVMe volumes claim not to even when they are hard drives. The
 * first two were seen on GitHub's runners; the rest are the names these
 * platforms are documented to give.
 */
const VIRTUAL_MODEL =
  /^(virtual disk|msft nvme accelerator|vmware virtual|qemu harddisk|vbox harddisk|amazon elastic block store|persistentdisk|nvme_card-pd)/i;

/** virtio (vd*) and Xen (xvd*) disks are virtual by their driver alone. */
async function isVirtual(base: string, sys: SysReader): Promise<boolean> {
  if (/^x?vd[a-z]/.test(base)) return true;
  return VIRTUAL_MODEL.test((await sys.read(`/sys/block/${base}/device/model`)) ?? "");
}

export async function linuxKinds(entries: MountEntry[], sys: SysReader = sysfs): Promise<Kinds> {
  const kinds: Kinds = {};
  let numbers: Record<string, string> | undefined;
  for (const entry of entries) {
    if (NETWORK_FS.has(entry.fstype.toLowerCase())) {
      kinds[entry.mount] = "network";
      continue;
    }
    let base = blockDevice(entry.device);
    if (!base) {
      numbers ??= deviceNumbers((await sys.read("/proc/self/mountinfo")) ?? "");
      const number = numbers[entry.mount];
      base = number ? await diskOfNumber(number, sys) : undefined;
    }
    if (!base) continue;
    if (await isVirtual(base, sys)) {
      kinds[entry.mount] = "virtual disk";
      continue;
    }
    const rotational = await sys.read(`/sys/block/${base}/queue/rotational`);
    const media = rotational === "0" ? "SSD" : rotational === "1" ? "HDD" : "";
    let bus = "";
    if (base.startsWith("nvme")) bus = "NVMe";
    else if (base.startsWith("mmcblk")) bus = "SD";
    else if ((await sys.real(`/sys/block/${base}`))?.includes("/usb")) bus = "USB";
    // A flash card or stick reports itself as non-rotational; "SSD" would oversell it.
    const kind = bus === "SD" ? "SD card" : [bus, media].filter(Boolean).join(" ");
    if (kind) kinds[entry.mount] = kind;
  }
  return kinds;
}

// --------------------------------------------------------------------- macOS

/** A <key> followed by its value in diskutil's plist: true, false or a string. */
function plistValue(text: string, key: string): string | boolean | undefined {
  const match = new RegExp(
    `<key>${key}</key>\\s*(?:<(true|false)\\s*/>|<string>([^<]*)</string>)`,
  ).exec(text);
  if (!match) return undefined;
  return match[1] !== undefined ? match[1] === "true" : match[2];
}

/**
 * The kind from `diskutil info -plist <mount>`: whether the disk is solid state,
 * and the bus it is on. Apple's own SSDs sit on "Apple Fabric" (Apple silicon) or
 * "PCI-Express" (Intel Macs).
 */
export function parseDiskutil(text: string): string | undefined {
  const solid = plistValue(text, "SolidState");
  const bus = plistValue(text, "BusProtocol");
  const internal = plistValue(text, "Internal");
  if (bus === "Disk Image") return "disk image";
  const media = solid === true ? "SSD" : solid === false ? "HDD" : undefined;
  const where =
    bus === "Apple Fabric"
      ? internal === false
        ? undefined
        : "internal"
      : bus === "PCI-Express" || bus === "PCI"
        ? "PCIe"
        : typeof bus === "string" && ["USB", "Thunderbolt", "SATA", "SAS"].includes(bus)
          ? bus
          : undefined;
  if (!media) return where === "internal" ? undefined : where;
  // "HDD" alone means an internal spinning disk, as on Linux and Windows.
  if (media === "HDD" && (where === "SATA" || where === "internal")) return "HDD";
  return where ? `${where} ${media}` : media;
}

/** `//user@nas/media on /Volumes/media (smbfs, nodev, nosuid)` lines to network kinds. */
export function parseMacMounts(text: string): Kinds {
  const kinds: Kinds = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^.+ on (\/.*) \(([a-z0-9_.]+)[,)]/.exec(line.trim());
    if (match && NETWORK_FS.has(match[2]!)) kinds[match[1]!] = "network";
  }
  return kinds;
}

// -------------------------------------------------------------------- public

/**
 * Kinds for the disks given. On Windows this starts PowerShell and takes a
 * second or two, so the caller caches the answer; elsewhere it reads a few files.
 */
export async function driveKinds(
  disks: readonly Disk[],
  options: { runner?: Runner; mounts?: MountEntry[] } = {},
): Promise<Kinds> {
  const runner = options.runner ?? run;
  try {
    if (process.platform === "win32") {
      const result = await runner(windowsCommand(), { timeoutS: 10 });
      return ok(result) ? parseWindowsDrives(result.out) : {};
    }
    if (process.platform === "linux") {
      const wanted = new Set(disks.map((disk) => disk.mount));
      return await linuxKinds((options.mounts ?? []).filter((entry) => wanted.has(entry.mount)));
    }
    if (process.platform === "darwin") {
      const [mounted, ...infos] = await Promise.all([
        runner(["mount"], { timeoutS: 3 }),
        ...disks.map((disk) => runner(["diskutil", "info", "-plist", disk.mount], { timeoutS: 5 })),
      ]);
      const kinds: Kinds = {};
      disks.forEach((disk, index) => {
        const info = infos[index];
        const kind = info && ok(info) ? parseDiskutil(info.out) : undefined;
        if (kind) kinds[disk.mount] = kind;
      });
      // A share mounted from another machine is "network", whatever it sits on there.
      return { ...kinds, ...(ok(mounted!) ? parseMacMounts(mounted!.out) : {}) };
    }
  } catch {
    // a kind is a nicety; the usage figures stand without it
  }
  return {};
}

/** A string that changes when a disk is added, removed or swapped. */
export function driveSetKey(disks: readonly Disk[]): string {
  return disks
    .map((disk) => `${disk.mount}=${Math.round(disk.total_gb)}`)
    .sort()
    .join(",");
}
