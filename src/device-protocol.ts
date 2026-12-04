import * as z from "zod/v4";

const line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\x00-\x1f\x7f]+$/);
const number = z.number().nonnegative().optional();
export const identity = z.object({ id: line(80), label: line(64) });
export type Identity = z.infer<typeof identity>;
export const profile = z.object({
  device: identity,
  coordinator: identity,
  port: z.number().int().positive().max(65535),
  token: z.string().regex(/^[a-f0-9]{64}$/),
});
// An allowlist shared by the collector and coordinator. Extra fields, including profile notes, are stripped.
export const observation = z.object({
  name: line(256),
  os: line(256).optional(),
  arch: line(64).optional(),
  cpu: line(256).optional(),
  cores: number,
  threads: number,
  cpu_load_pct: number,
  ram_total_gb: number,
  ram_used_gb: number,
  uptime_s: number,
  limits: z
    .object({ cpus: number, ram_gb: number, ram_used_gb: number, load_pct: number })
    .optional(),
  gpus: z
    .array(
      z.object({ name: line(256), vram_total_gb: number, vram_used_gb: number, util_pct: number }),
    )
    .max(32),
  disks: z
    .array(
      z.object({
        mount: line(512),
        total_gb: number,
        used_pct: number,
        free_gb: number,
        kind: line(128).optional(),
      }),
    )
    .max(128),
});
export const orientInput = z.object({
  device: line(80).optional().describe("Subject label or ID. Defaults to this agent's device."),
  task: line(64).optional(),
  state: z.enum(["start", "done", "drop"]).optional(),
  kind: z.enum(["work", "milestone"]).optional(),
  note: line(240).optional(),
  event_id: z
    .uuid()
    .optional()
    .describe(
      "Omit for each new action, including done after start. Supply the previous event ID only to retry the exact same unconfirmed action.",
    ),
});
export const reportInput = z.object({
  match: line(64).optional(),
  limit: z.number().int().min(1).max(20).default(5),
});
const caller = z.object({
  session: line(128),
  client: line(96).optional(),
  project: line(64).optional(),
});
export const orientRequest = caller.extend({ ...orientInput.shape, sample: observation }).strict();
export const reportRequest = caller.extend(reportInput.shape).strict();
export const matches = (device: Identity, target: string) =>
  [device.id, device.label].some((x) => x.toLowerCase() === target.toLowerCase());
