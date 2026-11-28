// runtime/interpreter (spec 4, 5.1, 6.2): runs a ProgramIR. Statements, expressions, scopes, `fn`, `bind` and
// the `--bind` override, interface dispatch through the class method table, `try (rounds) … escalate`, `raise`
// and program-level `exec`. There is no checker in V0 (T03, ESC-11), so every operation fails closed at run
// time with a UltronError naming the problem. Design: sdlc/v0/tasks/T11/plan.md. No git, Bash or network here.
import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { ClassIR, ExprIR, FnIR, ProgramIR, StmtIR } from "../compiler/index.js";
import { parseRef } from "../compiler/schema.js";
import type { ErrorKind, EscalationInput, EscalationResult, EscalationRound, Escalator } from "../escalation/index.js";
import { parseState } from "../guard/docparse.js";
import type { WriteClaims } from "../guard/index.js";
import { kindOfSubtype, type SessionCall, type SessionResult, type SessionRunner } from "../session/index.js";
import { questionId } from "../std/natives.js";
import { errorsText, isValid } from "./ajv.js";
import type { NativeContext, NativeRegistry } from "./natives.js";
import { classNameProblem, hasNonFinite, idProblem, newObject, ObjectError, type ObjectRef } from "./objects.js";
import { checkMax, currentFrame, currentIteration, runInFrame, runParallel, TurnLock } from "./parallel.js";
import { execRequest, spawnExec } from "./program-exec.js";
import {
  type CallSite,
  copyValue,
  deepEqual,
  describe,
  isErrorKind,
  isPlainObject,
  ObjHandle,
  programError,
  setKey,
  toData,
  toResult,
  typeName,
  UltronError,
} from "./values.js";

export interface Limits {
  maxSteps?: number;
  maxCallDepth?: number;
}

export interface RunProgramOptions {
  program: ProgramIR;
  /** Every compiled class by name (T05), abstract ones too. */
  classes: Record<string, ClassIR>;
  /** Enum name -> values; a bare name that is no variable but is an enum value evaluates to that string. */
  enums: Record<string, string[]>;
  /** Program params; Ajv-checked against `program.input` before anything runs. */
  args: Record<string, unknown>;
  /** Project root: objects live in `<root>/.agents/`. */
  root: string;
  /** A relative exec `cwd` resolves here (default: root). */
  workspaceRoot?: string;
  /** `.ultron/runs/<run>`: exec logs in `<runDir>/exec/`; EscalationInput.runDir. */
  runDir: string;
  /** Prompt methods and prompted constructors (T10 SessionManager). Agent `commands:` are its business. */
  runner: SessionRunner;
  natives?: NativeRegistry;
  /** `--bind I=C`; wins over the program's `bind`. */
  binds?: Record<string, string>;
  /** By the class of the `escalate … to` object. */
  escalators?: Record<string, (target: ObjectRef) => Escalator>;
  allowApiKey?: boolean;
  limits?: Limits;
  log?: (line: string) => void;
  /** T12 journal: sees every effect and may replay a recorded result instead of running it. */
  effects?: EffectHook;
  /** T12: extra fields for the object.json of every object this run creates (`createdByRun`). */
  objectStamp?: Record<string, unknown>;
  /** T13: the write-claim table; the same object as the SessionManager's. Each `parallel for` end releases it. */
  claims?: WriteClaims;
}

/** One effect the program is about to perform (T12). `iteration` is the `parallel for` path (T13). */
export interface Effect {
  kind: "new" | "call" | "native" | "exec" | "escalate";
  key: string;
  object?: string;
  args: unknown;
  iteration?: number[];
  /** Gate question id (decision 37), when the caller knows it (T25). */
  question?: string;
}

export interface EffectHook {
  /** Runs `live` (or replays a recorded result instead) and gives back what the program sees. */
  run(e: Effect, live: () => Promise<unknown>): Promise<unknown>;
}

export interface RunResult {
  value: unknown;
  escalations: EscalationResult[];
}

export const DEFAULT_MAX_STEPS = 1_000_000;
export const DEFAULT_MAX_CALL_DEPTH = 200;
/** Yield to the event loop this often, so timeouts and watchdogs can fire during a busy loop. */
const YIELD_EVERY = 256;

/** A `return` travelling out of blocks; `try` never catches it. */
type Completion = { value: unknown } | undefined;

class Scope {
  private readonly vars = new Map<string, unknown>();
  constructor(private readonly parent?: Scope) {}

  declare(name: string, value: unknown): void {
    if (this.vars.has(name)) throw programError(`'${name}' is already declared in this block; assign it instead.`);
    this.vars.set(name, value);
  }

  lookup(name: string): { found: boolean; value?: unknown } {
    for (let s: Scope | undefined = this; s; s = s.parent) {
      if (s.vars.has(name)) return { found: true, value: s.vars.get(name) };
    }
    return { found: false };
  }

  assign(name: string, value: unknown): boolean {
    for (let s: Scope | undefined = this; s; s = s.parent) {
      if (s.vars.has(name)) {
        s.vars.set(name, value);
        return true;
      }
    }
    return false;
  }
}

const own = <T>(rec: Record<string, T> | undefined, key: string): T | undefined =>
  rec !== undefined && rec !== null && Object.hasOwn(rec, key) ? rec[key] : undefined;

function positiveInt(v: unknown, fallback: number, name: string): number {
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) {
    throw programError(`limits.${name} must be a positive whole number.`);
  }
  return v;
}

/** `Kind: message` text for `lastError` and Escalation rounds. */
function errorText(e: UltronError): string {
  return e.message.startsWith(`${e.kind}:`) ? e.message : `${e.kind}: ${e.message}`;
}

/** Any thrown value as a UltronError: kinds are kept, ObjectErrors are mapped, anything else is Internal. */
export function asUltron(e: unknown, call?: CallSite): UltronError {
  let ve: UltronError;
  if (e instanceof UltronError) ve = e;
  else if (e instanceof ObjectError) {
    const contract = ["bad-args", "contract-violation", "no-constructor-match", "ambiguous-constructor", "exists"];
    ve = new UltronError(contract.includes(e.code) ? "ContractViolation" : "ProgramError", e.message, [], {
      cause: e,
    });
  } else {
    const kind = (e as { kind?: unknown } | null)?.kind;
    const msg = e instanceof Error ? e.message : String(e);
    const errors = (e as { errors?: unknown } | null)?.errors;
    const lines = Array.isArray(errors) ? errors.filter((x): x is string => typeof x === "string") : [];
    ve = isErrorKind(kind)
      ? new UltronError(kind, msg, lines, { cause: e })
      : new UltronError("Internal", `Internal failure: ${msg}`, lines, { cause: e });
  }
  if (call && !ve.call) ve.call = call;
  return ve;
}

/** What a failed round tried: the raise, the method call, or the block. */
function didText(e: UltronError): string {
  if (e.did) return e.did;
  const c = e.call;
  if (c && c.method !== "raise") {
    const what = c.method === "init" ? `constructed ${c.className}` : `called ${c.className}.${c.method}`;
    return `${what}${c.objectId !== undefined ? ` on ${c.objectId}` : ""}, which failed with ${errorText(e)}`;
  }
  return `ran the try block, which failed with ${errorText(e)}`;
}

/** True when an expression tree holds an `exec` (exec belongs to program code only). */
function holdsExec(exprs: unknown): boolean {
  const stack: unknown[] = [exprs];
  while (stack.length > 0) {
    const v = stack.pop();
    if (Array.isArray(v)) stack.push(...v);
    else if (v !== null && typeof v === "object") {
      if ((v as { kind?: unknown }).kind === "exec") return true;
      stack.push(...Object.values(v));
    }
  }
  return false;
}

const isUsageLimit = (e: unknown): boolean => (e as { kind?: unknown } | null)?.kind === "UsageLimit";

/** Kinds a program may raise itself; any other name (incl. runtime-only kinds like UsageLimit) is `Raised`. */
const USER_KINDS = new Set(["Rejected", "CommandFailed", "Raised"]);

class Interpreter {
  readonly escalations: EscalationResult[] = [];
  private steps = 0;
  private readonly maxSteps: number;
  private readonly maxDepth: number;
  /** Enum value -> the enums that hold it (decision 38: two or more make the bare name ambiguous). */
  private readonly enumsOf = new Map<string, string[]>();
  /** Enum name -> its values. */
  private readonly enumByName = new Map<string, Set<string>>();
  private readonly fns = new Map<string, FnIR>();
  /** T13: prompt calls on one object take turns (one session per object). Keyed by instance dir. */
  private readonly turns = new TurnLock();
  /** The latest session id per instance dir, whichever handle of the object made the call. */
  private readonly sessions = new Map<string, string>();
  // The object a `raise` is about, the fn depth and the iteration path live in the frame (parallel.ts).

  constructor(
    private readonly o: RunProgramOptions,
    private readonly binds: Map<string, string>,
  ) {
    this.maxSteps = positiveInt(o.limits?.maxSteps, DEFAULT_MAX_STEPS, "maxSteps");
    this.maxDepth = positiveInt(o.limits?.maxCallDepth, DEFAULT_MAX_CALL_DEPTH, "maxCallDepth");
    for (const [name, values] of Object.entries(o.enums ?? {})) {
      if (!Array.isArray(values)) continue;
      const set = new Set<string>();
      for (const v of values) {
        if (typeof v !== "string" || set.has(v)) continue;
        set.add(v);
        const list = this.enumsOf.get(v) ?? [];
        list.push(name);
        this.enumsOf.set(v, list);
      }
      this.enumByName.set(name, set);
    }
    for (const fn of o.program.fns) {
      if (this.fns.has(fn.name)) throw programError(`fn ${fn.name} is declared twice.`);
      this.fns.set(fn.name, fn);
    }
  }

  private effect<T>(e: Effect, live: () => Promise<T>): Promise<T> {
    // T13: every effect carries the `parallel for` iteration path of the frame it runs in.
    const iteration = currentIteration();
    const eff = iteration && e.iteration === undefined ? { ...e, iteration } : e;
    return this.o.effects ? (this.o.effects.run(eff, live) as Promise<T>) : live();
  }

  private async step(): Promise<void> {
    this.steps++;
    if (this.steps > this.maxSteps) {
      throw new UltronError(
        "LimitExceeded",
        `The run hit the step limit (${this.maxSteps} steps): an endless loop? Raise limits.maxSteps if it is not.`,
      );
    }
    if (this.steps % YIELD_EVERY === 0) await new Promise<void>((r) => setImmediate(r));
  }

  // ---------------------------------------------------------------- statements

  async block(stmts: StmtIR[], scope: Scope): Promise<Completion> {
    for (const s of stmts) {
      const c = await this.stmt(s, scope);
      if (c) return c;
    }
    return undefined;
  }

  private async stmt(s: StmtIR, scope: Scope): Promise<Completion> {
    await this.step();
    switch (s.kind) {
      case "let":
        this.notEnumValue(s.name, "let");
        scope.declare(s.name, await this.expr(s.value, scope));
        return undefined;
      case "assign": {
        const v = await this.expr(s.value, scope);
        if (!scope.assign(s.target, v)) {
          throw programError(`Cannot assign to '${s.target}': it is not declared (declare it with let first).`);
        }
        return undefined;
      }
      case "if": {
        const cond = this.bool(await this.expr(s.cond, scope), "an if condition");
        return this.block(cond ? s.body : (s.else ?? []), new Scope(scope));
      }
      case "while":
        for (;;) {
          await this.step();
          if (!this.bool(await this.expr(s.cond, scope), "a while condition")) return undefined;
          const c = await this.block(s.body, new Scope(scope));
          if (c) return c;
        }
      case "for": {
        this.notEnumValue(s.item, "for");
        const coll = await this.expr(s.coll, scope);
        if (!Array.isArray(coll))
          throw programError(`for ${s.item} in ...: the collection is ${typeName(coll)}, not a list.`);
        if (s.parallel) return this.parallelFor(s, [...coll], scope);
        for (const item of [...coll]) {
          await this.step();
          const inner = new Scope(scope);
          inner.declare(s.item, item);
          const c = await this.block(s.body, inner);
          if (c) return c;
        }
        return undefined;
      }
      case "match": {
        const subject = await this.expr(s.subject, scope);
        const hit =
          s.cases.find((c) => !c.default && c.value !== undefined && deepEqual(subject, this.caseLabel(c.value))) ??
          s.cases.find((c) => c.default);
        if (!hit) throw programError(`match: no case matches ${describe(subject)} and there is no _ case.`);
        return this.block(hit.body, new Scope(scope));
      }
      case "try":
        return this.tryStmt(s, scope);
      case "raise": {
        const msg = await this.expr(s.message, scope);
        const text = typeof msg === "string" ? msg : describe(msg);
        // A program may not fake a runtime-only kind (a UsageLimit would pause the run): those become Raised.
        const err = USER_KINDS.has(s.error)
          ? new UltronError(s.error as ErrorKind, text)
          : new UltronError("Raised", `${s.error}: ${text}`);
        if (!USER_KINDS.has(s.error)) err.raisedAs = s.error;
        const obj = currentFrame().lastObject;
        err.call = {
          className: obj?.class ?? this.o.program.name,
          method: "raise",
          ...(obj ? { objectId: obj.id } : {}),
        };
        err.did = `raise ${s.error}(${JSON.stringify(text.length > 200 ? `${text.slice(0, 200)}...` : text)})`;
        throw err;
      }
      case "return":
        return { value: s.value ? await this.expr(s.value, scope) : undefined };
      case "expr":
        await this.expr(s.expr, scope);
        return undefined;
      default:
        throw programError(`Unknown statement ${JSON.stringify((s as { kind?: unknown }).kind)}.`);
    }
  }

  private async tryStmt(s: Extract<StmtIR, { kind: "try" }>, scope: Scope): Promise<Completion> {
    const rounds = positiveInt(s.rounds, 1, "rounds (try)");
    this.notEnumValue(s.err, "escalate");
    const history: EscalationRound[] = [];
    let last: UltronError | undefined;
    for (let round = 1; round <= rounds; round++) {
      const inner = new Scope(scope);
      inner.declare("round", round);
      inner.declare("lastError", last ? errorText(last) : "");
      currentFrame().lastObject = undefined;
      try {
        return await this.block(s.body, inner);
      } catch (e) {
        const ve = asUltron(e);
        if (!ve.catchable) throw ve;
        last = ve;
        history.push({ round, did: didText(ve), error: errorText(ve) });
        this.o.log?.(`try round ${round}/${rounds} failed: ${errorText(ve)}`);
      }
    }
    const err = last as UltronError;
    const target = await this.expr(s.target, scope);
    if (!(target instanceof ObjHandle)) {
      throw programError(`escalate (${s.err}) to ...: the target is ${typeName(target)}, not an escalator object.`);
    }
    const make = own(this.o.escalators, target.ref.class);
    if (typeof make !== "function") {
      throw programError(
        `Cannot escalate to an object of class ${target.ref.class}: no escalator is registered for that class.`,
      );
    }
    const input: EscalationInput = {
      runDir: this.o.runDir,
      className: err.call?.className ?? this.o.program.name,
      ...(err.call?.objectId !== undefined ? { objectId: err.call.objectId } : {}),
      method: err.call?.method ?? "",
      kind: err.kind as EscalationInput["kind"],
      ...(err.raisedAs !== undefined ? { raisedAs: err.raisedAs } : {}),
      rounds: history,
      lastErrors: err.errors.length > 0 ? [...err.errors] : [err.message],
    };
    let result: EscalationResult;
    const eff: Effect = { kind: "escalate", key: `${target.ref.class}.escalate`, object: target.ref.id, args: input };
    try {
      result = await this.effect(eff, () => make({ ...target.ref }).escalate(input));
    } catch (e) {
      throw new UltronError(
        "Internal",
        `The escalation itself failed: ${e instanceof Error ? e.message : String(e)}`,
        [],
        {
          cause: e,
        },
      );
    }
    this.escalations.push(result);
    this.o.log?.(`escalated ${err.kind} as ${result.id}${result.issueKey ? ` (${result.issueKey})` : ""}`);
    if (!s.handler) return undefined;
    const h = new Scope(scope);
    h.declare(s.err, {
      kind: err.kind,
      message: err.message,
      ...(err.raisedAs !== undefined ? { raisedAs: err.raisedAs } : {}),
      // T27 (decision 51): the escalation this try filed, so a program can name it (a wave gate lists it).
      id: result.id,
      path: result.path,
      ...(result.issueKey !== undefined ? { issue: result.issueKey } : {}),
    });
    return this.block(s.handler, new Scope(h));
  }

  /**
   * T13 `parallel for` (spec 4.1): at most `max` iterations at once, each in its own frame with its iteration
   * path. No running iteration is cancelled; after a UsageLimit no new one starts. After all end, a UsageLimit
   * is raised first, else the lowest-index error (kind kept), else the
   * lowest-index `return` leaves the loop. The loop's end releases its write claims (or passes them up).
   */
  /** Run-wide: a UsageLimit anywhere means no `parallel for` at any depth starts another iteration. */
  private paused = false;

  /** Records a UsageLimit (the run will pause); true when `e` is one. */
  private notePause(e: unknown): boolean {
    if (isUsageLimit(e)) this.paused = true;
    return isUsageLimit(e);
  }

  private async parallelFor(s: Extract<StmtIR, { kind: "for" }>, items: unknown[], scope: Scope): Promise<Completion> {
    const max = checkMax(s.max);
    const parent = currentFrame();
    const path = [...parent.iteration];
    try {
      const outcomes = await runParallel(
        items.length,
        max,
        (i) =>
          runInFrame({ iteration: [...path, i], depth: parent.depth }, async () => {
            await this.step();
            const inner = new Scope(scope);
            inner.declare(s.item, items[i]);
            return this.block(s.body, inner);
          }),
        (e) => this.notePause(e),
        () => this.paused,
      );
      // A UsageLimit pauses the run: no later iteration started, and it wins over other errors.
      const errors = outcomes.flatMap((o) => (o && !o.ok ? [o.error] : []));
      const first = errors.find(isUsageLimit) ?? errors[0];
      if (first !== undefined) throw first;
      for (const o of outcomes) if (o?.ok && o.value) return o.value;
      return undefined;
    } finally {
      this.o.claims?.endLoop(path);
    }
  }

  // ---------------------------------------------------------------- enums (decision 38)

  /** A variable may not take an enum value's name: the bare name would mean two things. */
  notEnumValue(name: string, what: string): void {
    const values = this.enumByName.get(name);
    if (values) {
      const first = [...values][0];
      throw programError(
        `The ${what} variable '${name}' has the name of the enum ${name}; rename the variable (${name}.${first ?? "x"} would mean both the enum value and a field of the variable).`,
      );
    }
    const enums = this.enumsOf.get(name);
    if (!enums) return;
    const q = enums.map((n) => `${n}.${name}`).join(" and ");
    throw programError(
      `The ${what} variable '${name}' has the name of the enum value ${q}; rename the variable (a bare '${name}' would mean both).`,
    );
  }

  /** The text of a bare enum value, or a ProgramError when no enum or two enums have it. */
  private bareEnum(name: string): string {
    const enums = this.enumsOf.get(name);
    if (!enums) throw programError(`Unknown name '${name}': no variable, param or enum value has that name.`);
    if (enums.length > 1) {
      const q = enums.map((n) => `${n}.${name}`).join(" or ");
      throw programError(`'${name}' is ambiguous: it may be ${q}. Write the qualified name.`);
    }
    return name;
  }

  /** `Enum.value` as text; a ProgramError when the enum has no such value. */
  private qualifiedEnum(enumName: string, value: string): string {
    const values = this.enumByName.get(enumName);
    if (!values) {
      throw programError(
        `Unknown name '${enumName}' in ${enumName}.${value}: no variable, param or enum has that name.`,
      );
    }
    if (!values.has(value)) {
      throw programError(
        `${enumName}.${value}: the enum ${enumName} has no value '${value}' (it has ${[...values].join(", ")}).`,
      );
    }
    return value;
  }

  /** A match case label: bare labels are text; `Enum.value` must name a value of that enum. */
  private caseLabel(label: string): string {
    const dot = label.indexOf(".");
    return dot < 0 ? label : this.qualifiedEnum(label.slice(0, dot), label.slice(dot + 1));
  }

  private bool(v: unknown, where: string): boolean {
    if (typeof v !== "boolean") throw programError(`${where} must be a bool, but it is ${typeName(v)} ${describe(v)}.`);
    return v;
  }

  private num(v: unknown, op: string): number {
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw programError(`'${op}' needs numbers, but got ${typeName(v)} ${describe(v)}.`);
    }
    return v;
  }

  // ---------------------------------------------------------------- expressions

  async expr(e: ExprIR, scope: Scope): Promise<unknown> {
    switch (e.kind) {
      case "var": {
        const hit = scope.lookup(e.name);
        if (hit.found) return hit.value;
        return this.bareEnum(e.name);
      }
      case "lit":
        return e.value;
      case "list": {
        const out: unknown[] = [];
        for (const item of e.items) out.push(await this.expr(item, scope));
        return out;
      }
      case "object":
        return this.namedArgs(e.entries, scope, "object literal");
      case "access": {
        const r = e.receiver;
        if (r.kind === "var" && !scope.lookup(r.name).found) {
          // `Enum.value` (decision 38); an unknown receiver name fails in qualifiedEnum, naming it.
          if (this.enumByName.has(r.name) || !this.enumsOf.has(r.name)) return this.qualifiedEnum(r.name, e.member);
        }
        return this.member(await this.expr(r, scope), e.member);
      }
      case "call": {
        const recv = await this.expr(e.receiver, scope);
        const args = await this.namedArgs(e.args, scope, `${e.method}(..)`);
        return this.callMethod(recv, e.method, args);
      }
      case "new":
        return this.newObject(e, scope);
      case "fn":
        return this.callFn(e, scope);
      case "exec": {
        const args = await this.namedArgs(e.args, scope, "exec(..)");
        return this.effect({ kind: "exec", key: "exec", args: toData(args) }, async () => {
          const req = execRequest(args, resolve(this.o.workspaceRoot ?? this.o.root));
          const r = await spawnExec(req, this.o.runDir);
          this.o.log?.(`exec ${req.argv.join(" ")} -> exit ${r.exitCode} (${r.durationMs} ms), log ${r.log}`);
          return {
            exitCode: r.exitCode,
            log: r.log,
            durationMs: r.durationMs,
            ...(r.passed !== undefined ? { passed: r.passed, tests: r.tests } : {}),
            ...(r.tail !== undefined ? { tail: r.tail } : {}),
          };
        });
      }
      case "unary": {
        const v = await this.expr(e.operand, scope);
        if (e.op === "not") return !this.bool(v, "the operand of not");
        if (e.op === "-") return -this.num(v, "-");
        throw programError(`Unknown operator '${e.op}'.`);
      }
      case "binary":
        return this.binary(e, scope);
      default:
        throw programError(`Unknown expression ${JSON.stringify((e as { kind?: unknown }).kind)}.`);
    }
  }

  private async binary(e: Extract<ExprIR, { kind: "binary" }>, scope: Scope): Promise<unknown> {
    const left = await this.expr(e.left, scope);
    if (e.op === "and" || e.op === "or") {
      const l = this.bool(left, `the left side of ${e.op}`);
      if (e.op === "and" ? !l : l) return l;
      return this.bool(await this.expr(e.right, scope), `the right side of ${e.op}`);
    }
    const right = await this.expr(e.right, scope);
    switch (e.op) {
      case "==":
        return deepEqual(left, right);
      case "!=":
        return !deepEqual(left, right);
      case "<":
        return this.num(left, e.op) < this.num(right, e.op);
      case "<=":
        return this.num(left, e.op) <= this.num(right, e.op);
      case ">":
        return this.num(left, e.op) > this.num(right, e.op);
      case ">=":
        return this.num(left, e.op) >= this.num(right, e.op);
      default:
        throw programError(`Unknown operator '${e.op}'.`);
    }
  }

  private async namedArgs(
    args: { name: string; value: ExprIR }[],
    scope: Scope,
    where: string,
  ): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const a of args) {
      if (Object.hasOwn(out, a.name)) throw programError(`${where}: '${a.name}' is given twice.`);
      setKey(out, a.name, await this.expr(a.value, scope));
    }
    return out;
  }

  private member(recv: unknown, name: string): unknown {
    if (recv instanceof ObjHandle) {
      throw programError(`Cannot read '${name}' of ${describe(recv)}: objects expose only their methods.`);
    }
    if (isPlainObject(recv)) {
      if (!Object.hasOwn(recv, name)) throw programError(`${describe(recv)} has no field '${name}'.`);
      return recv[name];
    }
    if (typeof recv === "string" && recv.startsWith("ult://")) return this.docField(recv, name);
    throw programError(`Cannot read '${name}' of ${typeName(recv)} ${describe(recv)}.`);
  }

  /** `ult://<Class>/<id>/<access>/<path>`: a field of the doc's YAML frontmatter (spec 3.3). */
  private docField(ref: string, name: string): unknown {
    const r = parseRef(ref);
    if (!r || classNameProblem(r.className) || idProblem(r.id)) {
      throw programError(
        `Cannot read '${name}': ${JSON.stringify(ref)} is not a safe ult://<Class>/<id>/<access>/<path> ref.`,
      );
    }
    const agents = join(resolve(this.o.root), ".agents");
    const abs = join(agents, r.className, r.id, r.access, ...r.segments);
    let content: string;
    try {
      const real = realpathSync.native(abs);
      const base = realpathSync.native(agents) + sep;
      const fold = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
      if (!fold(real).startsWith(fold(base))) throw new Error("it resolves outside .agents/");
      content = readFileSync(real, "utf8");
    } catch (e) {
      throw programError(`Cannot read '${name}' of ${ref}: ${e instanceof Error ? e.message : String(e)}.`);
    }
    const parsed = parseState("doc", content);
    if (!parsed.ok) throw programError(`Cannot read '${name}' of ${ref}: ${parsed.reason}.`);
    const fm = parsed.value;
    if (!isPlainObject(fm) || !Object.hasOwn(fm, name)) {
      throw programError(`The doc ${ref} has no frontmatter field '${name}'.`);
    }
    return fm[name];
  }

  // ---------------------------------------------------------------- objects, methods, fns

  private classOf(name: string): ClassIR | undefined {
    return own(this.o.classes, name);
  }

  private async newObject(e: Extract<ExprIR, { kind: "new" }>, scope: Scope): Promise<ObjHandle> {
    const bound = this.binds.get(e.class);
    const clsName = bound ?? e.class;
    const ir = this.classOf(clsName);
    if (!ir) {
      throw programError(
        `new ${e.class}(..): there is no class ${e.class}, and no bind names it as an interface (bind ${e.class} to <Class>).`,
      );
    }
    const args = toData(await this.namedArgs(e.args, scope, `new ${e.class}(..)`)) as Record<string, unknown>;
    let ctorError: unknown;
    const iteration = currentIteration();
    const runner: SessionRunner = {
      call: async (c: SessionCall) => {
        try {
          return await this.o.runner.call(iteration ? { ...c, iteration } : c);
        } catch (err) {
          ctorError = err;
          throw err;
        }
      },
    };
    const site: CallSite = { className: ir.name, method: "init", ...(e.id !== undefined ? { objectId: e.id } : {}) };
    const eff: Effect = {
      kind: "new",
      key: ir.name,
      args: {
        args,
        ...(e.factory !== undefined ? { factory: e.factory } : {}),
        ...(e.id !== undefined ? { id: e.id } : {}),
      },
    };
    return this.effect(eff, () => this.liveNew(e, ir, args, runner, site, () => ctorError)).then(
      (ref) => new ObjHandle(ref),
      (err: unknown) => {
        throw asUltron(err, site);
      },
    );
  }

  private async liveNew(
    e: Extract<ExprIR, { kind: "new" }>,
    ir: ClassIR,
    args: Record<string, unknown>,
    runner: SessionRunner,
    site: CallSite,
    ctorError: () => unknown,
  ): Promise<ObjectRef> {
    try {
      return await newObject({
        root: this.o.root,
        classIr: ir,
        args,
        runner,
        ...(e.factory !== undefined ? { factory: e.factory } : {}),
        ...(e.id !== undefined ? { id: e.id } : {}),
        ...(this.o.allowApiKey !== undefined ? { allowApiKey: this.o.allowApiKey } : {}),
        ...(this.o.objectStamp !== undefined ? { extra: this.o.objectStamp } : {}),
      });
    } catch (err) {
      if (err instanceof ObjectError && err.code === "constructor-failed" && ctorError() !== undefined) {
        const inner = asUltron(ctorError(), site);
        this.notePause(inner);
        throw new UltronError(inner.kind, err.message, inner.errors, { cause: ctorError() });
      }
      this.notePause(err);
      throw asUltron(err, site);
    }
  }

  private async callMethod(recv: unknown, method: string, args: Record<string, unknown>): Promise<unknown> {
    if (!(recv instanceof ObjHandle)) {
      throw programError(
        `Cannot call ${method}(..) on ${typeName(recv)} ${describe(recv)}: only objects have methods.`,
      );
    }
    const ref = recv.ref;
    const ir = this.classOf(ref.class);
    if (!ir) throw programError(`The object ${ref.class}/${ref.id} has no compiled class ${ref.class}.`);
    const m = own(ir.methods, method);
    if (!m) throw programError(`${ir.name} has no method '${method}'.`);
    if (m.abstract) throw programError(`${ir.name}.${method} is abstract and has no implementation.`);
    const site: CallSite = { className: ir.name, method, objectId: ref.id };
    currentFrame().lastObject = ref;
    const data = toData(args) as Record<string, unknown>;
    const iteration = currentIteration();
    if (m.native) {
      if (!this.o.natives) throw programError(`${ir.name}.${method} is native, but this run has no native registry.`);
      const natives = this.o.natives;
      try {
        const eff: Effect = { kind: "native", key: `${ir.name}.${method}`, object: ref.id, args: data };
        // Decision 37: a gate question's id reaches the journal (T12) as Effect.question.
        if (method === "approve" && ir.implements?.includes("Gate")) eff.question = questionId(ref, iteration ?? []);
        const ctx: NativeContext = { iteration: iteration ?? [] };
        return await this.effect(eff, () => natives.invoke(ir, { ...ref }, method, data, ctx));
      } catch (err) {
        this.notePause(err);
        throw asUltron(err, site);
      }
    }
    if (holdsExec(m.ensures)) {
      throw programError(
        `${ir.name}.${method} is refused: its ensures holds exec(..), but exec exists only in program code, never inside agents.`,
      );
    }
    if (typeof m.prompt !== "string") throw programError(`${ir.name}.${method} has no prompt.`);
    const eff: Effect = { kind: "call", key: `${ir.name}.${method}`, object: ref.id, args: data };
    // T13: calls on one object take turns, then run through the T12 effect hook. The session id is read
    // inside the live path (promptCall), so a replayed call never takes a session id it did not make.
    const release = await this.turns.acquire(ref.dir);
    try {
      return await this.effect(eff, () => this.promptCall(ref, ir, method, data, site, iteration));
    } catch (err) {
      throw asUltron(err, site);
    } finally {
      release();
    }
  }

  private async promptCall(
    ref: ObjectRef,
    ir: ClassIR,
    method: string,
    data: Record<string, unknown>,
    site: CallSite,
    iteration: number[] | undefined,
  ): Promise<unknown> {
    const sessionId = this.sessions.get(ref.dir) ?? ref.sessionId;
    if (sessionId) ref.sessionId = sessionId;
    const call: SessionCall = { objectDir: ref.dir, className: ir.name, method, args: data };
    if (ref.sessionId) call.sessionId = ref.sessionId;
    if (this.o.allowApiKey !== undefined) call.allowApiKey = this.o.allowApiKey;
    if (iteration) call.iteration = iteration;
    let r: SessionResult;
    try {
      r = await this.o.runner.call(call);
    } catch (err) {
      this.notePause(err);
      throw asUltron(err, site);
    }
    if (r?.subtype !== "success") {
      const kind = r?.subtype ? kindOfSubtype(r.subtype) : "ApiError";
      const lines = Array.isArray(r?.errors) ? r.errors : [];
      throw Object.assign(new UltronError(kind, `${ir.name}.${method} ended with ${String(r?.subtype)}`, lines), {
        call: site,
      });
    }
    if (typeof r.sessionId === "string" && r.sessionId !== "" && r.sessionId !== ref.sessionId) {
      ref.sessionId = r.sessionId;
      this.saveSession(ref);
    }
    if (typeof ref.sessionId === "string" && ref.sessionId !== "") this.sessions.set(ref.dir, ref.sessionId);
    return copyValue(r.structured);
  }

  /** Keeps `object.json.sessionId` current so a later run (T12 resume) resumes the same session. */
  private saveSession(ref: ObjectRef): void {
    const file = join(ref.dir, "object.json");
    const tmp = join(ref.dir, `.object.json.${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
    try {
      // Merge only sessionId into the latest content, so other tasks' fields (T09, T23) are kept.
      const o: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (!isPlainObject(o)) throw new Error("object.json is not a JSON object");
      o.sessionId = ref.sessionId;
      writeFileSync(
        tmp,
        `${JSON.stringify(o, null, 2)}
`,
        { encoding: "utf8", flag: "wx" },
      );
      renameSync(tmp, file);
    } catch (e) {
      rmSync(tmp, { force: true });
      this.o.log?.(`could not save the session id in ${file}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async callFn(e: Extract<ExprIR, { kind: "fn" }>, scope: Scope): Promise<unknown> {
    const fn = this.fns.get(e.name);
    if (!fn) throw programError(`Unknown fn '${e.name}'.`);
    if (e.positional.length > 0) throw programError(`${e.name}(..) takes named args, like ${e.name}(x: ...).`);
    const args = await this.namedArgs(e.args, scope, `${e.name}(..)`);
    const declared = new Set(fn.params.map((p) => p.name));
    for (const k of Object.keys(args)) {
      if (!declared.has(k)) throw programError(`${e.name}(..) has no param '${k}'.`);
    }
    const local = new Scope();
    for (const p of fn.params) {
      this.notEnumValue(p.name, `${e.name}(..) param`);
      if (!Object.hasOwn(args, p.name) && !p.optional) {
        throw programError(`${e.name}(..) is missing the arg '${p.name}'.`);
      }
      local.declare(p.name, Object.hasOwn(args, p.name) ? copyValue(args[p.name]) : null);
    }
    const frame = currentFrame();
    if (frame.depth >= this.maxDepth) {
      throw new UltronError(
        "LimitExceeded",
        `The run hit the call depth limit (${this.maxDepth}) in fn ${e.name}: runaway recursion? Raise limits.maxCallDepth if it is not.`,
      );
    }
    frame.depth++;
    try {
      const c = await this.block(fn.body, local);
      return c?.value;
    } finally {
      frame.depth--;
    }
  }
}

/** Program binds, then `--bind` overrides; each must name a class that implements the interface. */
function resolveBinds(o: RunProgramOptions): Map<string, string> {
  const merged = new Map<string, string>();
  for (const b of o.program.binds) merged.set(b.interface, b.class);
  if (o.binds !== undefined) {
    if (!isPlainObject(o.binds)) throw programError("binds must map interface names to class names.");
    for (const [i, c] of Object.entries(o.binds)) {
      if (typeof c !== "string") throw programError(`--bind ${i}: the class must be a name.`);
      merged.set(i, c);
    }
  }
  for (const [iface, cls] of merged) {
    const ir = own(o.classes, cls);
    if (!ir) throw programError(`bind ${iface} to ${cls}: there is no class ${cls}.`);
    if (!Array.isArray(ir.implements) || !ir.implements.includes(iface)) {
      throw programError(`bind ${iface} to ${cls}: class ${cls} does not implement ${iface}.`);
    }
  }
  return merged;
}

/** Runs a compiled program. Rejects with a UltronError (it always has a `kind`). */
export async function runProgram(o: RunProgramOptions): Promise<RunResult> {
  try {
    if (!o || typeof o !== "object") throw programError("runProgram needs options.");
    if (!o.program || !Array.isArray(o.program.body)) throw programError("runProgram needs a compiled program.");
    if (!isPlainObject(o.classes)) throw programError("runProgram needs the compiled classes.");
    if (typeof o.root !== "string" || typeof o.runDir !== "string")
      throw programError("runProgram needs root and runDir.");
    if (!o.runner || typeof o.runner.call !== "function") throw programError("runProgram needs a session runner.");
    const binds = resolveBinds(o);
    const args = o.args ?? {};
    if (!isPlainObject(args) || hasNonFinite(args) || !isValid(o.program.input, args)) {
      const why = !isPlainObject(args)
        ? "they are not named values"
        : hasNonFinite(args)
          ? "they hold NaN or an infinite number"
          : errorsText(o.program.input);
      throw programError(`Bad program args for ${o.program.name}: ${why}.`);
    }
    const interp = new Interpreter(o, binds);
    const scope = new Scope();
    for (const p of o.program.params) {
      interp.notEnumValue(p.name, "program param");
      scope.declare(p.name, Object.hasOwn(args, p.name) ? copyValue(args[p.name]) : null);
    }
    const c = await runInFrame({ iteration: [], depth: 0 }, () => interp.block(o.program.body, scope));
    return { value: toResult(c?.value), escalations: interp.escalations };
  } catch (e) {
    throw asUltron(e);
  }
}
