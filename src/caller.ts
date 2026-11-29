/**
 * Harness-agnostic caller identity: harness (`client`), active `model`, and `session` ID.
 *
 * Resolved strictly from authoritative sources (MCP protocol metadata, lifecycle
 * hook stdin payloads, environment variables, and explicit CLI flags) — never guessed.
 */

export interface Caller {
  client?: string;
  model?: string;
  session?: string;
}

export interface HookPayload extends Caller {
  cwd?: string;
  tool?: string;
  event?: string;
}

/** Keep only printable identifier characters, trimmed and bounded in length. */
export function sanitizeId(value: unknown, max = 64): string | undefined {
  if (typeof value !== "string") return undefined;
  return (
    value
      .replace(/[^\p{L}\p{N}_ .:/@+-]/gu, "")
      .trim()
      .slice(0, max) || undefined
  );
}

/**
 * Normalize a harness/client name to a shared family so a PreToolUse hook
 * (`codex`, `antigravity`, `claude-code`) correlates cleanly with its MCP client
 * (`codex-mcp-client`, `antigravity-client`, `claude-code`).
 */
export function normalizeFamily(client: string | undefined): string | undefined {
  const clean = sanitizeId(client, 48)?.toLowerCase();
  if (!clean) return undefined;
  if (clean.includes("claude")) return "claude";
  if (clean.includes("codex")) return "codex";
  if (clean.includes("cursor")) return "cursor";
  if (clean.includes("antigravity") || clean === "agy") return "antigravity";
  if (clean.includes("gemini")) return "gemini";
  if (clean.includes("opencode")) return "opencode";
  if (clean.includes("hermes")) return "hermes";
  if (clean.includes("cline")) return "cline";
  if (clean.includes("copilot") || clean.includes("vscode")) return "copilot";
  return clean.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || undefined;
}

/**
 * Only variables a harness is documented to set, or was seen setting, for the
 * processes it starts (checked 2026-11-28). A Claude Code MCP server keeps the
 * session id it started with, so after /clear the PreToolUse hook's id wins.
 * Gemini sets its id for hooks only, Codex and OpenCode for their shell tools.
 */
const SESSION_ENV_KEYS = [
  "CONSTRUKT_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "COPILOT_AGENT_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
  "GEMINI_SESSION_ID",
] as const;

/**
 * No harness puts the model in use in the environment. ANTHROPIC_MODEL is the
 * user's configured default and stays put when /model switches, so reading it
 * would record a guess; the model comes from hook input or CONSTRUKT_MODEL only.
 */
const MODEL_ENV_KEYS = ["CONSTRUKT_MODEL"] as const;

function firstEnv(
  env: Record<string, string | undefined>,
  keys: readonly string[],
  max: number,
): string | undefined {
  for (const key of keys) {
    const value = sanitizeId(env[key], max);
    if (value) return value;
  }
  return undefined;
}

/** Caller metadata exposed by the environment (canonical CONSTRUKT_* first). */
export function callerFromEnv(env: Record<string, string | undefined> = process.env): Caller {
  return {
    client: sanitizeId(env.CONSTRUKT_CLIENT, 48),
    model: firstEnv(env, MODEL_ENV_KEYS, 80),
    session: firstEnv(env, SESSION_ENV_KEYS, 96),
  };
}

function firstString(obj: Record<string, unknown>, keys: readonly string[], max: number) {
  for (const key of keys) {
    const value = sanitizeId(obj[key], max);
    if (value) return value;
  }
  return undefined;
}

/**
 * Parse a lifecycle hook JSON payload from stdin across converged harness schemas:
 * Claude Code, Codex, Cursor (including Windows UTF-8 BOM), Gemini CLI, Antigravity,
 * VS Code Copilot, Cline, and custom JSON pipes.
 */
export function parseHookPayload(raw: string): HookPayload {
  const trimmed = raw.replace(/^\ufeff/, "").trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const data = parsed as Record<string, unknown>;
  return {
    client: firstString(data, ["client", "harness"], 48),
    model: firstString(data, ["model", "modelName", "model_id", "modelId"], 80),
    session: firstString(
      data,
      [
        "session_id",
        "sessionId",
        "conversationId",
        "conversation_id",
        "thread_id",
        "threadId",
        "taskId",
      ],
      96,
    ),
    cwd: typeof data.cwd === "string" && data.cwd.trim() ? data.cwd.trim() : undefined,
    tool: firstString(data, ["tool_name", "toolName", "tool"], 80),
    event: firstString(data, ["hook_event_name", "hookEventName", "event"], 48),
  };
}

/** Extract optional model/session fields from MCP request _meta (including vendor-prefixed keys). */
export function callerFromMeta(
  meta: Record<string, unknown> | undefined,
): Pick<Caller, "model" | "session"> {
  if (!meta) return {};
  let session = firstString(
    meta,
    ["sessionId", "session_id", "conversationId", "conversation_id", "threadId", "thread_id"],
    96,
  );
  let model = firstString(meta, ["model", "modelName", "modelId", "model_id"], 80);
  if (!session || !model) {
    for (const [key, value] of Object.entries(meta)) {
      if (typeof value !== "string") continue;
      if (!session && /(?:^|\/)(?:session_?id|conversation_?id|thread_?id)$/i.test(key)) {
        session = sanitizeId(value, 96);
      }
      if (!model && /(?:^|\/)(?:model|model_?name|model_?id)$/i.test(key)) {
        model = sanitizeId(value, 80);
      }
    }
  }
  return { model, session };
}

/** Merge callers left-to-right: the first defined field wins. */
export function mergeCaller(...sources: (Caller | undefined)[]): Caller {
  const out: Caller = {};
  for (const source of sources) {
    if (!source) continue;
    out.client ??= sanitizeId(source.client, 48);
    out.model ??= sanitizeId(source.model, 80);
    out.session ??= sanitizeId(source.session, 96);
  }
  return out;
}

/** Shorten long session IDs/UUIDs for compact text rendering; JSON keeps the full ID. */
export function shortSession(session: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(session)) return session.slice(0, 8);
  return session.length > 16 ? session.slice(0, 12) : session;
}
