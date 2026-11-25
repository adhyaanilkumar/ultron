// T13 round 3 verification probes, by the independent tester after the developer's 3355d7c. Developers never
// edit this file. PROBE = a risk checked and found to hold. Advisory findings go to the report, not here.
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeStep } from "../../../src/session/index.js";
import {
  buildProgram,
  expectKind,
  fwd,
  Harness,
  loadClaims,
  loadInterpreter,
  runOptions,
  session,
  type World,
  writeStep,
} from "./helpers.js";

const h = new Harness();
afterEach(() => h.cleanup());

const usage = (f: string): FakeStep[] => [
  { tool: "Write", input: { file_path: fwd(f), content: "u" } },
  { usageLimit: true },
];
const oks = (w: World, n: number) =>
  Array.from({ length: n }, (_, i) => writeStep(join(w.workspace, `f${i}.txt`), "x"));

/** a's first call hits the usage limit while b's first call runs; returns how many sessions ever started. */
async function siblingStop(program: string, args: Record<string, unknown>): Promise<number> {
  const api = await loadInterpreter();
  const { WriteClaims } = await loadClaims();
  const world = h.newWorld();
  const built = buildProgram(program);
  const claims = new WriteClaims();
  const s = session(
    world,
    built,
    { "Writer.write": [usage(join(world.workspace, "a.txt")), ...oks(world, 8)] },
    { claims },
  );
  h.hold(s.gated);
  const run = h.run(api.runProgram(runOptions(world, built, s.manager, { claims, args })));
  await s.gated.when(() => s.gated.started.length === 2);
  s.gated.releaseWhere("item a");
  await s.gated.when(() => s.gated.ended.length === 1);
  s.gated.releaseAll();
  await run.promise.catch(() => {});
  expectKind(run.error(), "UsageLimit");
  expect(claims.size).toBe(0);
  return s.gated.started.length;
}

describe("T13 round 3: PROBE run-wide UsageLimit stop", () => {
  it("PROBE: siblings at 3 levels: no iteration at any depth starts after the limit", async () => {
    const n = await siblingStop(
      `program P(xs: text[], ys: text[]) {
  parallel for x in xs (max: 2) {
    parallel for y in ys (max: 1) {
      parallel for z in ys (max: 1) {
        let w = new Writer()
        w.write(x: x)
      }
    }
  }
}`,
      { xs: ["a", "b"], ys: ["p", "q"] },
    );
    expect(n).toBe(2);
  });

  it("PROBE: a loop inside a fn called from an iteration also stops", async () => {
    const n = await siblingStop(
      `program P(xs: text[], ys: text[]) {
  fn each(x: text, ys: text[]) {
    parallel for y in ys (max: 1) {
      let w = new Writer()
      w.write(x: x)
    }
  }
  parallel for x in xs (max: 2) {
    each(x: x, ys: ys)
  }
}`,
      { xs: ["a", "b"], ys: ["p", "q", "r"] },
    );
    expect(n).toBe(2);
  });

  it("PROBE: two runProgram calls do not share the flag (one after the other, and at the same time)", async () => {
    const api = await loadInterpreter();
    const loop = `program P(xs: text[]) {
  parallel for x in xs (max: 1) {
    let w = new Writer()
    w.write(x: x)
  }
  return "after"
}`;
    // Run 1 pauses at a usage limit.
    const w1 = h.newWorld();
    const b1 = buildProgram(loop);
    const s1 = session(
      w1,
      b1,
      { "Writer.write": [usage(join(w1.workspace, "a.txt")), ...oks(w1, 3)] },
      { hold: false },
    );
    let err: unknown;
    try {
      await api.runProgram(runOptions(w1, b1, s1.manager, { args: { xs: ["a", "b", "c"] } }));
    } catch (e) {
      err = e;
    }
    expectKind(err, "UsageLimit");
    expect(s1.gated.started).toHaveLength(1);
    // Run 2 (same process, same interpreter module) runs all its iterations; run 3 at the same time as a
    // run that pauses is not stopped by it either.
    const b2 = buildProgram(loop);
    const s2 = session(w1, b2, { "Writer.write": oks(w1, 3) }, { hold: false });
    const out2 = await api.runProgram(runOptions(w1, b2, s2.manager, { args: { xs: ["a", "b", "c"] } }));
    expect(out2.value).toBe("after");
    expect(s2.gated.started).toHaveLength(3);
    const s3 = session(w1, b2, { "Writer.write": oks(w1, 3) });
    const s4 = session(
      w1,
      b2,
      { "Writer.write": [usage(join(w1.workspace, "z.txt")), ...oks(w1, 2)] },
      { hold: false },
    );
    h.hold(s3.gated);
    const r3 = h.run(api.runProgram(runOptions(w1, b2, s3.manager, { args: { xs: ["a", "b", "c"] } })));
    await s3.gated.when(() => s3.gated.started.length === 1);
    let err4: unknown;
    try {
      await api.runProgram(runOptions(w1, b2, s4.manager, { args: { xs: ["a", "b"] } }));
    } catch (e) {
      err4 = e;
    }
    expectKind(err4, "UsageLimit");
    s3.gated.releaseAll();
    await r3.promise.catch(() => {});
    expect(r3.error()).toBeUndefined();
    expect(s3.gated.started).toHaveLength(3);
  });
});
