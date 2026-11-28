// T27 acceptance tests (spec decision 51): the end-of-wave gate shows the wave's escalations, `changes` re-runs
// the escalated tasks, `approve` continues, `reject` raises Rejected; pass runs and pause/resume still work.
// Tester-written (round 0), red first. Contract: README.md. Every run uses the fake driver and the program's own
// HumanGate, answered by a scripted owner on piped stdin (helpers.ts `drive`). The SDK and Jira are never called.
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasResultLine, type Project, runIdOf } from "../T16/helpers.js";
import { dispose, escalationLines, nodeTest, sdlcFixtures, toyRepo } from "../T17/helpers.js";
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
  QUIT,
  questions,
  REJECT,
  showDrive,
  showsEscalation,
  stringsIn,
  subjectFrontmatter,
  T,
  T27_FIXTURES,
  t27Fixtures,
  waveGates,
  whenTask,
} from "./helpers.js";

function wordIn(strings: string[], w: string): boolean {
  const re = new RegExp(`(^|[^A-Za-z0-9_])${w}($|[^A-Za-z0-9_])`);
  return strings.some((s) => re.test(s));
}

// ------------------------------------------------------------------ fail set, approve at the wave gate

describe("T27 fail set: the wave gate shows the wave's one escalation (decision 51)", () => {
  let p: Project;
  let r: DriveResult;
  let docs: EscDoc[];
  beforeAll(async () => {
    p = makeSdlcProject();
    r = await drive(p, humanRunArgs(T27_FIXTURES.fail), owner([APPROVE]));
    docs = escalationDocs(p.root, runIdOf(r.stdout) ?? "none");
  }, T);
  afterAll(() => dispose(p));

  it("approve at the wave gate finishes with exit 3 and exactly one escalation, task T2's (T17 contract kept)", () => {
    expect(r.code, showDrive(r)).toBe(3);
    expect(docs.map((d) => [d.id, d.task])).toEqual([["E1", "T2"]]);
    expect(waveGates(r.stdout), "exactly one wave gate question").toHaveLength(1);
  });

  it("the wave gate's question names the escalation id and the escalated task on one line", () => {
    const [w] = waveGates(r.stdout);
    expect(w, showDrive(r)).toBeDefined();
    expect(showsEscalation(w as never, "E1", "T2"), `wave gate block:\n${w?.lines.join("\n")}`).toBe(true);
    expect(escalationIdsShown(w as never)).toEqual(["E1"]);
  });

  it("no question before the wave gate names an escalation", () => {
    const qs = questions(r.stdout);
    const wi = qs.findIndex(isWaveGate);
    expect(wi).toBeGreaterThan(0);
    for (const q of qs.slice(0, wi)) expect(escalationIdsShown(q), q.lines.join("\n")).toEqual([]);
  });

  it("the wave gate's subject is a doc that carries the TaskList and the escalation (id and task)", () => {
    const [w] = waveGates(r.stdout);
    const tasksGate = questions(r.stdout).find((q) => q.subject?.startsWith("ult://Decomposer/") && !isWaveGate(q));
    expect(tasksGate?.subject, "the tasks gate asked about the TaskList").toBeDefined();
    expect(w?.subject, "the wave gate's Subject line").toMatch(/^ult:\/\//);
    const fm = subjectFrontmatter(p.root, w as never);
    const strs = stringsIn(fm);
    const carriesTasks = Array.isArray(fm.waves) || strs.includes(tasksGate?.subject as string);
    expect(carriesTasks, `subject frontmatter: ${JSON.stringify(fm)}`).toBe(true);
    expect(wordIn(strs, "E1"), `E1 in the subject frontmatter: ${JSON.stringify(fm)}`).toBe(true);
    expect(wordIn(strs, "T2"), `T2 in the subject frontmatter: ${JSON.stringify(fm)}`).toBe(true);
  });
});

// ------------------------------------------------------------------ changes re-runs the escalated task

describe("T27 fail-then-fix set: `changes` re-runs only the escalated task once, then `approve` finishes", () => {
  let p: Project;
  let r: DriveResult;
  beforeAll(async () => {
    p = makeSdlcProject();
    r = await drive(p, humanRunArgs(T27_FIXTURES.failThenFix), owner([CHANGES, APPROVE]));
  }, T);
  afterAll(() => dispose(p));

  it("the fail-then-fix set exists: T2's first 4 Developer.build calls are the fail set's, later ones the pass set's", () => {
    const fx = t27Fixtures("failThenFix");
    const fail = sdlcFixtures("fail");
    const pass = sdlcFixtures("pass");
    const t2 = (c: unknown[] | undefined) => (c ?? []).filter((s) => (s as { when?: unknown }).when === whenTask("T2"));
    const builds = fx["Developer.build"] ?? [];
    expect(builds.length).toBeGreaterThanOrEqual(5);
    for (let i = 0; i < 4; i++) expect(t2(builds[i]), `call ${i + 1}`).toEqual(t2(fail["Developer.build"]?.[0]));
    for (let i = 4; i < builds.length; i++)
      expect(t2(builds[i]), `call ${i + 1}`).toEqual(t2(pass["Developer.build"]?.[0]));
  });

  it("exits 0 with a result line after `changes` then `approve`", () => {
    expect(r.code, showDrive(r)).toBe(0);
    expect(hasResultLine(r.stdout)).toBe(true);
  });

  it("the wave gate was asked twice; the first time it named E1 and T2", () => {
    const ws = r.asked.filter(isWaveGate);
    expect(ws, showDrive(r)).toHaveLength(2);
    expect(showsEscalation(ws[0] as never, "E1", "T2"), ws[0]?.lines.join("\n")).toBe(true);
  });

  it("only T2 was re-run, once: T2 has 4 Testers and 4 Developers, T1 still 1 of each; one escalation in all", () => {
    expect(objectsForTask(p.root, "Developer", "T2")).toBe(4);
    expect(objectsForTask(p.root, "Tester", "T2")).toBe(4);
    expect(objectsForTask(p.root, "Developer", "T1")).toBe(1);
    expect(objectsForTask(p.root, "Tester", "T1")).toBe(1);
    expect(escalationDocs(p.root, runIdOf(r.stdout) as string).map((d) => d.id)).toEqual(["E1"]);
  });

  it(
    "the re-run's code passes: `node --test` in the copied toy repo exits 0, T2's test included",
    async () => {
      expect(r.code, showDrive(r)).toBe(0);
      const t = await nodeTest(toyRepo(p.root));
      expect(t.stdout).toMatch(/unslugify/);
      expect(t.code, t.stdout).toBe(0);
      expect(t.pass).toBeGreaterThan(0);
    },
    T,
  );
});

// ------------------------------------------------------------------ reject

describe("T27 fail set: `reject` at the wave gate raises Rejected (exit 1, spec 5.5)", () => {
  let p: Project;
  let r: DriveResult;
  beforeAll(async () => {
    p = makeSdlcProject();
    r = await drive(p, humanRunArgs(T27_FIXTURES.fail), owner([REJECT]));
  }, T);
  afterAll(() => dispose(p));

  it("exits 1, names Rejected on stderr, prints no result line and re-runs nothing", () => {
    expect(r.code, showDrive(r)).toBe(1);
    expect(r.stderr).toMatch(/\bRejected\b/);
    expect(hasResultLine(r.stdout)).toBe(false);
    expect(r.asked.filter(isWaveGate)).toHaveLength(1);
    expect(objectsForTask(p.root, "Developer", "T2")).toBe(3);
  });
});

// ------------------------------------------------------------------ pass set unchanged

describe("T27 pass set unchanged: exit 0 and a wave gate with no escalation", () => {
  let p: Project;
  let r: DriveResult;
  beforeAll(async () => {
    p = makeSdlcProject();
    r = await drive(p, humanRunArgs(T27_FIXTURES.pass), owner([APPROVE]));
  }, T);
  afterAll(() => dispose(p));

  it("exits 0 with a result line, no `escalation:` line and no escalation doc", () => {
    expect(r.code, showDrive(r)).toBe(0);
    expect(hasResultLine(r.stdout)).toBe(true);
    expect(escalationLines(r.stdout)).toEqual([]);
    expect(escalationDocs(p.root, runIdOf(r.stdout) as string)).toEqual([]);
  });

  it("the wave gate was asked once and names no escalation", () => {
    const ws = r.asked.filter(isWaveGate);
    expect(ws).toHaveLength(1);
    expect(escalationIdsShown(ws[0] as never)).toEqual([]);
  });
});

// ------------------------------------------------------------------ pause at the wave gate, resume

describe("T27 pause at the wave gate (`quit`, exit 75); `ultron resume` shows the same escalation", () => {
  let p: Project;
  let first: DriveResult;
  let second: DriveResult;
  let runId: string;
  beforeAll(async () => {
    p = makeSdlcProject();
    first = await drive(p, humanRunArgs(T27_FIXTURES.fail), owner([QUIT]));
    runId = runIdOf(first.stdout) ?? "none";
    second = await drive(p, humanResumeArgs(runId, T27_FIXTURES.fail), owner([APPROVE]));
  }, 2 * T);
  afterAll(() => dispose(p));

  it("`quit` at the wave gate exits 75 with the resume hint, after the gate named E1 and T2", () => {
    expect(first.code, showDrive(first)).toBe(75);
    expect(first.stdout).toContain(`ultron resume ${runId}`);
    const ws = first.asked.filter(isWaveGate);
    expect(ws).toHaveLength(1);
    expect(showsEscalation(ws[0] as never, "E1", "T2"), ws[0]?.lines.join("\n")).toBe(true);
  });

  it("resume re-asks the same wave gate (same question id), again naming E1 and T2", () => {
    const before = first.asked.filter(isWaveGate)[0];
    const ws = second.asked.filter(isWaveGate);
    expect(ws, showDrive(second)).toHaveLength(1);
    expect(ws[0]?.id).toBe(before?.id);
    expect(showsEscalation(ws[0] as never, "E1", "T2"), ws[0]?.lines.join("\n")).toBe(true);
  });

  it("resume with `approve` finishes the same run with exit 3; nothing was re-run and no new escalation", () => {
    expect(second.code, showDrive(second)).toBe(3);
    expect(runIdOf(second.stdout)).toBe(runId);
    expect(hasResultLine(second.stdout)).toBe(true);
    expect(objectsForTask(p.root, "Developer", "T2")).toBe(3);
    expect(escalationDocs(p.root, runId).map((d) => [d.id, d.task])).toEqual([["E1", "T2"]]);
  });
});

describe("T27 pause at the wave gate, then `changes` after resume re-runs T2 and `approve` finishes", () => {
  let p: Project;
  let first: DriveResult;
  let second: DriveResult;
  beforeAll(async () => {
    p = makeSdlcProject();
    first = await drive(p, humanRunArgs(T27_FIXTURES.fail), owner([QUIT]));
    // The resumed run's live calls use the pass set, so the re-run of T2 passes whichever call index it gets.
    second = await drive(
      p,
      humanResumeArgs(runIdOf(first.stdout) ?? "none", T27_FIXTURES.pass),
      owner([CHANGES, APPROVE]),
    );
  }, 2 * T);
  afterAll(() => dispose(p));

  it(
    "exits 0 after resume; T2 got exactly one more Developer; the toy repo's tests pass",
    async () => {
      expect(first.code, showDrive(first)).toBe(75);
      expect(second.code, showDrive(second)).toBe(0);
      expect(second.asked.filter(isWaveGate)).toHaveLength(2);
      expect(objectsForTask(p.root, "Developer", "T2")).toBe(4);
      expect(objectsForTask(p.root, "Developer", "T1")).toBe(1);
      const t = await nodeTest(toyRepo(p.root));
      expect(t.code, t.stdout).toBe(0);
      expect(existsSync(toyRepo(p.root))).toBe(true);
    },
    T,
  );
});
