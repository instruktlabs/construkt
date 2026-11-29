/**
 * Writes THIRD_PARTY_NOTICES.md: the license of every package that the bundle
 * includes, and the notices the bundle keeps from code those packages include in
 * their own builds. The npm package ships that file next to dist/construkt.mjs.
 *
 *   bun run build && bun scripts/notices.ts [--check]
 *
 * With --check it writes nothing and fails if the file is out of date;
 * tests/bundle.test.ts runs that check against every build.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const BUNDLE = join(ROOT, "dist", "construkt.mjs");
const OUTPUT = join(ROOT, "THIRD_PARTY_NOTICES.md");

// The terms that a notice saying only "MIT Licensed" refers to.
const MIT_TERMS = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/** Package directories under node_modules that the bundle has modules from, in order. */
export function bundledPackages(bundle: string): string[] {
  const found = new Set<string>();
  for (const match of bundle.matchAll(/^\/\/ (node_modules\/.+)$/gm)) {
    const parts = match[1]!.split("/");
    // The last node_modules segment names the package: node_modules/a/node_modules/@b/c/x.js -> @b/c.
    const at = parts.lastIndexOf("node_modules");
    const name = parts[at + 1]?.startsWith("@")
      ? parts.slice(at + 1, at + 3).join("/")
      : parts[at + 1];
    if (name)
      found.add(
        parts
          .slice(0, at + 1)
          .concat(name)
          .join("/"),
      );
  }
  return [...found].sort();
}

/** The `/*! ... *\/` comments the bundler kept, without their comment markers. */
export function keptNotices(bundle: string): string[] {
  return [...bundle.matchAll(/\/\*!([\s\S]*?)\*\//g)].map((match) =>
    match[1]!
      .split("\n")
      .map((line) => line.replace(/^\s*\* ?/, "").trimEnd())
      .join("\n")
      .trim(),
  );
}

function licenseText(dir: string): string {
  const file = readdirSync(dir).find((name) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(name));
  if (!file) throw new Error(`${dir} has no license file`);
  return readFileSync(join(dir, file), "utf8").replace(/\r\n/g, "\n").trim();
}

export function notices(bundle: string, root = ROOT): string {
  const out = [
    "# Third-party notices",
    "",
    "`dist/construkt.mjs` bundles the packages below. construkt itself is under the",
    "MIT License (`LICENSE`). This file is written by `bun run notices`.",
  ];
  const seen = new Map<string, string>();
  for (const dir of bundledPackages(bundle)) {
    const path = join(root, dir);
    const manifest = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
    const text = licenseText(path);
    out.push("", `## ${manifest.name} ${manifest.version} (${manifest.license})`, "");
    const same = seen.get(text);
    if (same) out.push(`The same license text as ${same}.`);
    else out.push("```", text, "```");
    seen.set(text, seen.get(text) ?? manifest.name);
  }
  const kept = keptNotices(bundle);
  if (kept.length > 0) {
    out.push(
      "",
      "## Code those packages include",
      "",
      "The packages above build these into their own files, and the bundle keeps their notices.",
    );
    for (const notice of kept) {
      out.push("", "```", notice, "```");
      if (/MIT Licensed/i.test(notice) && !/Permission is hereby granted/.test(notice)) {
        out.push("", "Under the MIT License:", "", "```", MIT_TERMS, "```");
      }
    }
  }
  return `${out.join("\n")}\n`;
}

if (import.meta.main) {
  if (!existsSync(BUNDLE)) throw new Error("no dist/construkt.mjs: run `bun run build` first");
  const text = notices(readFileSync(BUNDLE, "utf8"));
  if (process.argv.includes("--check")) {
    const current = existsSync(OUTPUT) ? readFileSync(OUTPUT, "utf8").replace(/\r\n/g, "\n") : "";
    if (current !== text) {
      console.error("THIRD_PARTY_NOTICES.md is out of date: run `bun run notices`");
      process.exit(1);
    }
  } else {
    writeFileSync(OUTPUT, text);
    console.log(`wrote ${OUTPUT}`);
  }
}
