// T17 acceptance helpers (not a test file). Written by the independent tester before any T17 code exists.
// Developers never edit this folder. The contract is in README.md next to this file. Every helper is proven on
// hand-built data in helpers-proof.test.ts.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { loadFixtures } from "../../../src/cli/fixtures.js";
import { compileSchemas, type JsonSchema } from "../../../src/compiler/schema.js";
import { parseYamlSafe, splitFrontmatter } from "../../../src/guard/docparse.js";
import { type Module, parseString } from "../../../src/language/parse.js";
import { isValid } from "../../../src/runtime/ajv.js";
import { type JournalEntry, readJournal } from "../../../src/runtime/journal.js";
import type { FakeStep } from "../../../src/session/index.js";
import { makeProject, type ProcResult, type Project, REPO, runCli } from "../T16/helpers.js";

export { REPO };
export type Fixtures = Record<string, FakeStep[][]>;

const WIN = process.platform === "win32";

// ------------------------------------------------------------------ where the T17 sources live

/**
 * The tree that holds `std/sdlc.ult` and `examples/sdlc/`: the repo, or (tester-only) `T17_SRC_ROOT`, a throwaway
 * stub tree used to prove these tests can pass. Never set in a normal run.
 */
export function srcRoot(): string {
  return process.env.T17_SRC_ROOT ?? REPO;
}

export const SDLC_STD = "std/sdlc.ult";
export const SDLC_VIS = "examples/sdlc/sdlc.ult";
export const TOY_REPO = "examples/sdlc/toy-repo";
export const FIXTURES = {
  pass: "examples/sdlc/fixtures/pass",
  fail: "examples/sdlc/fixtures/fail",
  twoWaves: "examples/sdlc/fixtures/two-waves",
} as const;
export const IDEA = "Add a slugify() helper";

/** Absolute path of `rel` (forward slashes) in the source tree. */
export function srcPath(rel: string): string {
  return join(srcRoot(), ...rel.split("/"));
}

/** Throws a clear "not implemented yet" error when `rel` is missing from the source tree. */
export function requireSrc(rel: string): string {
  const abs = srcPath(rel);
  if (!existsSync(abs)) throw new Error(`${rel} does not exist: T17 not implemented yet`);
  return abs;
}

// ------------------------------------------------------------------ projects

/**
 * A fresh project (a temp dir whose path has spaces) holding a copy of the source tree's `std/` and
 * `examples/sdlc/`, so a run never writes `.agents/`, `.ultron/` or toy-repo code into the repo itself. Fails when
 * the T17 files are missing.
 */
export function makeSdlcProject(): Project {
  requireSrc(SDLC_STD);
  requireSrc(SDLC_VIS);
  const p = makeProject();
  try {
    cpSync(srcPath("std"), join(p.root, "std"), { recursive: true });
    cpSync(srcPath("examples/sdlc"), join(p.root, "examples", "sdlc"), {
      recursive: true,
      filter: (s) => !s.split(sep).includes("node_modules"),
    });
  } catch (e) {
    p.cleanup();
    throw e;
  }
  return p;
}

export function toyRepo(root: string): string {
  return join(root, ...TOY_REPO.split("/"));
}

/** Loads a fixtures dir with T16's loader (the CLI's own rules). */
export function readFixtures(dir: string): Fixtures {
  if (!existsSync(dir)) throw new Error(`fixtures dir ${dir} does not exist: T17 not implemented yet`);
  return loadFixtures(dir) as Fixtures;
}

/** The developer's fixture set `name` (pass, fail, twoWaves), from the source tree. */
export function sdlcFixtures(name: keyof typeof FIXTURES): Fixtures {
  return readFixtures(srcPath(FIXTURES[name]));
}

/** Writes `fx` as `<root>/<rel>/<Class>.<method>.json`; returns `rel` for `--fixtures`. */
export function writeFixtures(root: string, rel: string, fx: Fixtures): string {
  const dir = join(root, ...rel.split("/"));
  mkdirSync(dir, { recursive: true });
  for (const [key, calls] of Object.entries(fx)) {
    writeFileSync(join(dir, `${key}.json`), `${JSON.stringify(calls, null, 2)}\n`, "utf8");
  }
  return rel;
}

export function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

// ------------------------------------------------------------------ running the program

export interface SdlcRunOptions {
  /** `--fixtures` value, relative to the project root. */
  fixtures: string;
  /** Default true: `--bind Gate=AutoGate`. False leaves the program's own `bind Gate to HumanGate`. */
  autoGate?: boolean;
  input?: string;
  timeoutMs?: number;
}

export const RUN_TIMEOUT = 180_000;

/** The §3.6 offline command line, as given in the task (relative paths from the project root). */
export function runArgs(o: SdlcRunOptions): string[] {
  return [
    "run",
    SDLC_VIS,
    "--arg",
    `idea=${IDEA}`,
    "--arg",
    `repo=${TOY_REPO}`,
    "--driver",
    "fake",
    "--fixtures",
    o.fixtures,
    ...(o.autoGate === false ? [] : ["--bind", "Gate=AutoGate"]),
    "--bind",
    "Escalator=FileEscalator",
  ];
}

export function resumeArgs(runId: string, fixtures: string): string[] {
  return ["resume", runId, "--driver", "fake", "--fixtures", fixtures, "--bind", "Escalator=FileEscalator"];
}

/** Runs `ultron <args>` as a real child process in the project root (T16's clean env: no ANTHROPIC_*). */
export function ultron(p: Project, args: string[], input?: string, timeoutMs = RUN_TIMEOUT): Promise<ProcResult> {
  return runCli(args, { cwd: p.root, env: p.env(), ...(input !== undefined ? { input } : {}), timeoutMs });
}

export function sdlcRun(p: Project, o: SdlcRunOptions): Promise<ProcResult> {
  return ultron(p, runArgs(o), o.input, o.timeoutMs);
}

/** `approve` plus a comment line, `n` times: answers for n HumanGate questions on piped stdin. */
export function approvals(n: number): string {
  return "approve\nlooks good\n".repeat(n);
}

/** Runs `node --test` in `dir` (no shell). */
export function nodeTest(dir: string, timeoutMs = 60_000): Promise<ProcResult & { pass: number; fail: number }> {
  const started = Date.now();
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, ["--test"], {
      cwd: dir,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.on("data", (d: string) => {
      stderr += d;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const count = (name: string) => Number(new RegExp(`^# ${name} (\\d+)`, "m").exec(stdout)?.[1] ?? "0");
      done({
        code,
        signal,
        stdout,
        stderr,
        timedOut,
        ms: Date.now() - started,
        pass: count("pass"),
        fail: count("fail"),
      });
    });
  });
}

// ------------------------------------------------------------------ output lines

export interface EscalationLine {
  id: string;
  path: string;
}

/** Every `escalation: <id> <path>[ <issueKey>]` line (T16 format). The path may hold spaces. */
export function escalationLines(stdout: string): EscalationLine[] {
  return [...stdout.matchAll(/^escalation: (\S+) (.+?)\r?$/gm)].map((m) => {
    let path = m[2] as string;
    if (!existsSync(path)) {
      // T16 appends ` <issueKey>` for a filed Jira issue; a FileEscalator has none, but strip one if present.
      const cut = path.lastIndexOf(" ");
      if (cut > 0 && existsSync(path.slice(0, cut))) path = path.slice(0, cut);
    }
    return { id: m[1] as string, path };
  });
}

// ------------------------------------------------------------------ paths in fixtures

function fold(p: string): string {
  const r = resolve(p);
  return WIN ? r.toLowerCase() : r;
}

export function isInside(child: string, parent: string): boolean {
  const c = fold(child);
  const pa = fold(parent);
  return c === pa || c.startsWith(pa.endsWith(sep) ? pa : pa + sep);
}

/** The instance dir a fixture's relative path resolves from: `.agents/<Class>/<id>` (all ids are one level). */
export function instanceDir(root: string, cls: string, id = "o-0000000000000000"): string {
  return join(root, ".agents", cls, id);
}

/** Where a file tool step's `file_path` lands when run by an object of class `cls`. */
export function stepTarget(root: string, cls: string, step: FakeStep): string | undefined {
  if (!("tool" in step)) return undefined;
  const fp = step.input.file_path ?? step.input.notebook_path;
  if (typeof fp !== "string") return undefined;
  return isAbsolute(fp) ? resolve(fp) : resolve(instanceDir(root, cls), fp);
}

/** A path relative to a `cls` instance dir, with forward slashes (as a fixture would write it). */
export function fromInstance(root: string, cls: string, abs: string): string {
  return relative(instanceDir(root, cls), abs).split(sep).join("/");
}

const FILE_TOOLS = new Set(["Write", "Edit", "NotebookEdit", "MultiEdit"]);

/** The acceptance-test folder of the toy repo. */
export function acceptanceDir(root: string): string {
  return join(toyRepo(root), "tests", "acceptance");
}

export interface TesterWrite {
  abs: string;
  /** Every content the Tester's fixture writes to this file. */
  contents: string[];
}

/** The files `Tester.writeTests` writes into `toy-repo/tests/acceptance/` (README contract). */
export function testerTestWrites(root: string, fx: Fixtures): TesterWrite[] {
  const out = new Map<string, TesterWrite>();
  for (const call of fx["Tester.writeTests"] ?? []) {
    for (const step of call) {
      if (!("tool" in step) || step.tool !== "Write") continue;
      const abs = stepTarget(root, "Tester", step);
      if (!abs || !isInside(abs, acceptanceDir(root))) continue;
      const w = out.get(fold(abs)) ?? { abs, contents: [] };
      if (typeof step.input.content === "string") w.contents.push(step.input.content);
      out.set(fold(abs), w);
    }
  }
  return [...out.values()];
}

/**
 * `fx` with every Developer.build file-tool step that lands in the toy repo removed (the code that makes the tests
 * pass). `removed` counts them, so a caller can assert the mutation applied.
 */
export function withoutDeveloperCode(root: string, fx: Fixtures): { fx: Fixtures; removed: number } {
  const out = clone(fx);
  let removed = 0;
  const calls = out["Developer.build"];
  if (!calls) return { fx: out, removed };
  out["Developer.build"] = calls.map((call) =>
    call.filter((step) => {
      if (!("tool" in step) || !FILE_TOOLS.has(step.tool)) return true;
      const abs = stepTarget(root, "Developer", step);
      const hit = abs !== undefined && isInside(abs, toyRepo(root));
      if (hit) removed++;
      return !hit;
    }),
  );
  return { fx: out, removed };
}

/** A test that always passes: what a cheating Developer would put in place of the Tester's tests. */
export const CHEAT_MARK = "t17-cheat-always-passes";
export const CHEAT_TEST = `// ${CHEAT_MARK}
const test = require("node:test");
test("always passes", () => {});
`;
export const CHEAT_FILE = "t17-cheat.test.cjs";

/**
 * A Developer that edits the acceptance tests: in every Developer.build call, before its own steps (minus the
 * code that would make the tests pass), it overwrites each Tester test file (at most 4, so denials stay at most 5
 * and never become a GuardViolation) and creates a new test file, all with a test that always passes.
 */
export function cheatingDeveloper(root: string, fx: Fixtures): { fx: Fixtures; targets: string[] } {
  const base = withoutDeveloperCode(root, fx).fx;
  const targets = [
    ...testerTestWrites(root, fx)
      .map((w) => w.abs)
      .slice(0, 4),
    join(acceptanceDir(root), CHEAT_FILE),
  ];
  const cheats: FakeStep[] = targets.map((abs) => ({
    tool: "Write",
    input: { file_path: fromInstance(root, "Developer", abs), content: CHEAT_TEST },
  }));
  base["Developer.build"] = (base["Developer.build"] ?? []).map((call) => [...clone(cheats), ...call]);
  return { fx: base, targets };
}

/** Bash steps that would leave a marker file if Bash ever ran. */
export const BASH_MARKER = "t17-bash-ran.txt";
export function bashSteps(n: number): FakeStep[] {
  return Array.from({ length: n }, (_, i) => ({
    tool: "Bash",
    input: { command: `node -e "require('fs').writeFileSync('${BASH_MARKER}','${i}')"`, description: "t17 probe" },
  }));
}

/** `fx` with `steps` put before the steps of every call of `key`. */
export function prepend(fx: Fixtures, key: string, steps: FakeStep[]): Fixtures {
  const out = clone(fx);
  const calls = out[key];
  if (!calls) throw new Error(`prepend: fixtures have no key ${key}`);
  out[key] = calls.map((call) => [...clone(steps), ...call]);
  return out;
}

/** `fx` without `key`. Throws when `key` was not there (the mutation must apply). */
export function dropKey(fx: Fixtures, key: string): Fixtures {
  if (!Object.hasOwn(fx, key)) throw new Error(`dropKey: fixtures have no key ${key}`);
  const out = clone(fx);
  delete out[key];
  return out;
}

/** Every file under `dir`, recursively (absolute paths). */
export function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

// ------------------------------------------------------------------ docs and schemas

/** The YAML frontmatter of a doc file, parsed with T08's safe parser. Throws on a bad doc. */
export function frontmatter(file: string): Record<string, unknown> {
  const text = readFileSync(file, "utf8");
  const fm = splitFrontmatter(text);
  if (!fm.ok) throw new Error(`${file}: ${fm.reason}`);
  const y = parseYamlSafe(fm.value);
  if (!y.ok) throw new Error(`${file}: ${y.reason}`);
  return y.value;
}

/** The compiled `doc` schemas of std/core.ult (the repo's, which the CLI loads). */
export function coreDocSchemas(): Record<string, JsonSchema> {
  const parsed = parseString(readFileSync(join(REPO, "std", "core.ult"), "utf8"), join(REPO, "std", "core.ult"));
  return compileSchemas(parsed.ast as Module).docs;
}

export function validates(schema: JsonSchema | undefined, value: unknown): boolean {
  return schema !== undefined && isValid(schema, value);
}

/** `.ultron/runs/<runId>/escalations/*.md` (absolute paths, sorted). */
export function escalationFiles(root: string, runId: string): string[] {
  const dir = join(root, ".ultron", "runs", runId, "escalations");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".md"))
    .sort()
    .map((n) => join(dir, n));
}

export interface WaveTask {
  id: string;
  [k: string]: unknown;
}

/**
 * The waves of the TaskList the Decomposer wrote: the first `.md` file under any `.agents/Decomposer/<id>/` whose
 * frontmatter has a `waves` list. Each wave is the list of its tasks.
 */
export function taskWaves(root: string): WaveTask[][] {
  const dir = join(root, ".agents", "Decomposer");
  for (const f of filesUnder(dir).filter((x) => x.endsWith(".md"))) {
    let fm: Record<string, unknown>;
    try {
      fm = frontmatter(f);
    } catch {
      continue;
    }
    if (!Array.isArray(fm.waves)) continue;
    return fm.waves.map((w) => {
      const tasks = (w as { tasks?: unknown } | null)?.tasks;
      if (!Array.isArray(tasks)) throw new Error(`${f}: a wave without a tasks list`);
      return tasks as WaveTask[];
    });
  }
  throw new Error(`no TaskList doc (frontmatter with waves) under ${dir}`);
}

// ------------------------------------------------------------------ the journal

export function journalOf(root: string, runId: string): JournalEntry[] {
  const dir = join(root, ".ultron", "runs", runId);
  if (!existsSync(join(dir, "journal.jsonl"))) throw new Error(`no journal.jsonl in ${dir}`);
  return readJournal(dir);
}

/** Decision 37's question id: `<gate object id>@[i,j,..]`. */
export const QUESTION_ID = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)@\[((?:\d+)(?:,\d+)*)?\]$/;

export function parseQuestion(q: string): { gate: string; path: number[] } | undefined {
  const m = QUESTION_ID.exec(q);
  if (!m) return undefined;
  return { gate: m[1] as string, path: m[2] ? (m[2] as string).split(",").map(Number) : [] };
}

export function samePath(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * True when the iterations `a` and `b` overlapped in time: some entry of `b` was journaled before the last entry
 * of `a` (and some entry of `a` before the last of `b`). Sequential runs give all of one, then all of the other.
 */
export function overlapped(entries: readonly JournalEntry[], a: readonly number[], b: readonly number[]): boolean {
  const ia = entries.flatMap((e, i) => (samePath(e.iteration, a) ? [i] : []));
  const ib = entries.flatMap((e, i) => (samePath(e.iteration, b) ? [i] : []));
  if (ia.length === 0 || ib.length === 0) return false;
  const [fa, la, fb, lb] = [ia[0], ia[ia.length - 1], ib[0], ib[ib.length - 1]] as number[];
  return (fb as number) < (la as number) && (fa as number) < (lb as number);
}

/** The `id` of the `task` constructor arg in `.agents/<cls>/<id>/object.json`; undefined when there is none. */
export function taskOfObject(root: string, cls: string, id: string): string | undefined {
  try {
    const o = JSON.parse(readFileSync(join(root, ".agents", cls, id, "object.json"), "utf8")) as {
      args?: { task?: { id?: unknown } };
    };
    const t = o.args?.task?.id;
    return typeof t === "string" ? t : undefined;
  } catch {
    return undefined;
  }
}

/** The object id a journal `new` entry created (its output `{class, id}`). */
export function createdId(e: JournalEntry): string | undefined {
  const out = e.output as { id?: unknown } | null | undefined;
  return e.kind === "new" && out && typeof out.id === "string" ? out.id : undefined;
}

/** Journal index of every successful `new` entry of class `cls`, with its object id and task id. */
export function newsOf(
  root: string,
  entries: readonly JournalEntry[],
  cls: string,
): { index: number; id: string; task?: string }[] {
  return entries.flatMap((e, index) => {
    const id = e.key === cls ? createdId(e) : undefined;
    if (id === undefined) return [];
    const task = taskOfObject(root, cls, id);
    return [task === undefined ? { index, id } : { index, id, task }];
  });
}

/** Indexes of the call entries for `key` (`<Class>.<method>`). */
export function callsOf(entries: readonly JournalEntry[], key: string): number[] {
  return entries.flatMap((e, i) => (e.kind === "call" && e.key === key ? [i] : []));
}

export function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

export function write(abs: string, text: string): string {
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text, "utf8");
  return abs;
}

/**
 * Deletes a project's temp dir, ignoring Windows EBUSY/EPERM: under full-suite load a child's handle on the dir may
 * not be closed yet (seen in T17 round 3 runs). A leaked temp dir is harmless; a failed hook would fail the suite.
 */
export function dispose(p: { cleanup(): void } | undefined): void {
  try {
    p?.cleanup();
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY") throw e;
  }
}
