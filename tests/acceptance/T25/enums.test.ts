// T25 item 1 (spec decision 38): qualified enum values `Verdict.approve` work in `let`, `match` and args. A
// bare enum name that is ambiguous (two enums share it, or a variable shadows it) is a ProgramError naming
// both meanings. Tester-written (round 0), red first. Developers never edit this folder.
import { afterEach, describe, expect, it } from "vitest";
import {
  build,
  DECLS,
  loadInterpreter,
  makeWorld,
  noRunner,
  options,
  recorder,
  rejection,
  type World,
} from "../T11/helpers.js";
import { buildWith, CHOICE } from "./helpers.js";
import { NEEDS_GRAMMAR, P } from "./programs.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

/** Runs `src` (with T11 DECLS + CHOICE) on natives only. VRec.take returns its arg. */
async function run(src: string, args: Record<string, unknown> = {}, built = buildWith(src)) {
  const api = await loadInterpreter();
  world = makeWorld();
  const rec = recorder();
  rec.natives.register("VRec", "take", (_self, a) => a.v);
  const p = api.runProgram(options(world, built, noRunner(), { natives: rec.natives, args }));
  return { p, rec };
}

async function programError(src: string, args: Record<string, unknown> = {}): Promise<string> {
  const { p } = await run(src, args);
  const e = await rejection(p);
  expect(e.kind, e.message).toBe("ProgramError");
  return e.message;
}

describe("T25 qualified enum values (decision 38)", () => {
  it("let v = Verdict.changes gives the value's name as text", async () => {
    const { p } = await run(P.qualLet);
    expect((await p).value).toBe("changes");
  });

  it("works as method, native, fn and object-literal args (the native's Verdict contract accepts it)", async () => {
    const { p, rec } = await run(P.qualArgs);
    expect((await p).value).toEqual({ t: "sendBack", f: "approve", o: { tone: "formal" } });
    expect(rec.notes).toEqual(["reject"]);
  });

  it("works as a match subject and in a comparison", async () => {
    expect((await (await run(P.qualMatchSubject)).p).value).toBe("C");
    expect((await (await run(P.qualCompare, { v: "reject" })).p).value).toBe("is reject");
    expect((await (await run(P.qualCompare, { v: "approve" })).p).value).toBe("not reject");
  });

  it("works as a match case label: Verdict.approve => ... (needs the grammar's Case rule to take it)", async () => {
    const built = buildWith(NEEDS_GRAMMAR.qualMatchCase);
    expect((await (await run("", { v: "sendBack" }, built)).p).value).toBe("S");
    expect((await (await run("", { v: "approve" }, built)).p).value).toBe("A");
    expect((await (await run("", { v: "reject" }, built)).p).value).toBe("other");
  });

  it("a case label naming no value of that enum (Verdict.nope) is a ProgramError, never a silent miss", async () => {
    const built = buildWith(NEEDS_GRAMMAR.qualMatchCaseUnknown);
    const e = await rejection((await run("", { v: "approve" }, built)).p);
    expect(e.kind, e.message).toBe("ProgramError");
    expect(e.message).toContain("Verdict.nope");
  });

  it("Verdict.nope (no such value) is a ProgramError naming it", async () => {
    const msg = await programError(P.qualUnknownValue);
    expect(msg).toContain("nope");
    expect(msg).toContain("Verdict");
  });

  it("Nope.approve (no such enum or variable) is a ProgramError", async () => {
    const msg = await programError(P.qualUnknownEnum);
    expect(msg).toContain("Nope");
  });

  it("a qualified name is never ambiguous: Choice.approve and Verdict.approve both give approve", async () => {
    const { p } = await run(P.qualifiedDisambiguates);
    expect((await p).value).toEqual({ c: "approve", v: "approve", s: "skip", t: "formal" });
  });
});

describe("T25 ambiguous bare enum names are ProgramErrors naming both meanings (decision 38)", () => {
  it("two enums share the value: let v = approve names Verdict.approve and Choice.approve", async () => {
    const msg = await programError(P.ambiguousLet);
    expect(msg).toContain("Verdict.approve");
    expect(msg).toContain("Choice.approve");
  });

  it("the same in an arg, and nothing is called", async () => {
    const { p, rec } = await run(P.ambiguousArg);
    const e = await rejection(p);
    expect(e.kind, e.message).toBe("ProgramError");
    expect(e.message).toContain("Verdict.approve");
    expect(e.message).toContain("Choice.approve");
    expect(rec.notes).toEqual([]);
  });

  it("without the second enum, bare approve still works (T11 behaviour kept)", async () => {
    const { p } = await run("", {}, build(`${DECLS}\n${P.ambiguousLet}`));
    expect((await p).value).toBe("approve");
  });

  it("a let that shadows an enum value: the run fails naming the variable and Tone.formal", async () => {
    const msg = await programError(P.shadowLet);
    expect(msg).toContain("Tone.formal");
    expect(msg.toLowerCase()).toMatch(/variable|let/);
  });

  it("a program param that shadows an enum value (plain): ProgramError naming Tone.plain", async () => {
    const msg = await programError(P.shadowParam, { plain: "x" });
    expect(msg).toContain("Tone.plain");
    expect(msg).toContain("plain");
  });

  it("a for variable that shadows an enum value (reject): ProgramError naming Verdict.reject", async () => {
    const msg = await programError(P.shadowFor, { xs: ["a"] });
    expect(msg).toContain("Verdict.reject");
  });

  it("CHOICE itself compiles (the ambiguity is a run-time error, not a compile error)", () => {
    expect(buildWith(P.qualLet, CHOICE).errors).toEqual([]);
  });
});
