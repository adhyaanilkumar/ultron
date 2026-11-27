// The ultron compiler (spec 5.1, 5.2): AST -> ClassIR / ProgramIR, contract.json and A2A card.json, written to
// `<root>/.ultron/build/`. `compile` never throws on a bad program; problems come back as diagnostics.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Module } from "../language/generated/ast.js";
import { ClassCompiler } from "./classes.js";
import { cardOf, contractOf } from "./contract.js";
import { checkDuplicates } from "./duplicates.js";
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
  /**
   * For a module set (`compileModules`): a fixed package for some modules (T16 gives `std/core.ult` "std").
   * Undefined for a module means its own `package` line, else its folder relative to `root`.
   */
  modulePackage?: (module: Module) => string | undefined;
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
    checkDuplicates(module, diags);
    // Each declaration takes the package of the module it was written in (spec 3.1), so an imported class keeps
    // its own package and `protected` stays per package (decision 19).
    const packages = new Map<Module, string>();
    const pkgOf = (m: Module): string => {
      let pkg = packages.get(m);
      if (pkg === undefined) {
        pkg = options.modulePackage?.(m) ?? packageOf(m, options, diags);
        packages.set(m, pkg);
      }
      return pkg;
    };
    const ownerOf = (decl: Module["decls"][number]): Module => {
      const c = decl.$container as Module | undefined;
      return c && c.$type === "Module" ? c : module;
    };
    result.classes = new ClassCompiler(module, pkgOf(SETS.has(module) ? lastOf(module) : module), diags, (agent) =>
      pkgOf(ownerOf(agent)),
    ).all();
    for (const ir of result.classes) {
      if (!ir.instantiable) continue;
      result.contracts[ir.name] = contractOf(ir);
      result.cards[ir.name] = cardOf(ir);
    }
    const programs = module.decls.filter((d) => d.$type === "Program");
    if (programs.length > 1) {
      diags.error(
        "multiple-programs",
        "A program has exactly one entry point (`main` or `program`), counting the files it imports.",
        programs[1]?.name,
      );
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
 * stay in their own files. T16 uses it for `std/core.ult` + imports + the user's file.
 */
export function moduleSet(modules: readonly Module[]): Module {
  const main = modules[modules.length - 1];
  if (!main) throw new Error("moduleSet needs at least one module");
  if (modules.length === 1) return main;
  const view = {
    $type: "Module",
    ...(main.pkg !== undefined ? { pkg: main.pkg } : {}),
    imports: [],
    decls: modules.flatMap((m) => m.decls),
    $document: main.$document,
  } as unknown as Module;
  SETS.set(view, main);
  return view;
}

/** Module-set views and their main module: a view has no package of its own, each decl uses its module's. */
const SETS = new WeakMap<Module, Module>();

function lastOf(view: Module): Module {
  return SETS.get(view) ?? view;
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
