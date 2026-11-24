// T07 acceptance: tool allowlist (no-matcher hook), Bash always denied, denial counter -> GuardViolation,
// journal for every decision (spec section 4 Tools/Bash/Errors rows, 6.2 "Tool allowlist", 8 risk rows).
// Assumed API: see helpers.ts header.
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { GuardViolation } from "../../../src/guard/index.js";
import { asObj, call, createGuard, ctxFor, makeWorld, type World } from "./helpers.js";

let w: World;
beforeAll(() => {
  w = makeWorld();
});

describe("T07 tool allowlist", () => {
  const tools = ["Read", "Glob", "mcp__ultron__run"];

  it("tools on the list are allowed", async () => {
    expect((await asObj(w, w.A, "Read", { file_path: "private/notes.md" }, { tools })).denied).toBe(false);
    expect((await asObj(w, w.A, "mcp__ultron__run", { name: "test" }, { tools })).denied).toBe(false);
  });

  it("a known tool not on the list is denied", async () => {
    expect((await asObj(w, w.A, "Write", { file_path: "private/x.md", content: "x" }, { tools })).denied).toBe(true);
    expect((await asObj(w, w.A, "WebFetch", { url: "https://example.com", prompt: "x" }, { tools })).denied).toBe(true);
  });

  it("unknown tool names (new SDK tools, other MCP tools) are denied", async () => {
    expect((await asObj(w, w.A, "BrandNewTool2027", {}, { tools })).denied).toBe(true);
    expect((await asObj(w, w.A, "mcp__evil__exfiltrate", {}, { tools })).denied).toBe(true);
    // case variants of a listed tool are not the listed tool
    expect((await asObj(w, w.A, "read", { file_path: "private/notes.md" }, { tools })).denied).toBe(true);
  });

  it("the allowlist hook has no matcher (it sees every tool)", () => {
    const g = createGuard(ctxFor(w, w.A, { tools }));
    expect(g.hooks.PreToolUse.some((m) => m.matcher === undefined || m.matcher === "" || m.matcher === "*")).toBe(true);
  });

  it("Bash is always denied, even if a class lists it", async () => {
    const r1 = await asObj(w, w.A, "Bash", { command: "ls" }, { tools });
    expect(r1.denied).toBe(true);
    const r2 = await asObj(w, w.A, "Bash", { command: "echo hi" }, { tools: [...tools, "Bash"] });
    expect(r2.denied).toBe(true);
    expect(r2.reasons.join(" ")).toMatch(/bash/i);
  });
});

describe("T07 denial counter -> GuardViolation", () => {
  const otherPrivate = () => join(w.B.dir, "private", "notes.md");

  it("five denials in one call do not raise", async () => {
    const g = createGuard(ctxFor(w, w.A));
    for (let i = 0; i < 5; i++)
      expect((await call(g, w, w.A.dir, "Read", { file_path: otherPrivate() })).denied).toBe(true);
    expect(g.denials).toBe(5);
    expect(() => g.check()).not.toThrow();
  });

  it("six denials in one call raise GuardViolation", async () => {
    const g = createGuard(ctxFor(w, w.A));
    for (let i = 0; i < 6; i++) await call(g, w, w.A.dir, "Read", { file_path: otherPrivate() });
    expect(g.denials).toBe(6);
    let err: unknown;
    try {
      g.check();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GuardViolation);
    expect(err).toBeInstanceOf(Error);
    expect((err as GuardViolation).kind).toBe("GuardViolation");
    expect((err as GuardViolation).denials).toBe(6);
  });

  it("allowed calls do not count; mixed denial kinds (path + allowlist + Bash) count together", async () => {
    const g = createGuard(ctxFor(w, w.A, { tools: ["Read", "Glob"] }));
    for (let i = 0; i < 10; i++) await call(g, w, w.A.dir, "Read", { file_path: "private/notes.md" });
    expect(g.denials).toBe(0);
    await call(g, w, w.A.dir, "Read", { file_path: otherPrivate() });
    await call(g, w, w.A.dir, "Bash", { command: "ls" });
    await call(g, w, w.A.dir, "UnknownTool", {});
    await call(g, w, w.A.dir, "Read", { file_path: join(w.ultron, "runs", "r1", "journal.jsonl") });
    await call(g, w, w.A.dir, "Glob", { pattern: "*", path: w.agents });
    await call(g, w, w.A.dir, "Read", { file_path: join(w.S.dir, "protected", "notes.md") });
    expect(g.denials).toBeGreaterThanOrEqual(6);
    expect(() => g.check()).toThrow(GuardViolation);
  });

  it("each guard is per call: a fresh guard starts at zero", () => {
    expect(createGuard(ctxFor(w, w.A)).denials).toBe(0);
  });
});

describe("T07 journal", () => {
  it("every decision (allow and deny) is journaled, denials with a reason", async () => {
    const entries: { tool: string; decision: string; reason?: string }[] = [];
    const g = createGuard(ctxFor(w, w.A, { journal: (e) => entries.push(e) }));
    await call(g, w, w.A.dir, "Read", { file_path: "private/notes.md" });
    const afterAllow = entries.length;
    expect(afterAllow).toBeGreaterThan(0);
    expect(entries.every((e) => e.tool === "Read" && e.decision === "allow")).toBe(true);
    await call(g, w, w.A.dir, "Read", { file_path: join(w.B.dir, "private", "notes.md") });
    const denies = entries.slice(afterAllow).filter((e) => e.decision === "deny");
    expect(denies.length).toBeGreaterThan(0);
    expect(denies.every((e) => typeof e.reason === "string" && e.reason.length > 0)).toBe(true);
  });
});
