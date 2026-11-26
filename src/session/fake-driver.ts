// FakeDriver (spec section 6.1): replays fixtures offline, passing every tool call
// through the same PreToolUse hooks the SDK would call. Never touches the network.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { prepareFailClosedHooks, runPreToolUse } from "./hooks.js";
import type {
  AgentDriver,
  DriverEvent,
  ErrorSubtype,
  HookCallbackMatcherLike,
  SessionRequest,
  SessionResult,
} from "./types.js";

export type FakeStep =
  /**
   * A tool call. With `when` (T17), it runs only when a prompt of this session (this call or an earlier one, such
   * as the constructor prompt that names the object's task) contains that text; otherwise it is skipped.
   */
  | { tool: string; input: Record<string, unknown>; when?: string }
  | { structured: unknown }
  | { error: ErrorSubtype; message?: string }
  /** The plan's usage limit stopped the turn (for T10/T12 tests): an error result flagged `usageLimit`. */
  | { usageLimit: true; message?: string };

export interface FakeDriverOptions {
  /** key `<Class>.<method>` -> one step list per call index. */
  fixtures: Record<string, FakeStep[][]>;
}

export class FakeDriver implements AgentDriver {
  readonly requests: SessionRequest[] = [];
  private readonly fixtures: Record<string, FakeStep[][]>;
  private readonly callCounts = new Map<string, number>();
  /** Session id -> every prompt sent in it, for `when` steps. */
  private readonly prompts = new Map<string, string>();

  constructor(opts: FakeDriverOptions) {
    this.fixtures = opts.fixtures;
  }

  async *run(req: SessionRequest): AsyncIterable<DriverEvent> {
    this.requests.push(req);
    const index = this.callCounts.get(req.key) ?? 0;
    this.callCounts.set(req.key, index + 1);
    const steps = this.fixtures[req.key]?.[index];
    if (!steps) throw new Error(`FakeDriver: no fixture for key "${req.key}" call ${index}`);

    const opts = req.options;
    // Same fail-closed rule as SdkDriver; a hook that throws here always stops the run.
    prepareFailClosedHooks(opts);
    const sessionId = typeof opts.resume === "string" && opts.resume !== "" ? opts.resume : `fake-${randomUUID()}`;
    const cwd = typeof opts.cwd === "string" ? opts.cwd : process.cwd();
    const seen = [this.prompts.get(sessionId) ?? "", req.prompt].join("\n");
    this.prompts.set(sessionId, seen);
    const hooks = readPreToolUse(opts.hooks);
    let turns = 0;

    for (const step of steps) {
      turns++;
      if ("tool" in step) {
        if (typeof step.when === "string" && !seen.includes(step.when)) continue;
        const decision = await runPreToolUse(hooks, {
          tool_name: step.tool,
          tool_input: step.input,
          tool_use_id: `toolu_fake_${randomUUID()}`,
          session_id: sessionId,
          cwd,
        });
        if (decision.decision === "deny") {
          yield decision.reason === undefined
            ? { type: "tool_use", tool: step.tool, input: step.input, decision: "deny" }
            : { type: "tool_use", tool: step.tool, input: step.input, decision: "deny", reason: decision.reason };
          continue;
        }
        const input = decision.updatedInput ?? step.input;
        executeFileTool(step.tool, input, cwd);
        yield { type: "tool_use", tool: step.tool, input, decision: "allow" };
        continue;
      }
      if ("usageLimit" in step) {
        yield result({
          sessionId,
          subtype: "error_during_execution",
          errors: [step.message ?? "Claude AI usage limit reached"],
          costUsd: 0,
          turns,
          usageLimit: true,
        });
        return;
      }
      if ("error" in step) {
        yield result({
          sessionId,
          subtype: step.error,
          errors: [step.message ?? `fake ${step.error}`],
          costUsd: 0,
          turns,
        });
        return;
      }
      const structured = hasSelf(step.structured) ? fillSelf(step.structured, selfRef(cwd)) : step.structured;
      yield result({ sessionId, subtype: "success", structured, errors: [], costUsd: 0, turns });
      return;
    }
    // Step list ended without a final step: a success with no structured output.
    yield result({ sessionId, subtype: "success", errors: [], costUsd: 0, turns });
  }
}

const SELF = "{{self}}";

/** `ult://<Class>/<id>` of the calling object: its instance dir (the request's cwd) is `.agents/<Class>/<id>`. */
function selfRef(cwd: string): string {
  const dir = resolve(cwd);
  return `ult://${basename(dirname(dir))}/${basename(dir)}`;
}

function hasSelf(v: unknown): boolean {
  if (typeof v === "string") return v.includes(SELF);
  if (Array.isArray(v)) return v.some(hasSelf);
  if (v !== null && typeof v === "object") return Object.values(v).some(hasSelf);
  return false;
}

/**
 * T17 (decision 48): `{{self}}` in a structured string becomes the calling object's ref, so a static fixture can
 * return a doc ref of an object made inside a loop (random id). Returns a copy; the fixture stays unchanged.
 */
function fillSelf(v: unknown, self: string): unknown {
  if (typeof v === "string") return v.includes(SELF) ? v.split(SELF).join(self) : v;
  if (Array.isArray(v)) return v.map((x) => fillSelf(x, self));
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      Object.defineProperty(out, k, { value: fillSelf(x, self), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return v;
}

function result(r: SessionResult): DriverEvent {
  return { type: "result", result: r };
}

function readPreToolUse(hooks: unknown): HookCallbackMatcherLike[] | undefined {
  if (typeof hooks !== "object" || hooks === null) return undefined;
  const list = (hooks as Record<string, unknown>).PreToolUse;
  return Array.isArray(list) ? (list as HookCallbackMatcherLike[]) : undefined;
}

/** Runs allowed Write/Edit calls for real, so guard and doc-validator tests see real files. */
function executeFileTool(tool: string, input: Record<string, unknown>, cwd: string): void {
  const filePath = input.file_path;
  if (typeof filePath !== "string") return;
  const abs = resolve(cwd, filePath);
  if (tool === "Write" && typeof input.content === "string") {
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, input.content, "utf8");
  } else if (tool === "Edit" && typeof input.old_string === "string" && typeof input.new_string === "string") {
    const before = readFileSync(abs, "utf8");
    const after =
      input.replace_all === true
        ? before.split(input.old_string).join(input.new_string)
        : before.replace(input.old_string, () => input.new_string as string);
    writeFileSync(abs, after, "utf8");
  }
}
