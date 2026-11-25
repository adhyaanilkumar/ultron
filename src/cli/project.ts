// T16 source loading (spec 3.1, 5.2): `std/core.vis` is implicit, so the CLI parses core + the user's file as one
// text and maps every diagnostic line back into the file it came from. Then T05 compiles it (root = the cwd) and
// T03's checker, when given, runs on a module without parse errors.
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type ClassIR, type CompileResult, compile, type ProgramIR } from "../compiler/index.js";
import { compileSchemas, type JsonSchema } from "../compiler/schema.js";
import { type Module, parseString } from "../language/parse.js";
import { UsageError } from "./args.js";

export interface CheckDiagnostic {
  severity: "error" | "warning";
  code: string;
  message: string;
  line?: number;
  column?: number;
}

/**
 * T03's checker: a pure function over the user's parsed module (its own lines, without std/core.vis) and the
 * absolute file path. Diagnostic lines are lines of that file. T03 resolves core names itself.
 */
export type CheckFn = (ast: Module, file: string) => CheckDiagnostic[];

export const CORE_PATH = fileURLToPath(new URL("../../std/core.vis", import.meta.url));
const BOM = String.fromCodePoint(0xfeff);

let coreText: string | undefined;
function core(): string {
  coreText ??= readFileSync(CORE_PATH, "utf8").replace(new RegExp(`^${BOM}`), "");
  return coreText;
}

/** Lines that std/core.vis (plus the joining newline) takes before the user's file in the combined text. */
export function coreLineCount(): number {
  return core().split("\n").length;
}

/** The absolute path of `file` (relative to `cwd`); a missing file or a folder is a usage error. */
export function resolveSource(cwd: string, file: string): string {
  if (file === "" || file.includes("\0")) throw new UsageError(`not a file name: ${JSON.stringify(file)}.`);
  const abs = resolve(cwd, file);
  let isFile = false;
  try {
    isFile = statSync(abs).isFile();
  } catch {
    throw new UsageError(`no such file: ${abs}`);
  }
  if (!isFile) throw new UsageError(`not a file: ${abs}`);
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

/** Parses, compiles and (with `check`) checks `file`. Never writes anything. */
export async function loadProject(root: string, file: string, check?: CheckFn): Promise<Loaded> {
  const text = readFileSync(file, "utf8").replace(new RegExp(`^${BOM}`), "");
  const errors: string[] = [];
  const warnings: string[] = [];
  const add = (severity: string, line: string) => (severity === "error" ? errors : warnings).push(line);
  const at = (line: number | undefined, column: number | undefined) =>
    line === undefined ? file : `${file}:${line}:${column ?? 1}`;

  // 1. The user's file alone: parse diagnostics and T03's checker see the user's own lines.
  const own = parseString(text, file);
  for (const d of own.diagnostics) add(d.severity, `${at(d.line, d.column)}: ${d.severity}: ${d.message}`);
  if (errors.length > 0) return { errors, warnings };

  // 2. core + file as one module for the compiler (std/core.vis is implicit); lines mapped back just in case.
  const offset = coreLineCount();
  const { ast, diagnostics } = parseString(`${core()}\n${text}`, file);
  for (const d of diagnostics) {
    const where = d.line > offset ? at(d.line - offset, d.column) : `${CORE_PATH}:${d.line}:${d.column}`;
    add(d.severity, `${where}: ${d.severity}: ${d.message}`);
  }
  if (errors.length > 0) return { errors, warnings };

  const result = compile(ast, { root });
  for (const d of result.diagnostics) {
    const about = d.name ? ` (${d.name})` : "";
    add(d.severity, `${file}: ${d.severity}: ${d.message}${about} [${d.code}]`);
  }
  if (check) {
    for (const d of check(own.ast, file)) {
      add(d.severity, `${at(d.line, d.column)}: ${d.severity}: ${d.message} [${d.code}]`);
    }
  }
  if (errors.length > 0) return { errors, warnings };

  const classes: Record<string, ClassIR> = {};
  for (const c of result.classes) put(classes, c.name, c);
  const enums: Record<string, string[]> = {};
  for (const d of ast.decls) {
    if (d.$type === "Enum") put(enums, d.name, [...d.values]);
  }
  const set = compileSchemas(ast);
  const built: Built = { classes, enums, schemas: { docs: set.docs, types: set.types }, result };
  if (result.program) built.program = result.program;
  return { errors, warnings, built };
}
