// Temp copies of the working tree for tests that run `npm run build` / `npm run lint` (T24).
// A build in the repo rewrites dist/ and src/language/generated/ while other test files import them, so the
// build and lint checks run in a throwaway copy instead. Not a test file: Vitest does not collect it.
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/** Entries never copied, at any depth: dependencies (linked instead) and git's store. */
const SKIP = new Set(["node_modules", ".git"]);
const PREFIX = "ultron-build-";
const STALE_MS = 60 * 60 * 1000;

export interface BuildCopy {
  dir: string;
  cleanup(): void;
}

/** True when `p` exists as a link (junction or symlink) or anything else, without following it. */
function present(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove a copy: unlink its node_modules junction first (this removes the link only, never the target), check
 * it is gone, then delete the rest. If the junction cannot be removed, the copy stays rather than risk a
 * recursive delete through it.
 */
export function removeBuildCopy(dir: string): void {
  const link = join(dir, "node_modules");
  if (present(link)) {
    if (!lstatSync(link).isSymbolicLink()) throw new Error(`refusing to remove ${dir}: node_modules is not a link`);
    unlinkSync(link);
    if (present(link)) throw new Error(`refusing to remove ${dir}: node_modules link is still there`);
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** Remove copies left by a killed run (older than an hour), each the safe way. Errors are ignored. */
function sweepStale(): void {
  const base = tmpdir();
  for (const name of readdirSync(base)) {
    if (!name.startsWith(PREFIX)) continue;
    const p = join(base, name);
    try {
      if (Date.now() - statSync(p).mtimeMs > STALE_MS) removeBuildCopy(p);
    } catch {
      /* in use or already gone */
    }
  }
}

/**
 * Copy the working tree at `src` (tracked, untracked and ignored files alike, so uncommitted edits count;
 * not node_modules/ or .git/) into a fresh temp dir and link node_modules/ back with a junction.
 */
export function makeBuildCopy(src: string): BuildCopy {
  sweepStale();
  const dir = mkdtempSync(join(tmpdir(), PREFIX));
  try {
    cpSync(src, dir, { recursive: true, filter: (p) => p === src || !SKIP.has(basename(p)) });
    const nm = join(src, "node_modules");
    if (existsSync(nm)) symlinkSync(nm, join(dir, "node_modules"), "junction");
  } catch (e) {
    removeBuildCopy(dir);
    throw e;
  }
  return { dir, cleanup: () => removeBuildCopy(dir) };
}
