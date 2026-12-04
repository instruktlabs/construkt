import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanProject, originUrl, projectOf, repoName, resolveProject } from "../src/project.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "construkt-project-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text, "utf8");
}

const ORIGIN = (url: string) =>
  `[core]\n\tbare = false\n[remote "upstream"]\n\turl = https://example.com/x/wrong.git\n` +
  `[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`;

test("the origin URL names the repository, in each form git writes it", () => {
  expect(originUrl(ORIGIN("git@github.com:org/name.git"))).toBe("git@github.com:org/name.git");
  expect(originUrl("[core]\n\tbare = false\n")).toBeUndefined();
  for (const url of [
    "git@github.com:instruktlabs/construkt.git",
    "https://github.com/instruktlabs/construkt",
    "https://github.com/instruktlabs/construkt.git/",
    "ssh://git@host:2222/srv/construkt.git",
    "/srv/git/construkt.git",
    "C:\\repos\\construkt",
  ]) {
    expect(repoName(url)).toBe("construkt");
  }
});

test("a checkout is its origin's name, from any folder inside it", () => {
  const repo = join(dir, "local-folder-name");
  write(join(repo, ".git", "config"), ORIGIN("git@github.com:org/real-name.git"));
  mkdirSync(join(repo, "src", "deep"), { recursive: true });
  expect(projectOf(join(repo, "src", "deep"))).toBe("real-name");
  expect(projectOf(repo)).toBe("real-name");
});

test("without an origin, the checkout's folder names it", () => {
  const repo = join(dir, "scratch");
  mkdirSync(join(repo, ".git"), { recursive: true });
  expect(projectOf(join(repo, "a"))).toBe("scratch");
});

test("a linked worktree counts as its main repository", () => {
  const main = join(dir, "main-checkout");
  const gitDir = join(main, ".git");
  write(join(gitDir, "config"), "[core]\n\tbare = false\n");
  const meta = join(gitDir, "worktrees", "feature-x");
  write(join(meta, "commondir"), "../..\n");
  const tree = join(dir, "elsewhere", "feature-x");
  write(join(tree, ".git"), `gitdir: ${meta}\n`);
  expect(projectOf(tree)).toBe("main-checkout");

  write(join(gitDir, "config"), ORIGIN("https://github.com/org/origin-name"));
  const fresh = join(tree, "sub");
  mkdirSync(fresh);
  expect(projectOf(fresh)).toBe("origin-name");
});

test("outside any repository there is no project, and a named one wins", () => {
  const plain = join(dir, "not-a-repo");
  mkdirSync(plain);
  // The temp folder is not inside a repository on any machine these tests run on.
  expect(projectOf(plain)).toBeUndefined();
  expect(resolveProject("  my project ", plain)).toBe("my project");
  expect(resolveProject(undefined, plain)).toBeUndefined();
  expect(cleanProject("a\u0000b\nc")).toBe("abc");
  expect(cleanProject(42)).toBeUndefined();
});

test("an existing process detects a newly initialized repository", () => {
  expect(projectOf(dir)).toBeUndefined();
  write(join(dir, ".git", "config"), ORIGIN("https://example.org/group/new-repo.git"));
  expect(projectOf(dir)).toBe("new-repo");
});
