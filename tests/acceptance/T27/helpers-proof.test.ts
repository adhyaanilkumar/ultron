// T27 helper proofs: every helper the T27 tests use, on hand-built text and on real runs of today's runtime
// (T17's program, fixtures and CLI). These pass before T27 exists; if one fails, the T27 tests cannot be trusted.
import { existsSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { hasResultLine, type Project, runIdOf } from "../T16/helpers.js";
import { dispose, sdlcFixtures, srcPath } from "../T17/helpers.js";
import {
  APPROVE,
  drive,
  escalationDocs,
  escalationIdsShown,
  humanRunArgs,
  isWaveGate,
  makeSdlcProject,
  objectsForTask,
  owner,
  padCalls,
  questions,
  showDrive,
  showsEscalation,
  stringsIn,
  subjectFrontmatter,
  T,
  T27_FIXTURES,
  waveGates,
  whenTask,
  withTaskBuildFrom,
} from "./helpers.js";

const BLOCK = (ask?: string, extra: string[] = []) =>
  [
    "",
    'Gate "owner" asks for a decision.',
    "  Question id: o-1@[]",
    "  Subject: vis://Decomposer/o-2/public/tasks.md",
    "  File:    C:\\x y\\tasks.md",
    ...(ask ? [`  Question: ${ask}`] : []),
    ...extra,
    "Verdict: approve | changes | reject | sendBack (or quit to pause the run)",
    "Comment (one line, may be empty):",
    "Recorded: approve.",
  ].join("\r\n");

describe("T27 helpers on hand-built text", () => {
  it("questions() splits stdout into complete question blocks and reads their fields", () => {
    const out = `run: r-1\n${BLOCK()}\n${BLOCK("Wave 1 done. Continue?", ["  Escalation E1 (T2): CommandFailed"])}\n`;
    const qs = questions(out);
    expect(qs).toHaveLength(2);
    expect(qs[0]?.id).toBe("o-1@[]");
    expect(qs[0]?.subject).toBe("vis://Decomposer/o-2/public/tasks.md");
    expect(qs[0]?.file).toBe("C:\\x y\\tasks.md");
    expect(qs[0]?.ask).toBeUndefined();
    expect(qs[1]?.ask).toBe("Wave 1 done. Continue?");
    // An unfinished block (no Verdict line yet) is not a question.
    expect(questions('Gate "owner" asks for a decision.\n  Question id: x@[]\n')).toHaveLength(0);
  });

  it("isWaveGate() needs `wave` as a word in the Question line", () => {
    const [plain, wave, waves] = questions(
      [BLOCK(), BLOCK("Wave done. Continue?"), BLOCK("Is the waveform ok?")].join("\n"),
    );
    expect(isWaveGate(plain as never)).toBe(false);
    expect(isWaveGate(wave as never)).toBe(true);
    expect(isWaveGate(waves as never)).toBe(false);
    expect(waveGates(BLOCK("End of wave 2"))).toHaveLength(1);
  });

  it("showsEscalation() needs the id and task as whole words on one line; escalationIdsShown() lists E<n> ids", () => {
    const [q] = questions(BLOCK("Wave done.", ["  Escalations:", "    E1 T2 CommandFailed", "    E12 T3"]));
    expect(showsEscalation(q as never, "E1", "T2")).toBe(true);
    expect(showsEscalation(q as never, "E12", "T3")).toBe(true);
    expect(showsEscalation(q as never, "E1", "T3"), "E1 is not part of E12").toBe(false);
    expect(showsEscalation(q as never, "E2", "T2")).toBe(false);
    expect(escalationIdsShown(q as never)).toEqual(["E1", "E12"]);
    const [none] = questions(BLOCK("Wave done. Continue?"));
    expect(escalationIdsShown(none as never)).toEqual([]);
    // A path that ends in E1.md counts as naming E1.
    const [path] = questions(BLOCK("Wave done.", ["  - .ultron/runs/r/escalations/E1.md task T2"]));
    expect(showsEscalation(path as never, "E1", "T2")).toBe(true);
  });

  it("stringsIn() collects every string, deep", () => {
    expect(stringsIn({ a: "x", b: [1, "y", { c: ["z"] }], d: null })).toEqual(["x", "y", "z"]);
  });
});

describe("T27 fixture helpers on the T17 fixture sets", () => {
  it("padCalls() grows every key to n calls by repeating its last call", () => {
    const fail = sdlcFixtures("fail");
    const padded = padCalls(fail, 12);
    expect(fail["Developer.build"]).toHaveLength(6);
    for (const [k, calls] of Object.entries(padded)) {
      expect(calls.length, k).toBeGreaterThanOrEqual(12);
      expect(calls[calls.length - 1], k).toEqual(fail[k]?.[fail[k].length - 1]);
    }
  });

  it("withTaskBuildFrom() swaps one task's Developer.build steps for another set's (two-waves with T2 broken)", () => {
    const two = sdlcFixtures("twoWaves");
    const fail = sdlcFixtures("fail");
    const pass = sdlcFixtures("pass");
    const { fx, replaced } = withTaskBuildFrom(two, fail, "T2");
    expect(replaced).toBe(two["Developer.build"]?.length);
    const t2 = (call: unknown[]) => call.filter((s) => (s as { when?: unknown }).when === whenTask("T2"));
    const brokenT2 = t2(fail["Developer.build"]?.[0] ?? []);
    const goodT2 = t2(pass["Developer.build"]?.[0] ?? []);
    expect(brokenT2).not.toEqual(goodT2);
    for (const call of fx["Developer.build"] ?? []) expect(t2(call)).toEqual(brokenT2);
    // Other tasks' steps are kept.
    const t3 = (call: unknown[]) => call.filter((s) => (s as { when?: unknown }).when === whenTask("T3"));
    expect(t3(fx["Developer.build"]?.[0] ?? [])).toEqual(t3(two["Developer.build"]?.[0] ?? []));
    expect(() => withTaskBuildFrom(two, fail, "T9")).toThrow(/no Developer.build step for T9/);
  });

  it("T27_FIXTURES names the T17 sets that exist today", () => {
    for (const k of ["pass", "fail", "twoWaves"] as const) expect(existsSync(srcPath(T27_FIXTURES[k])), k).toBe(true);
  });
});

describe("T27 drive(): a scripted owner on piped stdin, on today's runtime", () => {
  let p: Project | undefined;
  let q: Project | undefined;
  afterAll(() => {
    dispose(p);
    dispose(q);
  });

  it(
    "fail set, approve everything: 8 questions answered in order, one wave gate, E1 is task T2's escalation",
    async () => {
      p = makeSdlcProject();
      const r = await drive(p, humanRunArgs(T27_FIXTURES.fail), owner([APPROVE]));
      expect(r.code, showDrive(r)).toBe(3);
      expect(r.asked).toHaveLength(8);
      expect(r.asked.filter(isWaveGate)).toHaveLength(1);
      expect(waveGates(r.stdout)).toHaveLength(1);
      expect(hasResultLine(r.stdout)).toBe(true);
      const runId = runIdOf(r.stdout) as string;
      const docs = escalationDocs(p.root, runId);
      expect(docs.map((d) => [d.id, d.task])).toEqual([["E1", "T2"]]);
      expect(objectsForTask(p.root, "Developer", "T2")).toBe(3);
      expect(objectsForTask(p.root, "Developer", "T1")).toBe(1);
      expect(objectsForTask(p.root, "Tester", "T2")).toBe(3);
      // The wave gate's subject today is the TaskList itself, and subjectFrontmatter reads it.
      const fm = subjectFrontmatter(p.root, r.asked.filter(isWaveGate)[0] as never);
      expect(Array.isArray(fm.waves)).toBe(true);
    },
    T,
  );

  it(
    "ending stdin (null) at the first question pauses the run (exit 75) and later questions get no answer",
    async () => {
      q = makeSdlcProject();
      const r = await drive(q, humanRunArgs(T27_FIXTURES.pass), () => null);
      expect(r.code, showDrive(r)).toBe(75);
      expect(r.asked).toHaveLength(1);
      expect(r.stdout).toContain(`ultron resume ${runIdOf(r.stdout)}`);
    },
    T,
  );
});
