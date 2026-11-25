// T13 acceptance: the iteration path (spec 4.1 "the journal records an iteration index per entry"; decision
// 37 "each gate question shows a stable id (gate object + loop iteration path)"). Each `parallel for`
// iteration gets its path: [i] for a top-level loop, [i, j] for a loop nested in iteration i. It reaches
// (1) SessionCall.iteration, (2) the guard journal entries of that call (SessionManager `journal` hook),
// and (3) the native call context, the 3rd argument of a NativeImpl (`ctx.iteration`), which gates read.
// Outside any parallel for there is no path (undefined or []). T12 (journal) codes against `iteration`.
import { afterEach, describe, expect, it } from "vitest";
import {
  buildProgram,
  flush,
  Harness,
  Held,
  loadClaims,
  loadInterpreter,
  noRunner,
  RecordingRunner,
  runOptions,
  session,
  writeDoc,
  writeStep,
} from "./helpers.js";
import { P } from "./programs.js";

const h = new Harness();
afterEach(() => h.cleanup());

/**
 * Model of a `parallel for` (cap capX over nx items) holding a `parallel for` (cap capY over ny items), both
 * starting items in order: which "[i,j]" calls have started, and which are in flight, as calls end.
 */
function nestedModel(nx: number, ny: number, capX: number, capY: number) {
  const started: string[] = [];
  const ended = new Set<string>();
  const active = new Map<number, { next: number; inflight: Set<number> }>();
  let nextX = 0;
  const fillY = (i: number) => {
    const a = active.get(i);
    if (!a) return;
    while (a.inflight.size < capY && a.next < ny) {
      a.inflight.add(a.next);
      started.push(JSON.stringify([i, a.next]));
      a.next++;
    }
  };
  const fillX = () => {
    while (active.size < capX && nextX < nx) {
      const i = nextX++;
      active.set(i, { next: 0, inflight: new Set() });
      fillY(i);
    }
  };
  fillX();
  return {
    started,
    inflight: () => started.filter((p) => !ended.has(p)),
    end(path: string) {
      const [i, j] = JSON.parse(path) as [number, number];
      ended.add(path);
      const a = active.get(i);
      if (!a) throw new Error(`model: ${path} is not active`);
      a.inflight.delete(j);
      fillY(i);
      if (a.inflight.size === 0 && a.next >= ny) {
        active.delete(i);
        fillX();
      }
    },
  };
}

const noPath = (v: unknown) => v === undefined || (Array.isArray(v) && v.length === 0);

describe("T13 iteration path: session calls", () => {
  it("SessionCall.iteration is [i] inside a parallel for and absent outside it", async () => {
    const api = await loadInterpreter();
    const world = h.newWorld();
    const runner = new RecordingRunner();
    const out = await api.runProgram(
      runOptions(world, buildProgram(P.iterCalls), runner, { args: { xs: ["a", "b", "c"] } }),
    );
    expect(out.value).toBe("after");
    const by = (x: string) => runner.calls.find((c) => c.args.x === x)?.iteration;
    expect(by("a")).toEqual([0]);
    expect(by("b")).toEqual([1]);
    expect(by("c")).toEqual([2]);
    expect(noPath(by("before")), "no path before the loop").toBe(true);
    expect(noPath(by("after")), "no path after the loop").toBe(true);
  });

  it("nested loops: paths are [i, j]; each loop applies its own cap (2 x 2 = 4 calls in flight)", async () => {
    // Round 1 fix (developer's trace was right): releasing a call does not always start one. The model below
    // says exactly which [i, j] calls must have started after each release, for an outer cap and an inner
    // cap that both hold; the test waits on the runner's own start/end signals, never on a turn count.
    const api = await loadInterpreter();
    const world = h.newWorld();
    const runner = h.hold(new RecordingRunner(true));
    const run = h.run(
      api.runProgram(
        runOptions(world, buildProgram(P.nestedCalls), runner, { args: { xs: ["a", "b", "c"], ys: ["p", "q", "r"] } }),
      ),
    );
    const model = nestedModel(3, 3, 2, 2);
    const startedPaths = () => runner.calls.map((c) => JSON.stringify(c.iteration)).sort();
    const settle = async (what: string) => {
      await runner.when(() => runner.calls.length >= model.started.length);
      await flush(20);
      expect(startedPaths(), what).toEqual([...model.started].sort());
      expect(runner.inFlight).toBeLessThanOrEqual(4);
    };
    await settle("the first four calls: [0,0] [0,1] [1,0] [1,1]");
    expect(model.started).toHaveLength(4);
    while (model.inflight().length > 0) {
      const path = model.inflight()[0] as string;
      const idx = runner.calls.findIndex((c) => JSON.stringify(c.iteration) === path);
      expect(idx, `call ${path} has started`).toBeGreaterThanOrEqual(0);
      runner.release(idx);
      await runner.when(() => runner.ended.includes(idx));
      model.end(path);
      await settle(`after ${path} ended`);
    }
    await run.promise.catch(() => {});
    expect(run.error()).toBeUndefined();
    expect(runner.high).toBe(4);
    const want: string[] = [];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) want.push(JSON.stringify([i, j]));
    expect(startedPaths()).toEqual(want.sort());
    for (const c of runner.calls) {
      const it = c.iteration as number[];
      expect(c.args.x).toBe(["p", "q", "r"][it[1] as number]);
    }
  });

  it("guard journal entries of a call made in iteration i carry iteration [i]", async () => {
    const api = await loadInterpreter();
    const { WriteClaims } = await loadClaims();
    const world = h.newWorld();
    const built = buildProgram(P.writersSeq);
    const claims = new WriteClaims();
    const fa = `${world.workspace}/a.txt`;
    const fb = `${world.workspace}/b.txt`;
    const s = session(
      world,
      built,
      { "Writer.write": [writeStep(fa, "a"), writeStep(fb, "b")] },
      {
        hold: false,
        claims,
      },
    );
    await api.runProgram(runOptions(world, built, s.manager, { claims, args: { xs: ["a", "b"] } }));
    const writes = s.journal.filter((e) => e.tool === "Write");
    expect(writes.map((e) => e.iteration)).toEqual([[0], [1]]);
  });
});

describe("T13 iteration path: native calls and gate question ids (decision 37)", () => {
  it("natives get ctx.iteration [i] inside a parallel for and no path outside", async () => {
    const api = await loadInterpreter();
    const world = h.newWorld();
    const held = new Held(() => false);
    await api.runProgram(
      runOptions(world, buildProgram(P.cap), noRunner, { natives: held.natives, args: { xs: ["a", "b", "c"] } }),
    );
    for (const [i, x] of ["a", "b", "c"].entries()) {
      const notes = held.contexts.filter((c) => c.method === "note" && c.x === x);
      expect(notes.map((c) => c.iteration)).toEqual([[i]]);
    }
  });

  it("nested: natives in the inner loop get [i, j], natives after it in the outer body get [i]", async () => {
    const api = await loadInterpreter();
    const world = h.newWorld();
    const held = new Held(() => false);
    await api.runProgram(
      runOptions(world, buildProgram(P.nestedHeld), noRunner, {
        natives: held.natives,
        args: { xs: ["a", "b"], ys: ["p", "q"] },
      }),
    );
    const notes = held.contexts.filter((c) => c.method === "note").map((c) => JSON.stringify(c.iteration));
    expect(notes.sort()).toEqual(["[0,0]", "[0,1]", "[1,0]", "[1,1]"]);
    const marks = held.contexts.filter((c) => c.method === "mark");
    expect(marks.map((c) => [c.x, c.iteration])).toEqual(
      expect.arrayContaining([
        ["a", [0]],
        ["b", [1]],
      ]),
    );
  });

  async function gateRun(order: string[]) {
    const api = await loadInterpreter();
    const world = h.newWorld();
    const held = h.hold(new Held((x) => ["a", "b", "c"].includes(x)));
    const subject = writeDoc(world.root, "Hold", "h1", "public", "spec.md");
    const run = h.run(
      api.runProgram(
        runOptions(world, buildProgram(P.gateIds), noRunner, {
          natives: held.natives,
          args: { xs: ["a", "b", "c"], s: subject },
        }),
      ),
    );
    await held.when(() => held.contexts.filter((c) => c.method === "approve").length === 3);
    for (const x of order) {
      held.release(x);
      await held.when(() => held.gateIds.some((g) => g.ask === x));
    }
    await run.promise.catch(() => {});
    expect(run.error()).toBeUndefined();
    expect(
      held.gateIds.map((g) => g.ask),
      "completion order is the release order",
    ).toEqual(order);
    return held;
  }

  it("two gates in different iterations get distinct ids g1@[0], g1@[1], ... whatever the completion order", async () => {
    const held = await gateRun(["c", "a", "b"]);
    const id = (x: string) => held.gateIds.find((g) => g.ask === x)?.id;
    expect(id("a")).toBe("g1@[0]");
    expect(id("b")).toBe("g1@[1]");
    expect(id("c")).toBe("g1@[2]");
    expect(held.pairs.sort()).toEqual([
      ["a", "g1@[0]"],
      ["b", "g1@[1]"],
      ["c", "g1@[2]"],
    ]);
    const outside = held.contexts.find((c) => c.method === "mark" && c.x === "outside");
    expect(noPath(outside?.iteration)).toBe(true);
  });

  it("the ids are stable: another run with another completion order gives the same id per iteration", async () => {
    const first = await gateRun(["a", "b", "c"]);
    const ids1 = Object.fromEntries(first.gateIds.map((g) => [g.ask, g.id]));
    await h.cleanup();
    const second = await gateRun(["b", "c", "a"]);
    const ids2 = Object.fromEntries(second.gateIds.map((g) => [g.ask, g.id]));
    expect(ids2).toEqual(ids1);
  });

  it("nested loops give gate ids with [i, j]", async () => {
    const api = await loadInterpreter();
    const world = h.newWorld();
    const held = new Held(() => false);
    const subject = writeDoc(world.root, "Hold", "h1", "public", "spec.md");
    await api.runProgram(
      runOptions(world, buildProgram(P.gateIdsNested), noRunner, {
        natives: held.natives,
        args: { xs: ["a", "b"], ys: ["p", "q"], s: subject },
      }),
    );
    expect(held.gateIds.map((g) => `${g.ask} ${g.id}`).sort()).toEqual([
      "p g1@[0,0]",
      "p g1@[1,0]",
      "q g1@[0,1]",
      "q g1@[1,1]",
    ]);
  });
});
