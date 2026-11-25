// Session errors (spec section 4 Errors row): every failure the session manager raises carries an ErrorKind.
import type { ErrorKind } from "../escalation/index.js";
import type { ResultSubtype } from "./types.js";

export class SessionError extends Error {
  readonly kind: ErrorKind;
  /** Error lines (Ajv errors, SDK errors) behind this failure. */
  readonly errors: string[];
  constructor(kind: ErrorKind, message: string, errors: string[] = [], options?: { cause?: unknown }) {
    super(`${kind}: ${message}`, options);
    this.name = "SessionError";
    this.kind = kind;
    this.errors = errors;
  }
}

/**
 * Plan decision: SessionResult carries no explicit rate-limit signal, so a non-success result whose error
 * text names a usage or rate limit is a UsageLimit (exit 75, resumable later) rather than an ApiError.
 */
const USAGE_LIMIT = /usage limit|rate[ _-]?limit/i;

/** Maps a non-success SDK result subtype to its ErrorKind. */
export function kindOfSubtype(subtype: Exclude<ResultSubtype, "success">, errors: string[]): ErrorKind {
  switch (subtype) {
    case "error_max_turns":
      return "MaxTurns";
    case "error_max_budget_usd":
      return "Budget";
    case "error_max_structured_output_retries":
      return "ContractViolation";
    default:
      return errors.some((e) => USAGE_LIMIT.test(e)) ? "UsageLimit" : "ApiError";
  }
}
