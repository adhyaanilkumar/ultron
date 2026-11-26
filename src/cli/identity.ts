// T29: real file identity. Two spellings name the same file when their real paths match (realpath resolves `..`,
// slashes, links, junctions, 8.3 names, the long-path prefix and the on-disk letter case) or when the file system
// gives both the same device and file id (a hard link is the same file). A copy with identical bytes is not.
import { realpathSync, statSync } from "node:fs";

const IS_WINDOWS = process.platform === "win32";

function realOf(p: string): string | undefined {
  try {
    return realpathSync.native(p);
  } catch {
    return undefined;
  }
}

/** A real path for comparison: on Windows only the drive letter's case is folded (names keep their on-disk case). */
function comparable(real: string): string {
  return IS_WINDOWS && /^[a-zA-Z]:/.test(real) ? real.charAt(0).toUpperCase() + real.slice(1) : real;
}

/** Device and file id of an existing regular file (`ino` 0 when the file system has no ids), else undefined. */
function idOf(p: string): { dev: bigint; ino: bigint } | undefined {
  try {
    const s = statSync(p, { bigint: true });
    return s.isFile() ? { dev: s.dev, ino: s.ino } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * True when `a` and `b` are the same existing regular file. A missing path or a folder is never the same file;
 * each test can only answer "same" (no file ids, or a failed realpath, falls through to "not the same").
 */
export function sameFile(a: string, b: string): boolean {
  const ida = idOf(a);
  const idb = idOf(b);
  if (ida === undefined || idb === undefined) return false;
  if (ida.ino !== 0n && ida.dev === idb.dev && ida.ino === idb.ino) return true;
  const ra = realOf(a);
  const rb = realOf(b);
  return ra !== undefined && rb !== undefined && comparable(ra) === comparable(rb);
}
