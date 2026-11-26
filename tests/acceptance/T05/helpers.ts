// T05 acceptance helpers: compile ultron source to ClassIR / ProgramIR, contract.json and card.json.
// Written by the independent tester before any implementation exists. Developers never edit this file.
//
// ---------------------------------------------------------------------------------------------
// Expected public API (implement to this contract), module `src/compiler/index.ts`:
//
//   export function compile(module: Module): CompileResult;   // never throws on a bad program
//   export interface CompileResult {
//     classes: ClassIR[];                        // one per `agent`, in source order (abstract ones too)
//     program?: ProgramIR;                       // the module's `program`, if any (V0: at most one)
//     contracts: Record<string, Contract>;       // one per concrete class, keyed by class name
//     cards: Record<string, AgentCard>;          // one per concrete class, keyed by class name
//     diagnostics: { code: string; message: string; name?: string }[];
//   }
//   export function writeBuild(root: string, result: CompileResult): Promise<string[]> | string[];
//     // writes under `<root>/.ultron/build/`:  <Class>.json (ClassIR, every class),
//     //   <Class>/contract.json and <Class>/card.json (concrete classes), program.json (if a program).
//     // Returns the absolute paths written. Output is deterministic: same input -> byte-identical files,
//     // no timestamps, no absolute paths.
//   export const ClassIRSchema: z.ZodType;  export const ProgramIRSchema: z.ZodType;   // Zod (v4)
//
// ClassIR (fields the tests read; more are allowed):
//   { name, package: string, abstract: boolean, instantiable: boolean (= !abstract),
//     extends?: string, chain: string[] (root ... self), implements: string[] (incl. inherited),
//     model?: string, tools: string[], skills: string[], mcps: string[], hooks: unknown[],
//     promptChain: { class: string; text: string }[]  (parent first; classes without `prompt:` add none),
//     prompt: string (promptChain texts joined in order),
//     state: { name, access: "public"|"protected"|"private", path: string, declaredIn: string,
//              schema: JsonSchema }[]   (parent fields first; path = `at` or <name>.md / <name>.json),
//     constructors: { name?: string; params: ParamIR[]; input: JsonSchema; prompt?: string }[],
//     methods: Record<string, MethodIR> }   // the vtable, inheritance resolved
//   MethodIR: { name, definedIn: string, abstract: boolean, native: boolean, prompt?: string,
//     params: { name: string; optional: boolean; schema: JsonSchema }[],
//     input: JsonSchema (closed object of the params), output: JsonSchema (T04 typeRefSchema of the result),
//     ensures: ExprIR[] }
//   Prompt texts have their `"""` delimiters stripped.
// Union order for skills/mcps/hooks: parent's entries first, then the child's new ones, no duplicates.
//
// ProgramIR: { name, params, binds: { interface: string; class: string }[], fns: unknown[], body: StmtIR[] }
//   StmtIR: { kind: "let", name, type?, value: ExprIR } | { kind: "match", ... } | { kind: "return", ... } | ...
//   ExprIR: { kind: "var", name } | { kind: "lit", value } | { kind: "call", receiver: ExprIR, method,
//     args: { name: string; value: ExprIR }[] } | { kind: "access", receiver, member } |
//     { kind: "new", class, factory?, args } | { kind: "fn", name, ... } | { kind: "binary" | "unary", ... } ...
//   `await approval(s, by: g, ask: q)` is desugared: no "approval" node is left; it becomes
//   { kind: "call", receiver: <g>, method: "approve", args: [{name: "subject", value: <s>}, {name: "ask", value: <q>}] }.
//
// Contract (contract.json): { class: string, tools: string[],
//   methods: Record<string, { input: JsonSchema; output: JsonSchema; errors: string[] }> }
//   input/output are T04 "validate"-mode schemas; errors lists the ErrorKinds the call may raise
//   (spec 4; at least "ContractViolation" for a prompt method).
// AgentCard (card.json), A2A 1.0 shape (a2a-protocol.org, checked 2026-11-25): name, description (non-empty),
//   version, capabilities (object), defaultInputModes / defaultOutputModes (arrays incl. "application/json"),
//   skills: one per vtable method: { id: <method>, name, description, tags: string[],
//   inputSchema, outputSchema }  (A2A has no standard schema field; these two keys are the ultron extension).
//
// std/core.vis does not exist yet (T14), so tests prepend STD_STUB below to the source text.
// ---------------------------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect } from "vitest";
import { parseString, type UltronAst } from "../../../src/language/parse.js";

export type Json = Record<string, unknown>;
export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** Stand-in for the parts of std/core.vis that reviewers.vis uses (Doc, Decision, Verdict, Gate). */
export const STD_STUB = `enum Verdict { approve, changes, reject, sendBack }
type Decision {
  verdict: Verdict
  comment: text
}
doc Doc { }
interface Gate {
  approve(subject: ref<Doc>, ask: text) -> Decision
}
`;

export interface CompileResult {
  classes: Json[];
  program?: Json;
  contracts: Record<string, Json>;
  cards: Record<string, Json>;
  diagnostics: { code: string; message: string; name?: string }[];
}

type SafeParse = { success: boolean };
export interface CompilerApi {
  compile(module: UltronAst): CompileResult;
  writeBuild(root: string, result: CompileResult): Promise<string[]> | string[];
  ClassIRSchema: { safeParse(v: unknown): SafeParse };
  ProgramIRSchema: { safeParse(v: unknown): SafeParse };
}

/**
 * Loads the compiler by URL so this red-first file does not break `tsc` (and T01's lint test) before
 * `src/compiler/index.ts` exists.
 */
export async function loadCompiler(): Promise<CompilerApi> {
  const url = pathToFileURL(join(REPO, "src", "compiler", "index.ts")).href;
  return (await import(/* @vite-ignore */ url)) as CompilerApi;
}

export function parseOk(source: string, path = "memory.vis"): UltronAst {
  const { ast, diagnostics } = parseString(source, path);
  expect(diagnostics, `test source must parse: ${JSON.stringify(diagnostics)}`).toEqual([]);
  return ast;
}

export function reviewersSource(): string {
  return `${STD_STUB}\n${readFileSync(join(REPO, "examples", "reviewers.vis"), "utf8")}`;
}

export function cls(result: CompileResult, name: string): Json {
  const found = result.classes.find((c) => c.name === name);
  expect(found, `no ClassIR named ${name}; have ${result.classes.map((c) => c.name).join(", ")}`).toBeDefined();
  return found as Json;
}

export function method(classIr: Json, name: string): Json {
  const methods = classIr.methods as Record<string, Json> | undefined;
  expect(methods?.[name], `${String(classIr.name)} has no vtable entry ${name}`).toBeDefined();
  return (methods as Record<string, Json>)[name] as Json;
}

export function errorsOf(result: CompileResult): CompileResult["diagnostics"] {
  return result.diagnostics.filter((d) => (d as { severity?: string }).severity !== "warning");
}

/**
 * Finds the first node (depth-first) whose properties match `pred`. Never follows `$` keys or Langium
 * cross-references (objects with `$refText`), and visits each object once: AST back-links form cycles.
 */
export function find(node: unknown, pred: (n: Json) => boolean, seen = new Set<object>()): Json | undefined {
  if (!node || typeof node !== "object" || seen.has(node)) return undefined;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = find(item, pred, seen);
      if (hit) return hit;
    }
    return undefined;
  }
  if ("$refText" in node) return undefined;
  if (pred(node as Json)) return node as Json;
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith("$")) continue;
    const hit = find(value, pred, seen);
    if (hit) return hit;
  }
  return undefined;
}
