// Temp copies of the working tree for tests that run `npm run build` / `npm run lint` (T24).
// A build in the repo rewrites dist/ and src/language/generated/ while other test files import them, so the
// build and lint checks run in a throwaway copy instead. Not a test file: Vitest does not collect it.
//
// Copies live in <repo>/.t24-build/<random>/ (gitignored; skipped by Biome and lint-chars; outside the Vitest
// and tsc globs). node_modules is neither copied nor linked: Node, tsc, Langium and Biome find the repo's real
// node_modules by walking up the folder tree.
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";

/** The folder (inside the repo) that holds every build copy. */
export const BUILD_DIR = ".t24-build";

/** Entries never copied, at any depth: dependencies (found by walking up), git's store, other copies. */
const SKIP = new Set(["node_modules", ".git", BUILD_DIR]);

/** A copy older than this is a leftover from a crashed run (a live copy lasts well under a minute). */
const STALE_MS = 30 * 60 * 1000;

export interface BuildCopy {
  dir: string;
  cleanup(): void;
}

const remove = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

/** Remove copies under <src>/.t24-build/ older than `maxAgeMs`. Errors (in use, already gone) are ignored. */
export function sweepBuildCopies(src: string, maxAgeMs: number = STALE_MS): void {
  const base = join(src, BUILD_DIR);
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return;
  }
  for (const name of names) {
    const p = join(base, name);
    try {
      if (Date.now() - statSync(p).mtimeMs >= maxAgeMs) remove(p);
    } catch {
      /* in use or already gone */
    }
  }
}

/**
 * Copy the working tree at `src` (tracked, untracked and ignored files alike, so uncommitted edits count; not
 * node_modules/, .git/ or other copies) into a fresh <src>/.t24-build/<random>/. Leftover copies from crashed
 * runs are swept first.
 */
export function makeBuildCopy(src: string): BuildCopy {
  sweepBuildCopies(src);
  const base = join(src, BUILD_DIR);
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "copy-"));
  try {
    // Entry by entry: cpSync refuses to copy a folder into its own subfolder.
    for (const name of readdirSync(src)) {
      if (SKIP.has(name)) continue;
      cpSync(join(src, name), join(dir, name), { recursive: true, filter: (p) => !SKIP.has(basename(p)) });
    }
  } catch (e) {
    remove(dir);
    throw e;
  }
  return { dir, cleanup: () => remove(dir) };
}
