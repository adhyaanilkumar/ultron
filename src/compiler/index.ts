// The Vision compiler (spec 5.1, 5.2): AST -> ClassIR / ProgramIR, contract.json and A2A card.json, written to
// `<root>/.ultron/build/`. `compile` never throws on a bad program; problems come back as diagnostics.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Module } from "../language/generated/ast.js";
import { ClassCompiler } from "./classes.js";
import { cardOf, contractOf } from "./contract.js";
import type { AgentCard, ClassIR, CompileDiagnostic, Contract, ProgramIR } from "./ir.js";
import { compileProgram, Diagnostics } from "./program.js";

export { NATIVE_METHOD_ERRORS, PROMPT_METHOD_ERRORS } from "./contract.js";
export * from "./ir.js";

export interface CompileOptions {
  /** Package for a module without a `package` line (spec 3.1: the CLI passes the file's directory). */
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
    const pkg = module.pkg ?? options.package ?? "";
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
 * Writes `<root>/.ultron/build/`: `<Class>.json` for every class, `<Class>/contract.json` and
 * `<Class>/card.json` for concrete classes, `program.json` if there is a program. Returns the paths written.
 */
export async function writeBuild(root: string, result: CompileResult): Promise<string[]> {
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
