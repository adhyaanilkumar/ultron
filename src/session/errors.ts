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
 * Maps a non-success SDK result subtype to its ErrorKind. Round 2: error text never decides `UsageLimit`
 * (a third-party HTTP 429 is an ApiError); only the driver's `usageLimit` flag does, checked by the caller.
 */
export function kindOfSubtype(subtype: Exclude<ResultSubtype, "success">): ErrorKind {
  switch (subtype) {
    case "error_max_turns":
      return "MaxTurns";
    case "error_max_budget_usd":
      return "Budget";
    case "error_max_structured_output_retries":
      return "ContractViolation";
    default:
      return "ApiError";
  }
}
