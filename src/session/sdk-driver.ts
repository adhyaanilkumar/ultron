// SdkDriver: wraps the Claude Agent SDK `query()`. The options are read once into an inert, frozen snapshot
// built here, with the child's env and cwd pinned (decision 55 e, round 4); the Max-plan guard checks that
// snapshot and `query()` gets that same object, in one synchronous step. The snapshot also carries the driver's
// own `spawnClaudeCodeProcess` (decision 57): the guard checks again what the SDK built, where the child starts.
import type { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { prepareFailClosedHooks } from "./hooks.js";
import { assertSnapshotPlanAuth, readOptionsOnce, snapshotOptions } from "./plan-guard.js";
import { guardSpawn } from "./spawn-guard.js";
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
    // The SDK is loaded first: nothing awaits between the snapshot, the check and query().
    const query = this.query ?? (await import("@anthropic-ai/claude-agent-sdk")).query;
    const { key, prompt } = req;
    const top = readOptionsOnce(req.options);
    // The hook check may run caller getters, so it runs before the inert copy is made; its error is thrown
    // after the Max-plan check, so a refused session reports PlanAuthError first (T06 round 2 order).
    let hookError: { error: unknown } | undefined;
    try {
      prepareFailClosedHooks(top);
    } catch (error) {
      hookError = { error };
    }
    // Decision 57: with the check on, query() always gets the driver's own spawn function, which wraps the
    // caller's (read once, above). With allowApiKey both checks are off and query() gets the caller's options.
    const guard = this.allowApiKey ? undefined : guardSpawn(top);
    const options = snapshotOptions(top, {
      pinChild: true,
      unchecked: this.allowApiKey,
      ...(guard ? { spawn: guard.spawn } : {}),
    });
    if (!this.allowApiKey) assertSnapshotPlanAuth(options);
    if (hookError) throw hookError.error;
    const callerSpawn = top.spawnClaudeCodeProcess;
    if (guard && callerSpawn && typeof callerSpawn !== "function") {
      throw new TypeError("SdkDriver: options.spawnClaudeCodeProcess is not a function");
    }
    let last: Record<string, unknown> | undefined;
    let limited = false;
    let stream: unknown;
    try {
      stream = query({ prompt, options: options as Parameters<QueryFn>[0]["options"] });
      for await (const msg of stream as AsyncIterable<unknown>) {
        if (typeof msg !== "object" || msg === null) continue;
        const m = msg as Record<string, unknown>;
        if (m.type === "result") {
          last = m;
          continue;
        }
        const status = rateLimitStatus(m);
        if (status !== undefined) limited = status === "rejected"; // a later allowed event lifts it (round 3)
        // T10 round 2: every other message is progress, so the session manager's stall watchdog sees activity.
        yield { type: "progress", sdkType: typeof m.type === "string" ? m.type : "unknown" };
      }
    } catch (error) {
      // A start the spawn check refused: the caller gets that PlanAuthError, whatever the SDK made of the throw.
      const refusal = guard?.refusal();
      if (refusal === undefined) throw error;
      closeQuery(stream);
      throw refusal;
    }
    const refusal = guard?.refusal();
    if (refusal !== undefined) {
      closeQuery(stream);
      throw refusal;
    }
    if (!last) throw new Error(`SdkDriver: query() for "${key}" ended without a result message`);
    const result = mapResult(last);
    if (limited && result.subtype !== "success") result.usageLimit = true;
    yield { type: "result", result };
  }
}

/**
 * Closes a query whose child was refused, so the SDK runs its cleanup (on a sessionStore resume it deletes its
 * `claude-resume-*` copy of the config dir). A stream with no `close` (a test stub) is left alone.
 */
function closeQuery(stream: unknown): void {
  try {
    (stream as { close?: () => void } | undefined)?.close?.();
  } catch {
    // already closed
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
