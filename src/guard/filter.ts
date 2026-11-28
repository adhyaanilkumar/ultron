// T20: PostToolUse result filter for Glob and Grep (spec section 4.2, decisions 25 and 26).
// Every hit is resolved with canonical() (realpath, so junctions and symlinks are followed) and kept only if
// a Read of it would be allowed. Shapes per Agent SDK 0.3.331 sdk-tools.d.ts GlobOutput / GrepOutput.
// Anything the filter does not understand is withheld, never passed through (fail closed).
import { statSync } from "node:fs";
import path from "node:path";
import { type Canon, canonical, IS_WINDOWS } from "./paths.js";

type Ok = Extract<Canon, { ok: true }>;

export interface FilterEnv {
  /** The session cwd (the instance dir); relative hits are resolved against it and the call's `path`. */
  cwd: string;
  /** True when a Read of this canonical path would be allowed. */
  allows(c: Ok): boolean;
}

export type FilterResult =
  | { action: "keep" }
  | { action: "replace"; output: unknown; removed: number; note: string; withheld: boolean };

const P = IS_WINDOWS ? path.win32 : path.posix;

const GLOB_KEYS = new Set([
  "durationMs",
  "numFiles",
  "filenames",
  "truncated",
  "totalMatches",
  "countIsComplete",
  "timedOut",
]);
const GREP_KEYS = new Set([
  "mode",
  "numFiles",
  "filenames",
  "content",
  "numLines",
  "numMatches",
  "totalFiles",
  "totalLines",
  "appliedLimit",
  "appliedOffset",
  "timedOut",
]);
const GREP_MODES = new Set(["content", "files_with_matches", "count"]);
/** Totals that would reveal how many hits were hidden: dropped when anything is removed. */
const TOTALS = ["totalMatches", "countIsComplete", "totalFiles", "totalLines"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** An empty output of the tool's own shape, so the model sees "nothing" rather than a leak. */
function emptyOutput(tool: string, input: Record<string, unknown>): unknown {
  if (tool === "Glob") return { durationMs: 0, numFiles: 0, filenames: [], truncated: false };
  if (tool === "Grep") {
    const m = input.output_mode;
    const mode = typeof m === "string" && GREP_MODES.has(m) ? m : "files_with_matches";
    if (mode === "content") return { mode, numFiles: 0, filenames: [], content: "", numLines: 0 };
    if (mode === "count") return { mode, numFiles: 0, filenames: [], content: "", numMatches: 0 };
    return { mode, numFiles: 0, filenames: [] };
  }
  return "[ultron path guard] output withheld";
}

function withhold(tool: string, input: Record<string, unknown>, why: string): FilterResult {
  return {
    action: "replace",
    output: emptyOutput(tool, input),
    removed: 0,
    note: `ultron path guard withheld this ${tool || "tool"} output: ${why}`,
    withheld: true,
  };
}

/** Why the response is not a shape the filter understands, or null when it is. */
function shapeProblem(tool: string, r: unknown): string | null {
  if (!isRecord(r)) return "unrecognised output shape";
  const keys = tool === "Glob" ? GLOB_KEYS : GREP_KEYS;
  for (const [k, v] of Object.entries(r)) {
    if (!keys.has(k)) return `unknown output field ${JSON.stringify(k)}`;
    if (k === "filenames") {
      if (!Array.isArray(v) || !v.every((f) => typeof f === "string")) return "filenames is not a list of strings";
    } else if (k === "content") {
      if (typeof v !== "string") return "content is not a string";
    } else if (k === "mode") {
      if (typeof v !== "string" || !GREP_MODES.has(v)) return "unknown Grep mode";
    } else if (typeof v !== "number" && typeof v !== "boolean") return `field ${k} is not a number or boolean`;
  }
  if (!Array.isArray(r.filenames)) return "filenames missing";
  if (typeof r.numFiles !== "number") return "numFiles missing";
  return null;
}

function isFile(abs: string): boolean {
  try {
    return statSync(abs).isFile();
  } catch {
    return false;
  }
}

class Checker {
  private readonly dirs: string[];
  readonly singleFile: Ok | null = null;
  private readonly allowedCache = new Map<string, boolean>();
  private readonly existsCache = new Map<string, Ok | null>();

  constructor(
    private readonly env: FilterEnv,
    input: Record<string, unknown>,
  ) {
    this.dirs = [env.cwd];
    const p = input.path;
    if (typeof p === "string" && p.length > 0) {
      const c = canonical(env.cwd, p);
      if (!c.ok) throw new Error(`search path does not resolve: ${c.reason}`);
      if (isFile(c.abs)) {
        this.singleFile = c;
        this.dirs.push(P.dirname(c.abs));
      } else this.dirs.push(c.abs);
    }
  }

  private readings(hit: string): Canon[] {
    if (P.isAbsolute(hit)) return [canonical(this.env.cwd, hit)];
    return this.dirs.map((d) => canonical(d, hit));
  }

  /** Every way the hit could be read (relative to the cwd and to `path`) must be an allowed Read. */
  allowed(hit: string): boolean {
    const cached = this.allowedCache.get(hit);
    if (cached !== undefined) return cached;
    const ok = hit.length > 0 && this.readings(hit).every((c) => c.ok && this.env.allows(c));
    this.allowedCache.set(hit, ok);
    return ok;
  }

  /** The first existing-file reading of a candidate path, or null. */
  existingFile(cand: string): Ok | null {
    const cached = this.existsCache.get(cand);
    if (cached !== undefined) return cached;
    let found: Ok | null = null;
    for (const c of this.readings(cand)) {
      if (c.ok && isFile(c.abs)) {
        found = c;
        break;
      }
    }
    this.existsCache.set(cand, found);
    return found;
  }
}

/**
 * Which file a content/count line comes from: ripgrep prints `path:line:text`, `path-line-text` (context) or
 * `path:count`, and paths may hold `:` and `-` themselves. Every prefix ending at a `:` or `-` that names an
 * existing file is a candidate; the line is kept only if there is one and every candidate is allowed.
 * Returns the file's key, or null to drop the line.
 */
function lineSource(line: string, ck: Checker): string | null {
  let key: string | null = null;
  for (let i = 1; i < line.length; i++) {
    const ch = line[i];
    if (ch !== ":" && ch !== "-") continue;
    const cand = line.slice(0, i);
    const f = ck.existingFile(cand);
    if (f === null) continue;
    if (!ck.allowed(cand)) return null;
    key ??= f.key;
  }
  return key;
}

export function filterSearchOutput(
  tool: string,
  input: Record<string, unknown>,
  response: unknown,
  env: FilterEnv,
): FilterResult {
  if (tool !== "Glob" && tool !== "Grep") return withhold(tool, input, `${tool} output is not filtered`);
  const problem = shapeProblem(tool, response);
  if (problem !== null) return withhold(tool, input, problem);
  const r = response as Record<string, unknown>;
  const ck = new Checker(env, input);

  let removed = 0;
  const filenames = (r.filenames as string[]).filter((f) => {
    const keep = ck.allowed(f);
    if (!keep) removed++;
    return keep;
  });

  const out: Record<string, unknown> = { ...r, filenames };
  if (typeof r.content === "string") {
    const lines = r.content.split("\n");
    let kept: string[];
    const files = new Set<string>();
    if (ck.singleFile !== null) {
      // One file searched: ripgrep prints no path prefix, so every line comes from that file.
      const ok = env.allows(ck.singleFile);
      kept = ok ? lines : [];
      if (ok) files.add(ck.singleFile.key);
      else removed += lines.filter((l) => l.length > 0).length;
    } else {
      kept = [];
      for (const l of lines) {
        if (l.length === 0 || l === "--") {
          kept.push(l);
          continue;
        }
        const src = lineSource(l, ck);
        if (src === null) removed++;
        else {
          kept.push(l);
          files.add(src);
        }
      }
    }
    if (removed > 0) {
      // Drop separators left with nothing between them.
      kept = kept.filter((l, i) => l !== "--" || (i > 0 && kept[i - 1] !== "--" && i < kept.length - 1));
      out.content = kept.join("\n");
      const real = kept.filter((l) => l.length > 0 && l !== "--");
      if ("numLines" in r || r.mode === "content") out.numLines = kept.filter((l) => l.length > 0).length;
      if ("numMatches" in r) {
        out.numMatches = real.reduce((n, l) => {
          const m = /:(\d+)$/.exec(l);
          return n + (r.mode === "count" && m ? Number(m[1]) : 1);
        }, 0);
      }
      out.numFiles = filenames.length > 0 ? filenames.length : files.size;
    }
  } else if (removed > 0) out.numFiles = filenames.length;

  if (removed === 0) return { action: "keep" };
  for (const k of TOTALS) delete out[k];
  return {
    action: "replace",
    output: out,
    removed,
    note: `ultron path guard removed ${removed} ${tool} hit(s) outside this object's readable files`,
    withheld: false,
  };
}
