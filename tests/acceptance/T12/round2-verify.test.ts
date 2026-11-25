// T12 round 2 verification (tester). Failing tests are real gaps; tests named PROBE pass and record behaviour.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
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
  loadJournal,
  makeWorld,
  OK,
  objectDirs,
  P,
  pauseFixtures,
  readJournalText,
  readRunJson,
  recorder,
  rejection,
  resumeFixtures,
  visPath,
  type World,
  writeRunJson,
} from "./helpers.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

const API_ERR = { error: "error_during_execution", message: "overloaded" } as const;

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

/** P.pause failed by an uncaught ApiError on effect 6 (run.json.skip = [6]). */
async function failedRun(runId = "f") {
  const api = await loadJournal();
  world = makeWorld();
  const b = build(P.pause);
  const f = fake(world, b, { "Maker.init": [[]], "Maker.work": [[{ structured: OK }], [API_ERR]] });
  const out = await api.startRun({
    ...base(world, b, f.manager, recorder().natives),
    args: { dir: visPath(world.scripts) },
    runId,
  });
  expect(out).toMatchObject({ status: "failed", exitCode: 1 });
  return { api, b, w: world };
}

async function resumeRefused(
  api: Awaited<ReturnType<typeof loadJournal>>,
  w: World,
  b: ReturnType<typeof build>,
  runId: string,
) {
  const text = readJournalText(w.root, runId);
  const execs = execCount(w);
  const f = fake(w, b, resumeFixtures());
  const rec = recorder();
  const e = await rejection(api.resumeRun({ ...base(w, b, f.manager, rec.natives), runId }));
  expect(f.keys()).toEqual([]);
  expect(rec.notes).toEqual([]);
  expect(execCount(w)).toBe(execs);
  expect(readJournalText(w.root, runId)).toBe(text);
  return e as Error & { code?: string };
}

describe("T12 round 2: run.json.skip", () => {
  it("PROBE: an uncaught failure records its seq in skip", async () => {
    const { w } = await failedRun();
    expect(readRunJson(w.root, "f").skip).toEqual([6]);
  });

  for (const [name, skip] of [
    ["text", ["6"]],
    ["zero", [0]],
    ["negative", [-1]],
    ["a fraction", [6.5]],
    ["not a list", 6],
  ] as const) {
    it(`PROBE: a tampered skip (${name}) is refused as corrupt`, async () => {
      const { api, b, w } = await failedRun();
      writeRunJson(w.root, "f", { ...readRunJson(w.root, "f"), skip });
      const e = await resumeRefused(api, w, b, "f");
      expect(e.code).toBe("corrupt");
    });
  }

  it("a skip naming a successful line (the exec) is refused: the exec must not rerun", async () => {
    const { api, b, w } = await pausedRun();
    writeRunJson(w.root, "r1", { ...readRunJson(w.root, "r1"), skip: [5] });
    const e = await resumeRefused(api, w, b, "r1");
    expect(e.code).toBe("corrupt");
    expect(execCount(w)).toBe(1);
  });

  it("a skip naming a seq the journal does not have is refused", async () => {
    const { api, b, w } = await failedRun();
    writeRunJson(w.root, "f", { ...readRunJson(w.root, "f"), skip: [6, 99] });
    const e = await resumeRefused(api, w, b, "f");
    expect(e.code).toBe("corrupt");
  });

  it("PROBE: a skip naming an error that a `try` caught is refused (that error is history the program saw)", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.retry);
    const esc = {
      async escalate() {
        return { id: "E1", path: "E1.md" };
      },
    };
    const f0 = fake(world, b, {
      "Plain.work": [[{ error: "error_max_turns" }], [{ structured: OK }], [{ usageLimit: true }]],
    });
    await api.startRun({ ...base(world, b, f0.manager), args: {}, runId: "t", escalators: { Esc: () => esc } });
    expect(checkJournal(readJournalText(world.root, "t"))[2]?.error?.kind).toBe("MaxTurns");
    writeRunJson(world.root, "t", { ...readRunJson(world.root, "t"), skip: [3] });
    const text = readJournalText(world.root, "t");
    const f = fake(world, b, { "Plain.work": [[{ structured: OK }], [{ structured: OK }]] });
    const e = await rejection(
      api.resumeRun({ ...base(world, b, f.manager), runId: "t", escalators: { Esc: () => esc } }),
    );
    expect(["corrupt", "input-changed", "diverged"]).toContain((e as { code?: string }).code);
    expect(f.keys()).toEqual([]);
    expect(readJournalText(world.root, "t")).toBe(text);
  });

  it("PROBE: the retried effect fails again (skip grows), then a third resume finishes", async () => {
    const { api, b, w } = await failedRun();
    const f1 = fake(w, b, { "Maker.work": [[API_ERR]] });
    const o1 = await api.resumeRun({ ...base(w, b, f1.manager, recorder().natives), runId: "f" });
    expect(f1.keys()).toEqual(["Maker.work"]);
    expect(o1).toMatchObject({ status: "failed", exitCode: 1, replayed: 5 });
    expect(readRunJson(w.root, "f").skip).toEqual([6, 7]);
    const f2 = fake(w, b, resumeFixtures());
    const rec = recorder();
    const o2 = await api.resumeRun({ ...base(w, b, f2.manager, rec.natives), runId: "f" });
    expect(f2.keys()).toEqual(["Maker.work"]);
    expect(o2).toMatchObject({
      status: "finished",
      exitCode: 0,
      replayed: 5,
      value: { a: "approve", b: "changes", exit: 7 },
    });
    expect(rec.notes).toEqual(["changes"]);
    expect(execCount(w)).toBe(1);
    expect(checkJournal(readJournalText(w.root, "f"))).toHaveLength(9);
  });
});

describe("T12 round 2: adopting an object whose `new` line was lost", () => {
  /** P.pause paused, then its lines 3-5 dropped: r1 exists, the journal says nothing about it. */
  async function lostRec() {
    const r = await pausedRun();
    let cut = dropLine(r.text, 5);
    cut = dropLine(cut, 4);
    cut = dropLine(cut, 3);
    writeFileSync(journalPath(r.w.root, "r1"), cut, "utf8");
    return r;
  }

  it("an object another run made with the same id (after this run started) is not adopted", async () => {
    const { api, b, w } = await lostRec();
    // Replace r1 with one that a different run "other" makes, later than run r1 began.
    renameSync(join(w.root, ".agents", "Rec", "r1"), join(w.root, "old-r1"));
    const mk = build(`program Mk() {
  let r = new Rec() as "r1"
  return "ok"
}`);
    const fo = fake(w, mk, {});
    const oo = await api.startRun({ ...base(w, mk, fo.manager, recorder().natives), args: {}, runId: "other" });
    expect(oo.status).toBe("finished");
    const before = readFileSync(join(w.root, ".agents", "Rec", "r1", "object.json"), "utf8");

    const f = fake(w, b, resumeFixtures());
    const rec = recorder();
    let out: unknown;
    try {
      out = await api.resumeRun({ ...base(w, b, f.manager, rec.natives), runId: "r1" });
    } catch (e) {
      out = e;
    }
    expect((out as { status?: string }).status, "run r1 must not finish on run other's object").not.toBe("finished");
    expect(rec.notes).toEqual([]);
    expect(readFileSync(join(w.root, ".agents", "Rec", "r1", "object.json"), "utf8")).toBe(before);
  });

  it("PROBE: a case-variant folder (R1 for r1) is not adopted", async () => {
    const { api, b, w } = await lostRec();
    const dir = join(w.root, ".agents", "Rec");
    renameSync(join(dir, "r1"), join(dir, "tmp-move"));
    renameSync(join(dir, "tmp-move"), join(dir, "R1"));
    const oj = join(dir, "R1", "object.json");
    writeFileSync(oj, JSON.stringify({ ...JSON.parse(readFileSync(oj, "utf8")), id: "R1" }, null, 2), "utf8");
    const f = fake(w, b, resumeFixtures());
    const rec = recorder();
    let out: unknown;
    try {
      out = await api.resumeRun({ ...base(w, b, f.manager, rec.natives), runId: "r1" });
    } catch (e) {
      out = e;
    }
    expect((out as { status?: string }).status).not.toBe("finished");
    expect(rec.notes).toEqual([]);
    expect(objectDirs(w.root, "Rec")).toEqual(["R1"]);
  });

  for (const [what, edit] of [
    ["args", (o: Record<string, unknown>) => ({ ...o, args: { extra: 1 } })],
    ["classHash", (o: Record<string, unknown>) => ({ ...o, classHash: "sha256:".concat("0".repeat(64)) })],
    ["class", (o: Record<string, unknown>) => ({ ...o, class: "Esc" })],
  ] as const) {
    it(`PROBE: object.json ${what} edited between crash and resume: refused as diverged, nothing run`, async () => {
      const { api, b, w } = await lostRec();
      const oj = join(w.root, ".agents", "Rec", "r1", "object.json");
      writeFileSync(oj, JSON.stringify(edit(JSON.parse(readFileSync(oj, "utf8"))), null, 2), "utf8");
      const e = await resumeRefused(api, w, b, "r1");
      expect(e.code).toBe("diverged");
      expect(e.message).toContain("Rec/r1");
    });
  }

  it("PROBE: an unedited lost object is adopted and the run finishes", async () => {
    const { api, b, w } = await lostRec();
    const f = fake(w, b, resumeFixtures());
    const out = await api.resumeRun({ ...base(w, b, f.manager, recorder().natives), runId: "r1" });
    expect(out).toMatchObject({ status: "finished", exitCode: 0 });
    expect(objectDirs(w.root, "Rec")).toEqual(["r1"]);
  });
});
