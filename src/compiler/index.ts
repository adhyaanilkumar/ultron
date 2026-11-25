// The Vision compiler (spec 5.1, 5.2): AST -> ClassIR / ProgramIR, contract.json and A2A card.json, written to
// `<root>/.ultron/build/`. `compile` never throws on a bad program; problems come back as diagnostics.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Module } from "../language/generated/ast.js";
import { ClassCompiler } from "./classes.js";
import { cardOf, contractOf } from "./contract.js";
import type { AgentCard, ClassIR, CompileDiagnostic, Contract, ProgramIR } from "./ir.js";
import { compileProgram, Diagnostics } from "./program.js";

export { NATIVE_METHOD_ERRORS, PROMPT_METHOD_ERRORS } from "./contract.js";
export * from "./ir.js";

export interface CompileOptions {
  /**
   * Project root. A module without a `package` line gets the package of its file's directory relative to
   * `root`, with "/" separators ("." for the root itself), so the build never holds an absolute path.
   */
  root?: string;
  /** Explicit package for a module without a `package` line; wins over `root`. */
  package?: string;
}

export interface CompileResult {
  /** One per `agent`, in source order (abstract ones too). */
  classes: ClassIR[];
  /** The module's `program`, if any (V0: at most one). */
  program?: ProgramIR;
  /** One per concrete class, keyed by class name. */
  contracts: Record<string, Contract>;
  /** One A2A Agent Card per concrete class, keyed by class name. */
  cards: Record<string, AgentCard>;
  diagnostics: CompileDiagnostic[];
}

export function compile(module: Module, options: CompileOptions = {}): CompileResult {
  const diags = new Diagnostics();
  const result: CompileResult = { classes: [], contracts: {}, cards: {}, diagnostics: diags.list };
  try {
    const pkg = packageOf(module, options, diags);
    result.classes = new ClassCompiler(module, pkg, diags).all();
    for (const ir of result.classes) {
      if (!ir.instantiable) continue;
      result.contracts[ir.name] = contractOf(ir);
      result.cards[ir.name] = cardOf(ir);
    }
    const programs = module.decls.filter((d) => d.$type === "Program");
    if (programs.length > 1) {
      diags.error("multiple-programs", "A module may declare at most one program in V0.", programs[1]?.name);
    }
    if (programs[0]) result.program = compileProgram(programs[0], module, diags);
  } catch (err) {
    diags.error("internal", `Internal compiler failure: ${err instanceof Error ? err.message : String(err)}`);
  }
  return result;
}

/**
 * Several parsed modules (each its own Langium document) as one program: library modules first, the main module
 * last. The view holds every module's decls; the main module gives the package line and the file (for the
 * root rule), and its program is the one compiled. Each module keeps its own document, so diagnostic positions
 * stay in their own files. T16 uses it for `std/core.vis` + imports + the user's file.
 */
export function moduleSet(modules: readonly Module[]): Module {
  const main = modules[modules.length - 1];
  if (!main) throw new Error("moduleSet needs at least one module");
  if (modules.length === 1) return main;
  return {
    $type: "Module",
    ...(main.pkg !== undefined ? { pkg: main.pkg } : {}),
    imports: [],
    decls: modules.flatMap((m) => m.decls),
    $document: main.$document,
  } as unknown as Module;
}

/** `compile` over `moduleSet(modules)`. */
export function compileModules(modules: readonly Module[], options: CompileOptions = {}): CompileResult {
  return compile(moduleSet(modules), options);
}

/** Spec 3.1: the `package` line, else the file's directory relative to `root`. Never silently empty. */
function packageOf(module: Module, options: CompileOptions, diags: Diagnostics): string {
  if (module.pkg) return module.pkg;
  if (options.package !== undefined) return options.package;
  const file = module.$document?.uri.fsPath;
  if (options.root !== undefined && file !== undefined) {
    const rel = relative(options.root, dirname(file));
    if (rel === "") return ".";
    if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)) return rel.split(sep).join("/");
    diags.error("package-outside-root", "The file is outside the project root, so it has no default package.");
    return "";
  }
  diags.warn(
    "no-package",
    "No package line and no root to take the file's directory from: every such file shares one package.",
  );
  return "";
}

/**
 * Writes `<root>/.ultron/build/`: `<Class>.json` for every class, `<Class>/contract.json` and
 * `<Class>/card.json` for concrete classes, `program.json` if there is a program. Returns the paths written.
 */
export async function writeBuild(root: string, result: CompileResult): Promise<string[]> {
  const seen = new Map<string, string>();
  for (const ir of result.classes) {
    const other = seen.get(ir.name.toLowerCase());
    if (other !== undefined) {
      throw new Error(`Refusing to write the build: classes ${other} and ${ir.name} differ only in case.`);
    }
    seen.set(ir.name.toLowerCase(), ir.name);
  }
  const build = join(root, ".ultron", "build");
  await mkdir(build, { recursive: true });
  const written: string[] = [];
  const emit = async (path: string, value: unknown) => {
    await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    written.push(path);
  };
  for (const ir of result.classes) {
    await emit(join(build, `${ir.name}.json`), ir);
    const contract = result.contracts[ir.name];
    const card = result.cards[ir.name];
    if (contract || card) await mkdir(join(build, ir.name), { recursive: true });
    if (contract) await emit(join(build, ir.name, "contract.json"), contract);
    if (card) await emit(join(build, ir.name, "card.json"), card);
  }
  if (result.program) await emit(join(build, "program.json"), result.program);
  return written;
}
