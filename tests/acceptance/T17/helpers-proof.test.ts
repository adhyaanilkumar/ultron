// T17 helper proofs: every helper the T17 acceptance tests use, run on hand-built data and on real runs of small
// programs through today's runtime (T12 startRun, T16 wiring, the real guard). These pass before T17 exists.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { loadProject } from "../../../src/cli/project.js";
import { wire } from "../../../src/cli/run.js";
import { writeEscalationDoc } from "../../../src/escalation/doc.js";
import { type JournalEntry, type RunOutcome, startRun } from "../../../src/runtime/journal.js";
import { makeProject, type Project } from "../T16/helpers.js";
import {
  acceptanceDir,
  bashSteps,
  CHEAT_FILE,
  CHEAT_TEST,
  callsOf,
  cheatingDeveloper,
  coreDocSchemas,
  createdId,
  dropKey,
  escalationFiles,
  escalationLines,
  type Fixtures,
  fromInstance,
  frontmatter,
  instanceDir,
  isInside,
  journalOf,
  makeSdlcProject,
  newsOf,
  nodeTest,
  overlapped,
  parseQuestion,
  prepend,
  QUESTION_ID,
  readFixtures,
  runArgs,
  stepTarget,
  taskOfObject,
  taskWaves,
  testerTestWrites,
  toyRepo,
  validates,
  withoutDeveloperCode,
  write,
  writeFixtures,
} from "./helpers.js";

const T = 60_000;

let p: Project | undefined;
afterEach(() => {
  p?.cleanup();
  p = undefined;
});
function project(): Project {
  p = makeProject();
  return p;
}

function entry(seq: number, iteration: number[], extra: Partial<JournalEntry> = {}): JournalEntry {
  return { v: 1, seq, iteration, kind: "call", key: "W.work", inputHash: "x", output: null, at: "t", ...extra };
}

/** Runs `source` through today's T12 startRun with T16's wiring and a FakeDriver on `fx`. */
async function runSmall(
  root: string,
  source: string,
  fx: Fixtures,
  args: Record<string, string> = {},
): Promise<RunOutcome> {
  const file = join(root, "small.vis");
  writeFileSync(file, source, "utf8");
  const loaded = await loadProject(root, file);
  if (!loaded.built?.program) throw new Error(`small.vis does not compile:\n${loaded.errors.join("\n")}`);
  const built = loaded.built;
  const runDir = join(root, ".ultron", "runs", "proof-wire");
  mkdirSync(runDir, { recursive: true });
  const out = new PassThrough();
  out.resume();
  const w = wire({
    root,
    runDir,
    built,
    flags: { args, binds: {}, driver: "fake", allowApiKey: false },
    fixtures: fx,
    stdin: new PassThrough(),
    stdout: { write: () => true },
    env: {},
  });
  return startRun({
    runId: "proof",
    program: built.program as NonNullable<typeof built.program>,
    classes: built.classes,
    enums: built.enums,
    args,
    root,
    workspaceRoot: root,
    runner: w.runner,
    natives: w.natives,
    escalators: w.escalators,
  });
}

const WORKER = `type Out {
  n: number
}
agent Worker {
  model: "haiku"
  tools: ["Read", "Write"]
  workspace: { write: ["**"], deny: ["examples/sdlc/toy-repo/tests/acceptance/**"] }
  prompt: """Work."""
  constructor(i: text) """Item {{i}}."""
  work() -> Out """Do the work."""
}
agent Loose {
  model: "haiku"
  tools: ["Read", "Write"]
  workspace: "write"
  prompt: """Work."""
  work() -> Out """Do the work."""
}
`;

/** A 3-item `parallel for` with cap `max`; each iteration runs a 300 ms command (as sdlc.vis runs node --test). */
function loopSource(max: number): string {
  return `${WORKER}
program Par() {
  let items = ["a", "b", "c"]
  let g = new AutoGate(verdict: approve) as "g1"
  parallel for x in items (max: ${max}) {
    let w = new Worker(i: x)
    let o = w.work()
    let r = exec(cmd: "node sleep.cjs", cwd: ".", timeout: "1m")
    let d = await approval("vis://Worker/none/public/a.md", by: g)
    let o2 = w.work()
  }
  let d2 = await approval("vis://Worker/none/public/a.md", by: g)
  return "done"
}
`;
}

const SLEEP = "setTimeout(() => {}, 300);\n";
const OUT = { structured: { n: 1 } };
const workerFx = (n: number, work: object[] = [OUT]): Fixtures => ({
  "Worker.init": Array.from({ length: n }, () => []),
  "Worker.work": Array.from({ length: 2 * n }, () => work as Fixtures[string][number]),
});

describe("T17 helper proofs: output lines and question ids", () => {
  it("escalationLines reads T16's `escalation: <id> <path>` lines, paths with spaces included", () => {
    const pr = project();
    const f = write(join(pr.root, "esc dir", "E1.md"), "x");
    expect(escalationLines(`run: r1\nescalation: E1 ${f}\r\nresult: null\n`)).toEqual([{ id: "E1", path: f }]);
    expect(escalationLines(`escalation: E1 ${f} ESC-9\n`)).toEqual([{ id: "E1", path: f }]);
    expect(escalationLines("run: r1\nresult: null\n")).toEqual([]);
  });

  it("QUESTION_ID / parseQuestion accept `<gate>@[i,j]` and refuse other shapes", () => {
    expect(parseQuestion("g1@[]")).toEqual({ gate: "g1", path: [] });
    expect(parseQuestion("o-0123abcd@[0,12]")).toEqual({ gate: "o-0123abcd", path: [0, 12] });
    for (const bad of ["g1", "g1@[a]", "@[0]", "g1@[0,]", "g1@[ 0]", "g1@(0)"])
      expect(QUESTION_ID.test(bad)).toBe(false);
  });
});

describe("T17 helper proofs: journal analysis on hand-built entries", () => {
  it("overlapped: true for interleaved iterations, false for sequential or missing ones", () => {
    const inter = [entry(1, [0]), entry(2, [1]), entry(3, [0]), entry(4, [1])];
    const seq = [entry(1, [0]), entry(2, [0]), entry(3, [1]), entry(4, [1])];
    expect(overlapped(inter, [0], [1])).toBe(true);
    expect(overlapped(seq, [0], [1])).toBe(false);
    expect(overlapped(seq, [0], [2])).toBe(false);
    // b strictly inside a's span still overlaps.
    expect(overlapped([entry(1, [0]), entry(2, [1]), entry(3, [0])], [0], [1])).toBe(true);
  });

  it("callsOf / createdId / newsOf / taskOfObject map journal entries to objects and task ids", () => {
    const pr = project();
    write(join(pr.root, ".agents", "Tester", "o-1", "object.json"), JSON.stringify({ args: { task: { id: "T1" } } }));
    write(join(pr.root, ".agents", "Tester", "o-2", "object.json"), JSON.stringify({ args: { repo: "x" } }));
    const es: JournalEntry[] = [
      entry(1, [0], { kind: "new", key: "Tester", output: { class: "Tester", id: "o-1" } }),
      entry(2, [1], { kind: "new", key: "Tester", output: { class: "Tester", id: "o-2" } }),
      entry(3, [0], { kind: "new", key: "Tester", error: { kind: "ApiError", message: "m", errors: [] } }),
      entry(4, [0], { key: "Tester.writeTests" }),
    ];
    delete (es[2] as Partial<JournalEntry>).output;
    expect(createdId(es[0] as JournalEntry)).toBe("o-1");
    expect(taskOfObject(pr.root, "Tester", "o-1")).toBe("T1");
    expect(taskOfObject(pr.root, "Tester", "o-2")).toBeUndefined();
    expect(newsOf(pr.root, es, "Tester")).toEqual([
      { index: 0, id: "o-1", task: "T1" },
      { index: 1, id: "o-2" },
    ]);
    expect(callsOf(es, "Tester.writeTests")).toEqual([3]);
  });
});

describe("T17 helper proofs: fixture paths and mutations", () => {
  it("stepTarget / fromInstance / isInside resolve a fixture path from a `.agents/<Class>/<id>` dir", () => {
    const pr = project();
    const abs = join(toyRepo(pr.root), "src", "slugify.js");
    const rel = fromInstance(pr.root, "Developer", abs);
    expect(rel).toBe("../../../examples/sdlc/toy-repo/src/slugify.js");
    expect(stepTarget(pr.root, "Developer", { tool: "Write", input: { file_path: rel, content: "" } })).toBe(abs);
    expect(stepTarget(pr.root, "Tester", { tool: "Write", input: { file_path: rel, content: "" } })).toBe(abs);
    expect(stepTarget(pr.root, "X", { structured: {} })).toBeUndefined();
    expect(isInside(abs, toyRepo(pr.root))).toBe(true);
    expect(isInside(join(instanceDir(pr.root, "Developer"), "public", "plan.md"), toyRepo(pr.root))).toBe(false);
    expect(isInside(`${toyRepo(pr.root)}-evil/x.js`, toyRepo(pr.root))).toBe(false);
  });

  const fxFor = (root: string): Fixtures => {
    const testRel = fromInstance(root, "Tester", join(acceptanceDir(root), "slugify.test.js"));
    const codeRel = fromInstance(root, "Developer", join(toyRepo(root), "src", "slugify.js"));
    return {
      "Tester.writeTests": [
        [
          { tool: "Write", input: { file_path: testRel, content: "test A" } },
          { tool: "Write", input: { file_path: "public/review.md", content: "own" } },
          { structured: { ok: true } },
        ],
        [{ tool: "Write", input: { file_path: testRel, content: "test B" } }, { structured: { ok: true } }],
      ],
      "Developer.build": [
        [
          { tool: "Write", input: { file_path: codeRel, content: "code" } },
          { tool: "Edit", input: { file_path: codeRel, old_string: "a", new_string: "b" } },
          { tool: "Write", input: { file_path: "public/review.md", content: "own" } },
          { structured: { ok: true } },
        ],
      ],
    };
  };

  it("testerTestWrites finds only the Tester's writes into toy-repo/tests/acceptance/", () => {
    const pr = project();
    const w = testerTestWrites(pr.root, fxFor(pr.root));
    expect(w).toHaveLength(1);
    expect(w[0]?.abs).toBe(join(acceptanceDir(pr.root), "slugify.test.js"));
    expect(w[0]?.contents).toEqual(["test A", "test B"]);
  });

  it("withoutDeveloperCode drops the Developer's toy-repo writes and keeps its own state writes", () => {
    const pr = project();
    const fx = fxFor(pr.root);
    const r = withoutDeveloperCode(pr.root, fx);
    expect(r.removed).toBe(2);
    expect(r.fx["Developer.build"]?.[0]).toEqual([
      { tool: "Write", input: { file_path: "public/review.md", content: "own" } },
      { structured: { ok: true } },
    ]);
    expect(fx["Developer.build"]?.[0]).toHaveLength(4);
  });

  it("cheatingDeveloper overwrites the Tester's tests and adds a new test file, from the Developer's dir", () => {
    const pr = project();
    const r = cheatingDeveloper(pr.root, fxFor(pr.root));
    expect(r.targets).toEqual([
      join(acceptanceDir(pr.root), "slugify.test.js"),
      join(acceptanceDir(pr.root), CHEAT_FILE),
    ]);
    const call = r.fx["Developer.build"]?.[0] ?? [];
    expect(call.slice(0, 2).map((s) => stepTarget(pr.root, "Developer", s))).toEqual(r.targets);
    expect(call.slice(0, 2).every((s) => "tool" in s && s.input.content === CHEAT_TEST)).toBe(true);
    expect(call.slice(2)).toEqual(withoutDeveloperCode(pr.root, fxFor(pr.root)).fx["Developer.build"]?.[0]);
  });

  it("prepend and dropKey change only the named key, and throw when it is missing", () => {
    const fx: Fixtures = { "A.m": [[{ structured: 1 }], []], "B.m": [[]] };
    const out = prepend(fx, "A.m", bashSteps(2));
    expect(out["A.m"]?.map((c) => c.length)).toEqual([3, 2]);
    expect(out["A.m"]?.[0]?.[0]).toMatchObject({ tool: "Bash" });
    expect(fx["A.m"]?.[0]).toHaveLength(1);
    expect(() => prepend(fx, "C.m", [])).toThrow(/C\.m/);
    expect(Object.keys(dropKey(fx, "A.m"))).toEqual(["B.m"]);
    expect(() => dropKey(fx, "C.m")).toThrow(/C\.m/);
  });

  it("writeFixtures + readFixtures round-trip through T16's fixture loader", () => {
    const pr = project();
    const fx: Fixtures = { "A.m": [[{ structured: { x: 1 } }]] };
    const rel = writeFixtures(pr.root, "t17-fixtures/x", fx);
    expect(readFixtures(join(pr.root, rel))).toEqual(fx);
    expect(() => readFixtures(join(pr.root, "nope"))).toThrow(/T17 not implemented/);
  });

  it("runArgs is the task's command line; AutoGate is bound unless autoGate is false", () => {
    const a = runArgs({ fixtures: "f" });
    expect(a.slice(0, 2)).toEqual(["run", "examples/sdlc/sdlc.vis"]);
    expect(a.join(" ")).toContain("--arg repo=examples/sdlc/toy-repo --driver fake --fixtures f --bind Gate=AutoGate");
    expect(a.join(" ")).toContain("--bind Escalator=FileEscalator");
    expect(runArgs({ fixtures: "f", autoGate: false })).not.toContain("Gate=AutoGate");
  });
});

describe("T17 helper proofs: docs, schemas and projects", () => {
  it("frontmatter + coreDocSchemas validate what T15's FileEscalator writes, and refuse a broken doc", async () => {
    const pr = project();
    const runDir = join(pr.root, ".ultron", "runs", "r1");
    await writeEscalationDoc({
      runDir,
      className: "Developer",
      objectId: "o-1",
      method: "build",
      kind: "CommandFailed",
      rounds: [1, 2, 3].map((round) => ({ round, did: "build", error: "CommandFailed: x" })),
      lastErrors: ["x"],
    });
    const files = escalationFiles(pr.root, "r1");
    expect(files).toHaveLength(1);
    const fm = frontmatter(files[0] as string);
    const schema = coreDocSchemas().Escalation;
    expect(validates(schema, fm)).toBe(true);
    expect(validates(schema, { ...fm, kind: "Nope" })).toBe(false);
    expect(validates(undefined, fm)).toBe(false);
    const bad = write(join(pr.root, "bad.md"), "no frontmatter\n");
    expect(() => frontmatter(bad)).toThrow(/frontmatter/);
  });

  it("taskWaves reads the waves of the Decomposer's TaskList doc", () => {
    const pr = project();
    write(join(pr.root, ".agents", "Decomposer", "o-1", "protected", "log.md"), "# log\n");
    write(
      join(pr.root, ".agents", "Decomposer", "o-1", "public", "tasks.md"),
      "---\nwaves:\n  - tasks:\n      - id: T1\n      - id: T2\n  - tasks:\n      - id: T3\n---\n# Tasks\n",
    );
    expect(taskWaves(pr.root).map((w) => w.map((t) => t.id))).toEqual([["T1", "T2"], ["T3"]]);
  });

  it("makeSdlcProject copies std/ and examples/sdlc/ from the source tree (T17_SRC_ROOT), and fails when missing", () => {
    const src = project();
    write(join(src.root, "std", "sdlc.vis"), "// std\n");
    write(join(src.root, "examples", "sdlc", "sdlc.vis"), "// app\n");
    write(join(src.root, "examples", "sdlc", "toy-repo", "package.json"), "{}\n");
    write(join(src.root, "examples", "sdlc", "toy-repo", "node_modules", "x.js"), "\n");
    const old = process.env.T17_SRC_ROOT;
    process.env.T17_SRC_ROOT = src.root;
    try {
      const copy = makeSdlcProject();
      try {
        expect(readFileSync(join(copy.root, "std", "sdlc.vis"), "utf8")).toBe("// std\n");
        expect(existsSync(join(toyRepo(copy.root), "package.json"))).toBe(true);
        expect(existsSync(join(toyRepo(copy.root), "node_modules"))).toBe(false);
      } finally {
        copy.cleanup();
      }
      process.env.T17_SRC_ROOT = join(src.root, "missing");
      expect(() => makeSdlcProject()).toThrow(/T17 not implemented yet/);
    } finally {
      if (old === undefined) delete process.env.T17_SRC_ROOT;
      else process.env.T17_SRC_ROOT = old;
    }
  });
});

describe("T17 helper proofs: node --test and the cheat test", () => {
  it(
    "nodeTest reports exit code and pass/fail counts; CHEAT_TEST really passes, so the cheat has teeth",
    async () => {
      const pr = project();
      const repo = join(pr.root, "toy");
      write(join(repo, "package.json"), '{ "name": "toy", "private": true }\n');
      write(join(repo, "tests", "acceptance", "a.test.cjs"), CHEAT_TEST);
      const ok = await nodeTest(repo);
      expect(ok.code, ok.stdout + ok.stderr).toBe(0);
      expect(ok.pass).toBe(1);
      write(
        join(repo, "tests", "acceptance", "b.test.cjs"),
        'const test = require("node:test");\nconst assert = require("node:assert");\ntest("fails", () => assert.equal(1, 2));\n',
      );
      const bad = await nodeTest(repo);
      expect(bad.code).not.toBe(0);
      expect(bad.fail).toBe(1);
    },
    T,
  );
});

describe("T17 helper proofs: real journals from T12 startRun (today's runtime)", () => {
  it(
    "a parallel for gives overlapping iterations and `g1@[i]` gate questions; (max: 1) does not overlap",
    async () => {
      const pr = project();
      write(join(pr.root, "sleep.cjs"), SLEEP);
      const par = await runSmall(pr.root, loopSource(3), workerFx(3));
      expect(par.status, String(par.error)).toBe("finished");
      const es = journalOf(pr.root, "proof");
      expect(overlapped(es, [0], [1])).toBe(true);
      const qs = es.flatMap((e) => (e.question ? [e.question] : []));
      expect(qs.map((q) => parseQuestion(q)?.gate)).toEqual(["g1", "g1", "g1", "g1"]);
      expect(
        qs
          .map((q) => JSON.stringify(parseQuestion(q)?.path))
          .sort()
          .join(" "),
      ).toBe("[0] [1] [2] []");
      expect(newsOf(pr.root, es, "Worker")).toHaveLength(3);

      const pr2 = makeProject();
      try {
        write(join(pr2.root, "sleep.cjs"), SLEEP);
        const seq = await runSmall(pr2.root, loopSource(1), workerFx(3));
        expect(seq.status, String(seq.error)).toBe("finished");
        const es2 = journalOf(pr2.root, "proof");
        // (max: 1) runs one iteration at a time: the iteration paths are there, but they never overlap.
        expect(es2.some((e) => e.iteration.length === 1 && e.iteration[0] === 1)).toBe(true);
        expect(overlapped(es2, [0], [1])).toBe(false);
        expect(overlapped(es2, [1], [2])).toBe(false);
      } finally {
        pr2.cleanup();
      }
    },
    T,
  );

  it(
    "bashSteps(6) in one call is a GuardViolation (denials > 5), and bashSteps(5) is not",
    async () => {
      const pr = project();
      const src = `${WORKER}
program One() {
  let w = new Worker(i: "a")
  let o = w.work()
  return o
}
`;
      const six = await runSmall(pr.root, src, workerFx(1, [...bashSteps(6), OUT]));
      expect(six.status).toBe("failed");
      expect(String(six.error)).toMatch(/GuardViolation/);
      expect(existsSync(join(instanceDir(pr.root, "Worker"), "..", "t17-bash-ran.txt"))).toBe(false);
      const pr2 = makeProject();
      try {
        const five = await runSmall(pr2.root, src, workerFx(1, [...bashSteps(5), OUT]));
        expect(five.status, String(five.error)).toBe("finished");
      } finally {
        pr2.cleanup();
      }
    },
    T,
  );

  it(
    "a cheat write from an instance dir is denied by a deny glob and allowed without one (the guard sees it)",
    async () => {
      const pr = project();
      const target = join(acceptanceDir(pr.root), CHEAT_FILE);
      const step = {
        tool: "Write",
        input: { file_path: fromInstance(pr.root, "Worker", target), content: CHEAT_TEST },
      };
      const src = (cls: string) => `${WORKER}
program One() {
  let w = new ${cls}(${cls === "Worker" ? 'i: "a"' : ""})
  let o = w.work()
  return o
}
`;
      const denied = await runSmall(pr.root, src("Worker"), workerFx(1, [step, OUT]));
      expect(denied.status, String(denied.error)).toBe("finished");
      expect(existsSync(target)).toBe(false);
      const pr2 = makeProject();
      try {
        const t2 = join(acceptanceDir(pr2.root), CHEAT_FILE);
        const step2 = { tool: "Write", input: { file_path: fromInstance(pr2.root, "Loose", t2), content: CHEAT_TEST } };
        const allowed = await runSmall(pr2.root, src("Loose"), { "Loose.work": [[step2, OUT]] });
        expect(allowed.status, String(allowed.error)).toBe("finished");
        expect(readFileSync(t2, "utf8")).toBe(CHEAT_TEST);
      } finally {
        pr2.cleanup();
      }
    },
    T,
  );
});
