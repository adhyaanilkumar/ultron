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

/**
 * Throws PlanAuthError when ANTHROPIC_API_KEY is set (non-blank) and allowApiKey
 * is not true. A blank key cannot bill, so it counts as unset. Never prints the key.
 */
export function assertPlanAuth(opts: PlanGuardOptions = {}): void {
  if (opts.allowApiKey === true) return;
  const key = process.env.ANTHROPIC_API_KEY;
  if (key === undefined || key.trim() === "") return;
  throw new PlanAuthError(
    "ANTHROPIC_API_KEY is set, so this session would bill per call. Unset it to use your Claude plan, or pass --allow-api-key.",
  );
}

/** Wraps a driver so every run checks the guard first; a refused run never reaches `inner`. */
export function withPlanGuard(inner: AgentDriver, opts: PlanGuardOptions = {}): AgentDriver {
  return {
    async *run(req: SessionRequest): AsyncIterable<DriverEvent> {
      assertPlanAuth(opts);
      yield* inner.run(req);
    },
  };
}
