// T12 round 1 verification (tester). Failing tests are real gaps; tests named PROBE pass and record behaviour.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  base,
  build,
  checkJournal,
  dropLine,
  execCount,
  fake,
  journalPath,
  LATER,
  loadJournal,
  makeWorld,
  OK,
  objectDirs,
  P,
  pauseFixtures,
  readJournalText,
  readRunJson,
  recorder,
  resumeFixtures,
  scripted,
  sink,
  visPath,
  type World,
  writeDoc,
} from "./helpers.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

async function pausedRun(runId = "r1") {
  const api = await loadJournal();
  world = makeWorld();
  const b = build(P.pause);
  const f = fake(world, b, pauseFixtures());
  const out = await api.startRun({
    ...base(world, b, f.manager, recorder().natives),
    args: { dir: visPath(world.scripts) },
    runId,
  });
  expect(out.exitCode).toBe(75);
  return { api, b, w: world, text: readJournalText(world.root, runId) };
}

describe("T12 round 1: an uncaught catchable error ends the run; resume retries it live", () => {
  // Decision 36 lets `resume` continue a failed run once its cause is gone. A catchable error that no `try`
  // caught (here a transient ApiError) failed the run just like a bug; replaying it would fail the run again
  // forever. Only errors that a `try` handled are part of the history the program saw.
  it("a run failed by an uncaught ApiError resumes: that call goes live and the run finishes", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.pause);
    const f0 = fake(world, b, {
      "Maker.init": [[]],
      "Maker.work": [[{ structured: OK }], [{ error: "error_during_execution", message: "overloaded" }]],
    });
    const o0 = await api.startRun({
      ...base(world, b, f0.manager, recorder().natives),
      args: { dir: visPath(world.scripts) },
      runId: "api",
    });
    expect(o0).toMatchObject({ status: "failed", exitCode: 1 });
    expect(o0.error?.kind).toBe("ApiError");
    expect(readRunJson(world.root, "api").status).toBe("failed");

    const f = fake(world, b, resumeFixtures());
    const out = await api.resumeRun({ ...base(world, b, f.manager, recorder().natives), runId: "api" });
    expect(f.keys(), "the failed call is retried live, not replayed as the same failure").toEqual(["Maker.work"]);
    expect(out).toMatchObject({ status: "finished", exitCode: 0, value: { a: "approve", b: "changes", exit: 7 } });
    expect(execCount(world)).toBe(1);
    checkJournal(readJournalText(world.root, "api"));
  });

  it("PROBE: an error caught by `try` is still replayed as the same error (P.retry history)", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.retry);
    const f0 = fake(world, b, {
      "Plain.work": [[{ error: "error_max_turns" }], [{ structured: OK }], [{ usageLimit: true }]],
    });
    const esc = {
      async escalate() {
        return { id: "E1", path: "E1.md" };
      },
    };
    await api.startRun({ ...base(world, b, f0.manager), args: {}, runId: "t", escalators: { Esc: () => esc } });
    const f = fake(world, b, { "Plain.work": [[{ structured: OK }]] });
    const out = await api.resumeRun({ ...base(world, b, f.manager), runId: "t", escalators: { Esc: () => esc } });
    expect(f.keys()).toEqual(["Plain.work"]);
    expect(out.status).toBe("finished");
  });
});

describe("T12 round 1: a crash after an effect but before its journal line", () => {
  it("`new` with a fixed id whose object already exists (line lost) is adopted, not refused as `exists`", async () => {
    // State after a crash right after `new Rec() as "r1"` built the object and before line 3 was written.
    const { api, b, w, text } = await pausedRun();
    let cut = dropLine(text, 5);
    cut = dropLine(cut, 4);
    cut = dropLine(cut, 3);
    writeFileSync(journalPath(w.root, "r1"), cut, "utf8");
    expect(objectDirs(w.root, "Rec")).toEqual(["r1"]);
    const f = fake(w, b, resumeFixtures());
    const out = await api.resumeRun({ ...base(w, b, f.manager, recorder().natives), runId: "r1" });
    expect(out.error?.message ?? "").not.toContain("exists");
    expect(out).toMatchObject({ status: "finished", exitCode: 0 });
    expect(objectDirs(w.root, "Rec")).toEqual(["r1"]);
    expect(readdirSync(join(w.root, ".agents", "Rec")).filter((n) => n === ".failed")).toEqual([]);
  });

  it("`new` with a prompted constructor whose line was lost: no second constructor session, object kept", async () => {
    const { api, b, w, text } = await pausedRun();
    const before = readFileSync(join(w.root, ".agents", "Maker", "m1", "object.json"), "utf8");
    writeFileSync(journalPath(w.root, "r1"), "", "utf8");
    expect(text.length).toBeGreaterThan(0);
    const f = fake(w, b, { "Maker.init": [[]], "Maker.work": [[{ structured: OK }], [{ structured: LATER }]] });
    const out = await api.resumeRun({ ...base(w, b, f.manager, recorder().natives), runId: "r1" });
    expect(out).toMatchObject({ status: "finished", exitCode: 0 });
    expect(f.keys(), "the existing object's constructor is not run again").not.toContain("Maker.init");
    expect(JSON.parse(readFileSync(join(w.root, ".agents", "Maker", "m1", "object.json"), "utf8")).createdAt).toBe(
      JSON.parse(before).createdAt,
    );
  });

  it("PROBE: an exec whose line was lost runs again on resume (at-least-once, documented)", async () => {
    const { api, b, w, text } = await pausedRun();
    writeFileSync(journalPath(w.root, "r1"), dropLine(text, 5), "utf8");
    const f = fake(w, b, resumeFixtures());
    const out = await api.resumeRun({ ...base(w, b, f.manager, recorder().natives), runId: "r1" });
    expect(out.status).toBe("finished");
    expect(execCount(w)).toBe(2);
  });
});

describe("T12 round 1: durability and size", () => {
  it("PROBE: each line is written whole; a torn tail of any length is dropped and the run continues", async () => {
    for (const cutAt of [1, 17, 60]) {
      const { api, b, w, text } = await pausedRun();
      const extra = '{"v":1,"seq":6,"iteration":[],"kind":"call","key":"Maker.work","object":"m1"}';
      writeFileSync(journalPath(w.root, "r1"), text + extra.slice(0, cutAt), "utf8");
      const f = fake(w, b, resumeFixtures());
      const out = await api.resumeRun({ ...base(w, b, f.manager, recorder().natives), runId: "r1" });
      expect(out.status).toBe("finished");
      expect(checkJournal(readJournalText(w.root, "r1"))).toHaveLength(7);
      w.cleanup();
      world = undefined;
    }
  }, 60_000);

  it("PROBE: a 3 MB native output is journaled on one line and replayed intact", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const big = "x".repeat(3 * 1024 * 1024);
    const b = build(`program Big(s: text) {
  let r = new Rec() as "r1"
  let y = r.note(x: s)
  let w = new Plain() as "p1"
  let d = w.work(note: "x", n: 1)
  return y == s
}`);
    const f0 = fake(world, b, { "Plain.work": [[{ usageLimit: true }]] });
    const o0 = await api.startRun({
      ...base(world, b, f0.manager, recorder().natives),
      args: { s: big },
      runId: "big",
    });
    expect(o0.exitCode).toBe(75);
    const e = checkJournal(readJournalText(world.root, "big"));
    expect(String(e[1]?.output).length).toBe(big.length);
    const rec = recorder();
    const f = fake(world, b, { "Plain.work": [[{ structured: OK }]] });
    const out = await api.resumeRun({ ...base(world, b, f.manager, rec.natives), runId: "big" });
    expect(out).toMatchObject({ status: "finished", value: true });
    expect(rec.notes).toEqual([]);
  }, 60_000);
});

describe("T12 round 1: gate question id format (orchestrator: `<objectId>@[i,j]`)", () => {
  it("a top-level gate's question id is `owner@[]` in run.json.pending and in the journal", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const doc = writeDoc(world.root, "Author", "a1", "public", "draft.md");
    const b = build(P.gated);
    const f0 = fake(world, b, { "Maker.init": [[]], "Maker.work": [[{ structured: OK }]] });
    await api.startRun({
      ...base(world, b, f0.manager, recorder(b, world.root, { input: scripted("quit\n"), output: sink() }).natives),
      args: { doc },
      runId: "q",
    });
    expect(readRunJson(world.root, "q").pending).toEqual(["owner@[]"]);
    const f = fake(world, b, { "Maker.work": [[{ structured: OK }]] });
    await api.resumeRun({
      ...base(
        world,
        b,
        f.manager,
        recorder(b, world.root, { input: scripted("approve\nok\n"), output: sink() }).natives,
      ),
      runId: "q",
    });
    expect(checkJournal(readJournalText(world.root, "q"))[3]?.question).toBe("owner@[]");
  });
});
