import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type * as z from "zod/v4";
import { defaults, load } from "./config.ts";
import { adminDevice, coordinator, invite } from "./coordinator.ts";
import { matches, observation, orientInput, profile, reportInput } from "./device-protocol.ts";
import { Store } from "./history.ts";
import { projectOf } from "./project.ts";
import { callerInfo } from "./server.ts";
import { LocalSystem } from "./system.ts";
import { VERSION } from "./version.ts";

class Offline extends Error {}
async function post(port: number, path: string, input: unknown, token?: string) {
  let res: Response;
  let data: unknown;
  try {
    res = await fetch(`http://127.0.0.1:${port}/v1/${path}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(20000),
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(input),
    });
    data = await res.json();
  } catch {
    throw new Offline("Coordinator unavailable");
  }
  if (!res.ok)
    throw Error((data as { error?: string })?.error ?? "Coordinator refused the request");
  return data;
}
export function buildConnector(p: z.infer<typeof profile>) {
  const system = new LocalSystem(undefined, null, { background: true });
  const fallback = randomUUID();
  const mcp = new McpServer(
    { name: "construkt", version: VERSION },
    {
      instructions:
        "Call orient for execution device, project, current resources and shared timing. Use device to inspect a peer.",
    },
  );
  const context = (ctx: unknown) => {
    const caller = callerInfo(mcp, ctx);
    return {
      session: caller.session ?? fallback,
      client: caller.client,
      project: projectOf(caller.cwd ?? process.cwd()),
    };
  };
  const result = (value: unknown, isError = false) => ({
    isError,
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  });
  mcp.registerTool(
    "orient",
    {
      description:
        "Locate this agent, identify the coordinator and subject, inspect CPU, GPU, RAM, disks and device observations. Task timing belongs to this device and session.",
      inputSchema: orientInput,
    },
    async (args, ctx) => {
      const sample = observation.parse(await system.env(defaults("")));
      const caller = context(ctx);
      const event_id = args.task ? (args.event_id ?? randomUUID()) : args.event_id;
      const payload = { ...args, ...caller, event_id, sample };
      try {
        try {
          return result(await post(p.port, "orient", payload, p.token));
        } catch (e) {
          if (!(e instanceof Offline) || !args.task) throw e;
        }
        return result(await post(p.port, "orient", payload, p.token));
      } catch (e) {
        if (!(e instanceof Offline))
          return result(
            { error: String(e), event_id, receipt: args.task ? "unconfirmed" : undefined },
            true,
          );
        const self = !args.device || matches(p.device, args.device);
        return result(
          {
            connection: "offline",
            time: new Date().toISOString(),
            running_on: p.device,
            coordinator: p.coordinator,
            subject: self ? p.device : args.device,
            project: caller.project,
            source: self ? "live" : "unavailable",
            env: self ? sample : undefined,
            event_id,
            receipt: args.task ? "unconfirmed" : undefined,
          },
          !!args.task || !self,
        );
      }
    },
  );
  mcp.registerTool(
    "walltime",
    {
      description: "Show this execution device's project timing history and medians.",
      inputSchema: reportInput,
      annotations: { readOnlyHint: true },
    },
    async (args, ctx) => {
      try {
        return result(await post(p.port, "walltime", { ...context(ctx), ...args }, p.token));
      } catch (e) {
        return result({ error: String(e) }, true);
      }
    },
  );
  return mcp;
}
export async function deviceCommand(command: string, argv: string[]) {
  const isAdmin = command === "coordinator";
  const [action, ...rest] = argv;
  if (isAdmin && (action === "invite" || action === "revoke")) {
    if (rest.length !== 1) throw Error("Supply a configured remote name or --local");
    const store = new Store(),
      d = adminDevice(load(), rest[0]!);
    if (action === "invite") process.stdout.write(`${invite(store, d)}\n`);
    else store.revokeDevice(d.id);
    return 0;
  }
  if (isAdmin && action !== "serve") throw Error("Use coordinator serve, invite, or revoke");
  const { values } = parseArgs({
    args: isAdmin ? rest : argv,
    options: isAdmin
      ? { port: { type: "string" } }
      : { port: { type: "string" }, profile: { type: "string" }, enroll: { type: "boolean" } },
  });
  const port = Number(values.port ?? 45113);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid port");
  if (isAdmin) {
    const server = coordinator();
    await new Promise<void>((ok, fail) => server.once("error", fail).listen(port, "127.0.0.1", ok));
    console.error(`Coordinator listening on 127.0.0.1:${port}`);
    return 0;
  }
  if (typeof values.profile !== "string")
    throw Error("Supply --profile PATH in a private directory");
  const path = resolve(values.profile);
  if (values.enroll) {
    // SSH can hand Node a nonblocking stdin before the invitation has arrived.
    let input = "";
    for await (const chunk of process.stdin) {
      input += chunk.toString("utf8");
      if (input.length > 256) throw Error("Invalid enrollment code");
    }
    const code = input.trim();
    const response = await post(port, "pair", { code });
    const data = profile.parse({ ...(response as object), port });
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
      renameSync(tmp, path);
    } finally {
      rmSync(tmp, { force: true });
    }
    console.error(`Paired ${data.device.label} with ${data.coordinator.label}`);
    return 0;
  }
  if (values.port) throw Error("Set the port when enrolling this profile");
  const p = profile.parse(JSON.parse(readFileSync(path, "utf8")));
  serveStdio(() => buildConnector(p));
  return 0;
}
