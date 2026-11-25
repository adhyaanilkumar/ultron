// T11 acceptance: `try (rounds: n) { ... } escalate (e) to target { handler }` and `raise`.
// Spec 4 (try … escalate, Errors, Escalation rows), 6.2 try / escalate row. The escalator is a stub
// implementing T15's `Escalator` interface, reached through the `escalators` option by the target's class.
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileEscalator } from "../../../src/escalation/index.js";
import type { ObjectRef } from "../../../src/runtime/index.js";
import {
  buildProgram,
  fake,
  loadInterpreter,
  makeWorld,
  noRunner,
  options,
  recorder,
  rejection,
  type StubEscalator,
  stubEscalator,
  type World,
} from "./helpers.js";
import { P } from "./programs.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

const OK = { verdict: "approve", comment: "c" };
const MAX_TURNS = [{ error: "error_max_turns" as const }];

function escalators(stub: StubEscalator, cls = "StubEsc") {
  return {
    [cls]: (target: ObjectRef) => {
      stub.targets.push(target);
      return stub;
    },
  };
}

describe("T11 try / escalate with raise", () => {
  it("reruns the block each round with round and lastError set, then escalates once and runs the handler", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.tryRaise);
    const rec = recorder();
    const stub = stubEscalator();
    const out = await api.runProgram(
      options(world, built, noRunner(), { natives: rec.natives, escalators: escalators(stub) }),
    );
    expect(rec.counts).toEqual([1, 2]);
    expect(rec.notes).toHaveLength(2);
    expect(rec.notes[0]).toBe("");
    expect(rec.notes[1]).toContain("bad thing");
    expect(stub.calls).toHaveLength(1);
    const call = stub.calls[0];
    expect(call?.kind).toBe("CommandFailed");
    expect(call?.runDir).toBe(world.runDir);
    expect(call?.rounds.map((r) => r.round)).toEqual([1, 2]);
    for (const r of call?.rounds ?? []) expect(r.error).toContain("bad thing");
    expect(call?.lastErrors.join("\n")).toContain("bad thing");
    expect(typeof call?.className).toBe("string");
    expect(typeof call?.objectId).toBe("string");
    expect(stub.targets[0]?.class).toBe("StubEsc");
    // handler ran with `e` bound; the program continued after the try
    expect(out.value).toBe("CommandFailed");
    expect(out.escalations).toEqual([{ id: "E1", path: join(world.runDir, "escalations", "E1.md") }]);
  });

  it("default rounds is 1; a raise of a name that is not an ErrorKind has kind Raised", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.tryDefaultRounds);
    const rec = recorder();
    const stub = stubEscalator();
    const out = await api.runProgram(
      options(world, built, noRunner(), { natives: rec.natives, escalators: escalators(stub) }),
    );
    expect(rec.counts).toEqual([1]);
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]?.kind).toBe("Raised");
    expect(stub.calls[0]?.rounds).toHaveLength(1);
    expect(stub.calls[0]?.rounds[0]?.error).toContain("custom message");
    expect(out.value).toBe("after");
  });

  it("return inside a try body returns from the program; it is not an error", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.tryReturn);
    const stub = stubEscalator();
    const out = await api.runProgram(options(world, built, noRunner(), { escalators: escalators(stub) }));
    expect(out.value).toBe("early");
    expect(stub.calls).toHaveLength(0);
    expect(out.escalations).toEqual([]);
  });

  it("a raise inside a fn is caught by the caller's try", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.tryFnRaise);
    const stub = stubEscalator();
    const out = await api.runProgram(options(world, built, noRunner(), { escalators: escalators(stub) }));
    expect(out.value).toBe("CommandFailed");
    expect(stub.calls[0]?.rounds[0]?.error).toContain("from fn");
  });

  it("an escalate target that is not an object fails the run (never silently dropped)", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.tryTargetText);
    const stub = stubEscalator();
    await rejection(api.runProgram(options(world, built, noRunner(), { escalators: escalators(stub) })));
    expect(stub.calls).toHaveLength(0);
  });

  it("an escalate target with no Escalator for its class fails the run with a clear error", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.tryNoEscalatorImpl);
    const stub = stubEscalator();
    const e = await rejection(api.runProgram(options(world, built, noRunner(), { escalators: escalators(stub) })));
    expect(e.message).toMatch(/escalat/i);
    expect(e.message).toContain("NoEsc");
    expect(stub.calls).toHaveLength(0);
  });
});

describe("T11 try / escalate with session errors (FakeDriver + SessionManager)", () => {
  it("a failure in round 1 and a success in round 2: no escalation; lastError reaches round 2", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.tryWork);
    const f = fake(world, built, { "Doer.work": [MAX_TURNS, [{ structured: OK }]] });
    const stub = stubEscalator();
    const out = await api.runProgram(options(world, built, f.manager, { escalators: escalators(stub) }));
    expect(out.value).toBe("approve");
    expect(stub.calls).toHaveLength(0);
    expect(out.escalations).toEqual([]);
    expect(f.keys()).toEqual(["Doer.work", "Doer.work"]);
    expect(f.driver.requests[0]?.prompt).toContain("Round 1. Note: ");
    expect(f.driver.requests[0]?.prompt).not.toMatch(/MaxTurns|error_max_turns/);
    expect(f.driver.requests[1]?.prompt).toContain("Round 2. Note: ");
    expect(f.driver.requests[1]?.prompt).toMatch(/MaxTurns|error_max_turns/);
  });

  it("rounds exhausted: three failing rounds, then exactly one escalation naming the failing call", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.tryWork);
    const f = fake(world, built, { "Doer.work": [MAX_TURNS, MAX_TURNS, MAX_TURNS] });
    const stub = stubEscalator();
    const out = await api.runProgram(options(world, built, f.manager, { escalators: escalators(stub) }));
    expect(f.keys()).toEqual(["Doer.work", "Doer.work", "Doer.work"]);
    expect(stub.calls).toHaveLength(1);
    const call = stub.calls[0];
    expect(call?.kind).toBe("MaxTurns");
    expect(call?.className).toBe("Doer");
    expect(call?.method).toBe("work");
    expect(call?.objectId).toBe("w1");
    expect(call?.rounds.map((r) => r.round)).toEqual([1, 2, 3]);
    expect(call?.lastErrors.length).toBeGreaterThan(0);
    // the run continues after the try
    expect(out.value).toBe("none");
    expect(out.escalations).toHaveLength(1);
  });

  it("with the real FileEscalator the Escalation doc records all three rounds", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.tryWork);
    const f = fake(world, built, { "Doer.work": [MAX_TURNS, MAX_TURNS, MAX_TURNS] });
    const file = new FileEscalator();
    const out = await api.runProgram(options(world, built, f.manager, { escalators: { StubEsc: () => file } }));
    expect(out.escalations).toHaveLength(1);
    const path = join(world.runDir, "escalations", "E1.md");
    expect(existsSync(path)).toBe(true);
    expect(out.escalations[0]?.path).toBe(path);
    const text = readFileSync(path, "utf8");
    expect(text).toContain("MaxTurns");
    expect(text).toContain("Doer");
    for (const n of [1, 2, 3]) expect(text).toContain(`Round ${n}`);
    expect(basename(path)).toBe("E1.md");
  });

  it("UsageLimit inside a try is not retried or escalated: the run stops with kind UsageLimit", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.tryWork);
    const f = fake(world, built, { "Doer.work": [[{ usageLimit: true }], [{ structured: OK }]] });
    const stub = stubEscalator();
    const e = await rejection(api.runProgram(options(world, built, f.manager, { escalators: escalators(stub) })));
    expect(e.kind).toBe("UsageLimit");
    expect(f.keys()).toEqual(["Doer.work"]);
    expect(stub.calls).toHaveLength(0);
  });
});

describe("T11 raise outside a try", () => {
  it("raise Rejected(..) ends the run with kind Rejected and the message", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const e = await rejection(api.runProgram(options(world, buildProgram(P.raiseRejected), noRunner())));
    expect(e.kind).toBe("Rejected");
    expect(e.message).toContain("nope, not ready");
  });

  it("raise of a non-ErrorKind name ends the run with kind Raised and the message", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const e = await rejection(api.runProgram(options(world, buildProgram(P.raiseCustom), noRunner())));
    expect(e.kind).toBe("Raised");
    expect(e.message).toContain("custom message");
  });
});
