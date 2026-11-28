// T10 session manager (spec section 5.3): runs one prompt-method or constructor call on an object through a
// driver. Builds the SDK options, checks the Max plan, resumes the object's session (after a classHash check),
// validates args and outputs, repairs up to twice, maps SDK errors to ErrorKind, logs a heartbeat, and
// watches for stalls. Design and open-item decisions: sdlc/v0/tasks/T10/plan.md.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logLine } from "../chars.js";
import type { ClassIR, ConstructorIR, JsonSchema, MethodIR } from "../compiler/index.js";
import { type Facts, loadFacts } from "../facts.js";
import { type Guard, type JournalEntry, MAX_DENIALS, type WriteClaims } from "../guard/index.js";
import { classHash } from "../runtime/classhash.js";
import { cliWrapperKey, unwrapOutput } from "./cli-schema.js";
import {
  checkDocRef,
  checkEnsures,
  refNotes,
  renderPrompt,
  resultNote,
  type Schemas,
  Validator,
  workspaceNote,
} from "./contracts.js";
import { kindOfSubtype, SessionError } from "./errors.js";
import { buildOptions, hasCommands } from "./options.js";
import { assertPlanAuth, PlanAuthError } from "./plan-guard.js";
import type { AgentDriver, DriverEvent, SessionCall, SessionResult, SessionRunner } from "./types.js";
import { createUltronServer, type RunCommand } from "./ultron-mcp.js";

export const HEARTBEAT_MS = 30_000;
export const STALL_MS = 10 * 60_000;
/** First request plus at most 2 repairs (spec section 4 Contract repair row). */
export const MAX_REQUESTS = 3;
export const STALL_PROMPT = "You were resumed after a stall; re-read files before editing.";

export interface SessionManagerOptions {
  driver: AgentDriver;
  classes: Record<string, ClassIR>;
  schemas: Schemas;
  projectRoot: string;
  workspaceRoot: string;
  facts?: Facts;
  /**
   * Receives every line the manager logs. T31 round 2: each is already one line with no control, bidi or
   * line-break character (the shared cleaner, keepInvisible); the run.log sink (cli/run.ts) applies the full rule.
   */
  log?: (line: string) => void;
  journal?: (e: JournalEntry) => void;
  runCommand?: RunCommand;
  rebind?: boolean;
  /** T13: the run's write-claim table (the same object as RunProgramOptions.claims). */
  claims?: WriteClaims;
}

interface Prepared {
  ir: ClassIR;
  key: string;
  prompt: string;
  /** Method contract; undefined for constructors. */
  method?: MethodIR;
  resume?: string;
}

/** Watchdog activity for one request: hook calls touch it; a running command holds it busy. */
class Activity {
  private busyCount = 0;
  onTouch: () => void = () => {};
  touch(): void {
    this.onTouch();
  }
  busy(on: boolean): void {
    this.busyCount += on ? 1 : -1;
    this.onTouch();
  }
  get isBusy(): boolean {
    return this.busyCount > 0;
  }
}

type DriveOutcome = { stalled: true } | { stalled: false; result: SessionResult };

export class SessionManager implements SessionRunner {
  private readonly opts: SessionManagerOptions;
  private readonly facts: Facts;
  private readonly validator = new Validator();
  /** The only way a line leaves the manager (T31 round 2): cleaned here, once, whatever call site built it. */
  private readonly log: (line: string) => void;
  private spentUsd = 0;
  /** Last `total_cost_usd` seen per session id: SDK totals are cumulative per session, so add only increases. */
  private readonly sessionTotals = new Map<string, number>();

  constructor(opts: SessionManagerOptions) {
    this.opts = opts;
    const out = opts.log;
    this.log = out ? (line) => out(logLine(line, { keepInvisible: true })) : () => {};
    this.facts = opts.facts ?? loadFacts();
  }

  get costUsd(): number {
    return this.spentUsd;
  }

  /**
   * Adds the increase of the session's running total. An unknown session counts in full (a `--rebind` gives a
   * new session id); a lower total (a cleared session) also counts in full. No session id: count it as is.
   */
  private addCost(r: SessionResult, objectDir: string): void {
    const total = Number.isFinite(r.costUsd) && r.costUsd > 0 ? r.costUsd : 0;
    if (!r.sessionId) {
      this.spentUsd += total;
      return;
    }
    // T23: a session first seen by this process is seeded from object.json, so a resume adds only the increase.
    const prev = this.sessionTotals.get(r.sessionId) ?? savedSessionCost(objectDir, r.sessionId);
    this.spentUsd += prev === undefined || total < prev ? total : total - prev;
    this.sessionTotals.set(r.sessionId, total);
    try {
      saveSessionCost(objectDir, r.sessionId, total);
    } catch (e) {
      this.log(`cost: could not save the session total in ${objectDir}: ${(e as Error).message}`);
    }
  }

  /** Estimate only: the Max plan is not billed per call (spec section 5.3 Cost). */
  costInr(): number {
    return this.spentUsd * this.facts.inr.usd_rate;
  }

  async call(c: SessionCall): Promise<SessionResult> {
    const p = this.prepare(c);
    const started = Date.now();
    const hb = setInterval(() => {
      this.log(`heartbeat ${p.key} ${Math.round((Date.now() - started) / 1000)}s`);
    }, HEARTBEAT_MS);
    try {
      return await this.run(c, p);
    } finally {
      clearInterval(hb);
    }
  }

  // ---------------------------------------------------------------- before any driver request

  private prepare(c: SessionCall): Prepared {
    const ir = Object.hasOwn(this.opts.classes, c.className) ? this.opts.classes[c.className] : undefined;
    if (!ir) throw new SessionError("ContractViolation", `unknown class ${c.className}`);
    if (!ir.instantiable || ir.abstract) {
      throw new SessionError("ContractViolation", `class ${ir.name} is abstract and has no objects`);
    }
    const key = `${ir.name}.${c.method}`;
    const objectJson = readObjectJson(c.objectDir);
    let template: string | undefined;
    let input: JsonSchema;
    let method: MethodIR | undefined;
    if (c.method === "init") {
      const ctor = this.pickConstructor(ir, objectJson, c.args);
      template = ctor.prompt;
      input = ctor.input;
    } else {
      method = Object.hasOwn(ir.methods, c.method) ? ir.methods[c.method] : undefined;
      if (!method) throw new SessionError("ContractViolation", `${ir.name} has no method ${c.method}`);
      if (method.abstract || method.native) {
        throw new SessionError("ContractViolation", `${key} is not a prompt method`);
      }
      template = method.prompt;
      input = method.input;
    }
    if (template === undefined) throw new SessionError("ContractViolation", `${key} has no prompt`);
    const argErrors = this.validator.check(input, c.args, "args");
    if (argErrors.length > 0) {
      throw new SessionError("ContractViolation", `${key} args do not match the contract`, argErrors);
    }
    // What a prompt template cannot say (contracts.ts): the file path of each doc ref in the args (the agent's
    // tools open paths, not refs), the workspace folders as full paths, and for a doc result the object's own ref.
    const notes = [
      refNotes(c.args, c.objectDir, this.opts.projectRoot),
      workspaceNote(ir.workspace, this.opts.workspaceRoot),
      resultNote(method?.output, ir, c.objectDir),
    ].filter((t) => t !== "");
    const p: Prepared = { ir, key, prompt: [renderPrompt(template, c.args), ...notes].join("\n\n") };
    if (method) p.method = method;
    const resume = this.resumeTarget(c, ir, objectJson);
    if (resume !== undefined) p.resume = resume;
    return p;
  }

  /** T09 writes `object.json.ctor` before `init`; otherwise the only constructor or the first that fits. */
  private pickConstructor(
    ir: ClassIR,
    objectJson: Record<string, unknown> | undefined,
    args: Record<string, unknown>,
  ): ConstructorIR {
    const ctor = objectJson?.ctor as { index?: unknown } | undefined;
    if (ctor && typeof ctor.index === "number") {
      const chosen = ir.constructors[ctor.index];
      if (!chosen) throw new SessionError("ContractViolation", `${ir.name} has no constructor #${ctor.index}`);
      return chosen;
    }
    if (ir.constructors.length === 1) return ir.constructors[0] as ConstructorIR;
    const fit = ir.constructors.find((k) => this.validator.check(k.input, args, "args").length === 0);
    if (!fit) throw new SessionError("ContractViolation", `no constructor of ${ir.name} accepts these args`);
    return fit;
  }

  /** Spec section 4.2: resume only when object.json records this class's current hash, unless --rebind. */
  private resumeTarget(
    c: SessionCall,
    ir: ClassIR,
    objectJson: Record<string, unknown> | undefined,
  ): string | undefined {
    if (c.sessionId === undefined || c.sessionId === "") return undefined;
    const want = classHash(ir);
    const have = objectJson?.classHash;
    if (have === want) return c.sessionId;
    if (this.opts.rebind === true) {
      this.log(`rebind ${ir.name} at ${c.objectDir}: class changed, starting a new session`);
      return undefined;
    }
    const why =
      objectJson === undefined
        ? `${join(c.objectDir, "object.json")} is missing or unreadable, so its classHash cannot be checked`
        : `class ${ir.name} changed since this object's session was saved (classHash differs)`;
    throw new SessionError(
      "ContractViolation",
      `refusing to resume session ${c.sessionId}: ${why}. Pass --rebind to start a new session on the same object.`,
    );
  }

  // ---------------------------------------------------------------- requests, repairs

  private async run(c: SessionCall, p: Prepared): Promise<SessionResult> {
    const denials = new Set<string>();
    let sessionId = p.resume;
    let prompt = p.prompt;
    // T30: a non-object result was sent wrapped in one property; the program and the contract see the raw value.
    const wrapper = p.method ? cliWrapperKey(p.method.output) : undefined;
    for (let n = 1; ; n++) {
      const answered = await this.request(c, p, prompt, sessionId, denials);
      const r =
        wrapper !== undefined && answered.structured !== undefined
          ? { ...answered, structured: unwrapOutput(answered.structured, wrapper) }
          : answered;
      sessionId = r.sessionId;
      const problems = this.contractProblems(c, p, r);
      if (problems.length === 0) return r;
      if (n >= MAX_REQUESTS) {
        throw new SessionError(
          "ContractViolation",
          `${p.key} output still breaks its contract after ${MAX_REQUESTS - 1} repairs: ${problems.join("; ")}`,
          problems,
        );
      }
      this.log(`repair ${p.key} #${n}: ${problems.length} problem(s)`);
      prompt = repairPrompt(problems);
    }
  }

  private contractProblems(c: SessionCall, p: Prepared, r: SessionResult): string[] {
    const m = p.method;
    if (!m) return [];
    const out: string[] = [];
    if (r.structured === undefined) {
      out.push("no structured output was returned; answer with JSON that matches the output schema");
    } else {
      const errs = this.validator.check(m.output, r.structured, "output");
      out.push(...errs);
      if (errs.length === 0) {
        out.push(...checkDocRef(m.output, r.structured, this.opts.projectRoot, this.opts.schemas, this.validator));
      }
    }
    out.push(...checkEnsures(m, p.ir, c.objectDir, this.opts.schemas, this.validator, this.opts.workspaceRoot));
    return out;
  }

  /** One logical request: plan check, options, driver run under the watchdog, one stall resume at most. */
  private async request(
    c: SessionCall,
    p: Prepared,
    prompt: string,
    resume: string | undefined,
    denials: Set<string>,
  ): Promise<SessionResult> {
    let target = resume;
    let text = prompt;
    for (let stalls = 0; ; ) {
      const ac = new AbortController();
      const act = new Activity();
      let seenSession: string | undefined;
      let violation: SessionError | undefined;
      const log = this.log;
      const recorder = {
        onHook(input: unknown) {
          act.touch();
          const s = (input as { session_id?: unknown } | null)?.session_id;
          if (typeof s === "string" && s !== "") seenSession = s;
        },
        onDeny(id: string, tool: string, reason: string) {
          // T31: every hook denial is visible in the run log (never the tool input, which may hold file contents).
          // The tool name and the reason quote text the model chose; `this.log` cleans the whole line.
          log(`deny ${p.key} ${tool}: ${reason}`);
          denials.add(id);
          if (denials.size > MAX_DENIALS && !violation) {
            violation = new SessionError(
              "GuardViolation",
              `${denials.size} tool calls denied in one call (limit ${MAX_DENIALS})`,
            );
            ac.abort();
          }
        },
      };
      const ultronServer = hasCommands(p.ir)
        ? await createUltronServer({
            commands: p.ir.commands ?? {},
            cwd: this.opts.workspaceRoot,
            ...(this.opts.runCommand ? { runCommand: this.opts.runCommand } : {}),
            onBusy: (b) => act.busy(b),
          })
        : undefined;
      let guard: Guard | undefined;
      const iteration = Array.isArray(c.iteration) && c.iteration.length > 0 ? [...c.iteration] : undefined;
      const sink = this.opts.journal;
      const journal =
        sink && iteration ? (e: JournalEntry) => sink(e.iteration ? e : { ...e, iteration: [...iteration] }) : sink;
      const options = buildOptions({
        ir: p.ir,
        objectDir: c.objectDir,
        projectRoot: this.opts.projectRoot,
        workspaceRoot: this.opts.workspaceRoot,
        facts: this.facts,
        schemas: this.opts.schemas,
        ...(p.method ? { output: p.method.output } : {}),
        ...(target !== undefined ? { resume: target } : {}),
        abortController: ac,
        ...(journal ? { journal } : {}),
        recorder,
        ...(ultronServer ? { ultronServer } : {}),
        ...(this.opts.claims ? { claims: this.opts.claims } : {}),
        ...(iteration ? { iteration } : {}),
        onGuard: (g: Guard) => {
          guard = g;
        },
      });
      // Max plan only (spec 5.3): checked in code before every driver request, repairs and resumes too.
      assertPlanAuth({ allowApiKey: c.allowApiKey === true, env: options.env });

      const out = await this.drive(p.key, text, options, ac, act, () => violation);
      if (!out.stalled) this.addCost(out.result, c.objectDir);
      // T13: a write denied for another iteration's claim fails the call, whatever the agent answered after it.
      if (guard && guard.conflicts > 0) {
        throw new SessionError(
          "WriteConflict",
          `${p.key}: ${guard.conflicts} workspace write(s) denied because another iteration of the parallel for claimed the file; the iterations are not independent`,
        );
      }
      if (violation) throw violation;
      if (out.stalled) {
        stalls++;
        const again = target ?? seenSession;
        if (stalls > 1 || again === undefined) {
          throw new SessionError(
            "Stalled",
            `${p.key}: no activity for ${STALL_MS / 60_000} min${stalls > 1 ? " twice" : " and no session to resume"}`,
          );
        }
        this.log(`stall ${p.key}: aborted after ${STALL_MS / 60_000} min, resuming session ${again}`);
        target = again;
        text = `${STALL_PROMPT}\n\nThen finish this task:\n\n${prompt}`;
        continue;
      }
      const r = out.result;
      if (denials.size > MAX_DENIALS) {
        throw new SessionError(
          "GuardViolation",
          `${denials.size} tool calls denied in one call (limit ${MAX_DENIALS})`,
        );
      }
      if (r.usageLimit === true) {
        // Never repaired or retried: a usage-limited session is paused (exit 75) and resumed later.
        throw new SessionError("UsageLimit", `${p.key} stopped at the plan's usage limit`, r.errors);
      }
      if (r.subtype !== "success") {
        throw new SessionError(kindOfSubtype(r.subtype), `${p.key} ended with ${r.subtype}`, r.errors);
      }
      if (typeof r.sessionId !== "string" || r.sessionId === "") {
        throw new SessionError("ApiError", `${p.key} returned a result without a session id`);
      }
      return r;
    }
  }

  /** Runs the driver, racing each event against the stall timer; never waits on a wedged driver. */
  private async drive(
    key: string,
    prompt: string,
    options: Record<string, unknown>,
    ac: AbortController,
    act: Activity,
    violation: () => SessionError | undefined,
  ): Promise<DriveOutcome> {
    let it: AsyncIterator<DriverEvent>;
    try {
      it = this.opts.driver.run({ key, prompt, options })[Symbol.asyncIterator]();
    } catch (e) {
      throw wrapDriverError(key, e);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let fire: (v: "stall") => void = () => {};
    const stall = new Promise<"stall">((resolve) => {
      fire = resolve;
    });
    const arm = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => (act.isBusy ? arm() : fire("stall")), STALL_MS);
    };
    act.onTouch = arm;
    let result: SessionResult | undefined;
    try {
      arm();
      for (;;) {
        const next = it.next();
        next.catch(() => {}); // settled after we may have left (abort): never unhandled
        let r: IteratorResult<DriverEvent> | "stall";
        try {
          r = await Promise.race([next, stall]);
        } catch (e) {
          if (violation()) return { stalled: false, result: emptyResult() };
          throw wrapDriverError(key, e);
        }
        if (r === "stall") {
          ac.abort();
          it.return?.()?.catch(() => {});
          return { stalled: true };
        }
        if (r.done) break;
        arm();
        if (r.value.type === "result") result = r.value.result;
        if (violation()) {
          ac.abort();
          it.return?.()?.catch(() => {});
          return { stalled: false, result: result ?? emptyResult() };
        }
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      act.onTouch = () => {};
    }
    if (!result) throw new SessionError("ApiError", `${key}: the driver ended without a result`);
    return { stalled: false, result };
  }
}

function emptyResult(): SessionResult {
  return { sessionId: "", subtype: "error_during_execution", errors: [], costUsd: 0, turns: 0 };
}

function wrapDriverError(key: string, e: unknown): Error {
  if (e instanceof SessionError || e instanceof PlanAuthError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  return new SessionError("ApiError", `${key}: driver failed: ${msg}`, [msg], { cause: e });
}

function repairPrompt(problems: string[]): string {
  return [
    "Your last answer did not meet this method's contract. Problems:",
    ...problems.map((x) => `- ${x}`),
    "Fix every problem above, then answer again with output that matches the output JSON schema exactly.",
  ].join("\n");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** The saved running total of `sessionId` (object.json `sessionCostUsd`), or undefined when absent or bad. */
function savedSessionCost(dir: string, sessionId: string): number | undefined {
  const map = readObjectJson(dir)?.sessionCostUsd;
  if (!isPlainObject(map) || !Object.hasOwn(map, sessionId)) return undefined;
  const v = map[sessionId];
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** Sets `sessionCostUsd[sessionId]` in object.json, keeping every other field. No object.json: nothing. */
function saveSessionCost(dir: string, sessionId: string, total: number): void {
  const file = join(dir, "object.json");
  let o: unknown;
  try {
    o = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return;
  }
  if (!isPlainObject(o)) return;
  const map: Record<string, unknown> = isPlainObject(o.sessionCostUsd) ? o.sessionCostUsd : {};
  Object.defineProperty(map, sessionId, { value: total, enumerable: true, writable: true, configurable: true });
  Object.defineProperty(o, "sessionCostUsd", { value: map, enumerable: true, writable: true, configurable: true });
  writeFileSync(file, `${JSON.stringify(o, null, 2)}\n`, "utf8");
}

function readObjectJson(dir: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(readFileSync(join(dir, "object.json"), "utf8"));
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
