// Session layer types (spec section 5.3). Option and message names follow the
// Claude Agent SDK TypeScript reference (checked 2026-11-25 against
// code.claude.com/docs/en/agent-sdk/typescript and @anthropic-ai/claude-agent-sdk 0.3.331).

/** One SDK session call. `options` is the SDK `Options` object, passed through as is. */
export interface SessionRequest {
  /** Fixture key `<Class>.<method>` (spec section 6.1). */
  key: string;
  prompt: string;
  options: Record<string, unknown>;
}

export const RESULT_SUBTYPES = [
  "success",
  "error_max_turns",
  "error_during_execution",
  "error_max_budget_usd",
  "error_max_structured_output_retries",
] as const;

export type ResultSubtype = (typeof RESULT_SUBTYPES)[number];
export type ErrorSubtype = Exclude<ResultSubtype, "success">;

export interface SessionResult {
  sessionId: string;
  subtype: ResultSubtype;
  structured?: unknown;
  errors: string[];
  /** SDK `total_cost_usd`: a running total for the session (cumulative across resumes), not a delta. */
  costUsd: number;
  turns: number;
  /** Set by the driver when the plan's own usage limit stopped the turn (T10 round 2). */
  usageLimit?: boolean;
}

export type DriverEvent =
  | { type: "tool_use"; tool: string; input: unknown; decision: "allow" | "deny"; reason?: string }
  | { type: "result"; result: SessionResult }
  /** Any other SDK message (T10 round 2): the stall watchdog's activity signal. */
  | { type: "progress"; sdkType: string };

/** A driver runs one session call; the last event is always the `result`. */
export interface AgentDriver {
  run(req: SessionRequest): AsyncIterable<DriverEvent>;
}

/** One prompt-method (or constructor) call on an object, as T09 asks for it. */
export interface SessionCall {
  /** Instance dir, used as `cwd`. */
  objectDir: string;
  className: string;
  /** Method name; `init` for constructors. */
  method: string;
  /** Call arguments (already validated by the caller). */
  args: Record<string, unknown>;
  /** Saved SDK session id to resume, if the object has one. */
  sessionId?: string;
  /** Skip the Max-plan guard (`--allow-api-key`). */
  allowApiKey?: boolean;
  /** T13: the `parallel for` iteration path of the call ([i], [i, j] nested); absent outside any loop. */
  iteration?: number[];
}

/**
 * Runs a call on an object through a driver: builds SDK options, resumes the
 * object's session, checks contracts. Implemented by the session manager (T10);
 * T09 depends only on this interface.
 */
export interface SessionRunner {
  call(c: SessionCall): Promise<SessionResult>;
}

/** SDK hook shapes, kept structural so the driver does not load the SDK at runtime. */
export interface PreToolUseInput {
  hook_event_name: "PreToolUse";
  tool_name: string;
  tool_input: unknown;
  tool_use_id: string;
  session_id: string;
  cwd: string;
  transcript_path: string;
}

export type HookCallbackLike = (
  input: PreToolUseInput,
  toolUseID: string | undefined,
  options: { signal: AbortSignal },
) => Promise<unknown>;

export interface HookCallbackMatcherLike {
  matcher?: string;
  hooks: HookCallbackLike[];
  /** SDK 0.3.331: what a throwing/invalid hook does. Default `continue` (fail open); ultron requires `block`. */
  onFailure?: "continue" | "block";
}
