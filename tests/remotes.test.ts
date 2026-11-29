import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config, RemoteHost } from "../src/config.ts";
import { Store } from "../src/history.ts";
import { type Runner, type RunResult, run, which } from "../src/proc.ts";
import {
  classifyFailure,
  parseProbe,
  probeReport,
  SshProber,
  script,
  sshCommand,
  suggestName,
} from "../src/remotes.ts";
import { remoteLine } from "../src/render.ts";
import { cfg, NOW, result } from "./helpers.ts";

const LINUX = `construkt_probe=1
kernel=Linux
arch=x86_64
hostname=rack1
os=Ubuntu 24.04
cpu=AMD EPYC 7302P 16-Core Processor
threads=32
mem_total_kb=131072000
mem_avail_kb=100000000
load1=8.00
uptime_s=86400
gpu=NVIDIA RTX A6000, 49140, 1024, 7
construkt_probe_end=1
`;
const MAC = `construkt_probe=1
kernel=Darwin
arch=arm64
os=macOS 15.1
cpu=Apple M4 Pro
threads=14
mem_total_kb=50331648
load1=0.70
construkt_probe_end=1
`;
const ANDROID = `construkt_probe=1
kernel=Linux
arch=aarch64
os=Android 15
cpu=
threads=8
load1=
construkt_probe_end=1
`;

function config(hosts: RemoteHost[] = [], overrides: Partial<Config> = {}): Config {
  return cfg({ hosts, remotes_timeout_s: 2, remotes_cache_s: 60, ...overrides });
}

function remoteHost(name: string, host: string, extra: Partial<RemoteHost> = {}): RemoteHost {
  return { name, host, via: "ssh", os: "posix", notes: "", ...extra };
}

type Answer = RunResult | ((argv: readonly string[]) => RunResult | Promise<RunResult>);

interface Call {
  host: string;
  command: string;
  timeoutS: number | undefined;
}

/** Answers by ssh destination; records every call. */
function fakeSsh(answers: Record<string, Answer>): { runner: Runner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: Runner = async (argv, options = {}) => {
    const host = argv[argv.indexOf("--") + 1]!;
    calls.push({ host, command: argv.at(-1)!.split(" ")[0]!, timeoutS: options.timeoutS });
    const answer = answers[host];
    if (answer === undefined) throw new Error(`no answer set up for ${host}`);
    return typeof answer === "function" ? answer(argv) : answer;
  };
  return { runner, calls };
}

function up(text: string, elapsedS = 0.038): RunResult {
  return result({ out: text, elapsedS });
}

const DOWN = result({
  code: 255,
  err: "ssh: connect to host rack1 port 22: Connection timed out",
});

const after = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

let scratch: string | undefined;

/** A fresh temp directory, removed after the test. */
function tempDir(): string {
  scratch = mkdtempSync(join(tmpdir(), "construkt-"));
  return scratch;
}

afterEach(() => {
  if (!scratch) return;
  rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

// --------------------------------------------------------------------- command

describe("ssh command", () => {
  test("ssh runs in batch mode with the host after a double dash", () => {
    const { argv, input } = sshCommand("user@rack1.lan", 2, "posix");
    expect(argv[0]).toBe("ssh");
    expect(argv).toContain("BatchMode=yes");
    expect(argv).toContain("ConnectTimeout=2");
    expect(argv.slice(-3)).toEqual(["--", "user@rack1.lan", "sh"]);
    expect(input).toBe(script("posix"));
    expect(input).not.toContain("\r");
  });

  test("fractional timeouts round up to whole seconds", () => {
    expect(sshCommand("h", 0.5, "posix").argv).toContain("ConnectTimeout=1");
    expect(sshCommand("h", 2.2, "posix").argv).toContain("ConnectTimeout=3");
  });

  test("windows probe is sent as an encoded command without stdin", () => {
    const { argv, input } = sshCommand("hubw", 2, "windows");
    expect(input).toBeUndefined();
    const command = argv.at(-1)!;
    expect(command).toStartWith("powershell -NoProfile -NonInteractive -EncodedCommand ");
    // must fit a Windows command line
    expect(command.length).toBeLessThan(8000);
  });

  test.each(["-oProxyCommand=evil", "a b", "x;y", ""])(
    "unsafe destination %p never reaches ssh",
    (host) => {
      expect(() => sshCommand(host, 2, "posix")).toThrow(Error);
    },
  );
});

// ----------------------------------------------------------------------- parse

async function hostLine(text: string): Promise<string> {
  const prober = new SshProber(fakeSsh({ h: up(text) }).runner);
  return remoteLine(await prober.probe(remoteHost("h", "h"), config(), NOW));
}

describe("probe output", () => {
  test("probe output without the start marker is not a probe", () => {
    expect(parseProbe("'sh' is not recognized as an internal or external command")).toBeUndefined();
    expect(parseProbe("")).toBeUndefined();
  });

  test("linux host summary", async () => {
    expect(await hostLine(LINUX)).toBe(
      "h - up (ssh h, 38 ms) - Ubuntu 24.04, AMD EPYC 7302P, 125 GB, " +
        "NVIDIA RTX A6000 48 GB (util 7%, vram 1 / 48 GB) - load 25%",
    );
  });

  test("mac host summary matches the spec shape", async () => {
    expect(await hostLine(MAC)).toBe(
      "h - up (ssh h, 38 ms) - macOS 15.1, Apple M4 Pro, 48 GB - load 5%",
    );
  });

  test("fields a host will not reveal are left out", async () => {
    expect(await hostLine(ANDROID)).toBe("h - up (ssh h, 38 ms) - Android 15");
  });

  const failures: [string, Partial<RunResult>, string][] = [
    ["a local timeout", { code: null, timedOut: true }, "timeout 2s"],
    [
      "an ssh connect timeout",
      { code: 255, err: "ssh: connect to host x port 22: Connection timed out" },
      "timeout 2s",
    ],
    ["a refused key", { code: 255, err: "user@x: Permission denied (publickey)." }, "auth failed"],
    [
      "an unknown host key",
      { code: 255, err: "Host key verification failed." },
      "host key not verified",
    ],
    [
      "a name that does not resolve",
      { code: 255, err: "ssh: Could not resolve hostname x: No such host is known." },
      "unknown host",
    ],
    [
      "a closed port",
      { code: 255, err: "ssh: connect to host x port 22: Connection refused" },
      "connection refused",
    ],
    ["a missing ssh client", { code: null, missing: true }, "ssh not installed"],
    [
      "anything else",
      { code: 255, err: "Warning: x\nsomething new\r\n" },
      "ssh exit 255: something new",
    ],
    ["nothing said", { code: 255, err: "" }, "ssh gave no output (exit 255)"],
  ];

  test.each(failures)("failures are classified: %s", (_label, fields, reason) => {
    expect(classifyFailure(result(fields), 2)).toBe(reason);
  });
});

// --------------------------------------------------------------------- probing

describe("probing configured hosts", () => {
  test("hosts are probed concurrently and one down host does not block", async () => {
    const slow = (answer: RunResult) => async () => {
      await sleep(400);
      return answer;
    };
    const ssh = fakeSsh({ a: slow(up(LINUX)), b: slow(up(MAC)), c: slow(DOWN) });
    const hosts = ["a", "b", "c"].map((name) => remoteHost(name, name));

    const started = performance.now();
    const remotes = await new SshProber(ssh.runner).probeAll(config(hosts), NOW);
    expect(performance.now() - started).toBeLessThan(1000);

    expect(remotes.map((remote) => [remote.name, remote.up, remote.error])).toEqual([
      ["a", true, undefined],
      ["b", true, undefined],
      ["c", false, "timeout 2s"],
    ]);
    // connect timeout plus the script budget is the hard cap on every call
    expect(new Set(ssh.calls.map((call) => call.timeoutS))).toEqual(new Set([8]));
  });

  test("results are cached and cached data shows its age", async () => {
    const ssh = fakeSsh({ mini: up(MAC) });
    const prober = new SshProber(ssh.runner);
    const host = remoteHost("mini", "mini", { notes: "Always on." });

    const first = await prober.probe(host, config(), NOW);
    const again = await prober.probe(host, config(), after(42));
    const expired = await prober.probe(host, config(), after(61));

    expect([first.age_s, again.age_s, expired.age_s]).toEqual([undefined, 42, undefined]);
    expect(ssh.calls).toHaveLength(2);
    expect(again.notes).toBe("Always on.");
    expect(remoteLine(again)).toContain("checked 42s ago");
  });

  test("cache can be turned off", async () => {
    const ssh = fakeSsh({ mini: up(MAC) });
    const prober = new SshProber(ssh.runner);
    for (let round = 0; round < 2; round++) {
      await prober.probe(remoteHost("mini", "mini"), config([], { remotes_cache_s: 0 }), NOW);
    }
    expect(ssh.calls).toHaveLength(2);
  });

  test("cache and last seen are shared through the state file", async () => {
    const store = new Store(join(tempDir(), "state.db"));
    const host = remoteHost("rack1", "rack1");
    const answers = { rack1: up(LINUX) };

    await new SshProber(fakeSsh(answers).runner, store).probe(host, config(), NOW);

    // Another process, 30 s later: served from the shared cache, no ssh call.
    const other = fakeSsh(answers);
    const cached = await new SshProber(other.runner, store).probe(host, config(), after(30));
    expect(other.calls).toEqual([]);
    expect(cached.age_s).toBe(30);
    expect(cached.up).toBe(true);

    // A day later the host is down: the line says when it last answered.
    const down = await new SshProber(fakeSsh({ rack1: DOWN }).runner, store).probe(
      host,
      config(),
      after(24 * 3600),
    );
    expect([down.up, down.error, down.last_seen]).toEqual([
      false,
      "timeout 2s",
      "2026-11-28T16:42:07+00:00",
    ]);
    expect(remoteLine(down, "UTC")).toContain("last seen 2026-11-28");
  });

  test("changing a remote's destination invalidates its cache", async () => {
    const store = new Store(join(tempDir(), "state.db"));
    await new SshProber(fakeSsh({ old: up(LINUX) }).runner, store).probe(
      remoteHost("box", "old"),
      config(),
      NOW,
    );

    const ssh = fakeSsh({ new: DOWN });
    const moved = await new SshProber(ssh.runner, store).probe(
      remoteHost("box", "new"),
      config(),
      NOW,
    );
    expect(ssh.calls).toHaveLength(1);
    expect(moved.up).toBe(false);
    // the new destination has never answered
    expect(moved.last_seen).toBeUndefined();
  });

  test("a fresher SQLite update from another process beats stale in-memory cache, and errors expire sooner", async () => {
    const store = new Store(join(tempDir(), "shared.db"));
    const host = remoteHost("mini", "mini");
    const prober1 = new SshProber(fakeSsh({ mini: DOWN }).runner, store);
    expect((await prober1.probe(host, config(), NOW)).up).toBe(false);

    // Another process runs --fresh 10 s later and succeeds.
    const prober2 = new SshProber(fakeSsh({ mini: up(MAC) }).runner, store);
    expect((await prober2.probe(host, config(), after(10), { fresh: true })).up).toBe(true);

    // Process 1 picks up the fresher SQLite row instead of returning its stale in-memory failure.
    const seen = await prober1.probe(host, config(), after(20));
    expect(seen.up).toBe(true);
    expect(seen.age_s).toBe(10);

    // A failure expires after 30 s even when remotes_cache_s is 60 s.
    let calls = 0;
    const recovering = new SshProber(
      fakeSsh({
        mini: () => (calls++ === 0 ? DOWN : up(MAC)),
      }).runner,
    );
    expect((await recovering.probe(host, config(), NOW)).up).toBe(false);
    expect((await recovering.probe(host, config(), after(31))).up).toBe(true);
    expect(calls).toBe(2);
  });
});

// ------------------------------------------------------------------ probe_host

describe("probe_host report", () => {
  test("probe_host reports the host and the change that adds it", async () => {
    const prober = new SshProber(fakeSsh({ "user@mini.lan": up(MAC) }).runner);
    const lines = (await probeReport("user@mini.lan", { prober })).split("\n");

    expect(lines).toHaveLength(3);
    expect(lines.slice(0, 2)).toEqual([
      "mini - up (ssh user@mini.lan, 38 ms) - macOS 15.1, Apple M4 Pro, 48 GB - load 5%",
      "os kind: posix",
    ]);
    // The change is JSON for config_set; its spacing is not part of the contract.
    const lead = "to add it: config_set with changes ";
    expect(lines[2]).toStartWith(lead);
    expect(JSON.parse(lines[2]!.slice(lead.length))).toEqual({
      "remotes.host.mini": { host: "user@mini.lan", os: "posix" },
    });
  });

  test("probe_host falls back to the windows probe when there is no posix shell", async () => {
    const ssh = fakeSsh({
      hubw: (argv) =>
        argv.at(-1) === "sh"
          ? result({ code: 1, err: "'sh' is not recognized as an internal command" })
          : up(LINUX.replace("kernel=Linux", "kernel=Windows")),
    });
    const report = await probeReport("hubw", { prober: new SshProber(ssh.runner) });
    expect(ssh.calls.map((call) => call.command)).toEqual(["sh", "powershell"]);
    expect(report).toContain("os kind: windows");
  });

  test("probe_host falls back to the windows probe when sh is Git Bash / MSYS2", async () => {
    const mingw =
      "construkt_probe=1\nkernel=MINGW64_NT-10.0\nos=MINGW64_NT-10.0 3.6\nconstrukt_probe_end=1\n";
    const win =
      "construkt_probe=1\nkernel=Windows\nos=Windows 11 Pro\ncpu=Ryzen 7\nthreads=16\nconstrukt_probe_end=1\n";
    const ssh = fakeSsh({
      winbox: (argv) => (argv.at(-1) === "sh" ? up(mingw) : up(win)),
    });
    const report = await probeReport("winbox", { prober: new SshProber(ssh.runner) });
    expect(ssh.calls.map((call) => call.command)).toEqual(["sh", "powershell"]);
    expect(report).toContain("Windows 11 Pro");
    expect(report).toContain("os kind: windows");
  });

  test("probe_host does not retry when ssh itself failed", async () => {
    const ssh = fakeSsh({ rack1: result({ code: 255, err: "Permission denied (publickey)." }) });
    const report = await probeReport("rack1", { prober: new SshProber(ssh.runner) });
    expect(ssh.calls).toHaveLength(1);
    expect(report.split("\n")[0]).toBe("rack1 - unreachable (ssh rack1, auth failed)");
    expect(report).toContain("without a prompt");
    expect(report).toContain("not added");
  });

  test("probe_host refuses unsafe input without calling ssh", async () => {
    const ssh = fakeSsh({});
    const prober = new SshProber(ssh.runner);
    expect(await probeReport("-oProxyCommand=x", { prober })).toContain("cannot probe");
    expect(await probeReport("mini", { via: "telnet", prober })).toContain("cannot probe");
    expect(ssh.calls).toEqual([]);
  });

  test.each([
    ["user@rack1.lan", "rack1"],
    ["mini", "mini"],
    ["10.0.0.2", "10-0-0-2"],
    ["@", "remote"],
  ])("suggested name for %p is the valid config name %p", (host, name) => {
    expect(suggestName(host)).toBe(name);
  });
});

// ------------------------------------------------------ the real probe scripts

/** Stands in for ssh: runs the remote command on this machine instead. */
const runScriptLocally: Runner = (argv, options = {}) => {
  const remoteCommand = argv.at(-1)!;
  const local = remoteCommand === "sh" ? [which("sh") ?? "sh"] : remoteCommand.split(" ");
  return run(local, { input: options.input, timeoutS: 30 });
};

describe("the real probe scripts", () => {
  const windows = process.platform === "win32";

  // needs a native POSIX shell
  test.skipIf(windows)(
    "posix probe script runs on this machine",
    async () => {
      const host = remoteHost("me", "localhost");
      const remote = await new SshProber(runScriptLocally).probe(host, config(), NOW);
      expect(remote.error).toBeUndefined();
      expect(remote.up).toBe(true);
      expect(remote.os).toBeTruthy();
      expect(remote.threads).toBeGreaterThanOrEqual(1);
      expect(remote.ram_total_gb).toBeGreaterThan(0.1);
    },
    40_000,
  );

  // needs Windows PowerShell
  test.skipIf(!windows)(
    "windows probe script runs on this machine",
    async () => {
      const host = remoteHost("me", "localhost", { os: "windows" });
      const remote = await new SshProber(runScriptLocally).probe(host, config(), NOW);
      expect(remote.error).toBeUndefined();
      expect(remote.up).toBe(true);
      expect(remote.os).toStartWith("Windows");
      expect(remote.cpu).toBeTruthy();
      expect(remote.threads).toBeGreaterThanOrEqual(1);
      expect(remote.ram_total_gb).toBeGreaterThan(0.1);
      expect(remote.load_pct).toBeDefined();
    },
    40_000,
  );
});
