// T12 acceptance helpers (not a test file). Written by the independent tester before any T12 code exists.
// Developers never edit this file. The expected API is in README.md next to this file.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect } from "vitest";
import { type ClassIR, compile, type ProgramIR } from "../../../src/compiler/index.js";
import { compileSchemas, type JsonSchema } from "../../../src/compiler/schema.js";
import type { EscalationInput, EscalationResult, Escalator } from "../../../src/escalation/index.js";
import type { Facts } from "../../../src/facts.js";
import { parseString } from "../../../src/language/parse.js";
import { NativeRegistry, type ObjectRef } from "../../../src/runtime/index.js";
import {
  FakeDriver,
  type FakeStep,
  type SessionCall,
  SessionManager,
  type SessionResult,
  type SessionRunner,
} from "../../../src/session/index.js";
import { registerGates } from "../../../src/std/natives.js";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// ------------------------------------------------------------------ the API under test (loaded by URL)

/** One line of `.ultron/runs/<runId>/journal.jsonl` (README "Journal line"). */
export interface JournalEntry {
  v: 1;
  seq: number;
  iteration: number[];
  kind: "new" | "call" | "native" | "exec" | "escalate" | "fault";
  key: string;
  object?: string;
  /** Required on effect entries; optional on `fault` entries. */
  inputHash?: string;
  /** Gate question id (decision 37) on a gate's `approve` entry. */
  question?: string;
  output?: unknown;
  error?: { kind: string; message: string; errors: string[] };
  at: string;
}

/** What `startRun`/`resumeRun` take: T11's RunProgramOptions without runDir (it is derived from runId). */
export interface RunOptions {
  program: ProgramIR;
  classes: Record<string, ClassIR>;
  enums: Record<string, string[]>;
  args: Record<string, unknown>;
  root: string;
  workspaceRoot?: string;
  runner: SessionRunner;
  natives?: NativeRegistry;
  binds?: Record<string, string>;
  escalators?: Record<string, (target: ObjectRef) => Escalator>;
  allowApiKey?: boolean;
  limits?: { maxSteps?: number; maxCallDepth?: number };
  log?: (line: string) => void;
  runId?: string;
}

export type ResumeOptions = Omit<RunOptions, "args" | "runId"> & { runId: string };

export interface RunOutcome {
  runId: string;
  runDir: string;
  status: "finished" | "paused" | "failed";
  exitCode: number;
  value?: unknown;
  escalations: EscalationResult[];
  error?: Error & { kind?: string };
  replayed: number;
  recorded: number;
}

export interface RunErrorLike extends Error {
  code: string;
}

export interface JournalApi {
  startRun(o: RunOptions): Promise<RunOutcome>;
  resumeRun(o: ResumeOptions): Promise<RunOutcome>;
  readJournal(runDir: string): JournalEntry[];
  RunError: new (...a: never[]) => RunErrorLike;
}

export const JOURNAL_MODULE = join(REPO, "src", "runtime", "journal.ts");

/** Loads src/runtime/journal.ts by file URL, so a missing module fails the test, not `tsc` (lesson T05-tester-1). */
export async function loadJournal(): Promise<JournalApi> {
  const url = pathToFileURL(JOURNAL_MODULE).href;
  const mod = (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
  for (const name of ["startRun", "resumeRun", "readJournal", "RunError"]) {
    if (typeof mod[name] !== "function") {
      throw new Error(`src/runtime/journal.ts does not export ${name} (T12 not implemented yet)`);
    }
  }
  return mod as unknown as JournalApi;
}

/** T11's runProgram, used by the helper proofs to show each fixture creates its condition. */
export async function loadRunProgram(): Promise<(o: RunOptions & { runDir: string }) => Promise<{ value: unknown }>> {
  const url = pathToFileURL(join(REPO, "src", "runtime", "interpreter.ts")).href;
  const mod = (await import(/* @vite-ignore */ url)) as { runProgram: never };
  return mod.runProgram;
}

// ------------------------------------------------------------------ ultron sources

export const CORE = readFileSync(join(REPO, "std", "core.ult"), "utf8");

/** Declarations every T12 program uses, appended to std/core.ult (Verdict, Decision, Doc, Gate, HumanGate). */
export const DECLS = `
enum Tone { plain, formal }
doc Note {
  status: Tone
}
agent Rec {
  native note(x: text) -> text
}
agent Esc { }
agent Plain {
  model: "haiku"
  tools: ["Read", "Write"]
  prompt: """You do small jobs."""
  work(note: text, n: number) -> Decision """Round {{n}}. Note: {{note}}"""
  write() -> Note """Write your note."""
}
agent Maker {
  model: "haiku"
  tools: ["Read"]
  prompt: """You make things."""
  constructor(tone: Tone) """Remember the tone {{tone}}."""
  work(note: text, n: number) -> Decision """Make {{n}}: {{note}}"""
}
`;

export const P = {
  /** 7 effects, no pause: new, call, new, native x3, exec. */
  basic: `program Basic(dir: text) {
  let w = new Maker(tone: plain) as "m1"
  let d = w.work(note: "hello", n: 1)
  let r = new Rec() as "r1"
  r.note(x: "a")
  r.note(x: "a")
  r.note(x: "b")
  let e = exec(cmd: "node append.cjs", cwd: dir, timeout: "30s")
  return { verdict: d.verdict, exit: e.exitCode }
}`,
  /** Effects 1-5 (new, call, new, native, exec), then effect 6 (call) is where the run pauses. */
  pause: `program Pause(dir: text) {
  let w = new Maker(tone: plain) as "m1"
  let a = w.work(note: "first", n: 1)
  let r = new Rec() as "r1"
  r.note(x: a.verdict)
  let e = exec(cmd: "node append.cjs", cwd: dir, timeout: "30s")
  let b = w.work(note: "second", n: e.exitCode)
  r.note(x: b.verdict)
  return { a: a.verdict, b: b.verdict, exit: e.exitCode }
}`,
  /** The same program with one changed literal (program source changed between run and resume). */
  pauseEdited: `program Pause(dir: text) {
  let w = new Maker(tone: plain) as "m1"
  let a = w.work(note: "first", n: 1)
  let r = new Rec() as "r1"
  r.note(x: a.verdict)
  let e = exec(cmd: "node append.cjs", cwd: dir, timeout: "30s")
  let b = w.work(note: "second, edited", n: e.exitCode)
  r.note(x: b.verdict)
  return { a: a.verdict, b: b.verdict, exit: e.exitCode }
}`,
  /** P.pause with a bug at effect 6: `missing` is no name, so the run fails with ProgramError (decision 36). */
  pauseBug: `program Pause(dir: text) {
  let w = new Maker(tone: plain) as "m1"
  let a = w.work(note: "first", n: 1)
  let r = new Rec() as "r1"
  r.note(x: a.verdict)
  let e = exec(cmd: "node append.cjs", cwd: dir, timeout: "30s")
  let b = w.work(note: "second", n: missing)
  r.note(x: b.verdict)
  return { a: a.verdict, b: b.verdict, exit: e.exitCode }
}`,
  /** A "fix" of P.pauseBug that also edits effect 2 (before the failure): replay must refuse it. */
  pauseBugBadFix: `program Pause(dir: text) {
  let w = new Maker(tone: plain) as "m1"
  let a = w.work(note: "first, edited", n: 1)
  let r = new Rec() as "r1"
  r.note(x: a.verdict)
  let e = exec(cmd: "node append.cjs", cwd: dir, timeout: "30s")
  let b = w.work(note: "second", n: e.exitCode)
  r.note(x: b.verdict)
  return { a: a.verdict, b: b.verdict, exit: e.exitCode }
}`,
  /** new, call, new HumanGate, gate (native), call. */
  gated: `program Gated(doc: ref<Doc>) {
  let w = new Maker(tone: plain) as "m1"
  let a = w.work(note: "draft", n: 1)
  let g = new HumanGate(name: "owner") as "owner"
  let d = await approval(doc, by: g, ask: "Ship it?")
  let b = w.work(note: d.comment, n: 2)
  return { gate: d.verdict, b: b.verdict }
}`,
  /** A failed (MaxTurns) call inside try is an effect too; then a call that pauses. */
  retry: `program Retry() {
  let esc = new Esc() as "esc"
  let w = new Plain() as "p1"
  let last = "none"
  try (rounds: 2) {
    let d = w.work(note: lastError, n: round)
    last = d.verdict
  } escalate (e) to esc
  let x = w.work(note: "after", n: 9)
  return { last: last, x: x.verdict }
}`,
  /** An escalation, then a call that pauses. */
  escalate: `program Escalate() {
  let esc = new Esc() as "esc"
  let w = new Plain() as "p1"
  try (rounds: 1) {
    raise CommandFailed("bad thing")
  } escalate (e) to esc
  let x = w.work(note: "after", n: 1)
  return x.verdict
}`,
  /** Two prompted constructors (one with a generated id), then a call that pauses on the second object. */
  news: `program News() {
  let w = new Maker(tone: plain) as "m1"
  let v = new Maker(tone: formal)
  let a = w.work(note: "a", n: 1)
  let b = v.work(note: "b", n: 2)
  return { a: a.verdict, b: b.verdict }
}`,
  /** A native arg comes from a doc file: editing the doc between run and resume changes that effect's input. */
  docs: `program Docs() {
  let w = new Plain() as "p1"
  let n = w.write()
  let r = new Rec() as "r1"
  r.note(x: n.status)
  let d = w.work(note: n.status, n: 1)
  return d.verdict
}`,
} as const;

export interface Built {
  program: ProgramIR;
  classes: Record<string, ClassIR>;
  enums: Record<string, string[]>;
  schemas: { docs: Record<string, JsonSchema>; types: Record<string, JsonSchema> };
}

/** Parses and compiles std/core.ult + DECLS + one program with the real T02/T04/T05 code. */
export function build(program: string): Built {
  const { ast, diagnostics } = parseString(`${CORE}\n${DECLS}\n${program}`, "t12.ult");
  expect(diagnostics, `test source must parse: ${JSON.stringify(diagnostics)}`).toEqual([]);
  const result = compile(ast, { package: "t12" });
  const errors = result.diagnostics.filter((d) => d.severity === "error");
  expect(errors, "test source must compile").toEqual([]);
  expect(result.program, "test source must hold a program").toBeDefined();
  const classes: Record<string, ClassIR> = {};
  for (const c of result.classes) classes[c.name] = c;
  const enums: Record<string, string[]> = {};
  for (const d of ast.decls) {
    const decl = d as unknown as { $type: string; name: string; values?: string[] };
    if (decl.$type === "Enum") enums[decl.name] = [...(decl.values ?? [])];
  }
  const set = compileSchemas(ast);
  return { program: result.program as ProgramIR, classes, enums, schemas: { docs: set.docs, types: set.types } };
}

// ------------------------------------------------------------------ worlds

export const TEST_FACTS: Facts = {
  date: "2031-01-02",
  models: { opus: "claude-opus-test-1", sonnet: "claude-sonnet-test-1", haiku: "claude-haiku-test-1" },
  inr: { usd_rate: 100, estimate: true, as_of: "2031-01-02" },
  jira: { site: "example.atlassian.net", project: "ESC", epic: "ESC-1" },
};

export interface World {
  /** Project root (a space in its name), holding `.agents/` and `.ultron/`. */
  root: string;
  workspace: string;
  /** Folder with append.cjs (exec target); count.txt there gets one line per real run. */
  scripts: string;
  cleanup(): void;
}

export function makeWorld(): World {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t12 ")));
  const workspace = join(root, "ws");
  const scripts = join(root, "scripts");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(scripts, { recursive: true });
  // Appends one line to count.txt next to itself, then exits 7 (so a replayed exitCode is visible).
  writeFileSync(
    join(scripts, "append.cjs"),
    "require('node:fs').appendFileSync(require('node:path').join(__dirname, 'count.txt'), 'ran\\n'); process.exit(7);\n",
    "utf8",
  );
  return {
    root,
    workspace,
    scripts,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** How many times append.cjs really ran in this world. */
export function execCount(w: World): number {
  const f = join(w.scripts, "count.txt");
  if (!existsSync(f)) return 0;
  return readFileSync(f, "utf8")
    .split("\n")
    .filter((l) => l === "ran").length;
}

/** An ultron string for a path (forward slashes). */
export function visPath(p: string): string {
  return p.split("\\").join("/");
}

export function runDirOf(root: string, runId: string): string {
  return join(root, ".ultron", "runs", runId);
}

export function journalPath(root: string, runId: string): string {
  return join(runDirOf(root, runId), "journal.jsonl");
}

export function readRunJson(root: string, runId: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(runDirOf(root, runId), "run.json"), "utf8")) as Record<string, unknown>;
}

export function writeRunJson(root: string, runId: string, rec: Record<string, unknown>): void {
  writeFileSync(join(runDirOf(root, runId), "run.json"), `${JSON.stringify(rec, null, 2)}\n`, "utf8");
}

/** Writes a doc with an empty frontmatter so `vis://<Class>/<id>/<access>/<path>` names a real file. */
export function writeDoc(root: string, cls: string, id: string, access: string, path: string): string {
  const abs = join(root, ".agents", cls, id, access, ...path.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, "---\n---\nbody\n", "utf8");
  return `vis://${cls}/${id}/${access}/${path}`;
}

/** Object folders of a class (ignores dot entries such as `.failed` or lock folders). */
export function objectDirs(root: string, cls: string): string[] {
  const dir = join(root, ".agents", cls);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort();
}

export function objectJson(root: string, cls: string, id: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(root, ".agents", cls, id, "object.json"), "utf8")) as Record<string, unknown>;
}

// ------------------------------------------------------------------ journal text (parsed by the tests' own rules)

/** Splits journal text into lines; `torn` is the text after the last LF (a write cut short), else "". */
export function splitJournal(text: string): { lines: string[]; torn: string } {
  const cut = text.lastIndexOf("\n");
  const body = cut < 0 ? "" : text.slice(0, cut);
  const torn = cut < 0 ? text : text.slice(cut + 1);
  return { lines: body === "" ? [] : body.split("\n"), torn };
}

/** Parses every complete line as JSON (throws on any bad one). */
export function parseLines(text: string): Record<string, unknown>[] {
  return splitJournal(text).lines.map((l, i) => {
    try {
      return JSON.parse(l) as Record<string, unknown>;
    } catch {
      throw new Error(`journal line ${i + 1} is not JSON: ${l.slice(0, 80)}`);
    }
  });
}

export function readJournalText(root: string, runId: string): string {
  return readFileSync(journalPath(root, runId), "utf8");
}

/** Rewrites complete line `n` (1-based) with `f`; keeps every other byte. */
export function editLine(text: string, n: number, f: (line: string) => string): string {
  const { lines, torn } = splitJournal(text);
  if (n < 1 || n > lines.length) throw new Error(`editLine: no line ${n} (have ${lines.length})`);
  const out = [...lines];
  out[n - 1] = f(out[n - 1] as string);
  return `${out.join("\n")}\n${torn}`;
}

/** Rewrites line `n` as JSON through `f`. */
export function editEntry(text: string, n: number, f: (e: Record<string, unknown>) => Record<string, unknown>): string {
  return editLine(text, n, (l) => JSON.stringify(f(JSON.parse(l) as Record<string, unknown>)));
}

/** Removes complete line `n`. */
export function dropLine(text: string, n: number): string {
  const { lines, torn } = splitJournal(text);
  if (n < 1 || n > lines.length) throw new Error(`dropLine: no line ${n}`);
  const out = lines.filter((_, i) => i !== n - 1);
  return `${out.length ? `${out.join("\n")}\n` : ""}${torn}`;
}

/** Duplicates complete line `n` right after itself. */
export function duplicateLine(text: string, n: number): string {
  const { lines, torn } = splitJournal(text);
  if (n < 1 || n > lines.length) throw new Error(`duplicateLine: no line ${n}`);
  const out = [...lines.slice(0, n), lines[n - 1] as string, ...lines.slice(n)];
  return `${out.join("\n")}\n${torn}`;
}

/** Swaps complete lines `a` and `b`. */
export function swapLines(text: string, a: number, b: number): string {
  const { lines, torn } = splitJournal(text);
  if (a < 1 || b < 1 || a > lines.length || b > lines.length) throw new Error("swapLines: bad line");
  const out = [...lines];
  out[a - 1] = lines[b - 1] as string;
  out[b - 1] = lines[a - 1] as string;
  return `${out.join("\n")}\n${torn}`;
}

/** Flips the last hex digit of a `sha256:<hex>` hash. */
export function flipHash(h: string): string {
  const last = h.slice(-1);
  return h.slice(0, -1) + (last === "0" ? "1" : "0");
}

/** Fatal kinds (spec decision 34): never caught by `try`; journaled but never replayed (decision 36). */
export const FATAL_KINDS = ["ProgramError", "LimitExceeded", "Internal"];

/** The structural checks every journal must pass (README "Journal line"); returns the entries. */
export function checkJournal(text: string): JournalEntry[] {
  expect(text.charCodeAt(0), "no BOM").not.toBe(0xfeff);
  expect(text.includes("\r"), "LF line endings only").toBe(false);
  expect(text === "" || text.endsWith("\n"), "the journal ends with a complete line").toBe(true);
  const entries = parseLines(text) as unknown as JournalEntry[];
  entries.forEach((e, i) => {
    expect(e.v, `line ${i + 1} v`).toBe(1);
    expect(e.seq, `line ${i + 1} seq`).toBe(i + 1);
    expect(Array.isArray(e.iteration), `line ${i + 1} iteration is a list`).toBe(true);
    for (const n of e.iteration) expect(Number.isSafeInteger(n) && n >= 0, `line ${i + 1} iteration`).toBe(true);
    expect(["new", "call", "native", "exec", "escalate", "fault"], `line ${i + 1} kind`).toContain(e.kind);
    expect(typeof e.key, `line ${i + 1} key`).toBe("string");
    if (e.kind !== "fault" || e.inputHash !== undefined) {
      expect(e.inputHash, `line ${i + 1} inputHash`).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
    expect(Object.hasOwn(e, "output") !== Object.hasOwn(e, "error"), `line ${i + 1}: output xor error`).toBe(true);
    if (e.kind === "fault") expect(FATAL_KINDS, `line ${i + 1}: a fault is fatal`).toContain(e.error?.kind);
    expect(Number.isNaN(Date.parse(e.at)), `line ${i + 1} at is an ISO time`).toBe(false);
  });
  return entries;
}

// ------------------------------------------------------------------ natives, escalators, runners

export interface Recorder {
  natives: NativeRegistry;
  notes: string[];
}

/** A NativeRegistry with Rec.note (records its arg) and, when `gate` is given, the real T14 HumanGate. */
export function recorder(
  built?: Built,
  root?: string,
  gate?: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream },
): Recorder {
  const natives = new NativeRegistry();
  const rec: Recorder = { natives, notes: [] };
  natives.register("Rec", "note", (_self, args) => {
    rec.notes.push(args.x as string);
    return args.x;
  });
  if (gate && built && root) {
    registerGates(natives, {
      root,
      classes: built.classes,
      schemas: built.schemas,
      input: gate.input,
      output: gate.output,
    });
  }
  return rec;
}

export interface StubEscalator extends Escalator {
  calls: EscalationInput[];
}

export function stubEscalator(): StubEscalator {
  const calls: EscalationInput[] = [];
  return {
    calls,
    async escalate(input: EscalationInput): Promise<EscalationResult> {
      calls.push(structuredClone(input));
      return { id: `E${calls.length}`, path: join(input.runDir, "escalations", `E${calls.length}.md`) };
    },
  };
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

/** A runner that throws a plain Error on call number `n` (1-based) to `key`: the process "dies" there. */
export function killingRunner(inner: SessionRunner, key: string, n: number): SessionRunner {
  let seen = 0;
  return {
    async call(c: SessionCall): Promise<SessionResult> {
      if (`${c.className}.${c.method}` === key) {
        seen++;
        if (seen === n) throw new Error("simulated kill");
      }
      return inner.call(c);
    },
  };
}

/** A runner whose calls to `key` wait until `release()`; `entered` resolves when the first such call starts. */
export function gatedRunner(
  inner: SessionRunner,
  key: string,
): { runner: SessionRunner; entered: Promise<void>; release(): void; count(): number } {
  let release!: () => void;
  let enter!: () => void;
  const opened = new Promise<void>((r) => {
    release = r;
  });
  const entered = new Promise<void>((r) => {
    enter = r;
  });
  let count = 0;
  return {
    entered,
    release,
    count: () => count,
    runner: {
      async call(c: SessionCall): Promise<SessionResult> {
        if (`${c.className}.${c.method}` === key) {
          count++;
          enter();
          await opened;
        }
        return inner.call(c);
      },
    },
  };
}

export const OK = { verdict: "approve", comment: "ok" };
export const LATER = { verdict: "changes", comment: "later" };

/** Run-1 fixtures for P.pause: the second Maker.work hits the plan's usage limit. */
export function pauseFixtures(): Record<string, FakeStep[][]> {
  return { "Maker.init": [[]], "Maker.work": [[{ structured: OK }], [{ usageLimit: true }]] };
}

/** Resume fixtures for P.pause: only the unrecorded call. */
export function resumeFixtures(): Record<string, FakeStep[][]> {
  return { "Maker.work": [[{ structured: LATER }]] };
}

/** A readable stream that holds `text` and then ends (EOF). */
export function scripted(text: string): PassThrough {
  const s = new PassThrough();
  s.end(text);
  return s;
}

/** A writable sink; `text()` returns everything written so far. */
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

/** Common options for startRun / resumeRun. */
export function base(world: World, built: Built, runner: SessionRunner, natives?: NativeRegistry) {
  return {
    program: built.program,
    classes: built.classes,
    enums: built.enums,
    root: world.root,
    workspaceRoot: world.workspace,
    runner,
    allowApiKey: true,
    ...(natives ? { natives } : {}),
  };
}

/** Awaits a rejection; fails the test if `p` resolves. */
export async function rejection(p: Promise<unknown>): Promise<Error & { code?: string; kind?: string }> {
  try {
    const v = await p;
    throw new Error(`expected a rejection, but it resolved with ${JSON.stringify(v)?.slice(0, 300)}`);
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("expected a rejection")) throw e;
    expect(e, "must reject with an Error object").toBeInstanceOf(Error);
    return e as Error & { code?: string; kind?: string };
  }
}

/** Races `p` against a timer: "pending" if it has not settled after `ms`. */
export async function settledWithin<T>(
  p: Promise<T>,
  ms: number,
): Promise<{ state: "resolved"; value: T } | { state: "rejected"; error: unknown } | { state: "pending" }> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<{ state: "pending" }>((r) => {
    timer = setTimeout(() => r({ state: "pending" }), ms);
  });
  try {
    return await Promise.race([
      p.then(
        (value) => ({ state: "resolved" as const, value }),
        (error: unknown) => ({ state: "rejected" as const, error }),
      ),
      t,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** True when `e` or any `cause` below it has the name `name`. */
export function causedBy(e: unknown, name: string): boolean {
  for (let x: unknown = e, i = 0; x && i < 10; x = (x as { cause?: unknown }).cause, i++) {
    if ((x as { name?: unknown }).name === name) return true;
  }
  return false;
}
