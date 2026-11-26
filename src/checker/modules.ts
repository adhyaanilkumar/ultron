import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseString } from "../language/parse.js";
import { arr, isNode, type Node, nodePos, str } from "./pos.js";
import type { Diagnostic, LoadedModule } from "./types.js";

/** One loaded `.ult` file. */
export interface ModuleInfo {
  /** Absolute path, or undefined for an in-memory module. */
  path: string | undefined;
  ast: Node;
  /** Package id: `pkg:<name>` for an explicit `package` line, else `dir:<directory>` (spec 3.1). */
  pkg: string;
}

interface Loaded {
  mtimeMs: number;
  size: number;
  ast: Node;
  syntax: Diagnostic[];
}

/** Parsed imported files, keyed by path; reused while the file's mtime and size are unchanged. */
const cache = new Map<string, Loaded>();

export function pathKey(p: string): string {
  const abs = resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

export function packageOf(ast: Node, path: string | undefined): string {
  const explicit = str(ast, "pkg");
  if (explicit) return `pkg:${explicit}`;
  return `dir:${pathKey(path ? dirname(path) : process.cwd())}`;
}

/** Reads and parses a file; undefined when it does not exist or cannot be read. */
function load(path: string): Loaded | undefined {
  let mtimeMs: number;
  let size: number;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return undefined;
    mtimeMs = stat.mtimeMs;
    size = stat.size;
  } catch {
    return undefined;
  }
  const key = pathKey(path);
  const hit = cache.get(key);
  if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return hit;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  const { ast, diagnostics } = parseString(text, path);
  const loaded: Loaded = {
    mtimeMs,
    size,
    ast: ast as unknown as Node,
    syntax: diagnostics.map((d) => ({ code: "syntax", ...d, file: path })),
  };
  cache.set(key, loaded);
  return loaded;
}

/** Resolves an import path: `std/<x>` against `stdDir`, anything else against the importing file's directory. */
export function resolveImport(spec: string, fromDir: string, stdDir: string): string {
  const s = spec.replaceAll("\\", "/");
  return s.startsWith("std/") ? resolve(stdDir, s.slice(4)) : resolve(fromDir, s);
}

export interface Graph {
  /** Every module reachable from the main one through imports and the prelude, main excluded, in BFS order. */
  imported: ModuleInfo[];
  diagnostics: Diagnostic[];
}

/**
 * Loads the import closure of `main`. Imports are transitive; `<stdDir>/core.ult` is the implicit prelude of
 * every module (skipped silently when absent). Cycles terminate (visited set). The main module's own
 * unresolved imports point at their `import` keyword; problems inside imported files carry `file`.
 */
export function loadGraph(main: ModuleInfo, stdDir: string): Graph {
  const prelude = resolve(stdDir, "core.ult");
  const seen = new Set<string>();
  if (main.path) seen.add(pathKey(main.path));
  const imported: ModuleInfo[] = [];
  const diagnostics: Diagnostic[] = [];
  const queue: ModuleInfo[] = [main];
  for (let i = 0; i < queue.length; i++) {
    const mod = queue[i] as ModuleInfo;
    const fromDir = mod.path ? dirname(mod.path) : process.cwd();
    const targets: { path: string; imp?: Node }[] = [];
    for (const imp of arr(mod.ast, "imports")) {
      const spec = str(imp, "path");
      if (spec) targets.push({ path: resolveImport(spec, fromDir, stdDir), imp });
    }
    targets.push({ path: prelude });
    for (const t of targets) {
      const key = pathKey(t.path);
      if (seen.has(key)) continue;
      const loaded = load(t.path);
      if (!loaded) {
        if (t.imp) {
          diagnostics.push({
            code: "unresolved-import",
            message: `Cannot find imported file "${str(t.imp, "path")}" (looked for ${t.path}).`,
            severity: "error",
            ...nodePos(t.imp),
            ...(mod === main || !mod.path ? {} : { file: mod.path }),
          });
        }
        continue;
      }
      seen.add(key);
      diagnostics.push(...loaded.syntax);
      const info: ModuleInfo = { path: t.path, ast: loaded.ast, pkg: packageOf(loaded.ast, t.path) };
      imported.push(info);
      queue.push(info);
    }
  }
  return { imported, diagnostics };
}

/**
 * The import closure of `main` from modules the caller already loaded (T28). Nothing is read from disk and no
 * import path is resolved here: the caller's loader decided both. Same order as loadGraph (a module's imports in
 * order, then the prelude, breadth first), so the same declaration wins when two modules share a name. A loaded
 * module is one AST object, so the visited set is by AST; a prelude or import that is `main` itself is skipped.
 */
export function linkGraph(main: ModuleInfo, imports: readonly LoadedModule[], prelude?: LoadedModule): Graph {
  const seen = new Set<unknown>([main.ast]);
  const imported: ModuleInfo[] = [];
  const queue: unknown[] = [imports];
  for (let i = 0; i < queue.length; i++) {
    const targets: unknown[] = Array.isArray(queue[i]) ? [...(queue[i] as unknown[]), prelude] : [prelude];
    for (const t of targets) {
      const mod = (typeof t === "object" && t !== null ? t : {}) as Partial<LoadedModule>;
      if (!isNode(mod.ast) || seen.has(mod.ast)) continue;
      seen.add(mod.ast);
      const path = typeof mod.file === "string" ? mod.file : undefined;
      imported.push({ path, ast: mod.ast, pkg: packageOf(mod.ast, path) });
      queue.push(mod.imports);
    }
  }
  return { imported, diagnostics: [] };
}
