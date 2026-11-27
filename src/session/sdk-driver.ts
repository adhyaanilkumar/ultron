// SdkDriver: wraps the Claude Agent SDK `query()`. Options pass through unchanged;
// the Max-plan guard, the fail-closed hook check and the plugin file check run before `query()` on every call
// (only those prevent a send), and the CLI's start-up message is judged for the plugins ultron named (T40: an
// alarm after the fact).
import type { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { prepareFailClosedHooks } from "./hooks.js";
import { assertPluginsPresent, pluginLoadProblem } from "./personal-context.js";
import { assertPlanAuth } from "./plan-guard.js";
import {
  type AgentDriver,
  type DriverEvent,
  RESULT_SUBTYPES,
  type SessionRequest,
  type SessionResult,
} from "./types.js";

export type QueryFn = typeof sdkQuery;

export interface SdkDriverOptions {
  /** Injected for tests; defaults to the SDK's `query`, loaded lazily on first live call. */
  query?: QueryFn;
  allowApiKey?: boolean;
}

export class SdkDriver implements AgentDriver {
  private readonly query: QueryFn | undefined;
  private readonly allowApiKey: boolean;

  constructor(opts: SdkDriverOptions = {}) {
    this.query = opts.query;
    this.allowApiKey = opts.allowApiKey === true;
  }

  async *run(req: SessionRequest): AsyncIterable<DriverEvent> {
    assertPlanAuth({ allowApiKey: this.allowApiKey, env: req.options.env });
    prepareFailClosedHooks(req.options);
    // T40: never start a live session without every file ultron's e-mail filter needs. This runs before query():
    // it is the check that prevents a send.
    const plugins = assertPluginsPresent(req.options);
    const cwd = typeof req.options.cwd === "string" ? req.options.cwd : undefined;
    const query = this.query ?? (await import("@anthropic-ai/claude-agent-sdk")).query;
    let last: Record<string, unknown> | undefined;
    let limited = false;
    const stream = query({ prompt: req.prompt, options: req.options as Parameters<QueryFn>[0]["options"] });
    let problem: string | undefined;
    try {
      for await (const msg of stream as AsyncIterable<unknown>) {
        if (typeof msg !== "object" || msg === null) continue;
        const m = msg as Record<string, unknown>;
        if (plugins.length > 0 && m.type === "system" && m.subtype === "init") {
          // T40 round 2: the CLI says here which plugins it loaded. Without ultron's, the account e-mail is in the
          // context, so ultron's run stops at this message: nothing more is read and no result is mapped. Round 3:
          // this is an ALARM, not a guard. Measured live, the CLI still sent the turn's requests about 83 ms after
          // the abort; the error says so.
          problem = pluginLoadProblem(m, plugins, cwd);
          if (problem !== undefined) {
            stopSession(stream, req.options);
            break;
          }
        }
        if (m.type === "result") {
          last = m;
          continue;
        }
        const status = rateLimitStatus(m);
        if (status !== undefined) limited = status === "rejected"; // a later allowed event lifts it (round 3)
        // T10 round 2: every other message is progress, so the session manager's stall watchdog sees activity.
        yield { type: "progress", sdkType: typeof m.type === "string" ? m.type : "unknown" };
      }
    } catch (e) {
      // T32 (measured live, SDK 0.3.331): after YIELDING an error result (error_max_turns, ...), query() THROWS
      // "Claude Code returned an error result: ...". The result it yielded is the answer, so its subtype decides
      // the error kind. A throw with no result before it, or after a success, stays a driver failure.
      // Round 2: once the plugin alarm is set, NO error from the stream is reported in its place. Leaving the
      // loop closes the stream (`return()`), and a close that throws (AbortError) lands here too; the alarm
      // below is the error to report, whatever the stream did after the stop.
      if (problem === undefined && (!last || mapResult(last).subtype === "success")) throw e;
    }
    if (problem !== undefined) throw new Error(problem);
    if (!last) throw new Error(`SdkDriver: query() for "${req.key}" ended without a result message`);
    const result = mapResult(last);
    if (limited && result.subtype !== "success") result.usageLimit = true;
    yield { type: "result", result };
  }
}

/**
 * Ends a running query: `Query.close()` (SDK 0.3.331: "terminates the underlying process") if the stream has
 * one, and the caller's abort controller. Leaving the `for await` returns the iterator as well. A stop that throws
 * never hides the refusal that follows. It does not recall a request the CLI has already sent, or is about to.
 */
function stopSession(stream: unknown, options: Record<string, unknown>): void {
  const stops = [
    () => {
      const close = (stream as { close?: unknown } | null)?.close;
      if (typeof close === "function") close.call(stream);
    },
    () => {
      if (options.abortController instanceof AbortController) options.abortController.abort();
    },
  ];
  for (const stop of stops) {
    try {
      stop();
    } catch {
      // The refusal is the error to report.
    }
  }
}

/** SDK 0.3.331 `SDKRateLimitEvent` status; `"rejected"` is the plan's usage limit. Undefined for other messages. */
function rateLimitStatus(m: Record<string, unknown>): string | undefined {
  if (m.type !== "rate_limit_event") return undefined;
  const info = m.rate_limit_info;
  if (typeof info !== "object" || info === null) return undefined;
  const s = (info as Record<string, unknown>).status;
  return typeof s === "string" ? s : undefined;
}

/** The CLI's own plan-limit text on an API-error turn (e.g. "Claude AI usage limit reached|<reset>"). */
const PLAN_LIMIT_TEXT = /^Claude AI usage limit reached/i;

/**
 * Maps an SDK `SDKResultMessage` to a SessionResult, reading fields defensively. SDK 0.3.331: a turn that
 * ended on an API error is `subtype: "success"` with `is_error: true` and the error text in `result`; that
 * maps to `error_during_execution` (never a success).
 */
export function mapResult(msg: Record<string, unknown>): SessionResult {
  const raw = msg.subtype;
  const known = (RESULT_SUBTYPES as readonly unknown[]).includes(raw);
  const apiError = raw === "success" && msg.is_error === true;
  const subtype = known && !apiError ? (raw as SessionResult["subtype"]) : "error_during_execution";
  const errors = Array.isArray(msg.errors) ? msg.errors.map(String) : [];
  if (!known) errors.push(`unknown SDK result subtype: ${String(raw)}`);
  if (apiError) errors.push(typeof msg.result === "string" && msg.result !== "" ? msg.result : "API error");
  const r: SessionResult = {
    sessionId: typeof msg.session_id === "string" ? msg.session_id : "",
    subtype,
    errors: subtype === "success" ? [] : errors,
    costUsd: typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : 0,
    turns: typeof msg.num_turns === "number" ? msg.num_turns : 0,
  };
  if (subtype === "success" && msg.structured_output !== undefined) r.structured = msg.structured_output;
  if (apiError && typeof msg.result === "string" && PLAN_LIMIT_TEXT.test(msg.result.trim())) r.usageLimit = true;
  return r;
}
