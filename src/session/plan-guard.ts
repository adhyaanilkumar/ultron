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

function isSet(key: unknown): boolean {
  return typeof key === "string" && key.trim() !== "";
}

/**
 * Throws PlanAuthError when ANTHROPIC_API_KEY is set (non-blank) in process.env or in
 * the session's `options.env`, and allowApiKey is not true. A blank key cannot bill,
 * so it counts as unset. Never prints the key.
 */
export function assertPlanAuth(opts: AssertPlanAuthOptions = {}): void {
  if (opts.allowApiKey === true) return;
  const env = opts.env;
  const sessionKey =
    typeof env === "object" && env !== null ? (env as Record<string, unknown>).ANTHROPIC_API_KEY : undefined;
  if (!isSet(process.env.ANTHROPIC_API_KEY) && !isSet(sessionKey)) return;
  throw new PlanAuthError(
    "ANTHROPIC_API_KEY is set, so this session would bill per call. Unset it to use your Claude plan, or pass --allow-api-key.",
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
