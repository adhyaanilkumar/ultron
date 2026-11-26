// T11 acceptance helpers (not a test file). Written by the independent tester before any T11 code exists.
// Developers never edit this file. The expected API is in README.md next to this file.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect } from "vitest";
import { type ClassIR, compile, type ProgramIR } from "../../../src/compiler/index.js";
import { compileSchemas, type JsonSchema } from "../../../src/compiler/schema.js";
import type { EscalationInput, EscalationResult, Escalator } from "../../../src/escalation/index.js";
import type { Facts } from "../../../src/facts.js";
import { parseString } from "../../../src/language/parse.js";
import { NativeRegistry, type ObjectRef } from "../../../src/runtime/index.js";
import { FakeDriver, type FakeStep, SessionManager, type SessionRunner } from "../../../src/session/index.js";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// ------------------------------------------------------------------ the API under test (loaded by URL)

export interface Limits {
  maxSteps?: number;
  maxCallDepth?: number;
}

export interface RunProgramOptions {
  program: ProgramIR;
  classes: Record<string, ClassIR>;
  enums: Record<string, string[]>;
  args: Record<string, unknown>;
  root: string;
  workspaceRoot?: string;
  runDir: string;
  runner: SessionRunner;
  natives?: NativeRegistry;
  binds?: Record<string, string>;
  escalators?: Record<string, (target: ObjectRef) => Escalator>;
  allowApiKey?: boolean;
  limits?: Limits;
  log?: (line: string) => void;
}

export interface RunResult {
  value: unknown;
  escalations: EscalationResult[];
}

export interface InterpreterApi {
  runProgram(o: RunProgramOptions): Promise<RunResult>;
}

/** Loads src/runtime/interpreter.ts by URL so this red-first suite type-checks before T11 exists. */
export async function loadInterpreter(): Promise<InterpreterApi> {
  const url = pathToFileURL(join(REPO, "src", "runtime", "interpreter.ts")).href;
  const mod = (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
  if (typeof mod.runProgram !== "function") {
    throw new Error("src/runtime/interpreter.ts does not export runProgram (T11 not implemented yet)");
  }
  return mod as unknown as InterpreterApi;
}

// ------------------------------------------------------------------ ultron sources

/**
 * Shared declarations for the inline test programs. std/core.vis is T14's (built in parallel), so the parts
 * the tests need (Verdict, Decision, Doc, Gate, Escalator) are declared here.
 */
export const DECLS = `enum Tone { plain, formal }
enum Verdict { approve, changes, reject, sendBack }
type Decision {
  verdict: Verdict
  comment: text
}
doc Doc { }
doc Note {
  status: Tone
}
interface Gate {
  approve(subject: ref<Doc>, ask: text) -> Decision
}
interface Escalator { }
interface Worker {
  work(note: text, n: number) -> Decision
}
agent Rec {
  native note(x: text) -> text
  native count(n: number) -> number
}
agent StubGate implements Gate {
  native approve(subject: ref<Doc>, ask: text) -> Decision
}
agent StubEsc implements Escalator { }
agent NoEsc { }
agent Doer implements Worker {
  model: "haiku"
  tools: ["Read", "Write"]
  prompt: """You do small jobs."""
  work(note: text, n: number) -> Decision """Round {{n}}. Note: {{note}}"""
  write() -> Note """Write your note."""
}
agent Lazy implements Worker {
  model: "haiku"
  tools: ["Read"]
  prompt: """You do as little as you can."""
  work(note: text, n: number) -> Decision """Lazy round {{n}}. Note: {{note}}"""
}
agent Mute {
  model: "haiku"
  tools: ["Read"]
  quiet() -> Decision """Say nothing."""
}
`;

/** Stand-in for the parts of std/core.vis that reviewers.vis uses (as in T05's tests). */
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

/** A second Reviewer for the `--bind` override test, appended after reviewers.vis. */
export const LENIENT = `
agent LenientCritic extends Critic {
  constructor fromFile(rulesFile: uri) """Lenient rules in {{rulesFile}}."""
  override review(subject: ref<Doc>) -> Decision
    """Be lenient with {{subject}}."""
}
`;

export function helloSource(): string {
  return readFileSync(join(REPO, "examples", "hello.vis"), "utf8");
}

export function reviewersSource(extra = ""): string {
  return `${STD_STUB}\n${readFileSync(join(REPO, "examples", "reviewers.vis"), "utf8")}\n${extra}`;
}

export interface Built {
  program: ProgramIR;
  classes: Record<string, ClassIR>;
  enums: Record<string, string[]>;
  schemas: { docs: Record<string, JsonSchema>; types: Record<string, JsonSchema> };
  /** Error diagnostics of the compile (expected empty unless a test says otherwise). */
  errors: { code: string; message: string }[];
}

/** Parses and compiles `source` with the real T02/T04/T05 code. Parse errors fail the test. */
export function build(source: string, opts: { allowCompileErrors?: boolean; pkg?: string } = {}): Built {
  const { ast, diagnostics } = parseString(source, "t11.vis");
  expect(diagnostics, `test source must parse: ${JSON.stringify(diagnostics)}`).toEqual([]);
  const result = compile(ast, { package: opts.pkg ?? "t11" });
  const errors = result.diagnostics.filter((d) => d.severity === "error");
  if (!opts.allowCompileErrors) expect(errors, "test source must compile").toEqual([]);
  expect(result.program, "test source must hold a program").toBeDefined();
  const classes: Record<string, ClassIR> = {};
  for (const c of result.classes) classes[c.name] = c;
  const enums: Record<string, string[]> = {};
  for (const d of ast.decls) {
    const decl = d as unknown as { $type: string; name: string; values?: string[] };
    if (decl.$type === "Enum") enums[decl.name] = [...(decl.values ?? [])];
  }
  const set = compileSchemas(ast);
  return {
    program: result.program as ProgramIR,
    classes,
    enums,
    schemas: { docs: set.docs, types: set.types },
    errors: errors.map((e) => ({ code: e.code, message: e.message })),
  };
}

/** DECLS plus one program. */
export function buildProgram(program: string, opts: { allowCompileErrors?: boolean } = {}): Built {
  return build(`${DECLS}\n${program}`, opts);
}

// ------------------------------------------------------------------ worlds

export const TEST_FACTS: Facts = {
  date: "2031-01-02",
  models: { opus: "claude-opus-test-1", sonnet: "claude-sonnet-test-1", haiku: "claude-haiku-test-1" },
  inr: { usd_rate: 100, estimate: true, as_of: "2031-01-02" },
  jira: { site: "example.atlassian.net", project: "ESC", epic: "ESC-1" },
};

export interface World {
  /** Project root (has a space in its name), holding `.agents/` and `.ultron/`. */
  root: string;
  workspace: string;
  runDir: string;
  cleanup(): void;
}

export function makeWorld(): World {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t11 ")));
  const workspace = join(root, "ws");
  mkdirSync(workspace, { recursive: true });
  const runDir = join(root, ".ultron", "runs", "r1");
  mkdirSync(runDir, { recursive: true });
  return {
    root,
    workspace,
    runDir,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Writes a doc file with an empty frontmatter, so `vis://<Class>/<id>/<access>/<path>` names a real file. */
export function writeDoc(root: string, cls: string, id: string, access: string, path: string, body = ""): string {
  const abs = join(root, ".agents", cls, id, access, ...path.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `---\n---\n${body}`, "utf8");
  return `vis://${cls}/${id}/${access}/${path}`;
}

// ------------------------------------------------------------------ natives, escalators, runners

export interface Recorder {
  natives: NativeRegistry;
  notes: string[];
  counts: number[];
  gateCalls: Record<string, unknown>[];
  /** Verdicts StubGate.approve returns, in order (then "approve"). */
  verdicts: string[];
}

/** A NativeRegistry with Rec.note / Rec.count (record their args) and StubGate.approve. */
export function recorder(): Recorder {
  const natives = new NativeRegistry();
  const rec: Recorder = { natives, notes: [], counts: [], gateCalls: [], verdicts: [] };
  natives.register("Rec", "note", (_self, args) => {
    rec.notes.push(args.x as string);
    return args.x;
  });
  natives.register("Rec", "count", (_self, args) => {
    rec.counts.push(args.n as number);
    return args.n;
  });
  natives.register("StubGate", "approve", (_self, args) => {
    rec.gateCalls.push({ ...args });
    const verdict = rec.verdicts.shift() ?? "approve";
    return { verdict, comment: `gate said ${verdict}` };
  });
  return rec;
}

export interface StubEscalator extends Escalator {
  calls: EscalationInput[];
  targets: ObjectRef[];
}

/** An Escalator that records its inputs and returns E1, E2, ... */
export function stubEscalator(): StubEscalator {
  const calls: EscalationInput[] = [];
  const targets: ObjectRef[] = [];
  return {
    calls,
    targets,
    async escalate(input: EscalationInput): Promise<EscalationResult> {
      calls.push(structuredClone(input));
      return { id: `E${calls.length}`, path: join(input.runDir, "escalations", `E${calls.length}.md`) };
    },
  };
}

/** A SessionRunner that must never be called (programs that only use natives). */
export function noRunner(): SessionRunner & { calls: number } {
  const r = {
    calls: 0,
    async call(): Promise<never> {
      r.calls++;
      throw new Error("noRunner: no session call was expected in this test");
    },
  };
  return r;
}

export interface Fake {
  driver: FakeDriver;
  manager: SessionManager;
  keys(): string[];
}

/** FakeDriver + the real T10 SessionManager over a world. */
export function fake(world: World, built: Built, fixtures: Record<string, FakeStep[][]>): Fake {
  const driver = new FakeDriver({ fixtures });
  const manager = new SessionManager({
    driver,
    classes: built.classes,
    schemas: built.schemas,
    projectRoot: world.root,
    workspaceRoot: world.workspace,
    facts: TEST_FACTS,
  });
  return { driver, manager, keys: () => driver.requests.map((r) => r.key) };
}

/** Options for runProgram with the common parts filled in. */
export function options(
  world: World,
  built: Built,
  runner: SessionRunner,
  extra: Partial<RunProgramOptions> = {},
): RunProgramOptions {
  return {
    program: built.program,
    classes: built.classes,
    enums: built.enums,
    args: {},
    root: world.root,
    workspaceRoot: world.workspace,
    runDir: world.runDir,
    runner,
    allowApiKey: true,
    ...extra,
  };
}

/** Runs and returns the rejection; fails the test if the run resolves. */
export async function rejection(p: Promise<unknown>): Promise<Error & { kind?: string }> {
  try {
    const v = await p;
    throw new Error(`expected the run to fail, but it returned ${JSON.stringify(v)}`);
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("expected the run to fail")) throw e;
    expect(e, "a run must fail with an Error object").toBeInstanceOf(Error);
    return e as Error & { kind?: string };
  }
}

/** An ultron string literal for a path (forward slashes; no backslash escapes needed). */
export function visPath(p: string): string {
  return JSON.stringify(p.split("\\").join("/"));
}

/** Reads an exec `log` value: an absolute path or a file:// URL. */
export function readLog(log: unknown): { path: string; text: string } {
  expect(typeof log, "exec result log must be a string").toBe("string");
  const s = log as string;
  const path = s.startsWith("file:") ? fileURLToPath(s) : s;
  expect(isAbsolute(path), `exec log must name an absolute path or file URL, got ${s}`).toBe(true);
  expect(existsSync(path), `exec log file ${path} must exist`).toBe(true);
  return { path, text: readFileSync(path, "utf8") };
}

/** Writes small CommonJS helper scripts for exec tests into `dir`. */
export function writeScripts(dir: string): void {
  mkdirSync(dir, { recursive: true });
  // Prints its argv (after the script name) as JSON, so the test sees exactly what the process received.
  writeFileSync(join(dir, "args.cjs"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n", "utf8");
  // Writes late.txt after 3 s unless killed first.
  writeFileSync(
    join(dir, "sleeper.cjs"),
    "setTimeout(() => { require('node:fs').writeFileSync(require('node:path').join(__dirname, 'late.txt'), 'x'); }, 3000);\n",
    "utf8",
  );
  // Writes marker.txt as soon as it runs (proves a command ran).
  writeFileSync(
    join(dir, "marker.cjs"),
    "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'marker.txt'), 'ran');\n",
    "utf8",
  );
  // Prints to stdout and stderr, then exits 3.
  writeFileSync(
    join(dir, "fail.cjs"),
    "process.stdout.write('OUT-LINE\\n'); process.stderr.write('ERR-LINE\\n'); process.exit(3);\n",
    "utf8",
  );
}
