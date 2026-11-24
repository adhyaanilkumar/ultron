// SdkDriver: wraps the Claude Agent SDK `query()`. Options pass through unchanged;
// the Max-plan guard and the fail-closed hook check run before `query()` on every call.
import type { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { prepareFailClosedHooks } from "./hooks.js";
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
    const query = this.query ?? (await import("@anthropic-ai/claude-agent-sdk")).query;
    let last: Record<string, unknown> | undefined;
    const stream = query({ prompt: req.prompt, options: req.options as Parameters<QueryFn>[0]["options"] });
    for await (const msg of stream as AsyncIterable<unknown>) {
      if (typeof msg === "object" && msg !== null && (msg as Record<string, unknown>).type === "result") {
        last = msg as Record<string, unknown>;
      }
    }
    if (!last) throw new Error(`SdkDriver: query() for "${req.key}" ended without a result message`);
    yield { type: "result", result: mapResult(last) };
  }
}

/** Maps an SDK `SDKResultMessage` to a SessionResult, reading fields defensively. */
export function mapResult(msg: Record<string, unknown>): SessionResult {
  const raw = msg.subtype;
  const known = (RESULT_SUBTYPES as readonly unknown[]).includes(raw);
  const subtype = known ? (raw as SessionResult["subtype"]) : "error_during_execution";
  const errors = Array.isArray(msg.errors) ? msg.errors.map(String) : [];
  if (!known) errors.push(`unknown SDK result subtype: ${String(raw)}`);
  const r: SessionResult = {
    sessionId: typeof msg.session_id === "string" ? msg.session_id : "",
    subtype,
    errors: subtype === "success" ? [] : errors,
    costUsd: typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : 0,
    turns: typeof msg.num_turns === "number" ? msg.num_turns : 0,
  };
  if (subtype === "success" && msg.structured_output !== undefined) r.structured = msg.structured_output;
  return r;
}
