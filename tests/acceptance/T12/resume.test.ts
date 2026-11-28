// T12 acceptance: resume replays recorded effects with zero driver calls and goes live at the first unrecorded
// one (spec 5.1, 5.3, 6.2 Journal/resume row, decisions 16, 36, 37). Tester-written (round 0), red first.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  base,
  build,
  checkJournal,
  execCount,
  FATAL_KINDS,
  fake,
  type JournalApi,
  journalPath,
  killingRunner,
  LATER,
  loadJournal,
  makeWorld,
  OK,
  objectDirs,
  objectJson,
  P,
  pauseFixtures,
  readJournalText,
  readRunJson,
  recorder,
  rejection,
  resumeFixtures,
  scripted,
  sink,
  stubEscalator,
  visPath,
  type World,
  writeDoc,
  writeRunJson,
} from "./helpers.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

/** Runs P.pause until the usage limit; returns the api, build and journal text. */
async function pausedRun(runId = "r1") {
  const api = await loadJournal();
  world = makeWorld();
  const b = build(P.pause);
  const f = fake(world, b, pauseFixtures());
  const rec = recorder();
  const out = await api.startRun({
    ...base(world, b, f.manager, rec.natives),
    args: { dir: visPath(world.scripts) },
    runId,
  });
  return { api, b, w: world, out, rec, f, text: readJournalText(world.root, runId) };
}

async function resumePause(api: JournalApi, w: World, b: ReturnType<typeof build>, runId = "r1") {
  const f = fake(w, b, resumeFixtures());
  const rec = recorder();
  const out = await api.resumeRun({ ...base(w, b, f.manager, rec.natives), runId });
  return { out, f, rec };
}

describe("T12 usage limit: pause with exit 75, then resume continues", () => {
  it("the usage-limited call writes no line; run.json is paused; the outcome says 75", async () => {
    const { out, text, w } = await pausedRun();
    expect(out).toMatchObject({ status: "paused", exitCode: 75, recorded: 5 });
    expect(out.error?.kind).toBe("UsageLimit");
    expect(checkJournal(text).map((e) => e.kind)).toEqual(["new", "call", "new", "native", "exec"]);
    expect(readRunJson(w.root, "r1").status).toBe("paused");
  });

  it("resume replays effects 1-5 with zero driver calls and goes live at effect 6", async () => {
    const { api, b, w, text } = await pausedRun();
    const sessionBefore = objectJson(w.root, "Maker", "m1").sessionId;
    expect(typeof sessionBefore).toBe("string");
    const { out, f, rec } = await resumePause(api, w, b);
    expect(f.keys(), "only the unrecorded call reaches the driver").toEqual(["Maker.work"]);
    expect(f.driver.requests[0]?.prompt, "the replayed exec exitCode feeds the live call").toContain("Make 7: second");
    expect(f.driver.requests[0]?.options.resume, "the live call resumes the object's saved session").toBe(
      sessionBefore,
    );
    expect(rec.notes, "the replayed native is not called again").toEqual(["changes"]);
    expect(execCount(w), "the replayed exec does not run again").toBe(1);
    expect(out).toMatchObject({ status: "finished", exitCode: 0, replayed: 5, recorded: 2 });
    expect(out.value).toEqual({ a: "approve", b: "changes", exit: 7 });

    const after = readJournalText(w.root, "r1");
    expect(after.startsWith(text), "append-only: the old lines are kept byte for byte").toBe(true);
    const e = checkJournal(after);
    expect(e.map((x) => x.kind)).toEqual(["new", "call", "new", "native", "exec", "call", "native"]);
    expect(e[5]?.output).toEqual(LATER);
    expect(readRunJson(w.root, "r1")).toMatchObject({ status: "finished", exitCode: 0 });
  });

  it("a second usage limit pauses again without new lines; a third resume finishes", async () => {
    const { api, b, w, text } = await pausedRun();
    const f1 = fake(w, b, { "Maker.work": [[{ usageLimit: true }]] });
    const o1 = await api.resumeRun({ ...base(w, b, f1.manager, recorder().natives), runId: "r1" });
    expect(o1).toMatchObject({ status: "paused", exitCode: 75, replayed: 5, recorded: 0 });
    expect(readJournalText(w.root, "r1")).toBe(text);
    const { out, f } = await resumePause(api, w, b);
    expect(f.keys()).toEqual(["Maker.work"]);
    expect(out).toMatchObject({ status: "finished", exitCode: 0 });
    expect(execCount(w)).toBe(1);
  });
});

describe("T12 crash: a run killed after effect 5 resumes there (spec 6.2)", () => {
  it("a run whose process died mid-call (status left `running`) replays 1-5 and continues live", async () => {
    const { api, b, w } = await pausedRun();
    writeRunJson(w.root, "r1", { ...readRunJson(w.root, "r1"), status: "running" });
    const { out, f } = await resumePause(api, w, b);
    expect(f.keys()).toEqual(["Maker.work"]);
    expect(out).toMatchObject({ status: "finished", exitCode: 0, replayed: 5 });
  });

  it("an Internal failure (the runner throws a plain Error) fails the run with exit 1; resume reruns that call live", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.pause);
    const f0 = fake(world, b, pauseFixtures());
    const out0 = await api.startRun({
      ...base(world, b, killingRunner(f0.manager, "Maker.work", 2), recorder().natives),
      args: { dir: visPath(world.scripts) },
      runId: "k",
    });
    expect(out0).toMatchObject({ status: "failed", exitCode: 1 });
    expect(out0.error?.kind).toBe("Internal");
    // Decision 36: the fatal failure is journaled (on the call, or as a fault line) and is history only.
    const lines = checkJournal(readJournalText(world.root, "k"));
    expect(lines).toHaveLength(6);
    expect(FATAL_KINDS).toContain(lines[5]?.error?.kind);
    expect(readRunJson(world.root, "k").status).toBe("failed");

    const f = fake(world, b, resumeFixtures());
    const out = await api.resumeRun({ ...base(world, b, f.manager, recorder().natives), runId: "k" });
    expect(f.keys()).toEqual(["Maker.work"]);
    expect(out).toMatchObject({ status: "finished", exitCode: 0, replayed: 5 });
    expect(execCount(world)).toBe(1);
    const all = checkJournal(readJournalText(world.root, "k"));
    expect(all.map((e) => e.kind)).toEqual(["new", "call", "new", "native", "exec", lines[5]?.kind, "call", "native"]);
  });
});

describe("T12 fatal program bug, then fixed code (decision 36)", () => {
  async function buggyRun() {
    const api = await loadJournal();
    world = makeWorld();
    const bug = build(P.pauseBug);
    const f = fake(world, bug, { "Maker.init": [[]], "Maker.work": [[{ structured: OK }]] });
    const out = await api.startRun({
      ...base(world, bug, f.manager, recorder().natives),
      args: { dir: visPath(world.scripts) },
      runId: "bug",
    });
    return { api, w: world, out, text: readJournalText(world.root, "bug") };
  }

  it("a ProgramError fails the run (exit 1) and still writes its journal line", async () => {
    const { out, text, w } = await buggyRun();
    expect(out).toMatchObject({ status: "failed", exitCode: 1 });
    expect(out.error?.kind).toBe("ProgramError");
    const e = checkJournal(text);
    expect(e.slice(0, 5).map((x) => x.kind)).toEqual(["new", "call", "new", "native", "exec"]);
    expect(e).toHaveLength(6);
    expect(e[5]?.error?.kind).toBe("ProgramError");
    expect(e[5]?.error?.message).toContain("missing");
    expect(readRunJson(w.root, "bug").status).toBe("failed");
  });

  it("resume with the bug fixed replays 1-5 with zero driver calls and continues live", async () => {
    const { api, w, text } = await buggyRun();
    const fixed = build(P.pause);
    const f = fake(w, fixed, resumeFixtures());
    const rec = recorder();
    const out = await api.resumeRun({ ...base(w, fixed, f.manager, rec.natives), runId: "bug" });
    expect(f.keys()).toEqual(["Maker.work"]);
    expect(f.driver.requests[0]?.prompt).toContain("Make 7: second");
    expect(rec.notes).toEqual(["changes"]);
    expect(execCount(w)).toBe(1);
    expect(out).toMatchObject({ status: "finished", exitCode: 0, replayed: 5 });
    expect(out.value).toEqual({ a: "approve", b: "changes", exit: 7 });
    const after = readJournalText(w.root, "bug");
    expect(after.startsWith(text)).toBe(true);
    expect(checkJournal(after)).toHaveLength(8);
  });

  it("resume with the bug still there replays 1-5 with zero driver calls and fails again (exit 1)", async () => {
    const { api, w } = await buggyRun();
    const bug = build(P.pauseBug);
    const f = fake(w, bug, resumeFixtures());
    const out = await api.resumeRun({ ...base(w, bug, f.manager, recorder().natives), runId: "bug" });
    expect(f.keys()).toEqual([]);
    expect(out).toMatchObject({ status: "failed", exitCode: 1, replayed: 5 });
    const e = checkJournal(readJournalText(w.root, "bug"));
    expect(e).toHaveLength(7);
    expect(e[6]?.error?.kind).toBe("ProgramError");
    // The fatal lines are skipped by replay, so a fixed resume after two failures still works.
    const fixed = build(P.pause);
    const f2 = fake(w, fixed, resumeFixtures());
    const out2 = await api.resumeRun({ ...base(w, fixed, f2.manager, recorder().natives), runId: "bug" });
    expect(f2.keys()).toEqual(["Maker.work"]);
    expect(out2).toMatchObject({ status: "finished", replayed: 5 });
  });

  it("a 'fix' that also changes an effect before the failure is refused, with nothing run", async () => {
    const { api, w, text } = await buggyRun();
    const bad = build(P.pauseBugBadFix);
    const f = fake(w, bad, resumeFixtures());
    const rec = recorder();
    const e = await rejection(api.resumeRun({ ...base(w, bad, f.manager, rec.natives), runId: "bug" }));
    expect(e.name).toBe("RunError");
    expect(["input-changed", "diverged"]).toContain(e.code);
    expect(e.message).toMatch(/\b2\b/);
    expect(e.message).toContain("Maker.work");
    expect(f.keys()).toEqual([]);
    expect(rec.notes).toEqual([]);
    expect(readJournalText(w.root, "bug")).toBe(text);
    expect(readRunJson(w.root, "bug").status).toBe("failed");
  });
});

describe("T12 recorded effects are never redone", () => {
  it("`new` on replay re-creates nothing: no constructor session, same dirs, same object.json", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.news);
    const f0 = fake(world, b, { "Maker.init": [[], []], "Maker.work": [[{ structured: OK }], [{ usageLimit: true }]] });
    const o0 = await api.startRun({ ...base(world, b, f0.manager), args: {}, runId: "n" });
    expect(o0.exitCode).toBe(75);
    const dirs = objectDirs(world.root, "Maker");
    expect(dirs).toHaveLength(2);
    const genId = String(
      (checkJournal(readJournalText(world.root, "n"))[1]?.output as { id?: string } | undefined)?.id,
    );
    expect(dirs).toContain(genId);
    const snap = Object.fromEntries(
      dirs.map((d) => [d, readFileSync(join(world?.root as string, ".agents", "Maker", d, "object.json"), "utf8")]),
    );
    const vSession = objectJson(world.root, "Maker", genId).sessionId;

    const f = fake(world, b, { "Maker.work": [[{ structured: LATER }]] });
    const out = await api.resumeRun({ ...base(world, b, f.manager), runId: "n" });
    expect(f.keys(), "no Maker.init on replay").toEqual(["Maker.work"]);
    expect(f.driver.requests[0]?.prompt).toContain("Make 2: b");
    expect(f.driver.requests[0]?.options.resume).toBe(vSession);
    expect(objectDirs(world.root, "Maker")).toEqual(dirs);
    expect(readFileSync(join(world.root, ".agents", "Maker", "m1", "object.json"), "utf8")).toBe(snap.m1);
    expect(objectJson(world.root, "Maker", genId).createdAt).toBe(JSON.parse(snap[genId] as string).createdAt);
    expect(out).toMatchObject({ status: "finished", value: { a: "approve", b: "changes" } });
  });

  it("a failed call inside try is replayed as the same error (same lastError), not re-run", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.retry);
    const f0 = fake(world, b, {
      "Plain.work": [[{ error: "error_max_turns" }], [{ structured: OK }], [{ usageLimit: true }]],
    });
    const esc = stubEscalator();
    const o0 = await api.startRun({
      ...base(world, b, f0.manager),
      args: {},
      runId: "t",
      escalators: { Esc: () => esc },
    });
    expect(o0.exitCode).toBe(75);
    const e = checkJournal(readJournalText(world.root, "t"));
    expect(e.map((x) => x.kind)).toEqual(["new", "new", "call", "call"]);
    expect(e[2]?.error?.kind).toBe("MaxTurns");
    expect(Object.hasOwn(e[2] as object, "output")).toBe(false);

    const f = fake(world, b, { "Plain.work": [[{ structured: OK }]] });
    const out = await api.resumeRun({ ...base(world, b, f.manager), runId: "t", escalators: { Esc: () => esc } });
    expect(f.keys()).toEqual(["Plain.work"]);
    expect(f.driver.requests[0]?.prompt).toContain("Round 9. Note: after");
    expect(out).toMatchObject({
      status: "finished",
      exitCode: 0,
      replayed: 4,
      value: { last: "approve", x: "approve" },
    });
    expect(esc.calls).toHaveLength(0);
  });

  it("a recorded escalation is replayed: the escalator is not called again, the run still exits 3", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.escalate);
    const esc0 = stubEscalator();
    const f0 = fake(world, b, { "Plain.work": [[{ usageLimit: true }]] });
    const o0 = await api.startRun({
      ...base(world, b, f0.manager),
      args: {},
      runId: "e",
      escalators: { Esc: () => esc0 },
    });
    expect(o0.exitCode).toBe(75);
    expect(esc0.calls).toHaveLength(1);

    const esc = stubEscalator();
    const f = fake(world, b, { "Plain.work": [[{ structured: OK }]] });
    const out = await api.resumeRun({ ...base(world, b, f.manager), runId: "e", escalators: { Esc: () => esc } });
    expect(esc.calls).toHaveLength(0);
    expect(f.keys()).toEqual(["Plain.work"]);
    expect(out).toMatchObject({ status: "finished", exitCode: 3 });
    expect(out.escalations.map((x) => x.id)).toEqual(["E1"]);
  });
});

describe("T12 gates: a pause re-asks on resume; an answered gate is replayed (decisions 16, 37)", () => {
  function gateWorld() {
    world = makeWorld();
    return { w: world, doc: writeDoc(world.root, "Author", "a1", "public", "draft.md"), b: build(P.gated) };
  }

  it("quit pauses with exit 75 and a pending question id; resume asks again and continues", async () => {
    const api = await loadJournal();
    const { w, doc, b } = gateWorld();
    const out1 = sink();
    const f0 = fake(w, b, { "Maker.init": [[]], "Maker.work": [[{ structured: OK }]] });
    const o0 = await api.startRun({
      ...base(w, b, f0.manager, recorder(b, w.root, { input: scripted("quit\n"), output: out1 }).natives),
      args: { doc },
      runId: "g",
    });
    expect(o0).toMatchObject({ status: "paused", exitCode: 75, recorded: 3 });
    expect(out1.text()).toContain("Ship it?");
    const text = readJournalText(w.root, "g");
    expect(checkJournal(text).map((e) => e.kind)).toEqual(["new", "call", "new"]);
    const run = readRunJson(w.root, "g");
    expect(run.status).toBe("paused");
    expect(Array.isArray(run.pending) && run.pending.length === 1, "run.json.pending holds the question id").toBe(true);
    const qid = (run.pending as unknown[])[0];
    expect(typeof qid).toBe("string");
    expect(qid as string).toContain("owner");

    const out2 = sink();
    const f = fake(w, b, { "Maker.work": [[{ structured: LATER }]] });
    const out = await api.resumeRun({
      ...base(w, b, f.manager, recorder(b, w.root, { input: scripted("approve\nlooks good\n"), output: out2 }).natives),
      runId: "g",
    });
    expect(out2.text(), "the gate asks again").toContain("Ship it?");
    expect(f.keys()).toEqual(["Maker.work"]);
    expect(f.driver.requests[0]?.prompt).toContain("Make 2: looks good");
    expect(out).toMatchObject({ status: "finished", exitCode: 0, value: { gate: "approve", b: "changes" } });
    const e = checkJournal(readJournalText(w.root, "g"));
    expect(e[3]).toMatchObject({ kind: "native", key: "HumanGate.approve", object: "owner", question: qid });
    expect(e[3]?.output).toMatchObject({ verdict: "approve", comment: "looks good" });
  });

  it("an answered gate is not asked again on resume (EOF stdin would pause if it were)", async () => {
    const api = await loadJournal();
    const { w, doc, b } = gateWorld();
    const f0 = fake(w, b, { "Maker.init": [[]], "Maker.work": [[{ structured: OK }], [{ usageLimit: true }]] });
    const o0 = await api.startRun({
      ...base(w, b, f0.manager, recorder(b, w.root, { input: scripted("approve\nfine\n"), output: sink() }).natives),
      args: { doc },
      runId: "g2",
    });
    expect(o0.exitCode).toBe(75);
    const gateEntry = checkJournal(readJournalText(w.root, "g2"))[3];
    expect(gateEntry).toMatchObject({ kind: "native", key: "HumanGate.approve" });
    expect(typeof gateEntry?.question).toBe("string");
    const decisions = () =>
      readdirSync(join(w.root, ".agents", "HumanGate", "owner"), { recursive: true }).filter((n) =>
        String(n).endsWith(".md"),
      ).length;
    const before = decisions();

    const out2 = sink();
    const f = fake(w, b, { "Maker.work": [[{ structured: OK }]] });
    const out = await api.resumeRun({
      ...base(w, b, f.manager, recorder(b, w.root, { input: scripted(""), output: out2 }).natives),
      runId: "g2",
    });
    expect(out2.text()).not.toContain("Ship it?");
    expect(f.driver.requests[0]?.prompt).toContain("Make 2: fine");
    expect(out).toMatchObject({ status: "finished", exitCode: 0, value: { gate: "approve", b: "approve" } });
    expect(decisions(), "no second Decision doc").toBe(before);
  });
});

describe("T12 run dir", () => {
  it("a stray file in the run dir does not stop a resume", async () => {
    const { api, b, w, out: o0 } = await pausedRun("jp");
    expect(join(o0.runDir, "journal.jsonl")).toBe(journalPath(w.root, "jp"));
    writeFileSync(join(o0.runDir, "note.txt"), "x", "utf8");
    const { out } = await resumePause(api, w, b, "jp");
    expect(out.status).toBe("finished");
  });
});
