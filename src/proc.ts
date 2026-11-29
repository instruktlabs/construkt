/**
 * One place that starts child processes.
 *
 * The MCP server speaks JSON-RPC on its own stdin and stdout, so a child must
 * never inherit them: stdin is always either the given input or closed.
 */

import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { delimiter, extname, join } from "node:path";

export interface RunResult {
  code: number | null;
  out: string;
  err: string;
  timedOut: boolean;
  missing: boolean;
  elapsedS: number;
}

export interface RunOptions {
  input?: string | Uint8Array;
  timeoutS?: number;
  /** The child's whole environment. Default: this process's. */
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Cancels the child early, for example when a server shuts down during warm-up. */
  signal?: AbortSignal;
}

export type Runner = (cmd: readonly string[], options?: RunOptions) => Promise<RunResult>;

export function ok(result: RunResult): boolean {
  return result.code === 0 && !result.timedOut && !result.missing;
}

export const run: Runner = (cmd, options = {}) => {
  const { input, timeoutS = 5, signal } = options;
  const started = performance.now();
  const elapsed = () => (performance.now() - started) / 1000;

  if (signal?.aborted) {
    return Promise.resolve({
      code: null,
      out: "",
      err: "",
      timedOut: false,
      missing: false,
      elapsedS: 0,
    });
  }

  return new Promise<RunResult>((resolve) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    let onAbort: (() => void) | undefined;
    const finish = (partial: Partial<RunResult>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      resolve({
        code: null,
        out: Buffer.concat(out).toString("utf8"),
        err: Buffer.concat(err).toString("utf8"),
        timedOut,
        missing: false,
        elapsedS: elapsed(),
        ...partial,
      });
    };

    const [file, args, verbatim] = shimCommand(cmd);
    const child = spawn(file, args, {
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: verbatim,
      env: options.env,
      cwd: options.cwd,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      // A killed child can leave its pipes open through grandchildren; do not wait on them.
      setTimeout(() => finish({}), 250).unref();
    }, timeoutS * 1000);
    if (signal) {
      onAbort = () => {
        child.kill();
        setTimeout(() => finish({}), 100).unref();
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") finish({ missing: true });
      else finish({ code: -1, err: String(error.message) });
    });
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("close", (code) => finish({ code }));
    if (input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
};

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Full path of a program on PATH, or undefined. On Windows this honors PATHEXT. */
export function which(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const windows = process.platform === "win32";
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
  const extensions =
    windows && !extname(name) ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = join(dir, name + extension);
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/** Quote one argument so that cmd.exe and then the program's own parser both see it whole. */
function cmdArgument(arg: string): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return quoted.replace(CMD_META, "^$1");
}

/**
 * Windows cannot start a .cmd or .bat file directly, and many command line tools
 * installed through npm are exactly that. Those go through cmd.exe, with every
 * argument escaped so that nothing in it is read as shell syntax.
 */
export function shimCommand(cmd: readonly string[]): [string, string[], boolean] {
  const file = cmd[0]!;
  const args = cmd.slice(1);
  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(file)) return [file, args, false];
  // cmd.exe /c stops parsing at CR/LF, silently truncating the arg and dropping everything after.
  if (cmd.some((part) => /[\r\n]/.test(part))) {
    throw new Error(
      "cannot pass a multiline argument to a Windows .cmd/.bat script; pass it on stdin instead",
    );
  }
  const line = [file.replace(CMD_META, "^$1"), ...args.map(cmdArgument)].join(" ");
  return [process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${line}"`], true];
}
