/**
 * What this machine is: a cloud agent's sandbox, a CI job, a container, WSL, a
 * virtual machine, or none of those.
 *
 * Two kinds of evidence, and nothing guessed:
 * - who runs it, from variables the provider documents (only some do: Codex cloud
 *   tasks, for one, set none, so they are not named);
 * - what it is, from the system itself: container marker files, WSL's kernel
 *   name, the CPU's hypervisor flag and the firmware's vendor name.
 *
 * It matters to an agent because a cloud machine is made for one session: a
 * config written there is lost, its clock is rarely in the user's zone, and the
 * user's own machines are usually out of reach behind an HTTP-only proxy.
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { ok, type Runner, run } from "./proc.ts";

export interface Place {
  /** Who runs this machine, from a documented marker: "Claude Code cloud session". */
  host?: string;
  /** Made for this session and thrown away after it. */
  ephemeral?: boolean;
  /** "container", "WSL" or "virtual machine". */
  kind?: string;
  /** For a virtual machine, what its firmware calls the platform: "Amazon EC2", "QEMU". */
  platform?: string;
}

type Environ = Record<string, string | undefined>;

/**
 * Who runs this machine, from variables alone. Only presence is tested: a value
 * such as a token is never read.
 */
export function hostOf(environ: Environ = process.env): Pick<Place, "host" | "ephemeral"> {
  const set = (name: string) => (environ[name] ?? "") !== "";
  // Each from the provider's own documentation, checked 2026-11-28.
  if (environ.CLAUDE_CODE_REMOTE === "true") {
    return { host: "Claude Code cloud session", ephemeral: true };
  }
  // A run on 2026-11-28 had the session id and the token, and no COPILOT_AGENT_PROMPT.
  if (
    set("COPILOT_AGENT_SESSION_ID") ||
    set("COPILOT_AGENT_PROMPT") ||
    set("GITHUB_COPILOT_API_TOKEN")
  ) {
    return { host: "GitHub Copilot cloud agent", ephemeral: true };
  }
  if (set("CURSOR_AGENT_SOCKET")) return { host: "Cursor cloud agent", ephemeral: true };
  if (environ.CODESPACES === "true") return { host: "GitHub Codespace" };
  if (environ.GITHUB_ACTIONS === "true") {
    // A self-hosted runner is somebody's own machine and keeps its files.
    const hosted = environ.RUNNER_ENVIRONMENT === "github-hosted";
    return hosted ? { host: "GitHub Actions runner", ephemeral: true } : { host: "GitHub Actions" };
  }
  if (environ.CI === "true") return { host: "a CI job" };
  return {};
}

type ReadText = (path: string) => Promise<string | undefined>;
const readText: ReadText = (path) => readFile(path, "utf8").catch(() => undefined);

/** Known hypervisor/cloud DMI vendor & product pairs, used even without an x86 hypervisor flag (ARM64). */
function knownVmPlatform(
  vendor: string | undefined,
  product: string | undefined,
): string | undefined {
  const v = (vendor ?? "").trim();
  const p = (product ?? "").trim();
  if (/^Microsoft/i.test(v) && /Virtual Machine/i.test(p)) return "Hyper-V";
  if (/^Google/i.test(v)) return "Google Compute Engine";
  if (/^innotek/i.test(v)) return "VirtualBox";
  if (/^VMware/i.test(v)) return "VMware";
  if (/^Amazon EC2$/i.test(v)) return "Amazon EC2";
  if (/^(QEMU|Xen|DigitalOcean|Hetzner|OpenStack|Parallels)/i.test(v)) return v;
  if (/^Apple/i.test(v) && /Virtualization/i.test(p)) return "Apple Virtualization";
  return undefined;
}

/** Firmware vendor and product, as DMI gives them, to a short platform name. */
export function vmPlatform(
  vendor: string | undefined,
  product: string | undefined,
): string | undefined {
  const known = knownVmPlatform(vendor, product);
  if (known) return known;
  const v = (vendor ?? "").trim();
  if (/^Apple/i.test(v)) return v;
  return v && !/^(System manufacturer|To be filled by O\.E\.M\.|Default string)$/i.test(v)
    ? v
    : undefined;
}

/** What kind of machine this is, from the system itself. */
export async function kindOf(
  options: {
    platform?: string;
    read?: ReadText;
    exists?: (path: string) => boolean;
    runner?: Runner;
    environ?: Environ;
  } = {},
): Promise<Pick<Place, "kind" | "platform">> {
  const { platform = process.platform, read = readText, exists = existsSync } = options;
  const environ = options.environ ?? process.env;
  try {
    if (platform === "linux") {
      if (
        exists("/.dockerenv") ||
        exists("/run/.containerenv") ||
        (environ.KUBERNETES_SERVICE_HOST ?? "") !== ""
      ) {
        return { kind: "container" };
      }
      const release = (await read("/proc/sys/kernel/osrelease")) ?? "";
      if (/microsoft/i.test(release) || (environ.WSL_DISTRO_NAME ?? "") !== "") {
        return { kind: "WSL" };
      }
      const cpuinfo = (await read("/proc/cpuinfo")) ?? "";
      const [vendor, product] = await Promise.all([
        read("/sys/class/dmi/id/sys_vendor"),
        read("/sys/class/dmi/id/product_name"),
      ]);
      if (/^flags\s*:.*\bhypervisor\b/m.test(cpuinfo)) {
        const name = vmPlatform(vendor, product);
        return name ? { kind: "virtual machine", platform: name } : { kind: "virtual machine" };
      }
      // ARM64 Linux has no x86 hypervisor flag in /proc/cpuinfo; check known cloud/VM firmware.
      const dmiVm = knownVmPlatform(vendor, product);
      if (dmiVm) return { kind: "virtual machine", platform: dmiVm };
      return {};
    }
    if (platform === "darwin") {
      // 1 inside a macOS virtual machine (including hosted CI runners), 0 on a Mac.
      const runner = options.runner ?? run;
      const result = await runner(["sysctl", "-n", "kern.hv_vmm_present"], { timeoutS: 2 });
      return ok(result) && result.out.trim() === "1" ? { kind: "virtual machine" } : {};
    }
  } catch {
    // what kind of machine it is adds to the picture; nothing depends on it
  }
  return {};
}

/** Both together, or undefined for an ordinary machine. */
export async function place(
  options: Parameters<typeof kindOf>[0] = {},
): Promise<Place | undefined> {
  const found = { ...hostOf(options.environ), ...(await kindOf(options)) };
  return Object.keys(found).length > 0 ? found : undefined;
}

/** "Claude Code cloud session, virtual machine (QEMU) - made for this session only". */
export function placeText(where: Place): string {
  const what = where.kind
    ? `${where.kind}${where.platform ? ` (${where.platform})` : ""}`
    : undefined;
  let text = [where.host, what].filter(Boolean).join(", ");
  if (where.ephemeral)
    text += " - made for this session only; files outside the repository do not last";
  return text;
}
