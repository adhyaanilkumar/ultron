// T13 acceptance, adversarial: bad and extreme `max` values, an empty collection, a collection changed while
// the loop runs. (Path-variant claims are in claims-guard.test.ts; claims after failures and object.json
// under parallel calls are in claims-run.test.ts and cap.test.ts.)
import { afterEach, describe, expect, it } from "vitest";
import type { ProgramIR } from "../../../src/compiler/index.js";
import {
  buildProgram,
  expectKind,
  flush,
  Harness,
  Held,
  loadClaims,
  loadInterpreter,
  noRunner,
  runOptions,
  until,
} from "./helpers.js";
import { P } from "./programs.js";

const h = new Harness();
afterEach(() => h.cleanup());

/** Sets `max` on the first `for` of a compiled program (hand-built IR: the interpreter must not trust it). */
function withMax(program: ProgramIR, max: unknown): ProgramIR {
  const copy = structuredClone(program);
  const f = copy.body.find((s) => s.kind === "for") as { max?: unknown } | undefined;
  if (!f) throw new Error("no for statement");
  f.max = max;
  return copy;
}

async function refused(program: ProgramIR, built: ReturnType<typeof buildProgram>) {
  const api = await loadInterpreter();
  const world = h.newWorld();
  const held = h.hold(new Held(() => false));
  let err: unknown;
  try {
    await api.runProgram({
      ...runOptions(world, built, noRunner, { natives: held.natives, args: { xs: ["a", "b"] } }),
      program,
    });
  } catch (e) {
    err = e;
  }
  expectKind(err, "ProgramError");
  expect((err as Error).message).toMatch(/max/);
  expect(held.started, "no iteration runs").toEqual([]);
}

describe("T13 adversarial: max", () => {
  it("(max: 0) is refused before any iteration runs (compile error or ProgramError)", async () => {
    const built = buildProgram(P.cap0, { allowCompileErrors: true });
    if (built.errors.length > 0) expect(built.errors.map((e) => e.message).join("\n")).toMatch(/max/);
    await refused(built.program, built);
  });

  it.each([
    ["-1", -1],
    ["1.5", 1.5],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ['the string "3"', "3"],
    ["null", null],
  ])("hand-built IR with max %s is refused with ProgramError", async (_n, max) => {
    const built = buildProgram(P.cap2);
    await refused(withMax(built.program, max), built);
  });

  it("a max above Number.MAX_SAFE_INTEGER (99999999999999999999) is refused", async () => {
    const built = buildProgram(P.capUnsafe, { allowCompileErrors: true });
    await refused(built.program, built);
  });

  it.each([
    ["1000000", P.capHuge, 4],
    ["MAX_SAFE_INTEGER", P.capMaxSafe, 3],
  ])("a huge max (%s) runs every iteration at once and finishes (no worker per unit of max)", async (_n, src, n) => {
    const api = await loadInterpreter();
    const world = h.newWorld();
    const held = h.hold(new Held());
    const xs = ["a", "b", "c", "d"].slice(0, n);
    const run = h.run(
      api.runProgram(runOptions(world, buildProgram(src), noRunner, { natives: held.natives, args: { xs } })),
    );
    await until(() => held.started.length === n, `${n} in flight`);
    held.releaseAll();
    await until(() => run.state() !== "pending", "the loop to end", 5000);
    expect(run.value()?.value).toBe("after");
    expect(held.high).toBe(n);
  });
});

describe("T13 adversarial: collections", () => {
  it("an empty collection runs no iteration, ends at once and leaves no claims", async () => {
    const api = await loadInterpreter();
    const { WriteClaims } = await loadClaims();
    const world = h.newWorld();
    const held = new Held();
    const claims = new WriteClaims();
    const out = await api.runProgram(
      runOptions(world, buildProgram(P.empty), noRunner, { natives: held.natives, claims, args: { xs: [] } }),
    );
    expect(out.value).toBe("after");
    expect(held.started).toEqual([]);
    expect(claims.size).toBe(0);
  });

  it("the loop iterates the list it started with: reassigning the variable or changing the caller's array does nothing", async () => {
    const api = await loadInterpreter();
    const world = h.newWorld();
    const held = h.hold(new Held((x) => x === "a"));
    const xs = ["a", "b", "c"];
    const run = h.run(
      api.runProgram(runOptions(world, buildProgram(P.mutate), noRunner, { natives: held.natives, args: { xs } })),
    );
    await until(() => held.started.length === 3, "a, b, c in flight (b and c already set xs = [z])");
    xs.push("late");
    xs[1] = "changed";
    held.release("a");
    await until(() => run.state() !== "pending", "the loop to end");
    await flush(20);
    expect(run.error()).toBeUndefined();
    expect([...held.started].sort()).toEqual(["a", "b", "c"]);
    expect(run.value()?.value).toEqual(["z"]);
  });

  it("duplicate items are separate iterations", async () => {
    const api = await loadInterpreter();
    const world = h.newWorld();
    const held = h.hold(new Held());
    const run = h.run(
      api.runProgram(
        runOptions(world, buildProgram(P.cap), noRunner, { natives: held.natives, args: { xs: ["a", "a"] } }),
      ),
    );
    await until(() => held.started.length === 2, "both copies of a in flight");
    held.releaseAll();
    await until(() => run.state() !== "pending", "the loop to end");
    expect(held.marks).toEqual(["a", "a"]);
  });
});
