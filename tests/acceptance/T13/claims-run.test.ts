// T13 acceptance: write claims end to end (spec 4.1, 6.2 `parallel for` row: "two iterations writing the same
// workspace file -> second gets WriteConflict"). One WriteClaims table is shared by the SessionManager (whose
// guards check it) and runProgram (which ends loops). WriteConflict is an ErrorKind and is escalated like any
// error. Claims last until the loop ends, also after an iteration fails, and are released when it ends.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ERROR_KINDS } from "../../../src/escalation/index.js";
import { newObject } from "../../../src/runtime/objects.js";
import type { FakeStep, SessionCall } from "../../../src/session/index.js";
import {
  buildProgram,
  CORE,
  expectKind,
  Harness,
  loadClaims,
  loadInterpreter,
  noRunner,
  runOptions,
  session,
  stubEscalators,
  until,
  writeStep,
} from "./helpers.js";
import { P } from "./programs.js";

const h = new Harness();
afterEach(() => h.cleanup());

const failStep = (file: string, content: string): FakeStep[] => [
  { tool: "Write", input: { file_path: file.split("\\").join("/"), content } },
  { error: "error_max_turns" },
];

async function setup(src: string, fixtures: (f: string) => FakeStep[][], hold = false) {
  const api = await loadInterpreter();
  const { WriteClaims } = await loadClaims();
  const world = h.newWorld();
  const built = buildProgram(src);
  const claims = new WriteClaims();
  const f = join(world.workspace, "out.txt");
  const s = session(world, built, { "Writer.write": fixtures(f) }, { hold, claims });
  h.hold(s.gated);
  const esc = stubEscalators();
  return { api, world, built, claims, f, s, esc };
}

describe("T13 WriteConflict is an error kind", () => {
  it("ERROR_KINDS and std/core.vis enum ErrorKind both list WriteConflict", () => {
    expect(ERROR_KINDS as readonly string[]).toContain("WriteConflict");
    expect(CORE).toMatch(/enum ErrorKind \{[^}]*\bWriteConflict\b[^}]*\}/);
  });
});

describe("T13 write claims through SessionManager", () => {
  it("a call in iteration [1] writing a file iteration [0] claimed rejects with kind WriteConflict", async () => {
    const { world, built, claims, f, s } = await setup(P.writers, (file) => [
      writeStep(file, "first"),
      writeStep(file, "second"),
    ]);
    const cls = built.classes.Writer;
    if (!cls) throw new Error("no Writer");
    const mk = () => newObject({ root: world.root, classIr: cls, args: {}, runner: noRunner });
    const call = (dir: string, iteration: number[]) =>
      s.manager.call({
        objectDir: dir,
        className: "Writer",
        method: "write",
        args: { x: "a" },
        allowApiKey: true,
        iteration,
      } as SessionCall);
    await call((await mk()).dir, [0]);
    let err: unknown;
    try {
      await call((await mk()).dir, [1]);
    } catch (e) {
      err = e;
    }
    expectKind(err, "WriteConflict");
    expect(readFileSync(f, "utf8")).toBe("first");
    expect(claims.size).toBe(1);
    const writes = s.journal.filter((e) => e.tool === "Write");
    expect(writes.map((e) => [e.decision, e.iteration])).toEqual([
      ["allow", [0]],
      ["deny", [1]],
    ]);
  });
});

describe("T13 write claims in programs", () => {
  it("6.2 row: two parallel iterations write one file; the second gets WriteConflict (escalated); claims released", async () => {
    const { api, world, built, claims, f, s, esc } = await setup(
      P.writers,
      (file) => [writeStep(file, "first"), writeStep(file, "second")],
      true,
    );
    const run = h.run(
      api.runProgram(
        runOptions(world, built, s.manager, { claims, escalators: esc.escalators, args: { xs: ["a", "b"], max: 2 } }),
      ),
    );
    await until(() => s.gated.started.length === 2, "both iterations in a session at once");
    s.gated.releaseWhere("item a");
    await until(() => s.gated.ended.length === 1, "a's session ends");
    s.gated.releaseWhere("item b");
    await until(() => run.state() !== "pending", "the run to end");
    expect(run.error()).toBeUndefined();
    expect(run.value()?.value).toBe("after");
    expect(esc.calls.map((c) => [c.kind, c.className])).toEqual([["WriteConflict", "Writer"]]);
    expect(readFileSync(f, "utf8")).toBe("first");
    expect(claims.size, "claims are released when the loop ends").toBe(0);
  });

  it("claims last until the loop ends: with (max: 1) the later iteration still conflicts", async () => {
    const { api, world, built, claims, f, s, esc } = await setup(P.writersSeq, (file) => [
      writeStep(file, "first"),
      writeStep(file, "second"),
    ]);
    const out = await api.runProgram(
      runOptions(world, built, s.manager, { claims, escalators: esc.escalators, args: { xs: ["a", "b"] } }),
    );
    expect(out.value).toBe("after");
    expect(esc.calls.map((c) => c.kind)).toEqual(["WriteConflict"]);
    expect(readFileSync(f, "utf8")).toBe("first");
    expect(claims.size).toBe(0);
  });

  it("with no try the loop itself fails with WriteConflict, and the claims are still released", async () => {
    const { api, world, built, claims, s } = await setup(P.writersBare, (file) => [
      writeStep(file, "first"),
      writeStep(file, "second"),
    ]);
    let err: unknown;
    try {
      await api.runProgram(runOptions(world, built, s.manager, { claims, args: { xs: ["a", "b"] } }));
    } catch (e) {
      err = e;
    }
    expectKind(err, "WriteConflict");
    expect(claims.size).toBe(0);
  });

  it("a failed iteration keeps its claim until the loop ends (the next iteration conflicts)", async () => {
    const { api, world, built, claims, f, s, esc } = await setup(P.writersSeq, (file) => [
      failStep(file, "first"),
      writeStep(file, "second"),
    ]);
    const out = await api.runProgram(
      runOptions(world, built, s.manager, { claims, escalators: esc.escalators, args: { xs: ["a", "b"] } }),
    );
    expect(out.value).toBe("after");
    expect(esc.calls.map((c) => c.kind)).toEqual(["MaxTurns", "WriteConflict"]);
    expect(readFileSync(f, "utf8")).toBe("first");
    expect(claims.size).toBe(0);
  });

  it("claims are released after a failed loop: a try round 2 rewrites the file round 1 claimed", async () => {
    const { api, world, built, claims, f, s, esc } = await setup(P.retryLoop, (file) => [
      failStep(file, "first"),
      writeStep(file, "second"),
    ]);
    const out = await api.runProgram(
      runOptions(world, built, s.manager, { claims, escalators: esc.escalators, args: { xs: ["a"] } }),
    );
    expect(out.value).toBe("after");
    expect(esc.calls).toEqual([]);
    expect(readFileSync(f, "utf8")).toBe("second");
    expect(claims.size).toBe(0);
  });

  it("a try inside the iteration reruns the call; the same iteration may rewrite its own claim", async () => {
    const { api, world, built, claims, f, s, esc } = await setup(P.retryInside, (file) => [
      failStep(file, "first"),
      writeStep(file, "second"),
    ]);
    const out = await api.runProgram(
      runOptions(world, built, s.manager, { claims, escalators: esc.escalators, args: { xs: ["a"] } }),
    );
    expect(out.value).toBe("after");
    expect(esc.calls).toEqual([]);
    expect(readFileSync(f, "utf8")).toBe("second");
  });

  it("one iteration writing one file twice (two calls, two objects' worth of turns) is no conflict", async () => {
    const { api, world, built, claims, f, s } = await setup(P.writerTwice, (file) => [
      writeStep(file, "first"),
      writeStep(file, "second"),
    ]);
    const out = await api.runProgram(runOptions(world, built, s.manager, { claims, args: { xs: ["a"] } }));
    expect(out.value).toBe("after");
    expect(readFileSync(f, "utf8")).toBe("second");
  });

  it("two loops one after the other may write the same file", async () => {
    const { api, world, built, claims, f, s } = await setup(P.twoLoops, (file) => [
      writeStep(file, "first"),
      writeStep(file, "second"),
    ]);
    const out = await api.runProgram(runOptions(world, built, s.manager, { claims, args: { xs: ["a"] } }));
    expect(out.value).toBe("after");
    expect(readFileSync(f, "utf8")).toBe("second");
    expect(claims.size).toBe(0);
  });

  it("nested: an inner iteration's claim passes up to its outer iteration, so the outer sibling conflicts", async () => {
    const { api, world, built, claims, f, s, esc } = await setup(P.nestedWriters, (file) => [
      writeStep(file, "first"),
      writeStep(file, "second"),
    ]);
    const out = await api.runProgram(
      runOptions(world, built, s.manager, {
        claims,
        escalators: esc.escalators,
        args: { xs: ["a", "b"], ys: ["1"] },
      }),
    );
    expect(out.value).toBe("after");
    expect(esc.calls.map((c) => c.kind)).toEqual(["WriteConflict"]);
    expect(readFileSync(f, "utf8")).toBe("first");
    expect(claims.size).toBe(0);
  });

  it("nested: two inner iterations of one outer iteration conflict with each other", async () => {
    const { api, world, built, claims, f, s, esc } = await setup(P.nestedWriters, (file) => [
      writeStep(file, "first"),
      writeStep(file, "second"),
    ]);
    const out = await api.runProgram(
      runOptions(world, built, s.manager, {
        claims,
        escalators: esc.escalators,
        args: { xs: ["a"], ys: ["1", "2"] },
      }),
    );
    expect(out.value).toBe("after");
    expect(esc.calls.map((c) => c.kind)).toEqual(["WriteConflict"]);
    expect(readFileSync(f, "utf8")).toBe("first");
  });
});
