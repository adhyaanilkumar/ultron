// T27 developer unit tests (spec decision 51): the escalation handler's `e` names the escalation it filed,
// std/sdlc.ult `WaveLog` keeps one wave's record in a `WaveReport` doc, escalators `resolve` a fixed escalation
// (exit 0 instead of 3), and HumanGate prints a subject doc's `notes`. Offline: fake driver, no sessions.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { main } from "../../src/cli/main.js";
import { loadProject } from "../../src/cli/project.js";
import { isResolved, openEscalations, resolveEscalationDoc, writeEscalationDoc } from "../../src/escalation/doc.js";
import { isValid } from "../../src/runtime/ajv.js";

const REPO = join(import.meta.dirname, "..", "..");

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

/** A project root (with a space in its path) holding a copy of std/. */
function project(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "t27 unit ")));
  dirs.push(d);
  cpSync(join(REPO, "std"), join(d, "std"), { recursive: true });
  mkdirSync(join(d, "fx"));
  // The TaskList the WaveLog programs below name (ult://Decomposer/d1/public/tasks.md); WaveLog copies its waves.
  const tl = join(d, ".agents", "Decomposer", "d1", "public");
  mkdirSync(tl, { recursive: true });
  writeFileSync(join(tl, "tasks.md"), TASKLIST, "utf8");
  return d;
}

const TASKLIST = `---
title: "Tasks"
waves:
  - tasks:
      - id: T1
        title: "one"
        criteria: ["a"]
        tests: ["tests/a.test.js"]
      - id: T2
        title: "two"
        criteria: ["b"]
        tests: ["tests/b.test.js"]
---
# Tasks
`;

function sink() {
  let text = "";
  return {
    write(s: string) {
      text += s;
      return true;
    },
    text: () => text,
  };
}

async function cli(root: string, argv: string[], input = "") {
  const out = sink();
  const err = sink();
  const stdin = new PassThrough();
  stdin.end(input);
  const code = await main(argv, { stdout: out, stderr: err, stdin, cwd: root, env: {} });
  return { code, out: out.text(), err: err.text() };
}

async function runVis(root: string, src: string, input = "") {
  writeFileSync(join(root, "p.ult"), src, "utf8");
  return cli(
    root,
    ["run", "p.ult", "--driver", "fake", "--fixtures", "fx", "--bind", "Escalator=FileEscalator"],
    input,
  );
}

function resultOf(out: string): unknown {
  const m = /^result: (.*)$/m.exec(out);
  if (!m) throw new Error(`no result line in:\n${out}`);
  return JSON.parse(m[1] as string);
}

function frontmatter(file: string): Record<string, unknown> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(file, "utf8"));
  return (parse(m?.[1] ?? "") ?? {}) as Record<string, unknown>;
}

function refFile(root: string, ref: string): string {
  const [cls = "", id = "", access = "", ...rest] = ref.slice("ult://".length).split("/");
  return join(root, ".agents", cls, id, access, ...rest);
}

const WAVE = `{ tasks: [
    { id: "T1", title: "one", criteria: ["a"], tests: ["tests/a.test.js"] },
    { id: "T2", title: "two", criteria: ["b"], tests: ["tests/b.test.js"] }
  ] }`;

describe("escalate (e) handler: e names the escalation it filed", () => {
  it("e has id and path next to kind and message", async () => {
    const root = project();
    const r = await runVis(
      root,
      `program P() {
  bind Escalator to FileEscalator
  let esc = new Escalator()
  let k = "none"
  try { raise CommandFailed("x") } escalate (e) to esc { k = e }
  return k
}
`,
    );
    expect(r.code, r.out + r.err).toBe(3);
    const v = resultOf(r.out) as Record<string, unknown>;
    expect(v.kind).toBe("CommandFailed");
    expect(v.message).toBe("x");
    expect(v.id).toBe("E1");
    expect(String(v.path)).toMatch(/[\\/]escalations[\\/]E1\.md$/);
  });
});

describe("Escalation docs: resolve and open escalations", () => {
  it("resolveEscalationDoc writes `resolved` into the frontmatter and keeps the body; the doc stays valid", async () => {
    const runDir = project();
    const r = await writeEscalationDoc({
      runDir,
      className: "Developer",
      objectId: "d1",
      method: "build",
      kind: "CommandFailed",
      rounds: [{ round: 1, did: "x", error: "y" }],
      lastErrors: ["y"],
    });
    const before = readFileSync(r.path, "utf8");
    expect(isResolved(r)).toBe(false);
    expect(openEscalations([r])).toEqual([r]);
    resolveEscalationDoc(runDir, "E1", "a later try passed");
    const fm = frontmatter(r.path);
    expect(fm.resolved).toBe("a later try passed");
    expect(fm.id).toBe("E1");
    const body = (s: string) => s.slice(s.indexOf("\n---\n") + 5);
    expect(body(readFileSync(r.path, "utf8"))).toBe(body(before));
    expect(isResolved(r)).toBe(true);
    expect(openEscalations([r])).toEqual([]);
    const l = await loadProject(REPO, join(REPO, "std", "sdlc.ult"));
    expect(isValid(l.built?.schemas.docs.Escalation as never, fm)).toBe(true);
  });

  it("a missing doc counts as open; resolving a bad or missing id throws", () => {
    const runDir = project();
    expect(openEscalations([{ id: "E9", path: join(runDir, "escalations", "E9.md") }])).toHaveLength(1);
    expect(() => resolveEscalationDoc(runDir, "E9", "x")).toThrow(/E9/);
    expect(() => resolveEscalationDoc(runDir, "../E1", "x")).toThrow(/not an escalation id/);
  });
});

const LOG_PROGRAM = (resolve: boolean) => `import "std/sdlc.ult"
program P() {
  bind Escalator to FileEscalator
  let esc = new Escalator()
  let wave = ${WAVE}
  let log = new WaveLog(wave: wave, tasks: "ult://Decomposer/d1/public/tasks.md")
  let before = log.due(task: "T1")
  log.passed(task: "T1")
  try { raise CommandFailed("broken") } escalate (e) to esc {
    log.escalated(task: "T2", escalation: e.id, kind: e.kind, doc: e.path)
  }
  let fixedBefore = log.fixed()
  let t1 = log.due(task: "T1")
  let t2 = log.due(task: "T2")
  let mid = log.report()
  try { raise CommandFailed("still broken") } escalate (e) to esc {
    log.escalated(task: "T2", escalation: e.id, kind: e.kind, doc: e.path)
  }
  log.passed(task: "T2")
  let fixedAfter = log.fixed()
  ${resolve ? `esc.resolve(ids: fixedAfter, note: "T2 passed later")` : ""}
  return { before: before, t1: t1, t2: t2, fixedBefore: fixedBefore, fixedAfter: fixedAfter, report: log.report(), mid: mid }
}
`;

describe("WaveLog (std/sdlc.ult): one wave's record for its gate", () => {
  it("tracks due tasks, escalations and fixes in a valid WaveReport doc; resolve makes the run exit 0", async () => {
    const root = project();
    const r = await runVis(root, LOG_PROGRAM(true));
    expect(r.code, r.out + r.err).toBe(0);
    const v = resultOf(r.out) as Record<string, unknown>;
    expect(v).toMatchObject({ before: true, t1: false, t2: true, fixedBefore: [], fixedAfter: ["E1", "E2"] });
    expect(String(v.report)).toMatch(/^ult:\/\/WaveLog\/[^/]+\/public\/report\.md$/);
    expect(v.mid).toBe(v.report);
    const fm = frontmatter(refFile(root, String(v.report)));
    expect((fm.waves as unknown[]).length).toBe(1);
    expect(fm).toMatchObject({
      tasks: "ult://Decomposer/d1/public/tasks.md",
      wave: ["T1", "T2"],
      passed: ["T1", "T2"],
      escalated: [],
    });
    expect((fm.escalations as Record<string, unknown>[]).map((e) => [e.id, e.task, e.kind, e.status])).toEqual([
      ["E1", "T2", "CommandFailed", "fixed"],
      ["E2", "T2", "CommandFailed", "fixed"],
    ]);
    const notes = fm.notes as string[];
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatch(/^E1 +T2 +CommandFailed +fixed/);
    const l = await loadProject(root, join(root, "p.ult"));
    expect(isValid(l.built?.schemas.docs.WaveReport as never, fm), JSON.stringify(fm)).toBe(true);
    const runId = /^run: (\S+)/m.exec(r.out)?.[1] as string;
    for (const id of ["E1", "E2"]) {
      expect(frontmatter(join(root, ".ultron", "runs", runId, "escalations", `${id}.md`)).resolved).toBe(
        "T2 passed later",
      );
    }
  });

  it("without resolve the run still exits 3; the second escalation of a task marks the first `retried`", async () => {
    const root = project();
    const src = LOG_PROGRAM(false).replace('  log.passed(task: "T2")\n', "");
    const r = await runVis(root, src);
    expect(r.code, r.out + r.err).toBe(3);
    const v = resultOf(r.out) as Record<string, unknown>;
    expect(v.fixedAfter).toEqual([]);
    const fm = frontmatter(refFile(root, String(v.report)));
    expect(fm.escalated).toEqual(["T2"]);
    expect((fm.escalations as Record<string, unknown>[]).map((e) => e.status)).toEqual(["retried", "open"]);
  });

  it("limit(max) names the wave (its number and tasks) and says the re-run limit was reached (decision 52)", async () => {
    const root = project();
    const r = await runVis(
      root,
      `import "std/sdlc.ult"
program P() {
  let log = new WaveLog(wave: ${WAVE}, tasks: "ult://Decomposer/d1/public/tasks.md")
  return log.limit(max: 3)
}
`,
    );
    expect(r.code, r.out + r.err).toBe(0);
    const msg = String(resultOf(r.out));
    expect(msg).toMatch(/^Wave 1 of 1 \(T1, T2\)/);
    expect(msg).toContain("the re-run limit of 3 was reached");
  });

  it("refuses a task that is not in the wave", async () => {
    const root = project();
    const r = await runVis(
      root,
      `import "std/sdlc.ult"
program P() {
  let log = new WaveLog(wave: ${WAVE}, tasks: "ult://Decomposer/d1/public/tasks.md")
  return log.due(task: "T9")
}
`,
    );
    expect(r.code, r.out + r.err).toBe(1);
    expect(r.err).toMatch(/T9/);
  });

  it("HumanGate prints the report's notes, one escalation per line, under the question", async () => {
    const root = project();
    const r = await runVis(
      root,
      `import "std/sdlc.ult"
program P() {
  bind Escalator to FileEscalator
  let esc = new Escalator()
  let owner = new HumanGate(name: "owner")
  let log = new WaveLog(wave: ${WAVE}, tasks: "ult://Decomposer/d1/public/tasks.md")
  try { raise CommandFailed("broken") } escalate (e) to esc {
    log.escalated(task: "T2", escalation: e.id, kind: e.kind, doc: e.path)
  }
  let d = await approval(log.report(), by: owner, ask: "Wave done. Continue?")
  return d.verdict
}
`,
      "approve\nok\n",
    );
    expect(r.code, r.out + r.err).toBe(3);
    const block = r.out.slice(r.out.indexOf("asks for a decision"), r.out.indexOf("Verdict:"));
    const lines = block.split(/\r?\n/).filter((l) => /\bE1\b/.test(l));
    expect(lines, block).toHaveLength(1);
    expect(lines[0]).toMatch(/^ {4}- E1 +T2 +CommandFailed +open/);
    expect(block.indexOf("Question:")).toBeLessThan(block.indexOf("- E1"));
  });
});

describe("HumanGate notes are cleaned and capped", () => {
  it("prints at most 50 notes, without control characters, and says how many it left out", async () => {
    const root = project();
    const many = Array.from({ length: 60 }, (_, i) => `n${i}${i === 0 ? String.fromCodePoint(0x1b) : ""}`);
    const r0 = await runVis(
      root,
      `doc Board {
  notes: text[]
}
agent Holder {
  public state board: Board at "board.md"
}
program P() {
  let h = new Holder() as "h1"
  let owner = new HumanGate(name: "owner")
  let d = await approval("ult://Holder/h1/public/board.md", by: owner, ask: "Ok?")
  return d.verdict
}
`,
      "", // EOF: pauses; the doc is written next, then the run is resumed
    );
    expect(r0.code, r0.out + r0.err).toBe(75);
    const board = join(root, ".agents", "Holder", "h1", "public", "board.md");
    writeFileSync(board, `---\nnotes:\n${many.map((n) => `  - ${JSON.stringify(n)}`).join("\n")}\n---\n`, "utf8");
    const runId = /^run: (\S+)/m.exec(r0.out)?.[1] as string;
    const r = await cli(
      root,
      ["resume", runId, "--driver", "fake", "--fixtures", "fx", "--bind", "Escalator=FileEscalator"],
      "approve\n\n",
    );
    expect(r.code, r.out + r.err).toBe(0);
    const block = r.out.slice(r.out.indexOf("asks for a decision"), r.out.indexOf("Verdict:"));
    const shown = block.split(/\r?\n/).filter((l) => /^ {4}- n\d+$/.test(l));
    expect(shown).toHaveLength(50);
    expect(shown[0]).toBe("    - n0");
    expect(block).toMatch(/and 10 more/);
    expect(block.includes(String.fromCodePoint(0x1b))).toBe(false);
  });
});
