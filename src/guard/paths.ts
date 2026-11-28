// The one path module for the guard (spec section 4.2, section 8 "Windows" row).
// canonical(cwd, p): absolute path with every existing prefix passed through fs.realpath (defeats `..`,
// symlinks and junctions), the missing tail appended as is, plus a comparison key that is case-folded on Windows.
// No git calls, no junctions created here.
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

export const IS_WINDOWS = process.platform === "win32";
const P = IS_WINDOWS ? path.win32 : path.posix;
export const SEP = P.sep;

export type Canon = { ok: true; abs: string; key: string } | { ok: false; reason: string };

export function foldKey(abs: string): string {
  return IS_WINDOWS ? abs.toLowerCase() : abs;
}

function fail(reason: string): Canon {
  return { ok: false, reason };
}

function exists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Splits into [root, ...segments]. On Windows `..` is already resolved lexically (as Win32 does). */
function split(cwd: string, p: string): { root: string; segs: string[] } | { error: string } {
  if (IS_WINDOWS) {
    const norm = p.replace(/\//g, "\\");
    if (norm.startsWith("\\\\")) return { error: "UNC and device paths are not allowed" };
    const full = P.resolve(cwd, norm);
    const root = P.parse(full).root; // e.g. "C:\"
    if (!/^[a-zA-Z]:\\$/.test(root)) return { error: `unsupported path root: ${root}` };
    const rest = full.slice(root.length);
    if (rest.includes(":")) return { error: "alternate data streams (':') are not allowed" };
    // Win32 drops trailing dots and spaces from each name, so "private." opens "private".
    const segs = rest
      .split("\\")
      .filter((s) => s.length > 0)
      .map((s) => s.replace(/[. ]+$/, ""));
    if (segs.some((s) => s.length === 0)) return { error: "path segment made only of dots or spaces" };
    return { root, segs };
  }
  // posix: keep `..` so it is resolved physically below (the kernel follows links before `..`).
  const full = p.startsWith("/") ? p : `${cwd}/${p}`;
  return { root: "/", segs: full.split("/").filter((s) => s.length > 0 && s !== ".") };
}

export function canonical(cwd: string, p: string): Canon {
  if (typeof p !== "string" || p.length === 0) return fail("empty path");
  if (p.includes("\0")) return fail("NUL in path");
  const parts = split(cwd, p);
  if ("error" in parts) return fail(parts.error);
  let cur = parts.root;
  let missing = false;
  for (const seg of parts.segs) {
    if (seg === "..") {
      cur = P.dirname(cur);
      continue;
    }
    const next = P.join(cur, seg);
    if (!missing && exists(next)) {
      try {
        cur = realpathSync.native(next);
      } catch {
        return fail(`cannot resolve link: ${next}`); // dangling link: writing through it would land anywhere
      }
    } else {
      missing = true;
      cur = next;
    }
  }
  return { ok: true, abs: cur, key: foldKey(cur) };
}

/** True when `child` is `parent` or below it (both keys from canonical()). */
export function isWithin(child: string, parent: string): boolean {
  if (child === parent) return true;
  const base = parent.endsWith(SEP) ? parent : parent + SEP;
  return child.startsWith(base);
}

/** Relative key of `child` under `parent`, "/" separated; "" for the same dir. Caller checks isWithin first. */
export function relKey(child: string, parent: string): string {
  if (child === parent) return "";
  const base = parent.endsWith(SEP) ? parent : parent + SEP;
  return child.slice(base.length).split(SEP).join("/");
}
