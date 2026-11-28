import { describe, expect, it, vi } from "vitest";
import { matcherApplies, runPreToolUse } from "../../../src/session/hooks.js";

const base = { session_id: "s", cwd: "/tmp", tool_use_id: "t1" };

describe("matcherApplies", () => {
  it("absent, empty and * match every tool", () => {
    expect(matcherApplies(undefined, "Write")).toBe(true);
    expect(matcherApplies("", "Write")).toBe(true);
    expect(matcherApplies("*", "mcp__x__y")).toBe(true);
  });

  it("is an anchored regex over the tool name", () => {
    expect(matcherApplies("Edit|MultiEdit", "Edit")).toBe(true);
    expect(matcherApplies("Edit|MultiEdit", "NotebookEdit")).toBe(false);
    expect(matcherApplies("Write", "Write")).toBe(true);
    expect(matcherApplies("mcp__ultron__.*", "mcp__ultron__run")).toBe(true);
  });
});

describe("runPreToolUse", () => {
  it("allows with no hooks", async () => {
    const r = await runPreToolUse(undefined, { ...base, tool_name: "Glob", tool_input: {} });
    expect(r).toEqual({ decision: "allow" });
  });

  it("calls every matching hook even after a deny, and deny wins", async () => {
    const a = vi.fn(async () => ({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "nope" },
    }));
    const b = vi.fn(async () => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }));
    const r = await runPreToolUse([{ hooks: [a] }, { hooks: [b] }], { ...base, tool_name: "Write", tool_input: {} });
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("nope");
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("collects reasons from several denying hooks", async () => {
    const d = (m: string) => async () => ({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: m },
    });
    const r = await runPreToolUse([{ hooks: [d("one"), d("two")] }], { ...base, tool_name: "Write", tool_input: {} });
    expect(r.reason).toBe("one; two");
  });

  it("applies updatedInput from an allowing hook", async () => {
    const h = async () => ({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        updatedInput: { pattern: "*.md" },
      },
    });
    const r = await runPreToolUse([{ hooks: [h] }], { ...base, tool_name: "Glob", tool_input: { pattern: "*" } });
    expect(r).toEqual({ decision: "allow", updatedInput: { pattern: "*.md" } });
  });

  it("treats the legacy decision: block output as a deny", async () => {
    const h = async () => ({ decision: "block", reason: "legacy" });
    const r = await runPreToolUse([{ hooks: [h] }], { ...base, tool_name: "Write", tool_input: {} });
    expect(r).toEqual({ decision: "deny", reason: "legacy" });
  });
});
