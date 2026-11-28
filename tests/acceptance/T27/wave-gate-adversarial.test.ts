// T27 adversarial cases (decision 51): two waves each show only their own escalations; a re-run that fails 3
// rounds again gives a new escalation and asks again; repeated `changes` stays bounded (the rule pinned in
// README.md); `changes` with nothing left to re-run re-runs nothing; an escalation doc deleted before resume.
// Tester-written (round 0), red first. Fixtures are derived from the T17 sets by helpers proven in
// helpers-proof.test.ts.
import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasResultLine, type Project, runIdOf } from "../T16/helpers.js";
import { dispose, sdlcFixtures } from "../T17/helpers.js";
import {
  APPROVE,
  CHANGES,
  type DriveResult,
  drive,
  type EscDoc,
  escalationDocs,
  escalationIdsShown,
  humanResumeArgs,
  humanRunArgs,
  isWaveGate,
  makeSdlcProject,
  objectsForTask,
  owner,
  padCalls,
  QUIT,
  showDrive,
  showsEscalation,
  T,
  T27_FIXTURES,
  useFixtures,
  withTaskBuildFrom,
} from "./helpers.js";

// ------------------------------------------------------------------ two waves

describe("T27 two waves, T2 broken: each wave gate shows only its own wave's escalations", () => {
  let p: Project;
  let r: DriveResult;
  let docs: EscDoc[];
  beforeAll(async () => {
    p = makeSdlcProject();
    // two-waves with T2's code broken: wave 1 escalates T2, and wave 2's T3 (whose test needs unslugify) too.
    const { fx } = withTaskBuildFrom(sdlcFixtures("twoWaves"), sdlcFixtures("fail"), "T2");
    const rel = useFixtures(p, "two-waves-broken", fx);
    r = await drive(p, humanRunArgs(rel), owner([APPROVE, APPROVE]));
    docs = escalationDocs(p.root, runIdOf(r.stdout) ?? "none");
  }, T);
  afterAll(() => dispose(p));

  it("finishes with exit 3 and two escalations: one for T2, then one for T3", () => {
    expect(r.code, showDrive(r)).toBe(3);
    expect(docs.map((d) => d.task)).toEqual(["T2", "T3"]);
  });

  it("wave 1's gate names only T2's escalation; wave 2's gate names only T3's", () => {
    const ws = r.asked.filter(isWaveGate);
    expect(ws, showDrive(r)).toHaveLength(2);
    const [e2, e3] = docs as [EscDoc, EscDoc];
    expect(showsEscalation(ws[0] as never, e2.id, "T2"), ws[0]?.lines.join("\n")).toBe(true);
    expect(escalationIdsShown(ws[0] as never)).toEqual([e2.id]);
    expect(showsEscalation(ws[1] as never, e3.id, "T3"), ws[1]?.lines.join("\n")).toBe(true);
    expect(escalationIdsShown(ws[1] as never)).toEqual([e3.id]);
  });
});

// ------------------------------------------------------------------ a re-run that fails again

describe("T27 fail set, `changes`, and the re-run fails 3 rounds again: a new escalation, and the gate asks again", () => {
  let p: Project;
  let r: DriveResult;
  let docs: EscDoc[];
  beforeAll(async () => {
    p = makeSdlcProject();
    const rel = useFixtures(p, "fail-padded", padCalls(sdlcFixtures("fail"), 12));
    r = await drive(p, humanRunArgs(rel), owner([CHANGES, APPROVE]));
    docs = escalationDocs(p.root, runIdOf(r.stdout) ?? "none");
  }, T);
  afterAll(() => dispose(p));

  it("finishes with exit 3 and two escalations, both for T2 (E1, then E2)", () => {
    expect(r.code, showDrive(r)).toBe(3);
    expect(hasResultLine(r.stdout)).toBe(true);
    expect(docs.map((d) => [d.id, d.task])).toEqual([
      ["E1", "T2"],
      ["E2", "T2"],
    ]);
  });

  it("the re-run was a fresh try (rounds: 3): T2 has 6 Developers, T1 still 1; E2 has rounds 1, 2, 3", () => {
    expect(objectsForTask(p.root, "Developer", "T2")).toBe(6);
    expect(objectsForTask(p.root, "Developer", "T1")).toBe(1);
    const rounds = (docs[1]?.fm.rounds as { round: number }[] | undefined)?.map((x) => x.round);
    expect(rounds).toEqual([1, 2, 3]);
  });

  it("the wave gate asked twice; the second time it names the new escalation E2 with T2", () => {
    const ws = r.asked.filter(isWaveGate);
    expect(ws, showDrive(r)).toHaveLength(2);
    expect(showsEscalation(ws[0] as never, "E1", "T2"), ws[0]?.lines.join("\n")).toBe(true);
    expect(showsEscalation(ws[1] as never, "E2", "T2"), ws[1]?.lines.join("\n")).toBe(true);
  });
});

// ------------------------------------------------------------------ repeated changes

describe("T27 repeated `changes` is bounded by the owner: one fresh try per answer, and EOF pauses (exit 75)", () => {
  let p: Project;
  let r: DriveResult;
  let docs: EscDoc[];
  beforeAll(async () => {
    p = makeSdlcProject();
    const rel = useFixtures(p, "fail-padded-more", padCalls(sdlcFixtures("fail"), 20));
    r = await drive(p, humanRunArgs(rel), owner([CHANGES, CHANGES, CHANGES, null]));
    docs = escalationDocs(p.root, runIdOf(r.stdout) ?? "none");
  }, T);
  afterAll(() => dispose(p));

  it("three `changes` answers, then stdin ends at the 4th wave gate: exit 75, no result line", () => {
    expect(r.code, showDrive(r)).toBe(75);
    expect(r.timedOut).toBe(false);
    expect(hasResultLine(r.stdout)).toBe(false);
    expect(r.asked.filter(isWaveGate)).toHaveLength(4);
  });

  it("each `changes` ran exactly one more try of T2: 12 Developers, 4 escalations E1..E4, all T2's", () => {
    expect(objectsForTask(p.root, "Developer", "T2")).toBe(12);
    expect(objectsForTask(p.root, "Developer", "T1")).toBe(1);
    expect(docs.map((d) => [d.id, d.task])).toEqual([
      ["E1", "T2"],
      ["E2", "T2"],
      ["E3", "T2"],
      ["E4", "T2"],
    ]);
  });

  it("the k-th wave gate names the k-th escalation", () => {
    const ws = r.asked.filter(isWaveGate);
    expect(ws, showDrive(r)).toHaveLength(4);
    ws.forEach((w, k) => {
      expect(showsEscalation(w, `E${k + 1}`, "T2"), w.lines.join("\n")).toBe(true);
    });
  });
});

describe("T27 `changes` when the re-run passed: nothing is left to re-run, the gate asks again", () => {
  let p: Project;
  let r: DriveResult;
  beforeAll(async () => {
    p = makeSdlcProject();
    r = await drive(p, humanRunArgs(T27_FIXTURES.failThenFix), owner([CHANGES, CHANGES, APPROVE]));
  }, T);
  afterAll(() => dispose(p));

  it("exit 0; three wave gate questions; T2 got only the one re-run (4 Developers) and no new escalation", () => {
    expect(r.code, showDrive(r)).toBe(0);
    expect(r.asked.filter(isWaveGate)).toHaveLength(3);
    expect(objectsForTask(p.root, "Developer", "T2")).toBe(4);
    expect(objectsForTask(p.root, "Developer", "T1")).toBe(1);
    expect(escalationDocs(p.root, runIdOf(r.stdout) as string).map((d) => d.id)).toEqual(["E1"]);
  });
});

// ------------------------------------------------------------------ escalation doc deleted before resume

describe("T27 an escalation doc hand-deleted while paused at the wave gate", () => {
  let p: Project;
  let first: DriveResult;
  let second: DriveResult;
  beforeAll(async () => {
    p = makeSdlcProject();
    first = await drive(p, humanRunArgs(T27_FIXTURES.fail), owner([QUIT]));
    const runId = runIdOf(first.stdout) ?? "none";
    for (const d of escalationDocs(p.root, runId)) rmSync(d.file);
    second = await drive(p, humanResumeArgs(runId, T27_FIXTURES.fail), owner([APPROVE]));
  }, 2 * T);
  afterAll(() => dispose(p));

  it("the paused gate had named E1 and T2 (precondition)", () => {
    expect(first.code, showDrive(first)).toBe(75);
    const ws = first.asked.filter(isWaveGate);
    expect(showsEscalation(ws[0] as never, "E1", "T2"), ws[0]?.lines.join("\n")).toBe(true);
  });

  it("resume never silently drops it: either exit 1 naming E1, or the gate still names E1 and T2 and exit 3", () => {
    expect(second.timedOut, showDrive(second)).toBe(false);
    const ws = second.asked.filter(isWaveGate);
    if (second.code === 1) {
      // (a) refuse: the journal names an escalation whose doc is gone.
      expect(`${second.stderr}\n${second.stdout}`).toMatch(/\bE1\b/);
      expect(hasResultLine(second.stdout)).toBe(false);
    } else {
      // (b) the journal is the record: the gate still shows the escalation, and the run ends as a failed one.
      expect(second.code, showDrive(second)).toBe(3);
      expect(ws).toHaveLength(1);
      expect(showsEscalation(ws[0] as never, "E1", "T2"), ws[0]?.lines.join("\n")).toBe(true);
    }
  });
});
