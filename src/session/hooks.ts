// Runs PreToolUse hook callbacks the way the Agent SDK does, for the fake driver.
import type { HookCallbackMatcherLike, PreToolUseInput } from "./types.js";

export interface HookDecision {
  decision: "allow" | "deny";
  reason?: string;
  updatedInput?: Record<string, unknown>;
}

/** SDK matcher: absent, empty or `*` matches all tools; otherwise an anchored regex on the tool name. */
export function matcherApplies(matcher: string | undefined, toolName: string): boolean {
  if (matcher === undefined || matcher === "" || matcher === "*") return true;
  return new RegExp(`^(?:${matcher})$`).test(toolName);
}

/** Thrown before a session starts when its guard hooks are configured to fail open. */
export class GuardConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardConfigError";
  }
}

/**
 * Makes every PreToolUse matcher fail closed before a session starts. The SDK default
 * `onFailure: "continue"` lets the tool call go ahead when a guard hook throws, so a
 * matcher without `onFailure` gets `"block"`, set in place (the hooks object and its
 * matchers keep their identity, so options still pass through unchanged). A matcher
 * that explicitly asks for `"continue"` is refused with GuardConfigError.
 */
export function prepareFailClosedHooks(options: Record<string, unknown>): void {
  const hooks = options.hooks;
  if (!isRecord(hooks) || !Array.isArray(hooks.PreToolUse)) return;
  for (const m of hooks.PreToolUse as unknown[]) {
    if (!isRecord(m)) continue;
    if (m.onFailure === undefined) m.onFailure = "block";
    else if (m.onFailure !== "block") {
      const name = typeof m.matcher === "string" ? ` "${m.matcher}"` : "";
      throw new GuardConfigError(
        `PreToolUse matcher${name} has onFailure "${String(m.onFailure)}"; guard hooks must fail closed (onFailure "block").`,
      );
    }
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Calls every matching callback with `(input, toolUseID, {signal})`. Any deny wins
 * (spec section 2, SDK row); the last `updatedInput` from a non-denying hook is applied.
 * A callback that throws propagates: tests should fail loudly on a broken guard.
 */
export async function runPreToolUse(
  matchers: HookCallbackMatcherLike[] | undefined,
  input: Omit<PreToolUseInput, "hook_event_name" | "transcript_path">,
): Promise<HookDecision> {
  const full: PreToolUseInput = { hook_event_name: "PreToolUse", transcript_path: "", ...input };
  const reasons: string[] = [];
  let denied = false;
  let updatedInput: Record<string, unknown> | undefined;
  const controller = new AbortController();
  for (const m of matchers ?? []) {
    if (!matcherApplies(m.matcher, full.tool_name)) continue;
    for (const cb of m.hooks) {
      const out = await cb(full, full.tool_use_id, { signal: controller.signal });
      if (!isRecord(out)) continue;
      const specific = isRecord(out.hookSpecificOutput) ? out.hookSpecificOutput : undefined;
      if (specific?.permissionDecision === "deny") {
        denied = true;
        if (typeof specific.permissionDecisionReason === "string") reasons.push(specific.permissionDecisionReason);
      } else if (out.decision === "block") {
        denied = true;
        if (typeof out.reason === "string") reasons.push(out.reason);
      } else if (specific && isRecord(specific.updatedInput)) {
        updatedInput = specific.updatedInput;
      }
    }
  }
  if (denied) return reasons.length > 0 ? { decision: "deny", reason: reasons.join("; ") } : { decision: "deny" };
  return updatedInput ? { decision: "allow", updatedInput } : { decision: "allow" };
}
