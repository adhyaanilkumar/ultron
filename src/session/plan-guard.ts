// Max-plan guard (spec section 5.3, owner 2026-11-24): never bill per call by accident.
import type { AgentDriver, DriverEvent, SessionRequest } from "./types.js";

export class PlanAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanAuthError";
  }
}

export interface PlanGuardOptions {
  /** `--allow-api-key` / `allowApiKey: true` skips the check. */
  allowApiKey?: boolean;
}

export interface AssertPlanAuthOptions extends PlanGuardOptions {
  /** The session's SDK `options.env`, which replaces the subprocess env when given. */
  env?: unknown;
}

/** Env vars that bypass plan login and bill per call (spec section 5.3, decision 24). */
const BILLING_VARS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;

function isSet(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * Throws PlanAuthError when ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN is set (non-blank)
 * in process.env or in the session's `options.env`, and allowApiKey is not true. A blank
 * value cannot bill, so it counts as unset. The message names the variables, never a value.
 */
export function assertPlanAuth(opts: AssertPlanAuthOptions = {}): void {
  if (opts.allowApiKey === true) return;
  const env = opts.env;
  const sessionEnv = typeof env === "object" && env !== null ? (env as Record<string, unknown>) : {};
  const set = BILLING_VARS.filter((v) => isSet(process.env[v]) || isSet(sessionEnv[v]));
  if (set.length === 0) return;
  const one = set.length === 1;
  throw new PlanAuthError(
    `${set.join(" and ")} ${one ? "is" : "are"} set, so this session would bill per call. ` +
      `Unset ${one ? "it" : "them"} to use your Claude plan, or pass --allow-api-key.`,
  );
}

/** Wraps a driver so every run checks the guard first; a refused run never reaches `inner`. */
export function withPlanGuard(inner: AgentDriver, opts: PlanGuardOptions = {}): AgentDriver {
  return {
    async *run(req: SessionRequest): AsyncIterable<DriverEvent> {
      assertPlanAuth({ ...opts, env: req.options.env });
      yield* inner.run(req);
    },
  };
}
