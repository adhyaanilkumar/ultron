// T13 acceptance: the `parallel for` concurrency cap (spec 4.1: at most n at once, default 3) and the 6.2 row
// "3 fake iterations with max: 2 never exceed 2 concurrent sessions". Proven with held calls and a high-water
// mark of calls in flight; the test releases the calls one by one (no sleeps).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildProgram,
  flush,
  Harness,
  Held,
  loadInterpreter,
  noRunner,
  OK,
  runOptions,
  session,
  until,
} from "./helpers.js";
import { P } from "./programs.js";

const h = new Harness();
afterEach(() => h.cleanup());

/** Runs `src` over `items` with every note held; checks the in-flight count after each release. */
async function capCase(src: string, items: string[], cap: number): Promise<Held> {
  const api = await loadInterpreter();
  const world = h.newWorld();
  const held = h.hold(new Held());
  const run = h.run(
    api.runProgram(runOptions(world, buildProgram(src), noRunner, { natives: held.natives, args: { xs: items } })),
  );
  const first = Math.min(cap, items.length);
  await until(() => held.started.length >= first, `${first} iterations in flight at once`);
  await flush(200);
  expect(held.started.length, "no iteration may start beyond the cap").toBe(first);
  for (let k = 0; k < items.length; k++) {
    const x = held.started[k];
    if (x === undefined) throw new Error(`iteration #${k} never started`);
    held.release(x);
    const want = Math.min(items.length, k + 1 + cap);
    await until(() => held.started.length >= want && held.finished.includes(x), `iteration ${x} ends, next starts`);
    await flush(50);
    expect(held.started.length, `after ${k + 1} releases`).toBe(want);
    expect(held.inFlight).toBeLessThanOrEqual(cap);
  }
  await until(() => run.state() !== "pending", "the loop to end");
  expect(run.error()).toBeUndefined();
  expect(run.value()?.value).toBe("after");
  expect(held.high).toBe(first);
  expect([...held.started].sort()).toEqual([...items].sort());
  expect([...held.marks].sort(), "every iteration ran to its end").toEqual([...items].sort());
  return held;
}

describe("T13 parallel for: concurrency cap", () => {
  it("default max is 3: five iterations, at most three at once, all of them run", async () => {
    await capCase(P.cap, ["a", "b", "c", "d", "e"], 3);
  });

  it("(max: 2) keeps two in flight and starts the next one as soon as one ends", async () => {
    await capCase(P.cap2, ["a", "b", "c", "d", "e"], 2);
  });

  it("iterations start in collection order", async () => {
    const held = await capCase(P.cap2, ["a", "b", "c", "d"], 2);
    expect(held.started).toEqual(["a", "b", "c", "d"]);
  });

  it("REGRESSION GUARD (passes before T13): (max: 1) runs one at a time", async () => {
    await capCase(P.cap1, ["a", "b", "c"], 1);
  });

  it("fewer items than max: all start at once", async () => {
    await capCase(P.cap, ["a", "b"], 2);
  });

  it("spec 6.2: FakeDriver sessions with max 2 never exceed 2 concurrent sessions", async () => {
    const api = await loadInterpreter();
    const world = h.newWorld();
    const built = buildProgram(P.sessions);
    const s = session(world, built, { "Doer.work": Array.from({ length: 5 }, () => [{ structured: { ...OK } }]) });
    h.hold(s.gated);
    const run = h.run(api.runProgram(runOptions(world, built, s.manager, { args: { max: 2 } })));
    await until(() => s.gated.started.length >= 2, "2 sessions in flight");
    await flush(200);
    expect(s.gated.started.length).toBe(2);
    for (let k = 0; k < 5; k++) {
      s.gated.release(k);
      const want = Math.min(5, k + 3);
      await until(() => s.gated.started.length >= want && s.gated.ended.length >= k + 1, `session #${k} ends`);
      await flush(50);
      expect(s.gated.started.length).toBe(want);
    }
    await until(() => run.state() !== "pending", "the run to end");
    expect(run.error()).toBeUndefined();
    expect(s.gated.high).toBe(2);
    expect(s.gated.ended).toHaveLength(5);
  });

  it("calls on ONE object from parallel iterations take turns (one session, resumed), the rest runs in parallel", async () => {
    // One Agent SDK session per object (spec 4 Object row): two turns on one session at once would fork it.
    const api = await loadInterpreter();
    const world = h.newWorld();
    const built = buildProgram(P.oneObject);
    const held = h.hold(new Held());
    const s = session(world, built, { "Doer.work": Array.from({ length: 3 }, () => [{ structured: { ...OK } }]) });
    h.hold(s.gated);
    const run = h.run(
      api.runProgram(runOptions(world, built, s.manager, { natives: held.natives, args: { xs: ["a", "b", "c"] } })),
    );
    await until(() => held.started.length === 3, "all three iterations reach their first call at once");
    held.releaseAll();
    await until(() => s.gated.started.length >= 1, "the first session call");
    await flush(200);
    expect(s.gated.started.length, "the second call on the same object waits for the first").toBe(1);
    s.gated.release(0);
    await until(() => s.gated.started.length >= 2, "the second session call");
    await flush(100);
    expect(s.gated.started.length).toBe(2);
    s.gated.release(1);
    await until(() => s.gated.started.length >= 3, "the third session call");
    s.gated.release(2);
    await until(() => run.state() !== "pending", "the run to end");
    expect(run.error()).toBeUndefined();
    expect(s.gated.high).toBe(1);
    const resumes = s.gated.started.map((r) => r.options.resume);
    expect(resumes[0]).toBeUndefined();
    expect(typeof resumes[1]).toBe("string");
    expect(resumes[2], "every later call resumes the same session").toBe(resumes[1]);
    // object.json stays one valid JSON object with every T09/T23 field and the current session id.
    const dir = s.gated.started[0]?.options.cwd as string;
    const obj = JSON.parse(readFileSync(join(dir, "object.json"), "utf8")) as Record<string, unknown>;
    for (const k of ["class", "id", "package", "classChain", "ctor", "args", "classHash", "createdAt"]) {
      expect(obj, `object.json keeps ${k}`).toHaveProperty(k);
    }
    expect(obj.sessionId).toBe(resumes[1]);
  });
});
