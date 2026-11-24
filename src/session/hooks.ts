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
