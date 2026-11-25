// T17 acceptance: the SDLC program runs end to end on the fake driver as a real `ultron` child process (spec 3.6,
// 4.1, 5.5, 6.2 SDLC e2e row; decisions 21, 34, 37, 43). Pass run (exit 0), 3-round failure run (exit 3, one
// escalation), a 2-wave TaskList, parallel waves seen in the journal, gate question ids, and HumanGate pause +
// resume. Tester-written (round 0), red first. The SDK and Jira are never called.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JournalEntry } from "../../../src/runtime/journal.js";
import { hasResultLine, objectDirs, type ProcResult, type Project, resultOf, runIdOf, show } from "../T16/helpers.js";
import {
  approvals,
  callsOf,
  coreDocSchemas,
  dispose,
  dropKey,
  escalationFiles,
  escalationLines,
  FIXTURES,
  filesUnder,
  frontmatter,
  journalOf,
  makeSdlcProject,
  newsOf,
  nodeTest,
  overlapped,
  parseQuestion,
  RUN_TIMEOUT,
  readFixtures,
  resumeArgs,
  sdlcRun,
  taskWaves,
  toyRepo,
  ultron,
  validates,
  type WaveTask,
  writeFixtures,
} from "./helpers.js";

const T = RUN_TIMEOUT + 30_000;

interface Ran {
  p: Project;
  r: ProcResult;
  runId: string;
}

async function runWith(fixtures: string, o: { autoGate?: boolean; input?: string } = {}): Promise<Ran> {
  const p = makeSdlcProject();
  const r = await sdlcRun(p, { fixtures, ...o });
  const runId = runIdOf(r.stdout);
  if (runId === undefined) throw new Error(`no run: line\n${show(r)}`);
  return { p, r, runId };
}

/** The journal entries (in order) that belong to the Tester/Developer objects of `wave`, plus its exec entries. */
function waveEntries(root: string, es: readonly JournalEntry[], wave: readonly WaveTask[]): JournalEntry[] {
  const ids = new Set(wave.map((t) => t.id));
  const objects = new Set<string>();
  for (const cls of ["Tester", "Developer"]) {
    for (const n of newsOf(root, es, cls)) if (n.task !== undefined && ids.has(n.task)) objects.add(n.id);
  }
  return es.filter(
    (e) =>
      (e.kind === "new" && objects.has(String((e.output as { id?: unknown } | undefined)?.id))) ||
      (e.object !== undefined && objects.has(e.object)),
  );
}

/** Task id -> the iteration paths journaled for its Tester/Developer objects. */
function taskPaths(root: string, es: readonly JournalEntry[]): Map<string, Set<string>> {
  const byObject = new Map<string, string>();
  for (const cls of ["Tester", "Developer"]) {
    for (const n of newsOf(root, es, cls)) if (n.task !== undefined) byObject.set(n.id, n.task);
  }
  const out = new Map<string, Set<string>>();
  for (const e of es) {
    const id = e.kind === "new" ? String((e.output as { id?: unknown } | undefined)?.id) : e.object;
    const task = id === undefined ? undefined : byObject.get(id);
    if (task === undefined) continue;
    const s = out.get(task) ?? new Set<string>();
    s.add(JSON.stringify(e.iteration));
    out.set(task, s);
  }
  return out;
}

// ------------------------------------------------------------------ the pass run

describe("T17 pass run: `ultron run examples/sdlc/sdlc.vis ... --fixtures examples/sdlc/fixtures/pass` (6.2 SDLC e2e)", () => {
  let run: Ran | undefined;
  beforeAll(async () => {
    run = await runWith(FIXTURES.pass);
  }, T);
  afterAll(() => dispose(run?.p));
  const got = (): Ran => {
    if (!run) throw new Error("the pass run did not start");
    return run;
  };

  it("exits 0 with one `run:` line, one `result:` line and no escalation", () => {
    const { r, p, runId } = got();
    expect(r.code, show(r)).toBe(0);
    expect(hasResultLine(r.stdout)).toBe(true);
    expect(() => resultOf(r.stdout)).not.toThrow();
    expect(escalationLines(r.stdout)).toEqual([]);
    expect(escalationFiles(p.root, runId)).toEqual([]);
  });

  it("ran every stage: one Planner, SpecWriter and Decomposer; a Tester and a Developer per task", () => {
    const { p } = got();
    for (const c of ["Planner", "SpecWriter", "Decomposer"]) expect(objectDirs(p.root, c), c).toHaveLength(1);
    const tasks = taskWaves(p.root).flat();
    expect(tasks.length).toBeGreaterThanOrEqual(2);
    const es = journalOf(p.root, got().runId);
    for (const cls of ["Tester", "Developer"]) {
      const done = new Set(newsOf(p.root, es, cls).map((n) => n.task));
      for (const t of tasks) expect(done.has(t.id), `${cls} for task ${t.id}`).toBe(true);
    }
  });

  it("the pass TaskList has a wave with at least 2 tasks (README contract)", () => {
    expect(Math.max(...taskWaves(got().p.root).map((w) => w.length))).toBeGreaterThanOrEqual(2);
  });

  it(
    "the program's exec really ran in the toy repo: node --test passes there now, and every journaled exec exited 0",
    async () => {
      const { p, runId } = got();
      const t = await nodeTest(toyRepo(p.root));
      expect(t.code, t.stdout).toBe(0);
      expect(t.pass).toBeGreaterThan(0);
      const es = journalOf(p.root, runId);
      const execs = es.filter((e) => e.kind === "exec");
      expect(execs.length).toBeGreaterThanOrEqual(taskWaves(p.root).flat().length);
      for (const e of execs) expect((e.output as { exitCode?: unknown }).exitCode, JSON.stringify(e)).toBe(0);
      expect(filesUnder(join(p.root, ".ultron", "runs", runId, "exec")).length).toBeGreaterThan(0);
    },
    T,
  );

  it("the journal is T12's journal.jsonl in .ultron/runs/<runId>/ and records news, calls, gates and execs", () => {
    const { p, runId } = got();
    const es = journalOf(p.root, runId);
    expect(new Set(es.map((e) => e.kind))).toEqual(new Set(["new", "call", "native", "exec"]));
    for (const k of ["Planner.plan", "SpecWriter.design", "Decomposer.split", "Tester.writeTests", "Developer.build"]) {
      expect(callsOf(es, k).length, k).toBeGreaterThan(0);
    }
  });

  it("gate questions in the journal are `<gate id>@[...]` ids (decision 37) naming a real gate object", () => {
    const { p, runId } = got();
    const es = journalOf(p.root, runId);
    const qs = es.flatMap((e) => (e.question ? [e.question] : []));
    expect(qs.length).toBeGreaterThanOrEqual(4);
    const gates = new Set(objectDirs(p.root, "AutoGate").map((d) => d.split(/[\\/]/).pop()));
    for (const q of qs) {
      const parsed = parseQuestion(q);
      expect(parsed, q).toBeDefined();
      expect(gates.has(parsed?.gate), `${q}: gate ${parsed?.gate} is an AutoGate object`).toBe(true);
    }
    // Intent, spec and tasks are gated outside any loop; each task's plan is gated inside the parallel for.
    expect(qs.filter((q) => parseQuestion(q)?.path.length === 0).length).toBeGreaterThanOrEqual(3);
    const widest = Math.max(...taskWaves(p.root).map((w) => w.length));
    for (let i = 0; i < widest; i++)
      expect(qs, `a gate question @[${i}]`).toContain(`${parseQuestion(qs[0] as string)?.gate}@[${i}]`);
  });

  it("each task's objects carry its index in its wave as the journal iteration path ([i], from the parallel for)", () => {
    const { p, runId } = got();
    const es = journalOf(p.root, runId);
    const paths = taskPaths(p.root, es);
    for (const wave of taskWaves(p.root)) {
      wave.forEach((t, i) => {
        expect([...(paths.get(t.id) ?? [])], `task ${t.id}`).toEqual([JSON.stringify([i])]);
      });
    }
  });

  it("a wave's tasks ran concurrently: in the journal, the iterations of a 2+ task wave overlap", () => {
    const { p, runId } = got();
    const es = journalOf(p.root, runId);
    const wave = taskWaves(p.root).find((w) => w.length >= 2) as WaveTask[];
    const sub = waveEntries(p.root, es, wave);
    expect(sub.length).toBeGreaterThan(4);
    expect(overlapped(sub, [0], [1]), sub.map((e) => `${e.seq} ${e.key} [${e.iteration}]`).join("\n")).toBe(true);
  });
});

// ------------------------------------------------------------------ the failure run

describe("T17 failure run: `--fixtures examples/sdlc/fixtures/fail` (a task fails 3 rounds)", () => {
  let run: Ran | undefined;
  beforeAll(async () => {
    run = await runWith(FIXTURES.fail);
  }, T);
  afterAll(() => dispose(run?.p));
  const got = (): Ran => {
    if (!run) throw new Error("the fail run did not start");
    return run;
  };

  it("exits 3 (finished with escalations) with a result line and exactly one `escalation:` line", () => {
    const { r } = got();
    expect(r.code, show(r)).toBe(3);
    expect(hasResultLine(r.stdout)).toBe(true);
    expect(escalationLines(r.stdout)).toHaveLength(1);
  });

  it("FileEscalator wrote exactly one Escalation doc, the one the line names, and its frontmatter validates", () => {
    const { p, r, runId } = got();
    const files = escalationFiles(p.root, runId);
    expect(files).toHaveLength(1);
    const line = escalationLines(r.stdout)[0];
    expect(line?.path.toLowerCase()).toBe((files[0] as string).toLowerCase());
    const fm = frontmatter(files[0] as string);
    expect(validates(coreDocSchemas().Escalation, fm), JSON.stringify(fm)).toBe(true);
    expect(fm.id).toBe(line?.id);
    expect(fm.issue, "a FileEscalator files no Jira issue").toBeUndefined();
  });

  it("the escalation records the failing test run: kind CommandFailed, three rounds", () => {
    const { p, runId } = got();
    const fm = frontmatter(escalationFiles(p.root, runId)[0] as string);
    expect(fm.kind).toBe("CommandFailed");
    expect((fm.rounds as unknown[]).length).toBe(3);
    expect((fm.rounds as { round: number }[]).map((x) => x.round)).toEqual([1, 2, 3]);
  });

  it("the journal shows three real failing `node --test` runs (exit code not 0)", () => {
    const { p, runId } = got();
    const failed = journalOf(p.root, runId).filter(
      (e) => e.kind === "exec" && (e.output as { exitCode?: unknown } | undefined)?.exitCode !== 0,
    );
    expect(failed.length).toBeGreaterThanOrEqual(3);
  });

  it("the Developer that failed was rebuilt each round (a new object per try round)", () => {
    const { p, runId } = got();
    const es = journalOf(p.root, runId);
    const byTask = new Map<string, number>();
    for (const n of newsOf(p.root, es, "Developer")) if (n.task) byTask.set(n.task, (byTask.get(n.task) ?? 0) + 1);
    expect(Math.max(...byTask.values())).toBe(3);
  });
});

// ------------------------------------------------------------------ two waves

describe("T17 a 2-wave TaskList: `--fixtures examples/sdlc/fixtures/two-waves`", () => {
  let run: Ran | undefined;
  beforeAll(async () => {
    run = await runWith(FIXTURES.twoWaves);
  }, T);
  afterAll(() => dispose(run?.p));
  const got = (): Ran => {
    if (!run) throw new Error("the two-waves run did not start");
    return run;
  };

  it("exits 0 with no escalation; the TaskList has exactly 2 waves, the first with at least 2 tasks", () => {
    const { r, p } = got();
    expect(r.code, show(r)).toBe(0);
    expect(escalationLines(r.stdout)).toEqual([]);
    const waves = taskWaves(p.root);
    expect(waves).toHaveLength(2);
    expect(waves[0]?.length).toBeGreaterThanOrEqual(2);
    expect(waves[1]?.length).toBeGreaterThanOrEqual(1);
  });

  it("waves run one after another: every wave-1 effect is journaled before any wave-2 effect", () => {
    const { p, runId } = got();
    const es = journalOf(p.root, runId);
    const [w1, w2] = taskWaves(p.root) as [WaveTask[], WaveTask[]];
    const a = waveEntries(p.root, es, w1).map((e) => e.seq);
    const b = waveEntries(p.root, es, w2).map((e) => e.seq);
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(0);
    expect(Math.max(...a)).toBeLessThan(Math.min(...b));
  });

  it("within wave 1 the tasks overlap, and every task of both waves got its own Developer", () => {
    const { p, runId } = got();
    const es = journalOf(p.root, runId);
    const waves = taskWaves(p.root);
    expect(overlapped(waveEntries(p.root, es, waves[0] as WaveTask[]), [0], [1])).toBe(true);
    const devs = new Set(newsOf(p.root, es, "Developer").map((n) => n.task));
    for (const t of waves.flat()) expect(devs.has(t.id), t.id).toBe(true);
  });
});

// ------------------------------------------------------------------ HumanGate pause and resume

describe("T17 resume: a HumanGate run paused by `quit` (exit 75) finishes after `ultron resume` (decisions 16, 34, 37)", () => {
  let p: Project | undefined;
  afterAll(() => dispose(p));

  it(
    "run without --bind Gate=AutoGate, stdin `quit`: exit 75 and the resume hint; resume with approvals: exit 0",
    async () => {
      p = makeSdlcProject();
      const first = await sdlcRun(p, { fixtures: FIXTURES.pass, autoGate: false, input: "quit\n" });
      expect(first.code, show(first)).toBe(75);
      const runId = runIdOf(first.stdout) as string;
      expect(first.stdout).toContain(`ultron resume ${runId}`);
      expect(hasResultLine(first.stdout)).toBe(false);
      expect(objectDirs(p.root, "HumanGate").length, "the program's own bind: HumanGate").toBeGreaterThan(0);

      // Effects recorded before the pause are replayed, never re-run: fixtures for the classes that already
      // exist are removed, so a re-run would fail on a missing fixture.
      const before = existsSync(join(p.root, ".agents")) ? readdirSync(join(p.root, ".agents")) : [];
      let fx = readFixtures(join(p.root, ...FIXTURES.pass.split("/")));
      const dropped: string[] = [];
      for (const key of Object.keys(fx)) {
        if (before.includes(key.slice(0, key.indexOf(".")))) {
          fx = dropKey(fx, key);
          dropped.push(key);
        }
      }
      expect(dropped.length, `classes made before the pause: ${before.join(", ")}`).toBeGreaterThan(0);
      const rel = writeFixtures(p.root, "t17-fixtures/resume", fx);

      const second = await ultron(p, resumeArgs(runId, rel), approvals(80));
      expect(second.code, show(second)).toBe(0);
      expect(runIdOf(second.stdout)).toBe(runId);
      expect(hasResultLine(second.stdout)).toBe(true);
      expect(escalationLines(second.stdout)).toEqual([]);
      for (const c of ["Planner", "SpecWriter", "Decomposer"]) expect(objectDirs(p.root, c), c).toHaveLength(1);
      const t = await nodeTest(toyRepo(p.root));
      expect(t.code, t.stdout).toBe(0);
      // Every HumanGate question was journaled with its id.
      const qs = journalOf(p.root, runId).flatMap((e) => (e.question ? [e.question] : []));
      expect(qs.length).toBeGreaterThanOrEqual(4);
      for (const q of qs) expect(parseQuestion(q), q).toBeDefined();
    },
    2 * T,
  );
});
