import { expect, test } from "bun:test";
import { newRemote, type Snapshot } from "../src/model.ts";
import { fmtDuration, fmtSize, renderJson, renderText } from "../src/render.ts";
import { nowInfo } from "../src/timeinfo.ts";
import { env, NOW, snap } from "./helpers.ts";

// The sample output from the spec, character for character.
const SPEC_SAMPLE = `orient - Sat 2026-11-28 11:42:07 EST (UTC-05:00)

env: forge (this machine)
  os: Ubuntu 24.04, x86_64
  cpu: AMD Ryzen 9 7950X, 16 cores / 32 threads - load 12%
  ram: 64 GB - 21 GB used (33%)
  gpu: NVIDIA RTX 4090 24 GB - util 3%, vram 1.2 / 24 GB
  disk: / 1.8 TB - 62% used (NVMe SSD) | /data 4 TB - 41% used (HDD)
  uptime: 6d 4h
  notes: Primary workstation. Run GPU jobs here.

reachable:
  mini - up (ssh mini, 38 ms) - macOS 15, Apple M4 Pro, 48 GB - load 5% - disk / 460 GB, 71% used
  rack1 - unreachable (ssh rack1, timeout 2s) - last seen 2026-11-27 22:10 EST

storage:
  gdrive - up (rclone gdrive:) - 5 TB, 5% used - checked 40m ago
    notes: Archive.

user: Matthew
  notes: <free text from config>

history: 3 calls in the last 24h
  last: 2026-11-28 09:15 EST (2h 27m ago) from claude-code
  prev: 2026-11-27 23:40 EST from codex`;

const ZONE = "America/New_York";

function specSnapshot(): Snapshot {
  return snap({
    time: nowInfo(ZONE, NOW),
    env: env({
      name: "forge",
      os: "Ubuntu 24.04",
      arch: "x86_64",
      cpu: "AMD Ryzen 9 7950X",
      cores: 16,
      threads: 32,
      cpu_load_pct: 12,
      ram_total_gb: 64,
      ram_used_gb: 21.1,
      gpus: [{ name: "NVIDIA RTX 4090", vram_total_gb: 24, vram_used_gb: 1.2, util_pct: 3 }],
      disks: [
        { mount: "/", total_gb: 1843.2, used_pct: 62, kind: "NVMe SSD" },
        { mount: "/data", total_gb: 4096, used_pct: 41, kind: "HDD" },
      ],
      uptime_s: 6 * 86400 + 4 * 3600 + 120,
      notes: "Primary workstation. Run GPU jobs here.",
    }),
    remotes: [
      newRemote("mini", "mini", {
        up: true,
        latency_ms: 38,
        os: "macOS 15",
        cpu: "Apple M4 Pro",
        ram_total_gb: 48,
        load_pct: 5,
        disks: [{ mount: "/", total_gb: 460, used_pct: 71 }],
      }),
      newRemote("rack1", "rack1", {
        up: false,
        error: "timeout 2s",
        last_seen: "2026-11-28T03:10:00+00:00",
      }),
    ],
    storage: [
      {
        name: "gdrive",
        target: "gdrive:",
        via: "rclone",
        up: true,
        total_gb: 5120,
        used_gb: 240,
        used_pct: 5,
        age_s: 2400,
        notes: "Archive.",
      },
    ],
    user: { name: "Matthew", notes: "<free text from config>" },
    history: {
      count_24h: 3,
      rows: [
        { ts: "2026-11-28T14:15:00+00:00", client: "claude-code", age_s: 8820 },
        { ts: "2026-11-28T04:40:00+00:00", client: "codex", age_s: 43327 },
      ],
    },
    tz: ZONE,
  });
}

test("text matches the spec sample exactly", () => {
  expect(renderText(specSnapshot())).toBe(SPEC_SAMPLE);
});

test("spec sample stays near the token budget", () => {
  // The spec targets about 300 tokens; at roughly 3.5 characters per token
  // for this kind of text that is about 1,050 characters.
  expect(SPEC_SAMPLE.length).toBeLessThan(1200);
});

test("json carries the same fields and no nulls", () => {
  const text = renderJson(specSnapshot());
  const data = JSON.parse(text);
  expect(data.time.zone).toBe("EST");
  expect(data.env.gpus[0].util_pct).toBe(3);
  expect(data.remotes[1]).toEqual({
    name: "rack1",
    host: "rack1",
    via: "ssh",
    up: false,
    error: "timeout 2s",
    gpus: [],
    disks: [],
    notes: "",
    last_seen: "2026-11-28T03:10:00+00:00",
  });
  expect(data).not.toHaveProperty("tz");
  expect(text).not.toContain("null");
});

test("detail puts each disk on its own line, with free space where it was measured", () => {
  const box = env({
    name: "box",
    disks: [
      { mount: "C:", total_gb: 930, used_pct: 61, free_gb: 362, kind: "NVMe SSD" },
      { mount: "D:", total_gb: 1863, used_pct: 82 },
    ],
    notes: "Desktop.",
  });
  expect(renderText(snap({ env: box }), { detail: true })).toBe(
    [
      "env: box (this machine)",
      "  disks:",
      "    C: - NVMe SSD, 930 GB, 362 GB free (61% used)",
      "    D: - 1.8 TB (82% used)",
      "  notes: Desktop.",
    ].join("\n"),
  );
  // The short form is unchanged by the new field.
  expect(renderText(snap({ env: box }))).toContain(
    "  disk: C: 930 GB - 61% used (NVMe SSD) | D: 1.8 TB - 82% used",
  );
});

test("one core is one core", () => {
  // A GitHub-hosted Linux runner: 1 core, 2 threads.
  const runner = env({ name: "runner", cores: 1, threads: 2 });
  expect(renderText(snap({ env: runner }))).toContain("  cpu: 1 core / 2 threads");
  expect(renderText(snap({ env: env({ name: "one", threads: 1 }) }))).toContain("  cpu: 1 thread");
});

test("unmeasured fields are left out, not guessed", () => {
  const box = env({ name: "box", threads: 4, gpu_note: "none detected (no nvidia-smi)" });
  expect(renderText(snap({ env: box }))).toBe(
    "env: box (this machine)\n  cpu: 4 threads\n  gpu: none detected (no nvidia-smi)",
  );
});

test("apple gpu reports the model with a reason", () => {
  const chip = { name: "Apple M4 Pro", note: "utilization unavailable" };
  const text = renderText(snap({ env: env({ name: "mini", gpus: [chip] }) }));
  expect(text).toContain("  gpu: Apple M4 Pro (utilization unavailable)");
});

test("unconfigured snapshot says setup is available", () => {
  const text = renderText(
    snap({ env: env({ name: "box" }), user: { name: "", notes: "" }, configured: false }),
  );
  expect(text.endsWith("config_set writes what they approve")).toBe(true);
  expect(text).toContain("setup: not configured yet");
  expect(text).not.toContain("user:");
});

test("cached remote shows its age and notes", () => {
  const remote = newRemote("mini", "mini", {
    up: true,
    latency_ms: 20,
    age_s: 42,
    notes: "Always on.",
  });
  expect(renderText(snap({ remotes: [remote] }))).toBe(
    "reachable:\n  mini - up (ssh mini, 20 ms) - checked 42s ago\n    notes: Always on.",
  );
});

test("a stored remote with null fields renders like an unmeasured one", () => {
  // Results cached by an earlier version carry explicit nulls.
  const stored = JSON.parse(
    '{"name":"mini","host":"mini","via":"ssh","up":true,"latency_ms":null,"os":null,' +
      '"ram_total_gb":null,"load_pct":null,"gpus":[],"notes":"","age_s":null}',
  );
  expect(renderText(snap({ remotes: [stored] }))).toBe("reachable:\n  mini - up (ssh mini)");
});

test("multiline notes are indented under the label", () => {
  const text = renderText(snap({ user: { name: "M", notes: "one\n\ntwo\n" } }));
  expect(text).toBe("user: M\n  notes: one\n    two");
});

test("history states", () => {
  expect(renderText(snap({ history: { count_24h: 0, rows: [] } }))).toBe(
    "history: no earlier calls on this machine",
  );
  const note = { count_24h: 0, rows: [], note: "unavailable (database is locked)" };
  expect(renderText(snap({ history: note }))).toBe("history: unavailable (database is locked)");
  const rich = snap({
    tz: ZONE,
    history: {
      count_24h: 2,
      rows: [
        {
          ts: "2026-11-28T14:15:00+00:00",
          client: "codex-mcp-client",
          model: "gpt-6.2-sol",
          session: "348d1c5f-4185-4e04-90cf-e8f07a32eaab",
          age_s: 120,
        },
        {
          ts: "2026-11-28T13:00:00+00:00",
          client: "hermes",
          session: "sess_91bc2a",
        },
      ],
    },
  });
  expect(renderText(rich)).toBe(
    [
      "history: 2 calls in the last 24h",
      "  last: 2026-11-28 09:15 EST (2m ago) from codex-mcp-client (gpt-6.2-sol, session 348d1c5f)",
      "  prev: 2026-11-28 08:00 EST from hermes (session sess_91bc2a)",
    ].join("\n"),
  );
  // JSON preserves the full untruncated session ID.
  expect(JSON.parse(renderJson(rich)).history.rows[0].session).toBe(
    "348d1c5f-4185-4e04-90cf-e8f07a32eaab",
  );
});

test("size and duration formatting", () => {
  expect([1.2, 8.0, 31.9, 64, 929.9, 1843.2, 4096].map(fmtSize)).toEqual([
    "1.2 GB",
    "8 GB",
    "32 GB",
    "64 GB",
    "930 GB",
    "1.8 TB",
    "4 TB",
  ]);
  expect([5, 65, 3700, 90000].map(fmtDuration)).toEqual(["5s", "1m", "1h 1m", "1d 1h"]);
});
