// T13 acceptance: errors inside `parallel for` iterations (spec 4.1: "The loop ends when all iterations end;
// errors inside an iteration stay in that iteration (its own try)"). The spec does not say what the loop
// does with an error no `try` caught. Contract (README): no iteration is dropped or cancelled; after every
// iteration has ended, the loop raises the error of the LOWEST-index failed iteration, kind kept, so an outer
// `try` can catch it. Also `try` inside an iteration, and `raise` blamed on the right iteration's object.
import { afterEach, describe, expect, it } from "vitest";
import {
  buildProgram,
  expectKind,
  flush,
  Harness,
  Held,
  loadInterpreter,
  noRunner,
  runOptions,
  stubEscalators,
  until,
} from "./helpers.js";
import { P } from "./programs.js";

const h = new Harness();
afterEach(() => h.cleanup());

describe("T13 parallel for: an error in one iteration", () => {
  it("does not stop the others: they all run to their end, then the loop fails with that error", async () => {
    const api = await loadInterpreter();
    const world = h.newWorld();
    const held = h.hold(new Held((x) => x === "a"));
    const run = h.run(
      api.runProgram(
        runOptions(world, buildProgram(P.oneFails), noRunner, {
          natives: held.natives,
          args: { xs: ["a", "b", "c", "d"] },
        }),
      ),
    );
    await until(() => held.marks.includes("c") && held.marks.includes("d"), "c and d run while a is held");
    await flush(100);
    expect(run.state(), "the loop waits for the held iteration a").toBe("pending");
    expect(held.marks).not.toContain("b");
    held.release("a");
    await until(() => run.state() !== "pending", "the loop to end");
    expect(run.state()).toBe("rejected");
    expectKind(run.error(), "CommandFailed");
    expect(run.error()?.message).toContain("b");
    expect([...held.marks].sort(), "a finished its body before the loop failed").toEqual(["a", "c", "d"]);
  });

  it("two failures: the loop raises the lowest-index one, whatever order they happened in", async () => {
    const api = await loadInterpreter();
    const world = h.newWorld();
    const held = h.hold(new Held((x) => x === "b"));
    const run = h.run(
      api.runProgram(
        runOptions(world, buildProgram(P.twoFail), noRunner, {
          natives: held.natives,
          args: { xs: ["a", "b", "c", "d"] },
        }),
      ),
    );
    await until(() => held.finished.includes("d"), "d (fails with Rejected) ends first");
    await flush(100);
    expect(run.state()).toBe("pending");
    held.release("b");
    await until(() => run.state() !== "pending", "the loop to end");
    expectKind(run.error(), "CommandFailed");
    expect(run.error()?.message).toContain("failed-b");
    expect([...held.marks].sort()).toEqual(["a", "c"]);
  });

  it("an outer try catches the loop's error once and the run goes on", async () => {
    const api = await loadInterpreter();
    const world = h.newWorld();
    const held = h.hold(new Held(() => false));
    const esc = stubEscalators();
    const out = await api.runProgram(
      runOptions(world, buildProgram(P.outerTry), noRunner, {
        natives: held.natives,
        escalators: esc.escalators,
        args: { xs: ["a", "b", "c"] },
      }),
    );
    expect(out.value).toBe("after");
    expect(esc.calls.map((c) => c.kind)).toEqual(["CommandFailed"]);
    expect([...held.marks].sort(), "c still ran after b failed").toEqual(["a", "c"]);
  });

  it("a try inside an iteration retries and escalates that iteration only, while the others run", async () => {
    const api = await loadInterpreter();
    const world = h.newWorld();
    const held = h.hold(new Held((x) => x === "a"));
    const esc = stubEscalators();
    const run = h.run(
      api.runProgram(
        runOptions(world, buildProgram(P.innerTry), noRunner, {
          natives: held.natives,
          escalators: esc.escalators,
          args: { xs: ["a", "b", "c"] },
        }),
      ),
    );
    await until(() => esc.calls.length === 1 && held.marks.includes("c"), "b escalates and c ends while a is held");
    expect(run.state()).toBe("pending");
    const b = held.pairs.filter(([x]) => x === "b");
    expect(b).toHaveLength(2);
    expect(b[0]?.[1], "round 1 of b has no lastError").toBe("");
    expect(b[1]?.[1]).toContain("b");
    for (const [x, last] of held.pairs.filter(([x]) => x !== "b")) {
      expect(last, `iteration ${x} never sees b's lastError`).toBe("");
    }
    held.release("a");
    await until(() => run.state() !== "pending", "the loop to end");
    expect(run.value()?.value).toBe("after");
    expect(esc.calls).toHaveLength(1);
    expect(esc.calls[0]?.kind).toBe("CommandFailed");
    expect(esc.calls[0]?.rounds).toHaveLength(2);
    expect([...held.marks].sort()).toEqual(["a", "b", "c"]);
  });

  it("a raise is blamed on its own iteration's object, not on the object another iteration called last", async () => {
    const api = await loadInterpreter();
    const world = h.newWorld();
    const held = h.hold(new Held((x) => x === "b"));
    const esc = stubEscalators();
    const run = h.run(
      api.runProgram(
        runOptions(world, buildProgram(P.raiseObject), noRunner, {
          natives: held.natives,
          escalators: esc.escalators,
        }),
      ),
    );
    await until(() => held.finished.includes("c") && held.started.includes("b"), "c's call ends after b's started");
    held.release("b");
    await until(() => run.state() !== "pending", "the loop to end");
    expect(run.error()).toBeUndefined();
    expect(esc.calls).toHaveLength(1);
    expect(esc.calls[0]?.objectId).toBe("rb");
    expect(esc.calls[0]?.className).toBe("Hold");
  });
});
