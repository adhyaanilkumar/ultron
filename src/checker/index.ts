// The ultron checker (T03; spec 5.1): pure functions over the AST plus the imported files it reads, or (T28,
// `options.imports`) over the AST and the modules its caller already loaded, reading nothing.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "../language/parse.js";
import { linkGraph, loadGraph, type ModuleInfo, packageOf } from "./modules.js";
import type { Node } from "./pos.js";
import { Checker } from "./rules.js";
import type { CheckOptions, Diagnostic } from "./types.js";

export type { CheckOptions, Diagnostic, LoadedModule } from "./types.js";

/** The repo's `std/` (src/checker and dist/checker are both two levels below the root). */
export const DEFAULT_STD_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "std");

const byPosition = (a: Diagnostic, b: Diagnostic) =>
  (a.file ?? "").localeCompare(b.file ?? "") || a.line - b.line || a.column - b.column;

/**
 * Checks a parsed module. Synchronous; reads the files it imports (and the prelude `<stdDir>/core.ult`), unless
 * the caller gives the already-loaded `options.imports` (T28): then no file is read and no import is resolved.
 * Never throws: an internal failure comes back as one `internal` diagnostic.
 */
export function check(ast: unknown, options: CheckOptions = {}): Diagnostic[] {
  try {
    const path = options.path ? resolve(options.path) : undefined;
    const root = (typeof ast === "object" && ast !== null ? ast : { $type: "Module" }) as Node;
    const main: ModuleInfo = { path, ast: root, pkg: packageOf(root, path) };
    const graph =
      options.imports !== undefined
        ? linkGraph(main, options.imports, options.prelude)
        : loadGraph(main, resolve(options.stdDir ?? DEFAULT_STD_DIR));
    const own = new Checker(main, graph.imported).run();
    return [...graph.diagnostics, ...own].sort(byPosition);
  } catch (err) {
    const message = `Internal checker failure: ${err instanceof Error ? err.message : String(err)}`;
    return [{ code: "internal", message, line: 1, column: 1, severity: "error" }];
  }
}

/** Parses and checks a file. Parse errors come back as `syntax` diagnostics (and stop the check). */
export async function checkFile(file: string, options: { stdDir?: string } = {}): Promise<Diagnostic[]> {
  const path = resolve(file);
  let parsed: Awaited<ReturnType<typeof parse>>;
  try {
    parsed = await parse(path);
  } catch (err) {
    const message = `Cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`;
    return [{ code: "io", message, line: 1, column: 1, severity: "error" }];
  }
  if (parsed.diagnostics.length > 0) {
    return parsed.diagnostics.map((d) => ({ code: "syntax", ...d }));
  }
  return check(parsed.ast, { path, ...(options.stdDir ? { stdDir: options.stdDir } : {}) });
}
