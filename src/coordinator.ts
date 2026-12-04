import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { hostname } from "node:os";
import * as z from "zod/v4";
import { type Config, defaults, load } from "./config.ts";
import {
  type Identity,
  matches,
  observation,
  orientRequest,
  reportRequest,
} from "./device-protocol.ts";
import { Store } from "./history.ts";
import { LocalSystem, type System } from "./system.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("hex");
export const localDevice = (cfg: Config): Identity => ({
  id: "local",
  label: cfg.env_name || hostname(),
});
export function adminDevice(cfg: Config, name: string) {
  const local = localDevice(cfg);
  if (name === "--local") return local;
  const host = cfg.hosts.find((x) => x.name === name);
  if (
    !host ||
    matches(local, host.name) ||
    matches(local, `peer-${host.name}`) ||
    cfg.hosts.some(
      (h) =>
        h.name.toLowerCase() === `peer-${host.name.toLowerCase()}` ||
        `peer-${h.name.toLowerCase()}` === host.name.toLowerCase(),
    )
  )
    throw Error("Choose a configured, unambiguous remote name or --local.");
  return { id: `peer-${host.name.toLowerCase()}`, label: host.name };
}
export function invite(store: Store, device: Identity) {
  const code = secret();
  store.inviteDevice(device.id, device.label, hash(code), Date.now() + 600_000);
  return code;
}
class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    const chunk = Buffer.from(part);
    size += chunk.length;
    if (size > 65536) throw new RequestError(413, "Request too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new RequestError(400, "Invalid JSON");
  }
}
export function coordinator(
  cfg = load(),
  store = new Store(),
  system: System = new LocalSystem(undefined, null, { background: true }),
) {
  const local = localDevice(cfg);
  store.ensureCoordinator(local.label);
  const server = createServer(async (req, res) => {
    const reply = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(data));
    };
    try {
      if (
        req.method !== "POST" ||
        req.headers.origin ||
        !/^127\.0\.0\.1:\d{1,5}$/.test(req.headers.host ?? "") ||
        req.headers["content-type"] !== "application/json"
      )
        throw new RequestError(403, "Forbidden");
      if (req.url === "/v1/pair") {
        const { code } = z
          .object({ code: z.string().regex(/^[0-9a-f]{64}$/) })
          .parse(await body(req));
        const token = secret();
        const device = store.redeemDevice(hash(code), hash(token), Date.now());
        if (!device) throw new RequestError(403, "Invalid or expired invitation");
        return reply(200, { device, coordinator: local, token });
      }
      const auth = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? "");
      const device = auth && store.deviceForCredential(hash(auth[1]!));
      if (!device) throw new RequestError(403, "Invalid or revoked device credential");
      if (req.url === "/v1/walltime") {
        const q = reportRequest.parse(await body(req));
        return reply(200, {
          running_on: device,
          coordinator: local,
          project: q.project,
          walltime: store.taskReport(q.project, q.match, q.limit, "all", device.id),
        });
      }
      if (req.url !== "/v1/orient") throw new RequestError(404, "Unknown operation");
      const q = orientRequest.parse(await body(req));
      const subject = q.device
        ? [local, ...store.deviceInventory()].find((x) => matches(x, q.device!))
        : device;
      if (!subject) throw new RequestError(404, "Unknown device");
      if ((q.state || q.kind || q.note || q.event_id) && !q.task)
        throw new RequestError(400, "Task required");
      if (q.task && (!q.event_id || subject.id !== device.id))
        throw new RequestError(
          400,
          "Task events require an event ID and must target the execution device",
        );
      store.observeDevice(device.id, JSON.stringify(q.sample), Date.now());
      // A direct read about the coordinator can be measured here even without a local agent.
      let localSample: z.infer<typeof observation> | undefined;
      if (subject.id === local.id && device.id !== local.id) {
        localSample = observation.parse(await system.env(defaults("")));
        store.observeDevice(local.id, JSON.stringify(localSample), Date.now());
      }
      const now = new Date();
      const inventory = store.deviceInventory();
      const summary = (d: (typeof inventory)[number]) => ({
        id: d.id,
        label: d.label,
        observed_at: d.seen ? new Date(d.seen).toISOString() : null,
        age_s: d.seen ? Math.max(0, Math.floor((+now - d.seen) / 1000)) : null,
        freshness: !d.seen ? "unknown" : +now - d.seen >= 60_000 ? "stale" : "recent",
      });
      const selected = inventory.find((d) => d.id === subject.id);
      const who = { owner: q.session, client: q.client, device: device.id, eventId: q.event_id };
      const receipt = q.task
        ? store.logTask(
            now,
            who,
            { task: q.task, project: q.project, kind: q.kind, state: q.state, note: q.note },
            cfg.walltime_keep,
          )
        : undefined;
      store.recordCall(now, ["env", "walltime"], "json", q.client, cfg.history_keep, {
        session: q.session,
        device: device.id,
      });
      return reply(200, {
        connection: "online",
        time: now.toISOString(),
        running_on: device,
        coordinator: local,
        project: q.project,
        subject: { id: subject.id, label: subject.label },
        observation: selected ? summary(selected) : null,
        source:
          subject.id === device.id || localSample
            ? "live"
            : selected?.sample
              ? "cached"
              : "unavailable",
        env: localSample ?? (selected?.sample ? JSON.parse(selected.sample) : null),
        devices: inventory.map(summary),
        event_id: q.event_id,
        receipt,
        walltime: store.walltime(now, who, q.project, cfg.walltime_show),
      });
    } catch (e) {
      const status =
        e instanceof RequestError
          ? e.status
          : e instanceof z.ZodError
            ? 400
            : e instanceof Error && e.message.includes("event id was reused")
              ? 409
              : 500;
      reply(status, {
        error:
          e instanceof RequestError
            ? e.message
            : status === 409
              ? "Event ID conflict"
              : status === 400
                ? "Invalid request"
                : "Coordinator operation failed",
      });
    }
  });
  server.requestTimeout = 15000;
  server.on("close", () => {
    if (system instanceof LocalSystem) system.close();
  });
  return server;
}
