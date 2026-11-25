// T14 acceptance helpers (not a test file). Written by the independent tester before any T14 code exists.
// Developers never edit this file. The expected API is in README.md next to this file.
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { expect } from "vitest";
import { parse as parseYaml } from "yaml";
import { type ClassIR, type CompileResult, compile } from "../../../src/compiler/index.js";
import { compileSchemas, type JsonSchema, type SchemaSet } from "../../../src/compiler/schema.js";
import { parseString, type VisionAst } from "../../../src/language/parse.js";
import { NativeRegistry } from "../../../src/runtime/natives.js";
import { newObject, type ObjectRef } from "../../../src/runtime/objects.js";
import type { SessionRunner } from "../../../src/session/index.js";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const CORE_PATH = join(REPO, "std", "core.vis");

// ------------------------------------------------------------------ the API under test (loaded by URL)

export interface Schemas {
  docs: Record<string, JsonSchema>;
  types: Record<string, JsonSchema>;
}

export interface GateOptions {
  root: string;
  classes: Record<string, ClassIR>;
  schemas: Schemas;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  signal?: AbortSignal;
}

export interface GatePausedLike extends Error {
  exitCode: number;
  subject: string;
  ask?: string;
}

export interface GatesApi {
  EXIT_PAUSED: number;
  GatePaused: new (...a: never[]) => GatePausedLike;
  registerGates(registry: NativeRegistry, options: GateOptions): void;
}

/** Loads src/std/natives.ts by file URL so a missing module fails the test, not `tsc` (lesson T05-tester-1). */
export async function loadGates(): Promise<GatesApi> {
  const url = pathToFileURL(join(REPO, "src", "std", "natives.ts")).href;
  return (await import(/* @vite-ignore */ url)) as GatesApi;
}

// ------------------------------------------------------------------ Vision sources

export function readCore(): string {
  return readFileSync(CORE_PATH, "utf8");
}

export function parseOk(source: string, path = "memory.vis"): VisionAst {
  const { ast, diagnostics } = parseString(source, path);
  expect(diagnostics, `source must parse: ${JSON.stringify(diagnostics)}`).toEqual([]);
  return ast;
}

export interface Compiled {
  ast: VisionAst;
  result: CompileResult;
  classes: Record<string, ClassIR>;
  schemas: SchemaSet;
}

/** Parses and compiles `source` (package "team"); asserts no parse or compile errors. */
export function compileOk(source: string): Compiled {
  const ast = parseOk(source);
  const result = compile(ast, { package: "team" });
  const errors = result.diagnostics.filter((d) => d.severity === "error");
  expect(errors, "source must compile without errors").toEqual([]);
  const classes: Record<string, ClassIR> = {};
  for (const c of result.classes) classes[c.name] = c;
  return { ast, result, classes, schemas: compileSchemas(ast) };
}

/** A user module that has docs, a struct and plain markdown state, for AutoGate. Uses Verdict from core. */
export const WRITER_SOURCE = `
type Summary {
  title: text
  score: number
}
doc Spec {
  title: text
  status: Verdict
}
agent Writer {
  model: "haiku"
  tools: ["Read", "Write"]
  public state spec: Spec at "spec.md"
  public state summary: Summary
  public state notes: markdown at "notes.md"
  private state secret: Spec at "secret.md"
}
`;

// ------------------------------------------------------------------ JSON Schema checks (Ajv 2020 + formats)

type FormatsPlugin = (ajv: Ajv2020) => Ajv2020;
const addFormats: FormatsPlugin =
  (addFormatsModule as unknown as { default?: FormatsPlugin }).default ??
  (addFormatsModule as unknown as FormatsPlugin);

export function validator(schema: JsonSchema): (v: unknown) => boolean {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const fn = ajv.compile(schema);
  return (v: unknown) => fn(v) === true;
}

// ------------------------------------------------------------------ streams

/** A readable stream that holds `text` and then ends (EOF). */
export function scripted(text: string): PassThrough {
  const s = new PassThrough();
  s.end(text);
  return s;
}

/** A readable stream that holds `text` and stays open: more may come, EOF never does unless ended. */
export function openStream(text = ""): PassThrough {
  const s = new PassThrough();
  if (text) s.write(text);
  return s;
}

/** A writable sink; `text()` returns everything written so far as one string. */
export function sink(): Writable & { text(): string } {
  const chunks: string[] = [];
  const w = new Writable({
    write(chunk: Buffer | string, _enc, cb) {
      chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      cb();
    },
  });
  return Object.assign(w, { text: () => chunks.join("") });
}

/** Races `p` against a timer; resolves "pending" if `p` has not settled after `ms`. */
export async function settledWithin<T>(
  p: Promise<T>,
  ms: number,
): Promise<{ state: "fulfilled"; value: T } | { state: "rejected"; error: unknown } | { state: "pending" }> {
  let timer: NodeJS.Timeout | undefined;
  const pending = new Promise<{ state: "pending" }>((r) => {
    timer = setTimeout(() => r({ state: "pending" }), ms);
  });
  const settled = p.then(
    (value) => ({ state: "fulfilled" as const, value }),
    (error: unknown) => ({ state: "rejected" as const, error }),
  );
  try {
    return await Promise.race([settled, pending]);
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------------ files

export function tempRoot(prefix = "t14-"): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

export function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** All `.md` files under `dir` (recursive), as absolute paths, sorted. */
export function markdownFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".md")) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

/** Splits a markdown doc into its YAML frontmatter (parsed) and body. Throws if there is no frontmatter. */
export function readDoc(path: string): { frontmatter: unknown; body: string; text: string } {
  const text = readFileSync(path, "utf8");
  // The closing fence is a whole `---` line (round 1: a comment holding ` --- ` mid-line cut the old match).
  const m = /^---\r?\n(?:([\s\S]*?)\r?\n)?---\r?(?:\n|$)/.exec(text);
  if (!m) throw new Error(`${path} has no YAML frontmatter`);
  return { frontmatter: parseYaml(m[1] ?? "") ?? {}, body: text.slice(m[0].length), text };
}

// ------------------------------------------------------------------ objects

/** A session runner that must never be called: gates are natives and need no Agent SDK session. */
export const noSession: SessionRunner & { calls: number } = {
  calls: 0,
  async call() {
    noSession.calls++;
    throw new Error("T14: a gate must not start an Agent SDK session");
  },
};

/** `new <cls>(args) as id` with the real T09 runtime. */
export function make(
  root: string,
  c: Compiled,
  cls: string,
  args: Record<string, unknown> = {},
  id?: string,
): Promise<ObjectRef> {
  const classIr = c.classes[cls];
  if (!classIr) throw new Error(`no class ${cls}; have ${Object.keys(c.classes).join(", ")}`);
  return newObject({ root, classIr, args, runner: noSession, ...(id !== undefined ? { id } : {}) });
}

/** `vis://<Class>/<id>/<access>/<path>` for an object. */
export function refOf(o: ObjectRef, access: string, path: string): string {
  return `vis://${o.class}/${o.id}/${access}/${path}`;
}

export interface World {
  root: string;
  c: Compiled;
  registry: NativeRegistry;
  out: ReturnType<typeof sink>;
  api: GatesApi;
  /** Calls `approve` on a gate object through the registry, as the interpreter would. */
  approve(gate: ObjectRef, args: Record<string, unknown>): Promise<unknown>;
}

/**
 * Compiles core.vis + `extra`, builds a registry with `registerGates`, and returns helpers. `input` is the
 * HumanGate stdin; output is captured in `out`.
 */
export async function world(
  input: NodeJS.ReadableStream,
  extra = WRITER_SOURCE,
  opts: { signal?: AbortSignal; core?: string } = {},
): Promise<World> {
  const api = await loadGates();
  const c = compileOk(`${opts.core ?? readCore()}\n${extra}`);
  const root = tempRoot();
  const out = sink();
  const registry = new NativeRegistry();
  api.registerGates(registry, {
    root,
    classes: c.classes,
    schemas: { docs: c.schemas.docs, types: c.schemas.types },
    input,
    output: out,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  return {
    root,
    c,
    registry,
    out,
    api,
    approve(gate, args) {
      const classIr = c.classes[gate.class];
      if (!classIr) throw new Error(`no class ${gate.class}`);
      return registry.invoke(classIr, gate, "approve", args);
    },
  };
}

// ------------------------------------------------------------------ text checks

/** Code points that lint-chars (L14, L15) forbids, except TAB/LF/CR. Mirrors scripts/lint-chars.mjs. */
export function badChars(s: string): number[] {
  const invisible = new Set([0x00ad, 0x180e, 0x200b, 0x200c, 0x200d, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0xfeff]);
  const bidi = new Set([
    0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
  ]);
  const out: number[] = [];
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    const control =
      (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f);
    if (invisible.has(cp) || bidi.has(cp) || control || cp === 0x2028 || cp === 0x2029 || cp === 0xfffd) out.push(cp);
  }
  return out;
}

export const ESC = String.fromCodePoint(0x1b);
export const ZWSP = String.fromCodePoint(0x200b);
export const RLO = String.fromCodePoint(0x202e);
export const NUL = String.fromCodePoint(0x00);
export const BEL = String.fromCodePoint(0x07);
export const LSEP = String.fromCodePoint(0x2028);
