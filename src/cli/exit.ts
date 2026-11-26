// T16 exit codes (spec 5.5). A gate pause reaches the CLI as runProgram's UltronError("Internal") with the
// GatePaused as its `cause` (asUltron wraps every value without a known kind), so pauses are found anywhere in
// the cause chain. See sdlc/v0/tasks/T16/plan.md.
import { GatePaused } from "../std/natives.js";
import { UsageError } from "./args.js";

export const EXIT = { ok: 0, runtime: 1, usage: 2, escalated: 3, paused: 75 } as const;

const MAX_CAUSES = 32;

/** Every error in `e`'s cause chain, `e` first; stops at a cycle or after MAX_CAUSES. */
function chain(e: unknown): unknown[] {
  const out: unknown[] = [];
  let cur: unknown = e;
  while (cur !== undefined && cur !== null && out.length < MAX_CAUSES && !out.includes(cur)) {
    out.push(cur);
    cur = typeof cur === "object" ? (cur as { cause?: unknown }).cause : undefined;
  }
  return out;
}

function kindOf(e: unknown): unknown {
  return typeof e === "object" && e !== null ? (e as { kind?: unknown }).kind : undefined;
}

/** True for a paused run: a UsageLimit, or a GatePaused anywhere in the cause chain. */
export function isPaused(e: unknown): boolean {
  return chain(e).some(
    (x) => x instanceof GatePaused || (x instanceof Error && x.name === "GatePaused") || kindOf(x) === "UsageLimit",
  );
}

/** The GatePaused behind `e`, if any. */
export function gatePauseOf(e: unknown): GatePaused | undefined {
  return chain(e).find((x): x is GatePaused => x instanceof GatePaused);
}

export function exitCodeOf(e: unknown): number {
  if (e instanceof UsageError) return EXIT.usage;
  if (isPaused(e)) return EXIT.paused;
  return EXIT.runtime;
}

/** `Kind: message` (the kind named once), or `Name: message` for errors without a kind. */
export function errorLine(e: unknown): string {
  const kind = kindOf(e);
  const msg = e instanceof Error ? e.message : String(e);
  const label = typeof kind === "string" ? kind : e instanceof Error ? e.name || "Error" : "Error";
  return msg.startsWith(`${label}:`) ? msg : `${label}: ${msg}`;
}
