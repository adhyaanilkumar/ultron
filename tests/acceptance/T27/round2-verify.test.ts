// T27 round 2 verification (tester): decision 52, at most 3 `changes` re-runs per wave; a 4th `changes` stops the
// run as Rejected (exit 1), naming the wave and the limit. Probes: the count is per wave; approve after 2 or 3
// `changes` continues; reject still raises Rejected; a pause in the middle of the count resumes with the count
// kept; and what `ultron resume` does after the cap stopped a run (reported, see the last describe).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { hasResultLine, type Project, runIdOf } from "../T16/helpers.js";
import { dispose, SDLC_VIS, sdlcFixtures } from "../T17/helpers.js";
import {
  APPROVE,
  CHANGES,
  drive,
  escalationDocs,
  humanResumeArgs,
  humanRunArgs,
  isWaveGate,
  makeSdlcProject,
  objectsForTask,
  owner,
  padCalls,
  QUIT,
  REJECT,
  showDrive,
  T,
  useFixtures,
  withTaskBuildFrom,
} from "./helpers.js";

const LIMIT = /re-run limit of 3/;

const projects: Project[] = [];
afterAll(() => {
  for (const p of projects) dispose(p);
});
function project(): Project {
  const p = makeSdlcProject();
  projects.push(p);
  return p;
}

/** The fail set grown so every re-run keeps failing (never runs out of calls). */
function failPadded(p: Project, n = 20): string {
  return useFixtures(p, `fail-padded-${n}`, padCalls(sdlcFixtures("fail"), n));
}

describe("T27 r2: the 4th `changes` of a wave stops the run (decision 52)", () => {
  it(
    "changes x4: exit 1, Rejected naming wave 1 and the limit of 3; only 3 re-runs happened",
    async () => {
      const p = project();
      const r = await drive(p, humanRunArgs(failPadded(p)), owner([CHANGES, CHANGES, CHANGES, CHANGES]));
      expect(r.code, showDrive(r)).toBe(1);
      expect(r.stderr).toMatch(/\bRejected\b/);
      expect(r.stderr).toMatch(/Wave 1\b/);
      expect(r.stderr).toMatch(LIMIT);
      expect(hasResultLine(r.stdout)).toBe(false);
      expect(r.asked.filter(isWaveGate)).toHaveLength(4);
      expect(objectsForTask(p.root, "Developer", "T2")).toBe(12);
    },
    T,
  );
});

describe("T27 r2: approve after 2 or 3 `changes` still continues", () => {
  for (const n of [2, 3]) {
    it(
      `changes x${n}, then approve: exit 3 (T2 still escalated), ${3 + 3 * n} T2 Developers, ${n + 1} escalations`,
      async () => {
        const p = project();
        const answers = [...Array.from({ length: n }, () => CHANGES), APPROVE];
        const r = await drive(p, humanRunArgs(failPadded(p)), owner(answers));
        expect(r.code, showDrive(r)).toBe(3);
        expect(r.stderr).not.toMatch(LIMIT);
        expect(hasResultLine(r.stdout)).toBe(true);
        expect(objectsForTask(p.root, "Developer", "T2")).toBe(3 + 3 * n);
        expect(escalationDocs(p.root, runIdOf(r.stdout) as string)).toHaveLength(n + 1);
      },
      T,
    );
  }
});

describe("T27 r2: reject after `changes` still raises Rejected with its own comment, not the limit", () => {
  it(
    "changes x2, then reject: exit 1, Rejected with the owner's comment",
    async () => {
      const p = project();
      const r = await drive(p, humanRunArgs(failPadded(p)), owner([CHANGES, CHANGES, REJECT]));
      expect(r.code, showDrive(r)).toBe(1);
      expect(r.stderr).toMatch(/\bRejected\b/);
      expect(r.stderr).toMatch(/stop here/);
      expect(r.stderr).not.toMatch(LIMIT);
      expect(objectsForTask(p.root, "Developer", "T2")).toBe(9);
    },
    T,
  );
});

describe("T27 r2: the count is per wave", () => {
  it(
    "two waves (T2 broken): 3 changes in wave 1, then 3 in wave 2 are all allowed; approve exits 3",
    async () => {
      const p = project();
      const { fx } = withTaskBuildFrom(sdlcFixtures("twoWaves"), sdlcFixtures("fail"), "T2");
      const rel = useFixtures(p, "two-waves-broken-padded", padCalls(fx, 30));
      const r = await drive(
        p,
        humanRunArgs(rel),
        owner([CHANGES, CHANGES, CHANGES, APPROVE, CHANGES, CHANGES, CHANGES, APPROVE]),
      );
      expect(r.code, showDrive(r)).toBe(3);
      expect(r.stderr).not.toMatch(LIMIT);
      expect(r.asked.filter(isWaveGate)).toHaveLength(8);
      expect(objectsForTask(p.root, "Developer", "T2")).toBe(12);
      expect(objectsForTask(p.root, "Developer", "T3")).toBe(12);
    },
    2 * T,
  );

  it(
    "two waves: 3 changes in wave 1, approve, then a 4th changes in wave 2 stops naming wave 2",
    async () => {
      const p = project();
      const { fx } = withTaskBuildFrom(sdlcFixtures("twoWaves"), sdlcFixtures("fail"), "T2");
      const rel = useFixtures(p, "two-waves-broken-padded", padCalls(fx, 30));
      const r = await drive(
        p,
        humanRunArgs(rel),
        owner([CHANGES, CHANGES, CHANGES, APPROVE, CHANGES, CHANGES, CHANGES, CHANGES]),
      );
      expect(r.code, showDrive(r)).toBe(1);
      expect(r.stderr).toMatch(/Wave 2\b/);
      expect(r.stderr).toMatch(LIMIT);
    },
    2 * T,
  );
});

describe("T27 r2: a pause in the middle of the count keeps the count after resume", () => {
  it(
    "changes x2, quit (75); resume: changes is the 3rd (allowed), the next changes is the 4th and stops",
    async () => {
      const p = project();
      const rel = failPadded(p);
      const first = await drive(p, humanRunArgs(rel), owner([CHANGES, CHANGES, QUIT]));
      expect(first.code, showDrive(first)).toBe(75);
      expect(objectsForTask(p.root, "Developer", "T2")).toBe(9);
      const runId = runIdOf(first.stdout) as string;
      const second = await drive(p, humanResumeArgs(runId, rel), owner([CHANGES, CHANGES]));
      expect(second.code, showDrive(second)).toBe(1);
      expect(second.stderr).toMatch(LIMIT);
      expect(second.asked.filter(isWaveGate)).toHaveLength(2);
      expect(objectsForTask(p.root, "Developer", "T2")).toBe(12);
    },
    2 * T,
  );
});

// ------------------------------------------------------------------ resume after the cap stop (reported)

describe("T27 r2: `ultron resume` after the cap stopped the run (finding for the owner, decisions 42 and 52)", () => {
  let p: Project;
  let runId: string;
  let rel: string;
  it(
    "unchanged source: resume replays the recorded 4th `changes` and stops again (exit 1, the limit), asking nothing",
    async () => {
      p = project();
      rel = failPadded(p);
      const first = await drive(p, humanRunArgs(rel), owner([CHANGES, CHANGES, CHANGES, CHANGES]));
      expect(first.code, showDrive(first)).toBe(1);
      runId = runIdOf(first.stdout) as string;
      const second = await drive(p, humanResumeArgs(runId, rel), owner([APPROVE]));
      expect(second.timedOut).toBe(false);
      expect(second.code, showDrive(second)).toBe(1);
      expect(second.stderr).toMatch(LIMIT);
      expect(second.asked, "no question is asked again").toHaveLength(0);
      expect(objectsForTask(p.root, "Developer", "T2")).toBe(12);
    },
    2 * T,
  );

  it(
    "after a source fix (cap removed in sdlc.vis): no resume either; it is not refused up front (observed, see below)",
    async () => {
      const vis = join(p.root, ...SDLC_VIS.split("/"));
      const src = readFileSync(vis, "utf8");
      const cap = "if again and rerun3 { raise Rejected(log.limit(max: 3)) }";
      expect(src).toContain(cap);
      writeFileSync(vis, src.replace(cap, ""), "utf8");
      const third = await drive(p, humanResumeArgs(runId, rel), owner([APPROVE]));
      expect(third.timedOut).toBe(false);
      // Observed (round 2): the run cannot be resumed after a fix. Rejected is not a program bug, so decision 42
      // does not accept the changed source, yet resume does not refuse before going live: it replays to the
      // recorded 4th `changes`, then runs a live 4th re-run of T2 (3 new Developers, 3 HumanGate questions)
      // and only then fails on the journal mismatch (recorded WaveLog.limit, now WaveLog.fixed), exit 1.
      // A fresh `ultron run` is the only way forward. Gap for the owner: refuse before any live effect.
      expect(third.code, showDrive(third)).toBe(1);
      expect(third.stderr).toMatch(/no longer matches this run's history/);
      expect(hasResultLine(third.stdout)).toBe(false);
      expect(objectsForTask(p.root, "Developer", "T2"), "live work done before the refusal (the gap)").toBe(15);
    },
    2 * T,
  );
});
