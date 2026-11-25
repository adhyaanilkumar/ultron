/** Error kinds the runtime raises (spec §4 "Errors (ErrorKind)"). */
export const ERROR_KINDS = [
  "ContractViolation",
  "MaxTurns",
  "Budget",
  "ApiError",
  "UsageLimit",
  "Stalled",
  "GuardViolation",
  "Rejected",
  "CommandFailed",
  "Raised",
  "WriteConflict",
] as const;

export type ErrorKind = (typeof ERROR_KINDS)[number];

/** One `try` round: what the object did and the error it ended with. */
export interface EscalationRound {
  round: number;
  did: string;
  error: string;
}

export interface EscalationInput {
  /** `.ultron/runs/<run>`; docs go to `<runDir>/escalations/E<n>.md`. */
  runDir: string;
  className: string;
  /** Omitted when no object is involved (a program `raise` outside any object call). */
  objectId?: string;
  method: string;
  kind: ErrorKind;
  /** For kind `Raised` from a user `raise K(..)` of another kind: K (decision 39). */
  raisedAs?: string;
  rounds: EscalationRound[];
  lastErrors: string[];
  links?: string[];
}

export interface EscalationResult {
  /** "E1", "E2", ... within one run. */
  id: string;
  path: string;
  issueKey?: string;
}

/** Target of `try … escalate (e) to <target>` (spec §4). */
export interface Escalator {
  escalate(input: EscalationInput): Promise<EscalationResult>;
}
