// T37a tester helpers: a tracked-only copy of the working tree to pack in, and the npm runner. Not a test file.
//
// Why a copy: `npm pack` with scripts ON (prepack) moves dist/ aside and rebuilds it, and `npm run prepublishOnly`
// may do the same; in the checkout that would race every other test file that reads dist/ (T34 packs the checkout
// with scripts off). The copy lives in <repo>/.t24-build/t37a-<random>/ (gitignored; skipped by Biome, lint-chars,
// Vitest and tsc; node_modules is found by walking up, the T24 rule; a copy under node_modules/ does NOT build:
// tsc ignores the allowJs file src/char-class.js there). It holds the files `git ls-files` lists in the checkout
// (staged new files count; a file never `git add`ed does not), read from the working tree, and its own fresh
// `git init` + `git add -A`, so scripts/pack-files.mjs sees the same tracked set as in the checkout.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sweepBuildCopies } from "../../support/build-copy.js";
import { gitFiles, npm, npmEnv, type ProcResult, REPO } from "../T34/helpers.js";

export { REPO };
export const PKG_NAME = "ultron-lang";
export const COPY_BASE = join(REPO, ".t24-build");

export interface Copy {
  dir: string;
  env: NodeJS.ProcessEnv;
  run(args: string[], timeoutMs?: number): Promise<ProcResult>;
  cleanup(): void;
}

const remove = (p: string) => rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.stderr}`);
  return r.stdout;
}

/** A tracked-only copy of the checkout with its own git index (see the header). */
export function trackedCopy(): Copy {
  sweepBuildCopies(REPO);
  mkdirSync(COPY_BASE, { recursive: true });
  const dir = mkdtempSync(join(COPY_BASE, "t37a-"));
  for (const rel of gitFiles()) {
    const from = join(REPO, ...rel.split("/"));
    if (!existsSync(from) || !statSync(from).isFile()) continue;
    const to = join(dir, ...rel.split("/"));
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to);
  }
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  const rc = join(dir, "..", `${dir.split(/[\\/]/).pop()}.npmrc`);
  writeFileSync(rc, "", "utf8");
  const env = npmEnv(rc);
  return {
    dir,
    env,
    run: (args, timeoutMs = 300_000) => npm(args, dir, env, timeoutMs),
    cleanup: () => {
      remove(dir);
      remove(`${dir}-out`);
      remove(rc);
    },
  };
}

export const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, "utf8")) as T;

/** The first JSON array on npm's stdout (lifecycle output may come before it). */
export function packList(stdout: string): { filename: string; name: string; files: { path: string }[] } | undefined {
  for (let i = stdout.indexOf("["); i >= 0; i = stdout.indexOf("[", i + 1)) {
    try {
      const v = JSON.parse(stdout.slice(i)) as unknown;
      if (Array.isArray(v)) return v[0];
    } catch {
      /* the next bracket */
    }
  }
  return undefined;
}

/** The standard MIT license text with the owner-approved holder line (owner decision 2026-11-28). */
export const MIT_TEXT = `MIT License

Copyright (c) 2026 The ultron authors

Permission is hereby granted, free of charge, to any person obtaining a copy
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
SOFTWARE.
`;

/** Whitespace-insensitive form (line wrapping and CRLF do not matter; words and punctuation do). */
export const words = (s: string) => s.replace(/\s+/g, " ").trim();
