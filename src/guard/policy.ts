// Path decision table (spec section 4 rows State/public/protected/private/Workspace/Everything else, 4.2).
// Pure apart from reading other objects' object.json. Returns a reason string to deny, or null to allow.
import { readFileSync } from "node:fs";
import path from "node:path";
import { couldMatchUnder, globToRegExp } from "./glob.js";
import { type Canon, IS_WINDOWS, isWithin, relKey } from "./paths.js";

export type Access = "read" | "write" | "search";

export type WorkspaceRule = "none" | "read" | "write" | { read?: string[]; write?: string[]; deny?: string[] };

interface WsGlobs {
  read: string[];
  write: string[];
  deny: string[];
}

export interface Zones {
  /** Canonical keys (case-folded on Windows) and real paths of the fixed zones. */
  own: string;
  agents: string;
  agentsAbs: string;
  ultron: string;
  ws: string;
  className: string;
  classChain: readonly string[];
  package: string;
  workspace: WsGlobs;
}

type Ok = Extract<Canon, { ok: true }>;

const ACCESS_DIRS = new Set(["public", "protected", "private"]);

export function normalizeWorkspace(rule: WorkspaceRule): WsGlobs {
  if (rule === "none") return { read: [], write: [], deny: [] };
  if (rule === "read") return { read: ["**"], write: [], deny: [] };
  if (rule === "write") return { read: ["**"], write: ["**"], deny: [] };
  if (typeof rule !== "object" || rule === null) return { read: [], write: [], deny: [] }; // unknown: fail closed
  const write = Array.isArray(rule.write) ? rule.write : [];
  const read = Array.isArray(rule.read) ? rule.read : write.length > 0 ? ["**"] : [];
  const deny = Array.isArray(rule.deny) ? rule.deny : [];
  return { read, write, deny };
}

interface ObjectMeta {
  class: string;
  package: string;
  classChain: string[];
}

function loadObject(objectDir: string): ObjectMeta | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(path.join(objectDir, "object.json"), "utf8"));
    if (typeof raw !== "object" || raw === null) return null;
    const o = raw as Record<string, unknown>;
    if (typeof o.class !== "string" || typeof o.package !== "string") return null;
    const chain = o.classChain;
    if (!Array.isArray(chain) || !chain.every((c) => typeof c === "string")) return null;
    return { class: o.class, package: o.package, classChain: chain as string[] };
  } catch {
    return null;
  }
}

function anyMatch(globs: string[], rel: string): boolean {
  return globs.some((g) => globToRegExp(g, IS_WINDOWS).test(rel));
}

export function decide(z: Zones, t: Ok, access: Access): string | null {
  const k = t.key;
  // Searching a dir that contains .agents/ or .ultron/ would read forbidden files.
  if (access === "search" && (isWithin(z.agents, k) || isWithin(z.ultron, k)))
    return "search root contains .agents/ or .ultron/ (forbidden dirs)";

  if (isWithin(k, z.own)) {
    if (access !== "write") return null;
    const segs = relKey(k, z.own).split("/");
    if (segs.length >= 2 && ACCESS_DIRS.has(segs[0] as string)) return null;
    return "own instance dir: writes only under public/, protected/ or private/ (object.json is runtime-owned)";
  }

  if (isWithin(k, z.ultron)) return ".ultron/ (runs, transcripts, journal, build) is runtime-only";

  if (isWithin(k, z.agents)) {
    const segs = relKey(k, z.agents).split("/");
    if (segs.length < 3) return "another object's dir or an ancestor of object dirs";
    const accessDir = segs[2] as string;
    if (!ACCESS_DIRS.has(accessDir)) return "another object's runtime files";
    if (access === "write") return `only the owner object writes its ${accessDir}/`;
    if (accessDir === "private") return "private/ is owner-only";
    const meta = loadObject(path.join(z.agentsAbs, segs[0] as string, segs[1] as string));
    if (!meta) return "target object has no valid object.json (fail closed)";
    if (accessDir === "public") return null;
    // protected: Java-like (owner, 2026-11-24): subclass objects and same-package objects may read.
    if (z.classChain.includes(meta.class) || z.package === meta.package) return null;
    return `protected/ of ${meta.class} (package ${meta.package}) is readable only by subclasses or the same package`;
  }

  if (isWithin(k, z.ws)) {
    const rel = relKey(k, z.ws);
    const w = z.workspace;
    if (access === "search") {
      if (anyMatch(w.deny, rel)) return `workspace deny rule matches ${rel || "."}`;
      if (anyMatch(w.read, rel) || anyMatch(w.write, rel)) {
        // T07: a granted dir with a deny rule below it is not searched as a whole.
        if (w.deny.some((g) => couldMatchUnder(g, rel, IS_WINDOWS))) return `workspace deny rule covers ${rel || "."}`;
        return null;
      }
      // Decision 26: a dir that is not itself granted may be searched when a read/write glob could match below
      // it; the PostToolUse filter (filter.ts) then drops every hit a Read could not see.
      if ([...w.read, ...w.write].some((g) => couldMatchUnder(g, rel, IS_WINDOWS))) return null;
      return `workspace read not granted for ${rel || "."}`;
    }
    if (anyMatch(w.deny, rel)) return `workspace deny rule matches ${rel}`;
    if (access === "write") return anyMatch(w.write, rel) ? null : `workspace write not granted for ${rel}`;
    return anyMatch(w.read, rel) || anyMatch(w.write, rel) ? null : `workspace read not granted for ${rel}`;
  }

  return "outside the instance dir and the workspace";
}
