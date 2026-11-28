/** Builders and fakes shared by the tests. */

import { type Config, defaults } from "../src/config.ts";
import type { Env, Snapshot } from "../src/model.ts";
import type { RunResult } from "../src/proc.ts";
import type { System } from "../src/system.ts";

export const NOW = new Date("2026-11-28T16:42:07Z");

export function env(fields: Partial<Env> & { name: string }): Env {
  return { gpus: [], disks: [], notes: "", ...fields };
}

/** A snapshot with nothing in it; like the real thing, it counts as configured. */
export function snap(fields: Partial<Snapshot> = {}): Snapshot {
  return { configured: true, notes: [], tz: "auto", ...fields };
}

export function cfg(overrides: Partial<Config> = {}): Config {
  return defaults("unused.toml", overrides);
}

export function result(fields: Partial<RunResult> = {}): RunResult {
  return { code: 0, out: "", err: "", timedOut: false, missing: false, elapsedS: 0, ...fields };
}

export const fakeSystem: System = {
  async env(config) {
    return env({
      name: config.env_name || "fakehost",
      os: "TestOS 1",
      cpu: "Test CPU",
      threads: 4,
    });
  },
};
