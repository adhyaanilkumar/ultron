// T16 source loading (spec 3.1, 5.2): `std/core.ult` is implicit. It, every imported file and the user's file are
// parsed as separate modules (own Langium documents, own lines), then T05 compiles the set (root = the cwd) and
// T03's checker, when given, runs on every loaded module (T28) when nothing failed to parse. This file is the
// only loader: it reads each file once and decides what each import resolves to; the checker gets that graph.
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { LoadedModule } from "../checker/index.js";
import { type ClassIR, type CompileResult, compileModules, moduleSet, type ProgramIR } from "../compiler/index.js";
import { compileSchemas, type JsonSchema } from "../compiler/schema.js";
import { canonical, foldKey, isWithin } from "../guard/paths.js";
import { type Module, parseString } from "../language/parse.js";
import { FileProblem } from "./args.js";
import { sameFile } from "./identity.js";

export interface CheckDiagnostic {
  severity: "error" | "warning";
  code: string;
  message: string;
  line?: number;
  column?: number;
  /** The file the line and column are in, when it is not the checked module's own file. */
  file?: string;
}

/**
 * T03's checker: a pure function over one parsed module (its own lines, without std/core.ult) and its absolute
 * file path. loadProject calls it once for every loaded module (the user's file and each imported file, never the
 * implicit std/core.ult) with the AST it parsed, unchanged. What that module's imports resolved to, and the
 * prelude, are `loadedImportsOf(ast)`: the checker uses those modules and reads no file (T28 round 2). Diagnostic
 * lines are lines of that file (or of `file`, when set).
 */
export type CheckFn = (ast: Module, file: string) => CheckDiagnostic[];

export const STD_PACKAGE = "std";
export const CORE_PATH = fileURLToPath(new URL("../../std/core.ult", import.meta.url));
const BOM = String.fromCodePoint(0xfeff);

let coreText: string | undefined;
function core(): string {
  coreText ??= readFileSync(CORE_PATH, "utf8").replace(new RegExp(`^${BOM}`), "");
  return coreText;
}

/** Lines in std/core.ult. */
export function coreLineCount(): number {
  return core().split("\n").length;
}

/**
 * The absolute path of `file` (relative to `cwd`). A missing file, a folder, an empty name or a name that does not
 * end in `.ult` (any case) is a FileProblem (T35: the problem naming the file, then one line of advice).
 */
export function resolveSource(cwd: string, file: string): string {
  if (file === "" || file.includes(String.fromCodePoint(0))) {
    throw new FileProblem(
      file === "" ? "The program file name is empty." : `Not a file name: ${JSON.stringify(file)}.`,
      "Give the path of a .ult file, for example: ultron check examples/hello.ult",
    );
  }
  const abs = resolve(cwd, file);
  let isFile = false;
  try {
    isFile = statSync(abs).isFile();
  } catch {
    throw new FileProblem(
      `ultron: no such file: ${abs}`,
      "Check the name and the folder; a relative path starts in the current folder.",
    );
  }
  if (!isFile)
    throw new FileProblem(`ultron: not a file: ${abs} (it is a folder)`, "Give the path of a .ult file inside it.");
  if (!/\.ult$/i.test(abs)) {
    throw new FileProblem(
      `ultron: not a .ult file: ${abs}`,
      "ultron runs Vision programs, whose files end in .ult; rename the file or pick another one.",
    );
  }
  return abs;
}

export interface Built {
  program?: ProgramIR;
  classes: Record<string, ClassIR>;
  enums: Record<string, string[]>;
  schemas: { docs: Record<string, JsonSchema>; types: Record<string, JsonSchema> };
  result: CompileResult;
}

export interface Loaded {
  /** Printable error lines; any error means exit 2. */
  errors: string[];
  warnings: string[];
  /** Set only when there are no errors. */
  built?: Built;
}

function put<T>(rec: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(rec, key, { value, enumerable: true, writable: true, configurable: true });
}

/** One loaded file. It is also the checker's view of the module (a `LoadedModule`: file, ast, imports). */
interface Source {
  file: string;
  ast: Module;
  /** The loaded module each `import` line resolved to (T28): the checker's only source for imported names. */
  imports: Source[];
}

/** What the loader resolved for a module it loaded: its imports and the implicit prelude (std/core.ult). */
export interface LoadedImports {
  imports: readonly LoadedModule[];
  prelude: LoadedModule;
}

/** Keyed by the AST object the loader parsed (one per file), like the compiler's module sets. */
const LOADED = new WeakMap<object, LoadedImports>();

/**
 * T28: the modules `ast`'s imports resolved to (relative to the importing file, else to the project root,
 * decision 49) and the prelude, as loadProject loaded them: the same text and the same files that are compiled.
 * Undefined for an AST loadProject did not load.
 */
export function loadedImportsOf(ast: Module): LoadedImports | undefined {
  return LOADED.get(ast);
}

/**
 * Parses `file` and, depth first, every file it imports (`import "x.ult"`, relative to the importing file), each as
 * its own module. Dependencies come before the files that import them; a file reached twice loads once. A cycle,
 * a missing file or a path outside the project root is an error line naming the importing file.
 */
function loadSources(root: string, file: string, add: (severity: string, line: string) => void): Source[] | undefined {
  const rootCanon = canonical(root, ".");
  const done = new Map<string, Source>();
  const stack: string[] = [];
  const order: Source[] = [];
  let failed = false;
  const visit = (abs: string, text: string, key: string): Source => {
    stack.push(key);
    const parsed = parseString(text, abs);
    for (const d of parsed.diagnostics) add(d.severity, `${abs}:${d.line}:${d.column}: ${d.severity}: ${d.message}`);
    if (parsed.diagnostics.some((d) => d.severity === "error")) failed = true;
    const targets: string[] = [];
    for (const imp of parsed.ast.imports ?? []) {
      // Relative to the importing file; when no such file exists, relative to the project root (T17, decision 49:
      // `import "std/sdlc.ult"` from examples/sdlc/sdlc.ult finds <root>/std/sdlc.ult).
      let c = canonical(dirname(abs), imp.path);
      if (c.ok && !isFile(c.abs)) {
        const fromRoot = canonical(root, imp.path);
        if (fromRoot.ok && isFile(fromRoot.abs)) c = fromRoot;
      }
      if (c.ok) targets.push(c.key);
      const where = `${abs}: error: import ${JSON.stringify(imp.path)}`;
      if (!c.ok) {
        add("error", `${where}: ${c.reason} [import-path]`);
        failed = true;
        continue;
      }
      if (!rootCanon.ok || !isWithin(c.key, rootCanon.key)) {
        add("error", `${where} is outside the project root ${root} [import-outside-root]`);
        failed = true;
        continue;
      }
      if (stack.includes(c.key)) {
        add("error", `${where} closes an import cycle [import-cycle]`);
        failed = true;
        continue;
      }
      if (done.has(c.key)) continue;
      // T29: an import of the prelude file itself (any spelling, link or junction) is already loaded.
      if (isPrelude(c.abs)) continue;
      let next: string;
      try {
        if (!statSync(c.abs).isFile()) throw new Error("not a file");
        next = readText(c.abs);
      } catch {
        add("error", `${where}: no such file ${c.abs} [import-missing]`);
        failed = true;
        continue;
      }
      visit(c.abs, next, c.key);
    }
    stack.pop();
    // Every import that did not fail is loaded by now (depth first). A target with no module is dropped.
    const src: Source = { file: abs, ast: parsed.ast as Module, imports: targets.flatMap((k) => done.get(k) ?? []) };
    done.set(key, src);
    order.push(src);
    return src;
  };
  const main = canonical(root, file);
  visit(file, readText(file), main.ok ? main.key : foldKey(file));
  return failed ? undefined : order;
}

/** T29: true when `p` is the prelude file std/core.ult itself (real file identity, not the spelling); a copy is not. */
export function isPrelude(p: string): boolean {
  return sameFile(p, CORE_PATH);
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function readText(file: string): string {
  return readFileSync(file, "utf8").replace(new RegExp(`^${BOM}`), "");
}

/**
 * Parses, compiles and (with `check`) checks `file`. std/core.ult, every import and the file are separate modules
 * (each its own document, so a `package` line stays first and every line is its own file's). Never writes anything.
 */
export async function loadProject(root: string, file: string, check?: CheckFn): Promise<Loaded> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const add = (severity: string, line: string) => (severity === "error" ? errors : warnings).push(line);

  const coreAst = parseString(core(), CORE_PATH);
  for (const d of coreAst.diagnostics) {
    add(d.severity, `${CORE_PATH}:${d.line}:${d.column}: ${d.severity}: ${d.message}`);
  }
  // T29: when the user's file is the prelude itself, it is the one module (parsed once, as the prelude).
  const sources = isPrelude(file) ? [] : loadSources(root, file, add);
  if (!sources || errors.length > 0) return { errors, warnings };

  const modules = [coreAst.ast as Module, ...sources.map((s) => s.ast)];
  // std/core.ult lives outside the project; its classes keep their own package, "std".
  const result = compileModules(modules, { root, modulePackage: (m) => (m === modules[0] ? STD_PACKAGE : undefined) });
  for (const d of result.diagnostics) {
    const about = d.name ? ` (${d.name})` : "";
    add(d.severity, `${file}: ${d.severity}: ${d.message}${about} [${d.code}]`);
  }
  if (check) {
    // T28: every loaded module once (dependencies first, the user's file last); T03 checks only the module it is
    // given. The implicit std/core.ult is not a loaded module. A line printed twice (same file, place, rule) once.
    // The checker gets what was loaded here (loadedImportsOf), so it judges exactly the modules compiled above.
    const prelude: Source = { file: CORE_PATH, ast: coreAst.ast as Module, imports: [] };
    for (const src of [prelude, ...sources]) LOADED.set(src.ast, { imports: src.imports, prelude });
    const printed = new Set<string>();
    // T29 + T28: when the user's file IS the prelude, it is the one module to check, under the path the user gave.
    const checked: Source[] = isPrelude(file) ? [{ ...prelude, file }] : sources;
    for (const src of checked) {
      for (const d of check(src.ast, src.file)) {
        const where = d.file ?? src.file;
        const at = d.line === undefined ? where : `${where}:${d.line}:${d.column ?? 1}`;
        const line = `${at}: ${d.severity}: ${d.message} [${d.code}]`;
        if (printed.has(line)) continue;
        printed.add(line);
        add(d.severity, line);
      }
    }
  }
  if (errors.length > 0) return { errors, warnings };

  const all = moduleSet(modules);
  const classes: Record<string, ClassIR> = {};
  for (const c of result.classes) put(classes, c.name, c);
  const enums: Record<string, string[]> = {};
  for (const d of all.decls) {
    if (d.$type === "Enum") put(enums, d.name, [...d.values]);
  }
  const set = compileSchemas(all);
  const built: Built = { classes, enums, schemas: { docs: set.docs, types: set.types }, result };
  if (result.program) built.program = result.program;
  return { errors, warnings, built };
}
