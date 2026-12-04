/**
 * Which project a directory belongs to, read from the git repository on disk.
 *
 * No git process is started. The walk goes up to the nearest `.git`, follows a
 * linked worktree's `gitdir:` and `commondir` back to the main repository, and
 * takes the name from the `origin` URL in its config, or else the main
 * checkout's folder. A worktree therefore counts as its repository. A directory
 * outside any repository has no project; nothing is guessed in its place.
 */

import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { sanitizeId } from "./caller.ts";

export const PROJECT_MAX = 64;

const known = new Map<string, string | undefined>();

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function kind(path: string): "dir" | "file" | undefined {
  try {
    const info = statSync(path);
    return info.isDirectory() ? "dir" : info.isFile() ? "file" : undefined;
  } catch {
    return undefined;
  }
}

/** A project name as given by an agent or read from disk, or undefined if nothing is left. */
export function cleanProject(value: unknown): string | undefined {
  return sanitizeId(value, PROJECT_MAX);
}

/** The `url` of `[remote "origin"]` in a git config file. */
export function originUrl(config: string): string | undefined {
  let inOrigin = false;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inOrigin = /^\[remote\s+"origin"\]$/i.test(line);
      continue;
    }
    if (!inOrigin) continue;
    const match = /^url\s*=\s*(.+)$/i.exec(line);
    if (match) return match[1]!.trim().replace(/^"(.*)"$/, "$1");
  }
  return undefined;
}

/** 'git@github.com:org/name.git', 'https://host/org/name', '/srv/name.git' -> 'name'. */
export function repoName(url: string): string | undefined {
  const last = url
    .trim()
    .replace(/[\\/]+$/, "")
    .split(/[\\/:]/)
    .pop();
  return cleanProject(last?.replace(/\.git$/i, ""));
}

function detect(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    const dotGit = join(dir, ".git");
    const found = kind(dotGit);
    let gitDir: string | undefined;
    if (found === "dir") gitDir = dotGit;
    else if (found === "file") {
      const pointer = /^gitdir:\s*(.+)$/m.exec(readText(dotGit) ?? "");
      if (pointer) gitDir = resolve(dir, pointer[1]!.trim());
    }
    if (gitDir) {
      const common = readText(join(gitDir, "commondir"))?.trim();
      const commonDir = common ? resolve(gitDir, common) : gitDir;
      const url = originUrl(readText(join(commonDir, "config")) ?? "");
      const fromUrl = url ? repoName(url) : undefined;
      if (fromUrl) return fromUrl;
      // A main checkout's metadata is its own .git folder; a submodule's lives elsewhere.
      const checkout = basename(commonDir) === ".git" ? dirname(commonDir) : dir;
      return cleanProject(basename(checkout));
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** The project of `dir`, remembered per directory once a repository is found. */
export function projectOf(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  const key = resolve(dir);
  if (known.has(key)) return known.get(key);
  let name: string | undefined;
  try {
    name = detect(key);
  } catch {
    name = undefined;
  }
  // Never cache `undefined` forever: a session may run `git init` after the server starts.
  if (name !== undefined) known.set(key, name);
  return name;
}

/** The project a call is filed under: the one it names, else the repository it runs in. */
export function resolveProject(named: unknown, cwd: string | undefined): string | undefined {
  return cleanProject(named) ?? projectOf(cwd ?? process.cwd());
}
