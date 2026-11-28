// runtime/journal (spec 5.1, 5.3, 5.5, 6.2 Journal/resume row; decisions 16, 29, 34, 36, 37): one append-only
// `journal.jsonl` per run under `.ultron/runs/<runId>/`. Every effect the interpreter performs (`new`, prompt
// calls, natives and gates, `exec`, escalations) is one line with its input hash and output (or catchable
// error). `resumeRun` replays recorded effects through the interpreter's effect hook, with no driver call, no
// native, no exec and no escalator, and goes live at the first unrecorded one. Design: sdlc/v0/tasks/T12/plan.md.
// No git, Bash or network here.
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { safeJson } from "../chars.js";
import type { ClassIR } from "../compiler/index.js";
import { type EscalationResult, openEscalations } from "../escalation/index.js";
import type { WriteClaims } from "../guard/index.js";
import { questionId } from "../std/natives.js";
import { isValid } from "./ajv.js";
import { asUltron, type Effect, type EffectHook, type RunProgramOptions, runProgram } from "./interpreter.js";
import { chooseConstructor, classHash, classNameProblem, idProblem, lockIsStale, type ObjectRef } from "./objects.js";
import { isErrorKind, isPlainObject, UltronError } from "./values.js";

export const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const EXIT_FINISHED = 0;
export const EXIT_ESCALATED = 3;
export const EXIT_FAILED = 1;
export const EXIT_PAUSED = 75;

/** Kinds that are program bugs or runtime limits (decision 34): journaled as history, never replayed (36). */
const FATAL = new Set(["ProgramError", "LimitExceeded", "Internal"]);
const KINDS = new Set(["new", "call", "native", "exec", "escalate", "fault"]);
const FIELDS = new Set([
  "v",
  "seq",
  "iteration",
  "kind",
  "key",
  "object",
  "inputHash",
  "question",
  "claims",
  "output",
  "error",
  "at",
]);
const HASH = /^sha256:[0-9a-f]{64}$/;
const STATUSES = new Set(["running", "paused", "finished", "failed"]);

export type JournalKind = "new" | "call" | "native" | "exec" | "escalate" | "fault";

export interface JournalEntry {
  v: 1;
  seq: number;
  iteration: number[];
  kind: JournalKind;
  key: string;
  object?: string;
  inputHash?: string;
  question?: string;
  /** T17: workspace files this effect claimed (write-claim keys, spec 4.1); resume claims them again. */
  claims?: string[];
  output?: unknown;
  error?: { kind: string; message: string; errors: string[] };
  at: string;
}

/** startRun: T11's options without runDir (derived from runId). */
export interface RunOptions extends Omit<RunProgramOptions, "runDir" | "effects" | "objectStamp"> {
  runId?: string;
  /**
   * T17: called once the new run dir exists (locked, with run.json and an empty journal.jsonl), before the program
   * runs, so a caller can add its own files there (the CLI's cli.json). If it throws, the run is marked failed
   * and startRun rejects with that error; nothing has run.
   */
  prepare?: (runDir: string) => void;
}

/** resumeRun: args come from run.json, never from the caller. */
export interface ResumeOptions extends Omit<RunProgramOptions, "runDir" | "args" | "effects" | "objectStamp"> {
  runId: string;
}

export interface RunOutcome {
  runId: string;
  runDir: string;
  status: "finished" | "paused" | "failed";
  exitCode: 0 | 1 | 3 | 75;
  value?: unknown;
  escalations: EscalationResult[];
  error?: Error;
  replayed: number;
  recorded: number;
}

export type RunErrorCode =
  | "bad-run-id"
  | "exists"
  | "unknown-run"
  | "finished"
  | "busy"
  | "corrupt"
  | "program-changed"
  | "diverged"
  | "input-changed";

/** A refusal: nothing ran and nothing changed. */
export class RunError extends Error {
  readonly code: RunErrorCode;
  constructor(code: RunErrorCode, message: string) {
    super(message);
    this.name = "RunError";
    this.code = code;
  }
}

// ------------------------------------------------------------------ hashes and ids

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) out[key] = canonical(item);
    }
    return out;
  }
  return value;
}

const sha = (v: unknown) =>
  `sha256:${createHash("sha256")
    .update(JSON.stringify(canonical(v)))
    .digest("hex")}`;

/** sha256 of canonical JSON {kind, key, object, args}: no seq, time or iteration, so equal inputs hash equal. */
export function inputHash(e: { kind: string; key: string; object?: string | undefined; args: unknown }): string {
  return sha({ kind: e.kind, key: e.key, object: e.object, args: e.args ?? null });
}

/** Covers the program IR, every class, the enums and the `--bind` overrides. */
export function programHash(o: Pick<RunProgramOptions, "program" | "classes" | "enums" | "binds">): string {
  return sha({ program: o.program, classes: o.classes, enums: o.enums ?? {}, binds: o.binds ?? {} });
}

/** Decision 37: the gate object plus the `parallel for` iteration path, `<objectId>@[i,j]` (shared with T13, T25). */
export function gateQuestionId(gateId: string, iteration: number[]): string {
  // One format: T25's questionId (std/natives.ts), which HumanGate prints and the interpreter journals.
  return questionId({ class: "", id: gateId }, iteration);
}

function newRunId(): string {
  const t = new Date().toISOString().replace(/[-:.]/g, "");
  return `${t}-${randomBytes(4).toString("hex")}`;
}

function checkRunId(id: unknown): string {
  if (typeof id !== "string" || !RUN_ID.test(id)) {
    throw new RunError(
      "bad-run-id",
      `The run id ${JSON.stringify(id)} is not valid: use 1 to 64 letters, digits, - or _, starting with a letter or digit.`,
    );
  }
  return id;
}

function errCode(e: unknown): string | undefined {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === "string" ? c : undefined;
}

function inChain<T>(e: unknown, test: (x: unknown) => x is T): T | undefined {
  for (let x: unknown = e, i = 0; x && i < 20; x = (x as { cause?: unknown }).cause, i++) {
    if (test(x)) return x;
  }
  return undefined;
}

const isRunError = (x: unknown): x is RunError => x instanceof RunError;
const isGatePause = (x: unknown): x is Error => x instanceof Error && x.name === "GatePaused";

// ------------------------------------------------------------------ journal file

const corrupt = (n: number, why: string) => new RunError("corrupt", `journal.jsonl line ${n} is corrupt: ${why}.`);

function isIndexList(v: unknown): v is number[] {
  return Array.isArray(v) && v.every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0);
}

function checkEntry(text: string, n: number): JournalEntry {
  if (text.endsWith("\r")) throw corrupt(n, "it ends with CR (the journal is LF-only)");
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    throw corrupt(n, "it is not JSON");
  }
  if (!isPlainObject(o)) throw corrupt(n, "it is not a JSON object");
  for (const k of Object.keys(o)) if (!FIELDS.has(k)) throw corrupt(n, `unknown field ${JSON.stringify(k)}`);
  if (o.v !== 1) throw corrupt(n, "v is not 1");
  if (o.seq !== n)
    throw corrupt(n, `seq is ${JSON.stringify(o.seq)}, not ${n} (a gap, a duplicate or lines out of order)`);
  if (!isIndexList(o.iteration)) throw corrupt(n, "iteration is not a list of whole numbers >= 0");
  if (typeof o.kind !== "string" || !KINDS.has(o.kind)) throw corrupt(n, `unknown kind ${JSON.stringify(o.kind)}`);
  if (typeof o.key !== "string" || o.key === "") throw corrupt(n, "key is not text");
  if (o.object !== undefined && typeof o.object !== "string") throw corrupt(n, "object is not text");
  if (o.question !== undefined && typeof o.question !== "string") throw corrupt(n, "question is not text");
  if (
    o.claims !== undefined &&
    !(Array.isArray(o.claims) && o.claims.every((k) => typeof k === "string" && k !== ""))
  ) {
    throw corrupt(n, "claims is not a list of text");
  }
  if (o.inputHash === undefined ? o.kind !== "fault" : typeof o.inputHash !== "string" || !HASH.test(o.inputHash)) {
    throw corrupt(n, "inputHash is missing or not sha256:<64 hex>");
  }
  const hasOut = Object.hasOwn(o, "output");
  const hasErr = Object.hasOwn(o, "error");
  if (hasOut === hasErr) throw corrupt(n, "it needs exactly one of output and error");
  if (hasErr) {
    const e = o.error;
    const ok =
      isPlainObject(e) &&
      Object.keys(e).every((k) => k === "kind" || k === "message" || k === "errors") &&
      typeof e.kind === "string" &&
      typeof e.message === "string" &&
      Array.isArray(e.errors) &&
      e.errors.every((x) => typeof x === "string");
    if (!ok) throw corrupt(n, "error is not {kind, message, errors}");
  }
  if (o.kind === "fault" && !(hasErr && FATAL.has((o.error as { kind: string }).kind))) {
    throw corrupt(n, "a fault line needs a fatal error");
  }
  if (typeof o.at !== "string" || Number.isNaN(Date.parse(o.at))) throw corrupt(n, "at is not an ISO time");
  return o as unknown as JournalEntry;
}

interface Parsed {
  entries: JournalEntry[];
  /** Bytes up to and including the last LF; anything after it is a torn write. */
  validBytes: number;
  size: number;
}

function parseJournal(runDir: string): Parsed {
  let buf: Buffer;
  try {
    buf = readFileSync(join(runDir, "journal.jsonl"));
  } catch (e) {
    if (errCode(e) === "ENOENT") return { entries: [], validBytes: 0, size: 0 };
    throw e;
  }
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) throw corrupt(1, "the file starts with a BOM");
  const validBytes = buf.lastIndexOf(0x0a) + 1;
  let body: string;
  try {
    body = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, validBytes));
  } catch {
    throw new RunError("corrupt", "journal.jsonl is not valid UTF-8.");
  }
  const lines = body === "" ? [] : body.slice(0, -1).split("\n");
  return { entries: lines.map((l, i) => checkEntry(l, i + 1)), validBytes, size: buf.length };
}

/** Parses journal.jsonl: drops a torn last line, throws RunError("corrupt") on any other bad line. */
export function readJournal(runDir: string): JournalEntry[] {
  return parseJournal(runDir).entries;
}

// ------------------------------------------------------------------ run.json and the run lock

interface RunRecord extends Record<string, unknown> {
  v: 1;
  runId: string;
  program: string;
  programHash: string;
  args: Record<string, unknown>;
  status: "running" | "paused" | "finished" | "failed";
  createdAt: string;
  updatedAt: string;
  /** Seqs of catchable errors that no `try` caught and that ended the run: history only, retried live on resume. */
  skip?: number[];
}

function readRun(runDir: string, runId: string): RunRecord {
  let o: unknown;
  try {
    o = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
  } catch (e) {
    throw new RunError("corrupt", `run.json of run ${runId} cannot be read: ${e instanceof Error ? e.message : e}.`);
  }
  const ok =
    isPlainObject(o) &&
    o.v === 1 &&
    o.runId === runId &&
    typeof o.programHash === "string" &&
    isPlainObject(o.args) &&
    typeof o.status === "string" &&
    STATUSES.has(o.status) &&
    (o.skip === undefined || (isIndexList(o.skip) && o.skip.every((n) => n >= 1)));
  if (!ok) throw new RunError("corrupt", `run.json of run ${runId} is not a valid run record.`);
  return o as RunRecord;
}

const pauseSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Writes run.json through a temp file and a rename, so a crash never leaves half a record. */
function writeRun(runDir: string, rec: Record<string, unknown>): void {
  writeJsonAtomic(join(runDir, "run.json"), rec);
}

function writeJsonAtomic(file: string, rec: Record<string, unknown>): void {
  const tmp = join(dirname(file), `.json.${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx");
  try {
    writeSync(fd, `${JSON.stringify(rec, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  for (let i = 0; ; i++) {
    try {
      renameSync(tmp, file);
      return;
    } catch (e) {
      if (!["EPERM", "EACCES", "EBUSY"].includes(errCode(e) ?? "") || i >= 10) {
        rmSync(tmp, { force: true });
        throw e;
      }
      pauseSync(20);
    }
  }
}

/** `<runDir>/run.lock/` (mkdir is atomic): one start or resume per run, in any process. Returns the release. */
async function lockRun(runDir: string, runId: string): Promise<() => void> {
  const lock = join(runDir, "run.lock");
  for (let attempt = 0; ; attempt++) {
    try {
      mkdirSync(lock);
    } catch (e) {
      if (errCode(e) !== "EEXIST") throw e;
      if (attempt === 0 && (await lockIsStale(lock))) {
        // Rename the stale lock away first (atomic: one reclaimer wins), then delete it (lesson T23-tester-1).
        const away = `${lock}.reclaim-${randomBytes(4).toString("hex")}`;
        try {
          renameSync(lock, away);
        } catch {
          throw new RunError("busy", `Run ${runId} is being taken over by another resume; try again.`);
        }
        rmSync(away, { recursive: true, force: true });
        continue;
      }
      throw new RunError("busy", `Run ${runId} is in use by another start or resume; try again when it ends.`);
    }
    writeFileSync(join(lock, "owner.json"), `${JSON.stringify({ pid: process.pid, createdAt: iso() })}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    return () => rmSync(lock, { recursive: true, force: true });
  }
}

const iso = () => new Date().toISOString();

// ------------------------------------------------------------------ the effect hook

interface JournalContext {
  runDir: string;
  root: string;
  classes: Record<string, ClassIR>;
  parsed: Parsed;
  /** startRun: true (the run is live from the first effect). resumeRun: false until the first append. */
  committed: boolean;
  onCommit(): void;
  /** Seqs that replay skips (run.json `skip`). */
  skip: number[];
  runId: string;
  /** T13 write claims of the run (T17: journaled per effect, claimed again on replay). */
  claims?: WriteClaims | undefined;
  /** resumeRun: a live `new` may adopt an object this run made (`createdByRun`) whose line was lost. */
  adopt: boolean;
}

class Journal implements EffectHook {
  replayed = 0;
  recorded = 0;
  readonly escalations: EscalationResult[] = [];
  readonly pending: string[] = [];
  refusal: RunError | undefined;
  committed: boolean;
  /** Errors that got an error line, with that line's seq. */
  private readonly journaled = new WeakMap<object, number>();
  private readonly queues = new Map<string, JournalEntry[]>();
  private nextSeq: number;
  private readonly file: string;

  constructor(private readonly c: JournalContext) {
    this.committed = c.committed;
    this.file = join(c.runDir, "journal.jsonl");
    this.nextSeq = c.parsed.entries.length + 1;
    const skip = new Set(c.skip);
    for (const e of c.parsed.entries) {
      if (e.kind === "fault" || (e.error && FATAL.has(e.error.kind)) || skip.has(e.seq)) continue;
      const k = e.iteration.join(".");
      const q = this.queues.get(k) ?? [];
      q.push(e);
      this.queues.set(k, q);
    }
  }

  hasLeftover(): JournalEntry | undefined {
    for (const q of this.queues.values()) if (q.length > 0) return q[0];
    return undefined;
  }

  /** The seq of the error line written for this error (or one of its causes), if any. */
  seqOf(e: unknown): number | undefined {
    const hit = inChain(e, (x): x is object => typeof x === "object" && x !== null && this.journaled.has(x));
    return hit === undefined ? undefined : this.journaled.get(hit);
  }

  async run(e: Effect, live: () => Promise<unknown>): Promise<unknown> {
    if (this.refusal) throw this.refusal;
    const iteration = e.iteration ?? [];
    const question = e.question ?? this.questionFor(e, iteration);
    const hash = inputHash(e);
    const rec = this.queues.get(iteration.join("."))?.shift();
    if (rec) return this.replay(rec, e, question, hash);

    const head = { iteration, kind: e.kind, key: e.key, object: e.object, inputHash: hash, question };
    const adopted = e.kind === "new" ? this.adopt(e) : undefined;
    if (adopted) {
      this.append({ ...head, output: { class: adopted.class, id: adopted.id } });
      return adopted;
    }
    const before = this.claimsBefore(e, iteration);
    let out: unknown;
    try {
      out = await live();
    } catch (err) {
      if (inChain(err, isGatePause)) {
        if (question !== undefined) this.pending.push(question);
        throw err;
      }
      if (inChain(err, isRunError)) throw err;
      const ve = asUltron(err);
      if (ve.kind === "UsageLimit") throw err;
      const seq = this.append({
        ...head,
        ...this.claimsAfter(iteration, before),
        error: { kind: ve.kind, message: ve.message, errors: [...ve.errors] },
      });
      if (typeof err === "object" && err !== null) this.journaled.set(err, seq);
      this.journaled.set(ve, seq);
      throw err;
    }
    const output =
      e.kind === "new"
        ? { class: (out as ObjectRef).class, id: (out as ObjectRef).id }
        : out === undefined
          ? null
          : out;
    this.append({ ...head, ...this.claimsAfter(iteration, before), output });
    if (e.kind === "escalate") this.escalations.push(out as EscalationResult);
    return out;
  }

  /** Keys the effect's iteration holds before a live `new` or call (only those can write workspace files). */
  private claimsBefore(e: Effect, iteration: number[]): Set<string> | undefined {
    if (!this.c.claims || iteration.length === 0 || (e.kind !== "call" && e.kind !== "new")) return undefined;
    return new Set(this.c.claims.heldBy(iteration));
  }

  /** The keys the effect claimed (held now, not before), for its journal line. Effects in one path never overlap. */
  private claimsAfter(iteration: number[], before: Set<string> | undefined): { claims?: string[] } {
    if (!before || !this.c.claims) return {};
    const added = this.c.claims.heldBy(iteration).filter((k) => !before.has(k));
    return added.length > 0 ? { claims: added } : {};
  }

  /** A fatal error outside any effect (decision 36): history only. */
  fault(ve: UltronError): void {
    this.append({
      iteration: [],
      kind: "fault",
      key: ve.kind,
      error: { kind: ve.kind, message: ve.message, errors: [...ve.errors] },
    });
  }

  private questionFor(e: Effect, iteration: number[]): string | undefined {
    if (e.kind !== "native" || e.object === undefined) return undefined;
    const dot = e.key.indexOf(".");
    const cls = e.key.slice(0, dot);
    const ir = Object.hasOwn(this.c.classes, cls) ? this.c.classes[cls] : undefined;
    if (e.key.slice(dot + 1) !== "approve" || !ir?.implements?.includes("Gate")) return undefined;
    return gateQuestionId(e.object, iteration);
  }

  private refuse(code: RunErrorCode, message: string): never {
    this.refusal = new RunError(code, message);
    throw this.refusal;
  }

  private replay(rec: JournalEntry, e: Effect, question: string | undefined, hash: string): unknown {
    this.reclaim(rec);
    const what = (k: string, key: string, obj?: string) => `${k} ${key}${obj !== undefined ? ` on ${obj}` : ""}`;
    if (rec.kind !== e.kind || rec.key !== e.key || rec.object !== e.object || rec.question !== question) {
      this.refuse(
        "diverged",
        `Journal seq ${rec.seq} recorded ${what(rec.kind, rec.key, rec.object)}${rec.question ? ` (question ${rec.question})` : ""}, but the program now does ${what(e.kind, e.key, e.object)}${question ? ` (question ${question})` : ""}: the program no longer matches this run's history, so nothing was replayed.`,
      );
    }
    if (rec.inputHash !== hash) {
      this.refuse(
        "input-changed",
        `Journal seq ${rec.seq} (${rec.key}): the input changed since it was recorded, so its recorded result is stale and is not used. Start a new run instead.`,
      );
    }
    const bad = (why: string): never =>
      this.refuse("corrupt", `Journal seq ${rec.seq} (${rec.key}) cannot be replayed: ${why}.`);
    if (rec.error) {
      if (!isErrorKind(rec.error.kind) || rec.error.kind === "UsageLimit")
        bad(`${rec.error.kind} is not a catchable error kind`);
      this.replayed++;
      throw new UltronError(rec.error.kind as UltronError["kind"], rec.error.message, [...rec.error.errors]);
    }
    const out = rec.output;
    let value: unknown;
    switch (rec.kind) {
      case "new":
        value = this.replayNew(out, rec.key, bad);
        break;
      case "call":
      case "native": {
        const dot = rec.key.indexOf(".");
        const cls = rec.key.slice(0, dot);
        const method = rec.key.slice(dot + 1);
        const ir = Object.hasOwn(this.c.classes, cls) ? this.c.classes[cls] : undefined;
        const m = ir && Object.hasOwn(ir.methods, method) ? ir.methods[method] : undefined;
        if (!m) bad(`${rec.key} is no method`);
        if (!isValid((m as { output: unknown }).output as never, out)) bad("the output breaks the method's contract");
        value = structuredClone(out);
        break;
      }
      case "exec": {
        const ok =
          isPlainObject(out) &&
          Number.isSafeInteger(out.exitCode) &&
          typeof out.log === "string" &&
          typeof out.durationMs === "number" &&
          (out.tail === undefined || typeof out.tail === "string");
        if (!ok) bad("the output is not {exitCode, log, durationMs}");
        value = structuredClone(out);
        break;
      }
      case "escalate": {
        const ok =
          isPlainObject(out) &&
          typeof out.id === "string" &&
          typeof out.path === "string" &&
          (out.issueKey === undefined || typeof out.issueKey === "string");
        if (!ok) bad("the output is not an escalation result");
        value = structuredClone(out);
        this.escalations.push(value as EscalationResult);
        break;
      }
      default:
        bad(`kind ${rec.kind} is not an effect`);
    }
    this.replayed++;
    return value;
  }

  /** A replayed effect holds its recorded claims again, at its iteration path, before the run goes live (T17). */
  private reclaim(rec: JournalEntry): void {
    if (!this.c.claims || !rec.claims || rec.iteration.length === 0) return;
    for (const key of rec.claims) this.c.claims.claim(key, rec.iteration);
  }

  /** `new` on replay creates nothing: the object must exist with that class; its current sessionId is used. */
  private replayNew(out: unknown, key: string, bad: (why: string) => never): ObjectRef {
    if (!isPlainObject(out) || typeof out.class !== "string" || typeof out.id !== "string") {
      return bad("the output is not {class, id}");
    }
    if (out.class !== key || classNameProblem(out.class)) return bad(`the output names class ${out.class}, not ${key}`);
    if (idProblem(out.id)) return bad(`the object id ${JSON.stringify(out.id)} is not safe`);
    const dir = join(resolve(this.c.root), ".agents", out.class, out.id);
    let o: unknown;
    try {
      o = JSON.parse(readFileSync(join(dir, "object.json"), "utf8"));
    } catch {
      return bad(`the object ${out.class}/${out.id} does not exist`);
    }
    if (!isPlainObject(o) || o.class !== out.class || o.id !== out.id) {
      return bad(`.agents/${out.class}/${out.id}/object.json does not name that object`);
    }
    const sessionId = typeof o.sessionId === "string" && o.sessionId !== "" ? o.sessionId : null;
    return { class: out.class, id: out.id, dir, sessionId };
  }

  private append(f: {
    iteration: number[];
    kind: JournalKind;
    key: string;
    object?: string | undefined;
    inputHash?: string;
    question?: string | undefined;
    claims?: string[];
    output?: unknown;
    error?: JournalEntry["error"];
  }): number {
    if (!this.committed) {
      if (this.c.parsed.size > this.c.parsed.validBytes) truncateSync(this.file, this.c.parsed.validBytes);
      this.c.onCommit();
      this.committed = true;
    }
    const entry: Record<string, unknown> = {
      v: 1,
      seq: this.nextSeq,
      iteration: [...f.iteration],
      kind: f.kind,
      key: f.key,
    };
    if (f.object !== undefined) entry.object = f.object;
    if (f.inputHash !== undefined) entry.inputHash = f.inputHash;
    if (f.question !== undefined) entry.question = f.question;
    if (f.claims !== undefined) entry.claims = [...f.claims];
    if (f.error) entry.error = f.error;
    else entry.output = f.output;
    entry.at = iso();
    const fd = openSync(this.file, "a");
    try {
      // T31 round 2: outputs and error text hold what the model wrote. Bad characters go in as JSON escapes, so
      // the entry is one physical line for every line splitter and parses back to exactly the same value.
      writeSync(fd, `${safeJson(entry)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.recorded++;
    return this.nextSeq++;
  }

  /**
   * A crash can lose the line of a `new` that did complete. On resume, an object that this run made (created
   * by this run, `createdByRun`) is adopted when its object.json matches what the program asks for now: class, classHash,
   * args and the chosen constructor. A mismatch fails closed. A folder marked failed, or a prompted constructor
   * that never finished (no session id; then marked failed here), is left to `newObject` (decision 29).
   */
  private adopt(e: Effect): ObjectRef | undefined {
    const a = e.args;
    if (!this.c.adopt || !isPlainObject(a) || typeof a.id !== "string" || !isPlainObject(a.args)) return undefined;
    if (idProblem(a.id) || classNameProblem(e.key)) return undefined;
    const dir = join(resolve(this.c.root), ".agents", e.key, a.id);
    const file = join(dir, "object.json");
    let o: unknown;
    try {
      o = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return undefined;
    }
    if (!isPlainObject(o)) return undefined;
    if (typeof o.failed === "string") return undefined;
    const name = `${e.key}/${a.id}`;
    const mismatch = (why: string): never =>
      this.refuse(
        "diverged",
        `The object ${name} was made by this run, but its journal line was lost (a crash), and ${why}, so it is not adopted. Move .agents/${name} away or start a new run.`,
      );
    if (o.createdByRun !== this.c.runId) {
      mismatch(
        `it was not made by this run (createdByRun is ${JSON.stringify(o.createdByRun ?? null)}, not ${this.c.runId})`,
      );
    }
    const ir = Object.hasOwn(this.c.classes, e.key) ? this.c.classes[e.key] : undefined;
    if (!ir) return mismatch(`class ${e.key} is not compiled`);
    if (o.class !== e.key || o.id !== a.id) mismatch("its object.json names another object");
    if (o.classHash !== classHash(ir)) mismatch("its class changed since (classHash)");
    if (sha(o.args) !== sha(a.args)) mismatch("its constructor args differ from the program's");
    let ctor: { index: number; name?: string };
    try {
      ctor = chooseConstructor(ir, a.args, typeof a.factory === "string" ? a.factory : undefined);
    } catch {
      return mismatch("no constructor matches the program's args");
    }
    if (sha(o.ctor) !== sha(ctor)) mismatch("the program now picks a different constructor");
    const sessionId = typeof o.sessionId === "string" && o.sessionId !== "" ? o.sessionId : null;
    if (typeof ir.constructors[ctor.index]?.prompt === "string" && sessionId === null) {
      writeJsonAtomic(file, { ...o, failed: "the constructor never finished (the run stopped during it)" });
      return undefined;
    }
    return { class: e.key, id: a.id, dir, sessionId };
  }
}

// ------------------------------------------------------------------ start and resume

/**
 * run.json `skip` is checked against the journal, never trusted: each seq must be a catchable error line that
 * no `try` caught. Such an error ended a run, so it is either the journal's last effect line in its iteration
 * path, or its effect was retried live right after it (same kind, key, object and input). Else `corrupt`.
 */
function checkSkip(skip: number[], entries: JournalEntry[]): void {
  const fatal = (e: JournalEntry) => e.kind === "fault" || (e.error !== undefined && FATAL.has(e.error.kind));
  for (const [i, seq] of skip.entries()) {
    const bad = (why: string): never => {
      throw new RunError("corrupt", `run.json skip names seq ${seq}, but ${why}; refusing to retry it.`);
    };
    if (i > 0 && seq <= (skip[i - 1] as number)) bad("the skip list is not in increasing order");
    const e = entries[seq - 1] as JournalEntry;
    if (!entries[seq - 1]) bad("the journal has no such line");
    if (!e.error || fatal(e) || !isErrorKind(e.error.kind) || e.error.kind === "UsageLimit") {
      bad("that line is not a catchable error");
    }
    const path = e.iteration.join(".");
    const next = entries.slice(seq).find((x) => !fatal(x) && x.iteration.join(".") === path);
    if (next === undefined) continue;
    const retried =
      next.kind === e.kind && next.key === e.key && next.object === e.object && next.inputHash === e.inputHash;
    if (!retried) bad("the program went on after that error, so a `try` caught it");
  }
}

interface Exec {
  o: Omit<RunProgramOptions, "runDir" | "args" | "effects">;
  runId: string;
  runDir: string;
  record: RunRecord;
  hash: string;
  parsed: Parsed;
  committed: boolean;
}

async function execute(x: Exec): Promise<RunOutcome> {
  const save = (fields: Record<string, unknown>) => {
    const rec: Record<string, unknown> = { ...x.record, programHash: x.hash, updatedAt: iso(), ...fields };
    if (fields.pending === undefined) delete rec.pending;
    if (fields.exitCode === undefined) delete rec.exitCode;
    writeRun(x.runDir, rec);
  };
  const j = new Journal({
    runDir: x.runDir,
    root: x.o.root,
    classes: isPlainObject(x.o.classes) ? (x.o.classes as Record<string, ClassIR>) : {},
    parsed: x.parsed,
    committed: x.committed,
    onCommit: () => save({ status: "running", pending: x.record.pending }),
    skip: x.record.skip ?? [],
    runId: x.runId,
    adopt: !x.committed,
    claims: x.o.claims,
  });
  let value: unknown;
  let failure: unknown;
  let ok = false;
  try {
    const r = await runProgram({
      ...x.o,
      args: x.record.args,
      runDir: x.runDir,
      effects: j,
      objectStamp: { createdByRun: x.runId },
    });
    value = r.value;
    ok = true;
  } catch (e) {
    failure = e;
  }
  const refusal = j.refusal ?? inChain(failure, isRunError);
  const left = ok ? j.hasLeftover() : undefined;
  if (refusal || left) {
    const err =
      refusal ??
      new RunError(
        "diverged",
        `The program finished without reaching journal seq ${left?.seq} (${left?.key}): it no longer matches this run's history.`,
      );
    if (j.committed) save({ status: "failed", exitCode: EXIT_FAILED });
    throw err;
  }
  const base = { runId: x.runId, runDir: x.runDir, escalations: j.escalations, replayed: j.replayed };
  if (ok) {
    // T27: an escalation whose doc says `resolved` (a later try passed) no longer makes the run exit 3.
    const exitCode = openEscalations(j.escalations).length > 0 ? EXIT_ESCALATED : EXIT_FINISHED;
    save({ status: "finished", exitCode });
    return { ...base, status: "finished", exitCode, value, recorded: j.recorded };
  }
  const ve = asUltron(failure);
  const gate = inChain(failure, isGatePause);
  if (gate || ve.kind === "UsageLimit") {
    save({ status: "paused", exitCode: EXIT_PAUSED, ...(j.pending.length > 0 ? { pending: [...j.pending] } : {}) });
    return { ...base, status: "paused", exitCode: EXIT_PAUSED, error: gate ?? ve, recorded: j.recorded };
  }
  const seq = j.seqOf(failure);
  if (FATAL.has(ve.kind) && seq === undefined) j.fault(ve);
  // An uncaught catchable error (no `try` saw it) ended the run: resume retries that effect live (decision 36).
  if (!FATAL.has(ve.kind) && seq !== undefined) x.record.skip = [...(x.record.skip ?? []), seq];
  save({ status: "failed", exitCode: EXIT_FAILED });
  return { ...base, status: "failed", exitCode: EXIT_FAILED, error: ve, recorded: j.recorded };
}

function runsDir(root: unknown): string {
  if (typeof root !== "string" || root === "") throw new TypeError("startRun/resumeRun need a project root.");
  return join(resolve(root), ".ultron", "runs");
}

/** Starts a new run in `.ultron/runs/<runId>/`. Program outcomes resolve; refusals reject with RunError. */
export async function startRun(o: RunOptions): Promise<RunOutcome> {
  const runId = o.runId === undefined ? newRunId() : checkRunId(o.runId);
  const runs = runsDir(o.root);
  const runDir = join(runs, runId);
  mkdirSync(runs, { recursive: true });
  try {
    mkdirSync(runDir);
  } catch (e) {
    if (errCode(e) === "EEXIST")
      throw new RunError("exists", `Run ${runId} already exists; resume it or pick a new id.`);
    throw e;
  }
  const release = await lockRun(runDir, runId);
  try {
    const { runId: _id, prepare, ...rest } = o;
    const hash = programHash(o);
    const now = iso();
    const record: RunRecord = {
      v: 1,
      runId,
      program: String(o.program?.name ?? ""),
      programHash: hash,
      args: isPlainObject(o.args) ? o.args : {},
      status: "running",
      createdAt: now,
      updatedAt: now,
    };
    writeRun(runDir, record);
    writeFileSync(join(runDir, "journal.jsonl"), "", { encoding: "utf8", flag: "wx" });
    const parsed: Parsed = { entries: [], validBytes: 0, size: 0 };
    if (prepare !== undefined) {
      try {
        prepare(runDir);
      } catch (e) {
        writeRun(runDir, { ...record, status: "failed", exitCode: EXIT_FAILED, updatedAt: iso() });
        throw e;
      }
    }
    // The caller's args go to the interpreter as given (it checks them); run.json keeps them for resume.
    return await execute({
      o: rest,
      runId,
      runDir,
      record: { ...record, args: o.args },
      hash,
      parsed,
      committed: true,
    });
  } finally {
    release();
  }
}

/** Resumes a paused, failed or crashed run: replays its journal, then continues live. */
export async function resumeRun(o: ResumeOptions): Promise<RunOutcome> {
  const runId = checkRunId(o.runId);
  const runDir = join(runsDir(o.root), runId);
  if (!existsSync(join(runDir, "run.json"))) throw new RunError("unknown-run", `There is no run ${runId}.`);
  const finished = () => new RunError("finished", `Run ${runId} has already finished; there is nothing to resume.`);
  if (readRun(runDir, runId).status === "finished") throw finished();
  const release = await lockRun(runDir, runId);
  try {
    const record = readRun(runDir, runId);
    if (record.status === "finished") throw finished();
    const hash = programHash(o);
    if (record.status !== "failed" && record.programHash !== hash) {
      throw new RunError(
        "program-changed",
        `Run ${runId} is ${record.status}, and its program, classes, enums or binds changed since it started. A ${record.status} run resumes only with the same source; a failed run may resume with fixed code.`,
      );
    }
    const parsed = parseJournal(runDir);
    checkSkip(record.skip ?? [], parsed.entries);
    const { runId: _id, args: _args, ...rest } = o as ResumeOptions & { args?: unknown };
    return await execute({ o: rest, runId, runDir, record, hash, parsed, committed: false });
  } finally {
    release();
  }
}
