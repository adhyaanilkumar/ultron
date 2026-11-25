// T11 acceptance: statements, expressions, fn, scopes, program args, limits, fail-closed runtime errors.
// Spec 3.2 (grammar), 4 (semantics), 5.1 runtime/interpreter. T03 (checker) is not merged, so every bad
// program here must fail closed at run time with a clear error.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildProgram,
  loadInterpreter,
  makeWorld,
  noRunner,
  options,
  type RunProgramOptions,
  recorder,
  rejection,
  type World,
} from "./helpers.js";
import { P } from "./programs.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

/** Runs program `name` (DECLS + P[name]) with natives only; the session runner must never be called. */
async function run(name: keyof typeof P, args: Record<string, unknown> = {}, extra: Partial<RunProgramOptions> = {}) {
  const api = await loadInterpreter();
  world ??= makeWorld();
  const built = buildProgram(P[name]);
  const rec = recorder();
  const runner = noRunner();
  const promise = api.runProgram(options(world, built, runner, { args, natives: rec.natives, ...extra }));
  return { promise, rec, runner };
}

async function value(name: keyof typeof P, args: Record<string, unknown> = {}) {
  const r = await run(name, args);
  const out = await r.promise;
  expect(out.escalations).toEqual([]);
  expect(r.runner.calls).toBe(0);
  return { value: out.value, rec: r.rec };
}

describe("T11 statements: let, assign, if, while, for, match, return", () => {
  it("let binds and return returns the value", async () => {
    expect((await value("letReturn")).value).toBe("x");
  });

  it("assign rebinds a declared variable", async () => {
    expect((await value("assign")).value).toBe("y");
  });

  it("if / else if picks the right branch", async () => {
    expect((await value("ifElse", { flag: true })).value).toBe("yes");
    world?.cleanup();
    world = undefined;
    expect((await value("ifElse", { flag: false })).value).toBe("no");
  });

  it("while loops until its condition is false; native calls run in order", async () => {
    const { value: v, rec } = await value("whileLoop");
    expect(v).toBe("b");
    expect(rec.notes).toEqual(["a", "b"]);
  });

  it("for iterates a list in order", async () => {
    const { value: v, rec } = await value("forLoop", { xs: ["p", "q", "r"] });
    expect(v).toBe("r");
    expect(rec.notes).toEqual(["p", "q", "r"]);
  });

  it("for over an empty list runs the body zero times", async () => {
    const { value: v, rec } = await value("forLoop", { xs: [] });
    expect(v).toBe("none");
    expect(rec.notes).toEqual([]);
  });

  it("for iterates a member path (box.items)", async () => {
    const { rec } = await value("forMember", { xs: ["m", "n"] });
    expect(rec.notes).toEqual(["m", "n"]);
  });

  it("for over a value that is not a list fails closed", async () => {
    const r = await run("forNotList", { s: "abc" });
    await rejection(r.promise);
  });

  it("match on an enum picks the case by value", async () => {
    expect((await value("matchEnum", { t: "plain" })).value).toBe("P");
    world?.cleanup();
    world = undefined;
    expect((await value("matchEnum", { t: "formal" })).value).toBe("F");
  });

  it("match falls back to `_`", async () => {
    expect((await value("matchDefault", { v: "approve" })).value).toBe("ok");
    world?.cleanup();
    world = undefined;
    expect((await value("matchDefault", { v: "sendBack" })).value).toBe("other");
  });

  it("match with no matching case and no `_` fails closed and names the value", async () => {
    const r = await run("matchNone", { v: "reject" });
    const e = await rejection(r.promise);
    expect(e.message).toContain("reject");
  });

  it("return ends the program: later statements never run", async () => {
    const { value: v, rec } = await value("returnStops");
    expect(v).toBe("done");
    expect(rec.notes).toEqual(["a"]);
  });

  it("a program without return finishes with no value", async () => {
    const { value: v, rec } = await value("noReturn");
    expect(v === undefined || v === null).toBe(true);
    expect(rec.notes).toEqual(["a"]);
  });
});

describe("T11 expressions and literals", () => {
  it("unary minus, comparisons, and/or/not, parentheses and object literals", async () => {
    expect((await value("exprs", { n: 2 })).value).toEqual({ neg: -2, a: true, b: false, c: true });
  });

  it("a bare enum value evaluates to its literal", async () => {
    expect((await value("enumLiteral")).value).toBe("formal");
  });
});

describe("T11 fn", () => {
  it("calls a fn with named args; return inside if leaves the fn", async () => {
    expect((await value("fnPick")).value).toBe("B");
  });

  it("params are assignable locals; the caller's variable is unchanged", async () => {
    expect((await value("fnAssignParam")).value).toEqual({ v: "orig", w: "changed" });
  });

  it("a missing fn arg fails closed and names it", async () => {
    const e = await rejection((await run("fnMissingArg")).promise);
    expect(e.message).toMatch(/\bb\b/);
  });

  it("an unknown fn arg name fails closed and names it", async () => {
    const e = await rejection((await run("fnExtraArg")).promise);
    expect(e.message).toContain("zzz");
  });

  it("an unknown fn fails closed and names it", async () => {
    const e = await rejection((await run("fnUnknown")).promise);
    expect(e.message).toContain("nofn");
  });
});

describe("T11 fail-closed runtime errors (no checker in V0 yet)", () => {
  it("an unknown variable fails with a clear error naming it", async () => {
    const r = await run("unknownVar");
    const e = await rejection(r.promise);
    expect(e.message).toContain("nope");
    expect(r.rec.notes).toEqual(["before"]);
  });

  it("assigning an undeclared variable fails closed", async () => {
    const e = await rejection((await run("assignUndeclared")).promise);
    expect(e.message).toContain("nope");
  });

  it("a let inside a block is not visible after the block", async () => {
    const e = await rejection((await run("blockScope")).promise);
    expect(e.message).toContain("inner");
  });

  it("an unknown method fails closed and names it", async () => {
    const r = await run("unknownMethod");
    const e = await rejection(r.promise);
    expect(e.message).toContain("nope");
  });

  it("wrong arg names on a native call fail before the native runs", async () => {
    const r = await run("wrongArgs");
    await rejection(r.promise);
    expect(r.rec.notes).toEqual([]);
  });

  it("calling a method on a text value fails closed", async () => {
    const r = await run("callOnText");
    await rejection(r.promise);
    expect(r.rec.notes).toEqual([]);
  });

  it("new on an unknown class fails closed and names it, creating nothing", async () => {
    const r = await run("newUnknownClass");
    const e = await rejection(r.promise);
    expect(e.message).toContain("Nope");
    expect(existsSync(join(world?.root ?? "", ".agents", "Nope"))).toBe(false);
  });
});

describe("T11 program args (Ajv against program.input before anything runs)", () => {
  it("valid args reach the program", async () => {
    expect((await value("toneArg", { t: "plain" })).value).toBe("plain");
  });

  it.each([
    ["a value outside the enum", { t: "loud" }],
    ["a missing required arg", {}],
    ["an unknown extra arg", { t: "plain", extra: 1 }],
  ])("refuses %s", async (_label, args) => {
    const r = await run("toneArg", args);
    await rejection(r.promise);
  });

  it("bad args fail before any statement runs", async () => {
    const r = await run("forLoop", { xs: "not a list" });
    await rejection(r.promise);
    expect(r.rec.notes).toEqual([]);
  });
});

describe("T11 limits: infinite loops and runaway recursion end with a clear error", () => {
  it("an empty `while true { }` stops at the step limit", async () => {
    const r = await run("whileForeverEmpty", {}, { limits: { maxSteps: 1000 } });
    const e = await rejection(r.promise);
    expect(e.message).toMatch(/step|limit/i);
  }, 10_000);

  it("a `while true` with a body stops at the step limit", async () => {
    const r = await run("whileForeverBody", {}, { limits: { maxSteps: 1000 } });
    const e = await rejection(r.promise);
    expect(e.message).toMatch(/step|limit/i);
  }, 10_000);

  it("the default limits also stop an infinite loop (no limits option given)", async () => {
    const r = await run("whileForeverEmpty");
    const e = await rejection(r.promise);
    expect(e.message).toMatch(/step|limit/i);
  }, 60_000);

  it("runaway fn recursion stops at the depth limit with a clear error, not a stack overflow", async () => {
    const r = await run("recurseForever", {}, { limits: { maxCallDepth: 50 } });
    const e = await rejection(r.promise);
    expect(e).not.toBeInstanceOf(RangeError);
    expect(e.message).toMatch(/depth|recursion/i);
  }, 10_000);

  it("the default depth limit also stops runaway recursion cleanly", async () => {
    const r = await run("recurseForever");
    const e = await rejection(r.promise);
    expect(e).not.toBeInstanceOf(RangeError);
    expect(e.message).toMatch(/depth|recursion/i);
  }, 60_000);

  it("recursion within the depth limit works, and a run after a limit failure is unaffected", async () => {
    await rejection((await run("recurseForever", {}, { limits: { maxCallDepth: 20 } })).promise);
    const r = await run("recurseShallow", {}, { limits: { maxCallDepth: 10 } });
    expect((await r.promise).value).toBe("bottom");
  }, 20_000);
});
