/**
 * The MCP server. Tools are the whole contract; everything else repeats them.
 *
 * Every tool returns plain text only: no output schema and no structured content,
 * because harnesses disagree on whether text or structured content reaches the model.
 */

import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/server";
import { memorySkillFiles, SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { type Caller, callerFromEnv, callerFromMeta, mergeCaller, sanitizeId } from "./caller.ts";
import { applyChanges, ConfigError, describe, load as loadConfig } from "./config.ts";
import { discover, type Sources } from "./discover.ts";
import { Store } from "./history.ts";
import { type Detector, SshProber } from "./remotes.ts";
import orientSkill from "./skills/construkt-orient/SKILL.md" with { type: "text" };
import setupSkill from "./skills/construkt-setup/SKILL.md" with { type: "text" };
import {
  type CallLog,
  orient,
  type Prober,
  type StorageChecker,
  walltimeLookup,
} from "./snapshot.ts";
import { type StorageDetector, StorageProber } from "./storage.ts";
import { LocalSystem, type System } from "./system.ts";
import { VERSION } from "./version.ts";

export const NAME = "construkt";
export const SKILL = "construkt-setup";
export const TRIGGER_SKILL = "construkt-orient";

// Kept self-contained and well under 512 characters, the tightest limit any
// harness is reported to apply to server instructions.
export const INSTRUCTIONS =
  "construkt tells you where you are running. Call orient at the start of a session " +
  "and before compute-heavy or time-sensitive work. If orient reports that the server " +
  "is not configured, offer to set it up with discover and config_set. Clock each " +
  "development task (feature, fix, refactor, review) with orient task, state start " +
  "then done. Name what is being built or fixed; skip test and build runs.";

export const ORIENT_DESCRIPTION =
  "Get your bearings. Returns the machine you are running on (OS, CPU, RAM, GPU, disks with " +
  "free space), its live load, reachable SSH hosts and cloud storage, who you work for, local " +
  "date/time/timezone, and active or past task wall times (including fresh tasks in other " +
  "sessions). Pass sections to narrow output; requesting storage without env includes local " +
  "disks. Pass task with state start then done (or drop) to clock a development task from " +
  "pickup to verified finish, not an individual test or build command. Name it for what " +
  "is being built or fixed; kind milestone suits that, and kind work (default) is for a " +
  "workflow you repeat under one name, which builds medians.";

export const WALLTIME_DESCRIPTION =
  "Look up how long development tasks took on this machine, as clocked by agents via orient. " +
  "With no arguments it lists work medians and milestone durations in the current project; " +
  "task narrows to names containing that text and lists each run; kind filters recurring " +
  "work vs one-off milestones. Times are rough: they run from one orient call to the next.";

const DISCOVER_DESCRIPTION =
  "Find or test hosts and cloud storage to add to the construkt config. With no arguments it " +
  "lists the user's other machines (from ssh config and Tailscale) and cloud storage (from " +
  "rclone), reading local files only. Pass hosts (one or more ssh aliases, hostnames or " +
  "user@host), storage, or both to probe them read-only and get the single config_set change " +
  "that adds everything that answered. Never writes anything.";

const CONFIG_GET_DESCRIPTION =
  "Show the construkt config: the file path, whether it is locked, the keys config_set " +
  "accepts, and the current file. Use before changing the machine name, user notes, " +
  "remote hosts or storage.";

const CONFIG_SET_DESCRIPTION =
  "Change the construkt config. Takes dotted keys and values, validates all of them, and " +
  "writes the file only if every change is valid. Show the user the exact changes and get " +
  "their agreement first: later agents read this file as coming from them.";

export const ORIENT_PROMPT =
  "Call the construkt orient tool, then tell me briefly where this session is running: " +
  "the machine and its current load, which other machines are reachable, and the current " +
  "date, local time, and timezone.";

// Claude Code defers MCP tool definitions behind tool search unless told otherwise.
const ALWAYS_LOAD = { "anthropic/alwaysLoad": true };
const CLIENT_INFO_KEY = "io.modelcontextprotocol/clientInfo";

export function skillText(): string {
  return setupSkill.replace(/\r\n/g, "\n");
}

export function triggerSkillText(): string {
  return orientSkill.replace(/\r\n/g, "\n");
}

const text = (body: string) => ({ content: [{ type: "text" as const, text: body }] });
const failure = (body: string) => ({ ...text(body), isError: true });

function nameOf(value: unknown): unknown {
  return typeof value === "object" && value !== null ? (value as { name?: unknown }).name : null;
}

/** Name of the calling client, in either protocol era, or undefined. */
export function clientName(mcp: McpServer, ctx: unknown): string | undefined {
  let name: unknown;
  try {
    // 2026-07-28: the client names itself on every request.
    const request = (ctx as { mcpReq?: Record<string, unknown> } | undefined)?.mcpReq;
    const envelope = request?.envelope as Record<string, unknown> | undefined;
    const meta = request?._meta as Record<string, unknown> | undefined;
    name = nameOf(envelope?.[CLIENT_INFO_KEY]) ?? nameOf(meta?.[CLIENT_INFO_KEY]);
  } catch {
    name = undefined;
  }
  if (typeof name !== "string" || !name) {
    try {
      // Handshake era: it named itself once, in initialize.
      name = mcp.server.getClientVersion()?.name;
    } catch {
      name = undefined;
    }
  }
  return sanitizeId(name, 48);
}

/**
 * Harness, model and session ID from protocol metadata, hook bridge, env and server
 * defaults, and the working directory where a hook reported one.
 */
export function callerInfo(
  mcp: McpServer,
  ctx: unknown,
  options: {
    store?: CallLog;
    defaults?: Caller;
    now?: Date;
    env?: Record<string, string | undefined>;
  } = {},
): Caller & { cwd?: string } {
  const request = (ctx as { mcpReq?: Record<string, unknown>; sessionId?: unknown } | undefined)
    ?.mcpReq;
  const envelope = request?.envelope as Record<string, unknown> | undefined;
  const meta = request?._meta as Record<string, unknown> | undefined;
  const protoClient = clientName(mcp, ctx);
  const protoMeta = mergeCaller(
    {
      client: protoClient,
      session: sanitizeId((ctx as { sessionId?: unknown } | undefined)?.sessionId, 96),
    },
    callerFromMeta(envelope),
    callerFromMeta(meta),
  );
  const hintClient = protoMeta.client ?? options.defaults?.client;
  let pending: (Caller & { cwd?: string }) | undefined;
  if (options.store instanceof Store) {
    try {
      const session = protoMeta.session ?? options.defaults?.session;
      pending = options.store.takePendingContext(
        options.now ?? new Date(),
        hintClient,
        10,
        session,
      );
    } catch {
      pending = undefined;
    }
  }
  const caller = mergeCaller(protoMeta, pending, callerFromEnv(options.env), options.defaults);
  return pending?.cwd ? { ...caller, cwd: pending.cwd } : caller;
}

type SkillCatalog = Awaited<ReturnType<typeof SkillsExtension.load>>;

/**
 * The setup skill, for harnesses that load skills from servers.
 *
 * An optional layer: the same skill ships as files, and every step in it uses
 * the tools. If it cannot be loaded the server still starts with its tools.
 */
export async function loadSkillCatalog(): Promise<SkillCatalog | undefined> {
  try {
    return await SkillsExtension.load(memorySkillFiles({ [`${SKILL}/SKILL.md`]: skillText() }));
  } catch {
    return undefined;
  }
}

export interface ServerParts {
  system?: System;
  prober?: Prober & Detector;
  storage?: StorageChecker & StorageDetector;
  /** Where discover looks for candidates; the user's own files and programs by default. */
  sources?: Sources;
  store?: CallLog;
  skills?: SkillCatalog;
  /** Default caller identity configured at server start (--client, --model, --session). */
  caller?: Caller;
  /** Owns open task runs when the harness sends no session id; one per server process. */
  instance?: string;
}

/**
 * A stdio server is one harness session. The factory below may build a server per
 * request, so the id belongs to the process, not to one built server.
 */
const INSTANCE = `proc-${randomUUID()}`;

export function buildServer(parts: ServerParts = {}): McpServer {
  const system = parts.system ?? new LocalSystem();
  const store = parts.store ?? new Store();
  const prober =
    parts.prober ?? new SshProber(undefined, store instanceof Store ? store : undefined);
  const storage =
    parts.storage ??
    new StorageProber(undefined, store instanceof Store ? store : undefined, { background: true });
  const mcp = new McpServer({ name: NAME, version: VERSION }, { instructions: INSTRUCTIONS });

  // orient is registered first so it leads every tool list.
  mcp.registerTool(
    "orient",
    {
      title: "Orient",
      description: ORIENT_DESCRIPTION,
      inputSchema: z.object({
        sections: z
          .array(z.string())
          .optional()
          .describe(
            "Limit the output to these sections: time, env, remotes, storage, user, history, " +
              "walltime. Omit for all. Requesting storage without env includes local disks.",
          ),
        format: z
          .enum(["text", "json"])
          .default("text")
          .describe('"text" (default) for short labeled lines, "json" for JSON text.'),
        fresh: z
          .boolean()
          .default(false)
          .describe(
            "Re-check reachable machines and storage now instead of reporting what was " +
              'checked earlier (shown as "checked 40m ago"). Costs up to a few seconds. ' +
              "Use it before acting on a host's load or a drive's free space.",
          ),
        detail: z
          .boolean()
          .default(false)
          .describe(
            "Longer text: every disk on its own line with free space, and each machine and " +
              "storage target with all its figures. Combine with sections to keep it short. " +
              "JSON always has every field.",
          ),
        task: z
          .string()
          .optional()
          .describe(
            "A short name for the development task you are starting, checking on or finishing. " +
              'Name what is being built or fixed, specifically, e.g. "fix history upgrade dropping ' +
              'timings" or "add device pairing to the coordinator"; not a command, and do ' +
              "not clock individual test, build or lint runs unless the user asks. Use " +
              'kind "milestone" for such a task. Reuse one name (kind "work", the default) only ' +
              'for a workflow you really repeat, like "weekly dependency bump" (see the ' +
              "known: line). Adds the walltime section.",
          ),
        kind: z
          .enum(["work", "milestone"])
          .optional()
          .describe(
            '"milestone" for a specific one-off development task (what you are building or ' +
              'fixing), kept separate from medians; "work" (default) for a workflow repeated ' +
              "under one name, grouped into medians.",
          ),
        state: z
          .enum(["start", "done", "drop"])
          .optional()
          .describe(
            '"start" when the task begins (only this starts the clock), "done" when it is ' +
              'finished (records how long it took), "drop" to discard a run that should not ' +
              "count. Leave it out to check in on a task you started, or just to see its times.",
          ),
        note: z
          .string()
          .optional()
          .describe(
            "One line (up to 240 chars) on where the task stands or why it was dropped. " +
              "Keep personal details and secrets out.",
          ),
        project: z
          .string()
          .optional()
          .describe(
            "The project to file the task under. Taken from the repository you are in by " +
              "default; the walltime section names it. Pass this only if it is wrong.",
          ),
      }),
      annotations: { readOnlyHint: false },
      _meta: ALWAYS_LOAD,
    },
    async ({ sections, format, fresh, detail, task, kind, state, note, project }, ctx) => {
      const caller = callerInfo(mcp, ctx, { store, defaults: parts.caller });
      return text(
        await orient(sections, format, {
          client: caller.client,
          model: caller.model,
          session: caller.session,
          system,
          prober,
          storage,
          store,
          fresh,
          detail,
          task,
          kind,
          state,
          note,
          project,
          instance: parts.instance ?? INSTANCE,
          cwd: caller.cwd,
        }),
      );
    },
  );

  mcp.registerTool(
    "discover",
    {
      title: "Discover hosts and storage",
      description: DISCOVER_DESCRIPTION,
      inputSchema: z.object({
        hosts: z
          .array(z.string())
          .optional()
          .describe(
            "One or more ssh aliases, hostnames or user@host destinations to test read-only. " +
              "Leave out any machine that is not the user's own.",
          ),
        storage: z
          .array(z.string())
          .optional()
          .describe('rclone remotes to test, for example ["gdrive:"].'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ hosts, storage: targets }) =>
      text(
        await discover(loadConfig(), {
          hosts,
          storage: targets,
          prober,
          stores: storage,
          sources: parts.sources,
        }),
      ),
  );

  mcp.registerTool(
    "config_get",
    {
      title: "Read construkt config",
      description: CONFIG_GET_DESCRIPTION,
      annotations: { readOnlyHint: true },
    },
    async () => text(describe()),
  );

  mcp.registerTool(
    "config_set",
    {
      title: "Change construkt config",
      description: CONFIG_SET_DESCRIPTION,
      inputSchema: z.object({
        changes: z
          .record(z.string(), z.unknown())
          .describe(
            "Object of dotted config keys to new values, for example " +
              '{"env.name": "forge", "user.notes": "Prefers uv."}. A null value removes the ' +
              'key. Add a remote with {"remotes.host.mini": {"host": "mini", "os": "posix"}} ' +
              'and cloud storage with {"storage.remote.gdrive": {"target": "gdrive:"}}.',
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ changes }) => {
      try {
        const report = applyChanges(changes);
        return text(["config updated:", ...report.map((line) => `  ${line}`)].join("\n"));
      } catch (error) {
        if (error instanceof ConfigError) return failure(error.message);
        throw error;
      }
    },
  );

  mcp.registerTool(
    "walltime",
    {
      title: "Look up task wall times",
      description: WALLTIME_DESCRIPTION,
      inputSchema: z.object({
        task: z
          .string()
          .optional()
          .describe(
            'Part of a task name, such as "build". Lists each run of the tasks it matches.',
          ),
        project: z
          .string()
          .optional()
          .describe('A project name, or "all". Default: the repository you are in.'),
        kind: z
          .enum(["work", "milestone", "all"])
          .default("all")
          .describe(
            'Filter by kind: "work" (repeatable medians), "milestone", or "all" (default).',
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .default(20)
          .describe("At most this many tasks, or with task, this many runs. Default 20."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ task, project, kind, limit }, ctx) => {
      const caller = callerInfo(mcp, ctx, { store, defaults: parts.caller });
      return text(
        walltimeLookup(store, loadConfig(), { task, project, kind, limit, cwd: caller.cwd }),
      );
    },
  );

  mcp.registerPrompt(
    "orient",
    {
      description:
        "Show where this session is running: machine, load, reachable hosts, user and " +
        "local time.",
    },
    () => ({ messages: [{ role: "user", content: { type: "text", text: ORIENT_PROMPT } }] }),
  );

  parts.skills?.attach(mcp);
  return mcp;
}

/** Run over stdio. stdout carries protocol messages only; logs go to stderr. */
export async function serve(caller?: Caller): Promise<void> {
  const system = new LocalSystem(undefined, undefined, { background: true });
  const store = new Store();
  const prober = new SshProber(undefined, store);
  // Cancel warm-up/background child processes if the client disconnects before they finish.
  const stop = () => system.close();
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
  // Read while the client is still connecting, so the first orient does not wait on it.
  system.warm(loadConfig());
  const storage = new StorageProber(undefined, store, { background: true });
  const skills = await loadSkillCatalog();
  serveStdio(() => buildServer({ system, store, prober, storage, skills, caller }));
}
