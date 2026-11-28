// T09 acceptance helpers (not a test file). Written by the independent tester before any code exists.
// Developers never edit this file. The expected API is in README.md next to this file.
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect } from "vitest";
import { type ClassIR, compile } from "../../../src/compiler/index.js";
import { parseString } from "../../../src/language/parse.js";
import type { SessionCall, SessionResult, SessionRunner } from "../../../src/session/index.js";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// ---------------------------------------------------------------------------------------------
// Expected API, typed locally so this red-first file type-checks before src/runtime/ exists.
export interface ObjectRef {
  class: string;
  id: string;
  dir: string;
  sessionId: string | null;
}
export interface NewObjectOptions {
  root: string;
  classIr: ClassIR;
  args: Record<string, unknown>;
  factory?: string;
  id?: string;
  runner: SessionRunner;
  allowApiKey?: boolean;
}
export interface ObjectsApi {
  newObject(o: NewObjectOptions): Promise<ObjectRef>;
  chooseConstructor(
    classIr: ClassIR,
    args: Record<string, unknown>,
    factory?: string,
  ): { index: number; name?: string };
  classHash(classIr: ClassIR): string;
  ObjectError: new (...a: never[]) => Error;
}
export type NativeImpl = (self: ObjectRef, args: Record<string, unknown>) => unknown;
export interface NativeRegistryLike {
  register(className: string, method: string, impl: NativeImpl): void;
  get(className: string, method: string): NativeImpl | undefined;
  invoke(classIr: ClassIR, self: ObjectRef, method: string, args: Record<string, unknown>): Promise<unknown>;
}
export interface NativesApi {
  NativeRegistry: new () => NativeRegistryLike;
}

/** Loads modules by file URL so a missing module fails the test, not `tsc` (lesson T05-tester-1). */
async function load<T>(...segments: string[]): Promise<T> {
  const url = pathToFileURL(join(REPO, ...segments)).href;
  return (await import(/* @vite-ignore */ url)) as T;
}
export const loadObjects = () => load<ObjectsApi>("src", "runtime", "objects.ts");
export const loadNatives = () => load<NativesApi>("src", "runtime", "natives.ts");

// ---------------------------------------------------------------------------------------------
// ultron sources compiled with the real T05 compiler.

export const SOURCE = `package team
enum Tone { plain, formal }
type Report {
  score: number
}
doc Spec {
  title: text
}
abstract agent Base {
  model: "sonnet"
  tools: ["Read", "Write"]
  prompt: """Base."""
  protected state findings: markdown at "findings.md"
  protected state log: markdown at "logs/log.md"
  abstract go(x: text) -> text
}
agent Writer extends Base {
  private state notes: markdown = "hello notes"
  public state report: Report
  public state spec: Spec
  private state count: number = 3
  constructor(rules: text) """Load {{rules}}"""
  constructor fromFile(rulesFile: uri) """Read {{rulesFile}}"""
  constructor(tone: Tone, level?: number)
  override go(x: text) -> text """Go {{x}}"""
  native ping(n: number) -> number
}
agent Echo extends Writer { }
agent Plain {
  model: "haiku"
  tools: ["Read"]
}
agent Pick {
  model: "haiku"
  tools: ["Read"]
  constructor(x: text) """A {{x}}"""
  constructor byNumber(x?: number, y?: text) """B"""
}
agent Twin {
  model: "haiku"
  tools: ["Read"]
  constructor(x: text) """A {{x}}"""
  constructor other(x?: text, y?: number) """B"""
}
`;

/** Stand-in for std/core.ult (T14), as in T05's helpers. */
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

export function compileClasses(source: string): Record<string, ClassIR> {
  const { ast, diagnostics } = parseString(source, "memory.ult");
  expect(diagnostics, `test source must parse: ${JSON.stringify(diagnostics)}`).toEqual([]);
  const result = compile(ast, { package: "team" });
  const errors = result.diagnostics.filter((d) => d.severity === "error");
  expect(errors, "test source must compile").toEqual([]);
  const out: Record<string, ClassIR> = {};
  for (const c of result.classes) out[c.name] = c;
  return out;
}

export function reviewersClasses(): Record<string, ClassIR> {
  return compileClasses(`${STD_STUB}\n${readFileSync(join(REPO, "examples", "reviewers.ult"), "utf8")}`);
}

/** Deep copy, so tests can tamper with an IR without touching the shared one. */
export function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

// ---------------------------------------------------------------------------------------------
// Fake SessionRunner (T06 interface). Records calls and what the object dir held at call time.

export interface RecordedCall {
  call: SessionCall;
  /** object.json text present when the call started, or null. */
  objectJsonAtCall: string | null;
}

export class FakeRunner implements SessionRunner {
  readonly calls: RecordedCall[] = [];
  private n = 0;
  constructor(
    private readonly respond: (c: SessionCall, n: number) => SessionResult | Promise<SessionResult> = (_c, n) =>
      ok(`sess-${n}`),
  ) {}
  async call(c: SessionCall): Promise<SessionResult> {
    let objectJsonAtCall: string | null = null;
    try {
      objectJsonAtCall = readFileSync(join(c.objectDir, "object.json"), "utf8");
    } catch {
      objectJsonAtCall = null;
    }
    this.calls.push({ call: structuredClone(c), objectJsonAtCall });
    this.n += 1;
    return this.respond(c, this.n);
  }
}

export function ok(sessionId: string): SessionResult {
  return { sessionId, subtype: "success", errors: [], costUsd: 0, turns: 1 };
}

// ---------------------------------------------------------------------------------------------
// Temp project roots (with a space in the name, like the owner's user folder) and dir listings.

const temps: string[] = [];
export function tempRoot(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron T09 ")));
  temps.push(dir);
  return dir;
}
export function cleanTemps(): void {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
}

/** Every file and dir under `dir`, relative with "/" separators, sorted; dirs end with "/". */
export function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const entry of readdirSync(d)) {
      const full = join(d, entry);
      const rel = relative(dir, full).split(sep).join("/");
      if (statSync(full).isDirectory()) {
        out.push(`${rel}/`);
        walk(full);
      } else out.push(rel);
    }
  };
  walk(dir);
  return out.sort();
}

/** Awaits `p` and returns the thrown error's `code` (fails the test if `p` resolves). */
export async function codeOf(p: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (err) {
    expect(err, "should be an Error").toBeInstanceOf(Error);
    return String((err as { code?: unknown }).code);
  }
  throw new Error("expected a rejection, but it resolved");
}

export const ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
