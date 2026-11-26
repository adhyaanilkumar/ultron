// T27 acceptance helpers (not a test file). Written by the independent tester before any T27 code exists.
// Developers never edit this folder. The contract is in README.md next to this file. Every helper is proven in
// helpers-proof.test.ts (on hand-built text and on real runs of today's runtime).
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRef } from "../../../src/compiler/schema.js";
import { BIN, cleanEnv, type Project } from "../T16/helpers.js";
import {
  clone,
  type Fixtures,
  frontmatter,
  IDEA,
  makeSdlcProject,
  readFixtures,
  SDLC_VIS,
  srcPath,
  TOY_REPO,
  taskOfObject,
  writeFixtures,
} from "../T17/helpers.js";

export const T = 240_000;

// ------------------------------------------------------------------ fixtures

/** The fixture sets T27 reads from the source tree (README contract). */
export const T27_FIXTURES = {
  pass: "examples/sdlc/fixtures/pass",
  fail: "examples/sdlc/fixtures/fail",
  twoWaves: "examples/sdlc/fixtures/two-waves",
  /** New in T27: like `fail`, but every call after the first try's 3 rounds builds working code. */
  failThenFix: "examples/sdlc/fixtures/fail-then-fix",
} as const;

export function t27Fixtures(name: keyof typeof T27_FIXTURES): Fixtures {
  const dir = srcPath(T27_FIXTURES[name]);
  if (!existsSync(dir)) throw new Error(`fixtures dir ${T27_FIXTURES[name]} does not exist: T27 not implemented yet`);
  return readFixtures(dir);
}

/** `fx` with every key's call list grown to at least `n` calls by repeating its last call. */
export function padCalls(fx: Fixtures, n: number): Fixtures {
  const out = clone(fx);
  for (const [key, calls] of Object.entries(out)) {
    const last = calls[calls.length - 1];
    if (last === undefined) continue;
    while (calls.length < n) calls.push(clone(last));
    out[key] = calls;
  }
  return out;
}

/** The `when` filter FakeDriver uses for a task's steps (decision 49): `"id":"T2"`. */
export function whenTask(id: string): string {
  return `"id":${JSON.stringify(id)}`;
}

/**
 * `fx` whose `Developer.build` steps for task `id` (marked `when: "id":"<id>"`) come from `from`'s first
 * `Developer.build` call (for example the fail set's broken code). `replaced` counts the swapped steps.
 */
export function withTaskBuildFrom(fx: Fixtures, from: Fixtures, id: string): { fx: Fixtures; replaced: number } {
  const out = clone(fx);
  const src = (from["Developer.build"]?.[0] ?? []).filter((s) => (s as { when?: unknown }).when === whenTask(id));
  if (src.length === 0) throw new Error(`withTaskBuildFrom: the source has no Developer.build step for ${id}`);
  let replaced = 0;
  out["Developer.build"] = (out["Developer.build"] ?? []).map((call) => {
    const kept = call.filter((s) => (s as { when?: unknown }).when !== whenTask(id));
    if (kept.length !== call.length) replaced++;
    return [...clone(src), ...kept];
  });
  return { fx: out, replaced };
}

/** Writes `fx` into the project and returns the relative `--fixtures` value. */
export function useFixtures(p: Project, name: string, fx: Fixtures): string {
  return writeFixtures(p.root, `t27-fixtures/${name}`, fx);
}

export { makeSdlcProject };

// ------------------------------------------------------------------ gate questions on stdout

/** One HumanGate question block, as printed on stdout (T14 format). */
export interface GateQuestion {
  /** Every line from `Gate "<name>" asks for a decision.` up to and including the `Verdict:` line. */
  lines: string[];
  id?: string;
  subject?: string;
  file?: string;
  ask?: string;
}

const ASKS = /^Gate ".*" asks for a decision\.\s*$/;

/** Every complete question block in `stdout` (one per `Verdict:` prompt that follows an `asks` line). */
export function questions(stdout: string): GateQuestion[] {
  const out: GateQuestion[] = [];
  let cur: string[] | undefined;
  for (const raw of stdout.split(/\r?\n/)) {
    if (ASKS.test(raw)) {
      cur = [raw];
      continue;
    }
    if (!cur) continue;
    cur.push(raw);
    if (raw.startsWith("Verdict:")) {
      out.push(toQuestion(cur));
      cur = undefined;
    }
  }
  return out;
}

function field(lines: string[], name: string): string | undefined {
  const re = new RegExp(`^\\s*${name}:\\s*(.*?)\\s*$`);
  for (const l of lines) {
    const m = re.exec(l);
    if (m) return m[1] as string;
  }
  return undefined;
}

function toQuestion(lines: string[]): GateQuestion {
  const q: GateQuestion = { lines };
  const id = field(lines, "Question id");
  const subject = field(lines, "Subject");
  const file = field(lines, "File");
  const ask = field(lines, "Question");
  if (id !== undefined) q.id = id;
  if (subject !== undefined) q.subject = subject;
  if (file !== undefined) q.file = file;
  if (ask !== undefined) q.ask = ask;
  return q;
}

/** README contract: the end-of-wave gate is the one whose `Question:` line names the wave. */
export function isWaveGate(q: GateQuestion): boolean {
  return q.ask !== undefined && /\bwave\b/i.test(q.ask);
}

export function waveGates(stdout: string): GateQuestion[] {
  return questions(stdout).filter(isWaveGate);
}

function word(s: string): RegExp {
  return new RegExp(`(^|[^A-Za-z0-9_])${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^A-Za-z0-9_])`);
}

/** README contract: some line of the question block names escalation `escId` and task `taskId` (whole words). */
export function showsEscalation(q: GateQuestion, escId: string, taskId: string): boolean {
  return q.lines.some((l) => word(escId).test(l) && word(taskId).test(l));
}

/** Escalation ids (`E<n>`) named anywhere in the question block. */
export function escalationIdsShown(q: GateQuestion): string[] {
  const ids = new Set<string>();
  for (const l of q.lines)
    for (const m of l.matchAll(/(?:^|[^A-Za-z0-9_])(E\d+)(?=$|[^A-Za-z0-9_])/g)) ids.add(m[1] as string);
  return [...ids].sort();
}

// ------------------------------------------------------------------ the subject doc

/** Every string anywhere inside `v` (deep). */
export function stringsIn(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) stringsIn(x, out);
  else if (v !== null && typeof v === "object") for (const x of Object.values(v)) stringsIn(x, out);
  return out;
}

/** The file a `ult://` subject ref names in project `root`, or undefined when it is not a ref. */
export function subjectFile(root: string, subject: string): string | undefined {
  const ref = parseRef(subject);
  if (!ref) return undefined;
  return join(root, ".agents", ref.className, ref.id, ref.access, ...ref.segments);
}

/** The subject doc's frontmatter (throws when the subject is not a readable doc). */
export function subjectFrontmatter(root: string, q: GateQuestion): Record<string, unknown> {
  if (q.subject === undefined) throw new Error(`question has no Subject line:\n${q.lines.join("\n")}`);
  const file = q.file ?? subjectFile(root, q.subject);
  if (!file) throw new Error(`subject ${q.subject} is not a ult:// doc ref`);
  return frontmatter(file);
}

// ------------------------------------------------------------------ escalation docs

export interface EscDoc {
  id: string;
  file: string;
  fm: Record<string, unknown>;
  /** The task of the escalated object (its object.json `args.task.id`), if it has one. */
  task?: string;
}

/** The run's Escalation docs, sorted by id number, each with the task of the object that failed. */
export function escalationDocs(root: string, runId: string): EscDoc[] {
  const dir = join(root, ".ultron", "runs", runId, "escalations");
  if (!existsSync(dir)) return [];
  const docs: EscDoc[] = [];
  for (const n of readdirSync(dir)) {
    if (!n.endsWith(".md")) continue;
    const file = join(dir, n);
    const fm = frontmatter(file);
    const id = String(fm.id);
    const cls = typeof fm.class === "string" ? fm.class : undefined;
    const obj = typeof fm.object === "string" ? fm.object : undefined;
    const task = cls && obj ? taskOfObject(root, cls, obj) : undefined;
    docs.push(task === undefined ? { id, file, fm } : { id, file, fm, task });
  }
  return docs.sort((a, b) => Number(a.id.replace(/\D/g, "")) - Number(b.id.replace(/\D/g, "")));
}

/** How many objects of class `cls` were made for task `taskId`. */
export function objectsForTask(root: string, cls: string, taskId: string): number {
  const dir = join(root, ".agents", cls);
  if (!existsSync(dir)) return 0;
  return readdirSync(dir).filter((id) => !id.startsWith(".") && taskOfObject(root, cls, id) === taskId).length;
}

// ------------------------------------------------------------------ an interactive owner on piped stdin

/** What the scripted owner answers: lines to write (verdict, then comment), or `null` to end stdin (EOF). */
export type Answer = string[] | null;
export type Answerer = (q: GateQuestion, index: number, waveIndex: number | undefined) => Answer;

export interface DriveResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  ms: number;
  /** Every question asked, in order. */
  asked: GateQuestion[];
}

/** Approve with a comment line. */
export const APPROVE: string[] = ["approve", "looks good"];
export const CHANGES: string[] = ["changes", "re-run the escalated tasks"];
export const REJECT: string[] = ["reject", "stop here"];
export const QUIT: string[] = ["quit"];

/**
 * Runs `ultron <args>` in the project root and plays the owner on piped (non-TTY) stdin: each time a full
 * HumanGate question is printed (its `Verdict:` line), `answer` is called with it and its index among all
 * questions (and among wave gates, for a wave gate). Its lines are written to stdin; `null` ends stdin.
 * Answers are written only after the question is printed, so the run never reads an answer meant for a later
 * question. The child is killed after `timeoutMs`.
 */
export function drive(p: Project, args: string[], answer: Answerer, timeoutMs = T - 20_000): Promise<DriveResult> {
  const bin = process.env.T16_CLI_BIN ?? BIN;
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: p.root,
      env: cleanEnv(p.home),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let seen = 0;
    let waves = 0;
    let ended = false;
    const asked: GateQuestion[] = [];
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      stdout += d;
      const qs = questions(stdout);
      while (seen < qs.length) {
        const q = qs[seen] as GateQuestion;
        asked.push(q);
        const wi = isWaveGate(q) ? waves++ : undefined;
        const a = ended ? null : answer(q, seen, wi);
        seen++;
        if (ended) continue;
        if (a === null) {
          ended = true;
          child.stdin.end();
        } else {
          child.stdin.write(a.map((l) => `${l}\n`).join(""));
        }
      }
    });
    child.stderr.on("data", (d: string) => {
      stderr += d;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut, ms: Date.now() - started, asked });
    });
  });
}

/**
 * The owner T27's tests play: `approve` every question that is not a wave gate; the `k`-th wave gate gets
 * `waveAnswers[k]` (approve once the list runs out).
 */
export function owner(waveAnswers: Answer[]): Answerer {
  return (_q, _i, wi) => {
    if (wi === undefined) return APPROVE;
    return wi < waveAnswers.length ? (waveAnswers[wi] as Answer) : APPROVE;
  };
}

/** `ultron run examples/sdlc/sdlc.ult ...` with the program's own HumanGate (no `--bind Gate=...`). */
export function humanRunArgs(fixtures: string): string[] {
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
    fixtures,
    "--bind",
    "Escalator=FileEscalator",
  ];
}

export function humanResumeArgs(runId: string, fixtures: string): string[] {
  return ["resume", runId, "--driver", "fake", "--fixtures", fixtures, "--bind", "Escalator=FileEscalator"];
}

export function showDrive(r: DriveResult): string {
  return `exit ${String(r.code)}${r.timedOut ? " (timed out)" : ""} after ${r.ms} ms\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`;
}

/** Reads a file or returns "" (for messages). */
export function readOr(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}
