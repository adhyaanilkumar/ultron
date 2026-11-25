// T27 round 1 verification (tester): probes of the developer's stated risks (plan.md) beyond the round-0 suite.
// 1. An unattended wave gate that always answers `changes` (AutoGate verdict: changes) must still end. Round 1
//    found only the step limit stopped it; decision 52 (round 2) supersedes that: the 4th `changes` of a wave
//    raises Rejected (exit 1) naming the wave and the limit of 3, with no --max-steps needed.
// 2. `JiraEscalator.resolve` exists and never reaches the network (fetch is trapped).
// 3. Every wave gate shares the id `<gate>@[]`: a 2-wave run paused at wave 2's gate resumes at wave 2's gate
//    (not wave 1's), and one paused at a re-ask (after `changes`) resumes at that re-ask.
// 4. A resolved escalation doc is kept on disk, marked `resolved`, still valid, and listed as `(resolved)`.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { loadProject } from "../../../src/cli/project.js";
import { wire } from "../../../src/cli/run.js";
import { writeEscalationDoc } from "../../../src/escalation/doc.js";
import { hasResultLine, type Project, runCli, runIdOf } from "../T16/helpers.js";
import {
  coreDocSchemas,
  dispose,
  escalationLines,
  frontmatter,
  IDEA,
  SDLC_VIS,
  sdlcFixtures,
  TOY_REPO,
  validates,
} from "../T17/helpers.js";
import {
  APPROVE,
  CHANGES,
  drive,
  escalationDocs,
  escalationIdsShown,
  humanResumeArgs,
  humanRunArgs,
  isWaveGate,
  makeSdlcProject,
  objectsForTask,
  owner,
  QUIT,
  showDrive,
  showsEscalation,
  T,
  T27_FIXTURES,
  useFixtures,
  withTaskBuildFrom,
} from "./helpers.js";

const projects: Project[] = [];
afterAll(() => {
  for (const p of projects) dispose(p);
});
function project(): Project {
  const p = makeSdlcProject();
  projects.push(p);
  return p;
}

// ------------------------------------------------------------------ 1. AutoGate `changes` forever

describe("T27 r1 (updated for decision 52): a wave gate that always answers `changes` stops at the re-run limit", () => {
  it(
    "AutoGate(verdict: changes) at the wave gate, default limits: exit 1, Rejected naming wave 1 and the limit of 3",
    async () => {
      const p = project();
      const vis = join(p.root, ...SDLC_VIS.split("/"));
      const src = readFileSync(vis, "utf8");
      const ask = "await approval(log.report(), by: owner,";
      expect(src, "the wave gate line this probe rewrites").toContain(ask);
      const patched = src
        .replace(
          'let owner = new Gate(name: "owner")',
          'let owner = new Gate(name: "owner")\n  let bot = new AutoGate(name: "bot", verdict: changes)',
        )
        .replace(ask, "await approval(log.report(), by: bot,");
      writeFileSync(vis, patched, "utf8");
      const r = await runCli(
        [
          "run",
          SDLC_VIS,
          "--arg",
          `idea=${IDEA}`,
          "--arg",
          `repo=${TOY_REPO}`,
          "--driver",
          "fake",
          "--fixtures",
          T27_FIXTURES.pass,
          "--bind",
          "Gate=AutoGate",
          "--bind",
          "Escalator=FileEscalator",
        ],
        { cwd: p.root, env: p.env(), timeoutMs: 120_000 },
      );
      expect(r.timedOut, `${r.stdout}\n${r.stderr}`).toBe(false);
      expect(r.code, `${r.stdout}\n${r.stderr}`).toBe(1);
      expect(r.stderr).toMatch(/\bRejected\b/);
      expect(r.stderr).not.toMatch(/LimitExceeded/);
      expect(r.stderr).toMatch(/Wave 1\b/);
      expect(r.stderr).toMatch(/re-run limit of 3/);
      expect(hasResultLine(r.stdout)).toBe(false);
      // Nothing was re-run: both tasks passed, so every extra loop only asked again.
      expect(objectsForTask(p.root, "Developer", "T1")).toBe(1);
      expect(objectsForTask(p.root, "Developer", "T2")).toBe(1);
    },
    T,
  );
});

// ------------------------------------------------------------------ 2. JiraEscalator.resolve stays offline

describe("T27 r1: JiraEscalator.resolve is a local native that never calls the network", () => {
  it("resolve marks the doc and makes no fetch call", async () => {
    const p = project();
    const loaded = await loadProject(p.root, join(p.root, ...SDLC_VIS.split("/")));
    expect(loaded.built, loaded.errors.join("\n")).toBeDefined();
    const runDir = join(p.root, ".ultron", "runs", "r1-jira");
    mkdirSync(runDir, { recursive: true });
    const w = wire({
      root: p.root,
      runDir,
      built: loaded.built as NonNullable<typeof loaded.built>,
      flags: { args: {}, binds: {}, driver: "fake", allowApiKey: false },
      fixtures: {},
      stdin: new PassThrough(),
      stdout: { write: () => true },
      env: { JIRA_EMAIL: "x@example.invalid", JIRA_API_TOKEN: "t" },
    });
    const doc = await writeEscalationDoc({
      runDir,
      className: "Developer",
      method: "build",
      kind: "CommandFailed",
      rounds: [{ round: 1, did: "build", error: "CommandFailed: x" }],
      lastErrors: ["x"],
    });
    const impl = w.natives.get("JiraEscalator", "resolve");
    expect(impl, "JiraEscalator.resolve is registered").toBeDefined();
    const calls: unknown[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((...a: unknown[]) => {
      calls.push(a);
      return Promise.reject(new Error("network trapped by the T27 probe"));
    }) as typeof fetch;
    try {
      const out = await (impl as NonNullable<typeof impl>)(
        { class: "JiraEscalator", id: "o-1", dir: join(p.root, ".agents", "JiraEscalator", "o-1") } as never,
        { ids: [doc.id], note: "a later try passed" },
        {} as never,
      );
      expect(out).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(calls).toEqual([]);
    expect(frontmatter(doc.path).resolved).toBe("a later try passed");
  });
});

// ------------------------------------------------------------------ 3. shared wave gate ids and resume

describe("T27 r1: wave gates share `<gate>@[]`, yet resume re-asks the right one", () => {
  it(
    "two waves (T2 broken): quit at wave 2's gate, resume asks wave 2's gate (T3's escalation only), exit 3",
    async () => {
      const p = project();
      const { fx } = withTaskBuildFrom(sdlcFixtures("twoWaves"), sdlcFixtures("fail"), "T2");
      const rel = useFixtures(p, "two-waves-broken", fx);
      const first = await drive(p, humanRunArgs(rel), owner([APPROVE, QUIT]));
      expect(first.code, showDrive(first)).toBe(75);
      const ws1 = first.asked.filter(isWaveGate);
      expect(ws1).toHaveLength(2);
      expect(ws1[0]?.id).toBe(ws1[1]?.id);
      const runId = runIdOf(first.stdout) as string;
      const docs = escalationDocs(p.root, runId);
      expect(docs.map((d) => d.task)).toEqual(["T2", "T3"]);
      const t3 = docs[1]?.id as string;

      const second = await drive(p, humanResumeArgs(runId, rel), owner([APPROVE]));
      expect(second.code, showDrive(second)).toBe(3);
      const ws2 = second.asked.filter(isWaveGate);
      expect(ws2, showDrive(second)).toHaveLength(1);
      expect(showsEscalation(ws2[0] as never, t3, "T3"), ws2[0]?.lines.join("\n")).toBe(true);
      expect(escalationIdsShown(ws2[0] as never)).toEqual([t3]);
      expect(objectsForTask(p.root, "Developer", "T3")).toBe(3);
      expect(objectsForTask(p.root, "Developer", "T2")).toBe(3);
    },
    2 * T,
  );

  it(
    "fail-then-fix: `changes`, then quit at the re-ask; resume asks once more and `approve` exits 0, no extra re-run",
    async () => {
      const p = project();
      const first = await drive(p, humanRunArgs(T27_FIXTURES.failThenFix), owner([CHANGES, QUIT]));
      expect(first.code, showDrive(first)).toBe(75);
      expect(objectsForTask(p.root, "Developer", "T2")).toBe(4);
      const runId = runIdOf(first.stdout) as string;
      const second = await drive(p, humanResumeArgs(runId, T27_FIXTURES.pass), owner([APPROVE]));
      expect(second.code, showDrive(second)).toBe(0);
      expect(second.asked.filter(isWaveGate)).toHaveLength(1);
      expect(objectsForTask(p.root, "Developer", "T2"), "the re-run is replayed, not run again").toBe(4);
    },
    2 * T,
  );
});

// ------------------------------------------------------------------ 4. resolved escalations are kept

describe("T27 r1: a resolved escalation stays on disk", () => {
  it(
    "fail-then-fix, changes + approve: E1.md still exists, says resolved, validates, and is listed `(resolved)`",
    async () => {
      const p = project();
      const r = await drive(p, humanRunArgs(T27_FIXTURES.failThenFix), owner([CHANGES, APPROVE]));
      expect(r.code, showDrive(r)).toBe(0);
      const runId = runIdOf(r.stdout) as string;
      const docs = escalationDocs(p.root, runId);
      expect(docs.map((d) => d.id)).toEqual(["E1"]);
      const fm = frontmatter(docs[0]?.file as string);
      expect(typeof fm.resolved).toBe("string");
      expect(fm.kind).toBe("CommandFailed");
      expect(validates(coreDocSchemas().Escalation, fm)).toBe(true);
      const lines = escalationLines(r.stdout);
      expect(lines.map((l) => l.id)).toEqual(["E1"]);
      expect(r.stdout).toMatch(/^escalation: E1 .*\(resolved\)\r?$/m);
    },
    T,
  );
});
