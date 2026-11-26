// T12 helper proofs: every helper and fixture is shown to do what the tests rely on, using only code that
// exists before T12 (T11 runProgram, T10 SessionManager, T06 FakeDriver, T14 HumanGate). These pass red-first.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  build,
  causedBy,
  checkJournal,
  dropLine,
  duplicateLine,
  editEntry,
  editLine,
  execCount,
  fake,
  flipHash,
  gatedRunner,
  killingRunner,
  loadRunProgram,
  makeWorld,
  OK,
  objectDirs,
  P,
  parseLines,
  pauseFixtures,
  recorder,
  rejection,
  scripted,
  settledWithin,
  sink,
  splitJournal,
  stubEscalator,
  swapLines,
  visPath,
  type World,
  writeDoc,
} from "./helpers.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

function runDir(w: World): string {
  const d = join(w.root, ".ultron", "runs", "proof");
  mkdirSync(d, { recursive: true });
  return d;
}

const H = "sha256:".concat("a".repeat(64));
const line = (seq: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    v: 1,
    seq,
    iteration: [],
    kind: "native",
    key: "Rec.note",
    object: "r1",
    inputHash: H,
    output: "x",
    at: "2031-01-02T00:00:00.000Z",
    ...extra,
  });
const GOOD = `${line(1)}\n${line(2)}\n${line(3)}\n`;

describe("T12 helpers: journal text tools on a hand-written fixture", () => {
  it("checkJournal accepts a good journal and splitJournal finds a torn tail", () => {
    expect(checkJournal(GOOD)).toHaveLength(3);
    const torn = `${GOOD}{"v":1,"seq":4,"ki`;
    expect(splitJournal(torn)).toEqual({ lines: GOOD.trimEnd().split("\n"), torn: '{"v":1,"seq":4,"ki' });
    expect(parseLines(torn)).toHaveLength(3);
  });

  it("checkJournal rejects each structural fault", () => {
    const bad = [
      `${line(1)}\n${line(3)}\n`, // seq gap
      `${line(1)}\r\n${line(2)}\r\n`, // CRLF
      `${line(1, { kind: "shell" })}\n`,
      `${line(1, { inputHash: "md5:abc" })}\n`,
      `${line(1, { error: { kind: "MaxTurns", message: "m", errors: [] } })}\n`, // output and error
      `${line(1, { iteration: [-1] })}\n`,
      `${line(1)}\nnot json\n`,
      `${line(1)}`, // no final LF
      `${line(1, { kind: "fault", key: "Raised", error: { kind: "Raised", message: "m", errors: [] } })}
`.replace('"output":"x",', ""), // a fault must be fatal
    ];
    for (const t of bad) expect(() => checkJournal(t), t.slice(0, 60)).toThrow();
    const fault = JSON.stringify({
      v: 1,
      seq: 1,
      iteration: [],
      kind: "fault",
      key: "ProgramError",
      at: "2031-01-02T00:00:00.000Z",
      error: { kind: "ProgramError", message: "m", errors: [] },
    });
    expect(
      checkJournal(`${fault}
`),
    ).toHaveLength(1);
  });

  it("edit helpers change exactly the named line and keep the rest", () => {
    expect(editLine(GOOD, 2, () => "X")).toBe(`${line(1)}\nX\n${line(3)}\n`);
    expect(editEntry(GOOD, 1, (e) => ({ ...e, output: "y" }))).toBe(
      `${line(1, { output: "y" })}\n${line(2)}\n${line(3)}\n`,
    );
    expect(dropLine(GOOD, 2)).toBe(`${line(1)}\n${line(3)}\n`);
    expect(duplicateLine(GOOD, 2)).toBe(`${line(1)}\n${line(2)}\n${line(2)}\n${line(3)}\n`);
    expect(swapLines(GOOD, 1, 3)).toBe(`${line(3)}\n${line(2)}\n${line(1)}\n`);
    expect(flipHash(H)).not.toBe(H);
    expect(flipHash(H)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(() => editLine(GOOD, 4, (l) => l)).toThrow();
  });

  it("causedBy walks the cause chain", () => {
    const inner = Object.assign(new Error("x"), { name: "GatePaused" });
    expect(causedBy(new Error("outer", { cause: inner }), "GatePaused")).toBe(true);
    expect(causedBy(new Error("outer"), "GatePaused")).toBe(false);
  });
});

describe("T12 helpers: every program compiles and each fixture creates its condition (T11 runProgram)", () => {
  it("all programs build with std/core.ult", () => {
    for (const src of Object.values(P)) expect(build(src).program.body.length).toBeGreaterThan(0);
  });

  it("P.basic runs end to end: 7 effects' worth of calls, exec really runs once and exits 7", async () => {
    const run = await loadRunProgram();
    world = makeWorld();
    const b = build(P.basic);
    const f = fake(world, b, { "Maker.init": [[]], "Maker.work": [[{ structured: OK }]] });
    const rec = recorder();
    const out = await run({
      program: b.program,
      classes: b.classes,
      enums: b.enums,
      args: { dir: visPath(world.scripts) },
      root: world.root,
      workspaceRoot: world.workspace,
      runDir: runDir(world),
      runner: f.manager,
      natives: rec.natives,
      allowApiKey: true,
    });
    expect(out.value).toEqual({ verdict: "approve", exit: 7 });
    expect(f.keys()).toEqual(["Maker.init", "Maker.work"]);
    expect(rec.notes).toEqual(["a", "a", "b"]);
    expect(execCount(world)).toBe(1);
  });

  it("pauseFixtures: the second Maker.work stops the run with UsageLimit after the exec ran", async () => {
    const run = await loadRunProgram();
    world = makeWorld();
    const b = build(P.pause);
    const f = fake(world, b, pauseFixtures());
    const rec = recorder();
    const e = await rejection(
      run({
        program: b.program,
        classes: b.classes,
        enums: b.enums,
        args: { dir: visPath(world.scripts) },
        root: world.root,
        workspaceRoot: world.workspace,
        runDir: runDir(world),
        runner: f.manager,
        natives: rec.natives,
        allowApiKey: true,
      }),
    );
    expect(e.kind).toBe("UsageLimit");
    expect(f.keys()).toEqual(["Maker.init", "Maker.work", "Maker.work"]);
    expect(f.driver.requests[2]?.prompt).toContain("Make 7: second");
    expect(rec.notes).toEqual(["approve"]);
    expect(execCount(world)).toBe(1);
  });

  it("P.pauseBug fails with ProgramError (unknown name 'missing') after the exec, before the second call", async () => {
    const run = await loadRunProgram();
    world = makeWorld();
    const b = build(P.pauseBug);
    const f = fake(world, b, { "Maker.init": [[]], "Maker.work": [[{ structured: OK }]] });
    const rec = recorder();
    const e = await rejection(
      run({
        program: b.program,
        classes: b.classes,
        enums: b.enums,
        args: { dir: visPath(world.scripts) },
        root: world.root,
        workspaceRoot: world.workspace,
        runDir: runDir(world),
        runner: f.manager,
        natives: rec.natives,
        allowApiKey: true,
      }),
    );
    expect(e.kind).toBe("ProgramError");
    expect(e.message).toContain("missing");
    expect(f.keys()).toEqual(["Maker.init", "Maker.work"]);
    expect(rec.notes).toEqual(["approve"]);
    expect(execCount(world)).toBe(1);
  });

  it("killingRunner throws a plain (non-kind) Error on the named call", async () => {
    const run = await loadRunProgram();
    world = makeWorld();
    const b = build(P.pause);
    const f = fake(world, b, pauseFixtures());
    const e = await rejection(
      run({
        program: b.program,
        classes: b.classes,
        enums: b.enums,
        args: { dir: visPath(world.scripts) },
        root: world.root,
        workspaceRoot: world.workspace,
        runDir: runDir(world),
        runner: killingRunner(f.manager, "Maker.work", 2),
        natives: recorder().natives,
        allowApiKey: true,
      }),
    );
    expect(e.message).toContain("simulated kill");
    expect(f.keys()).toEqual(["Maker.init", "Maker.work"]);
  });

  it("gatedRunner holds the call until release", async () => {
    const run = await loadRunProgram();
    world = makeWorld();
    const b = build(P.basic);
    const f = fake(world, b, { "Maker.init": [[]], "Maker.work": [[{ structured: OK }]] });
    const g = gatedRunner(f.manager, "Maker.work");
    const p = run({
      program: b.program,
      classes: b.classes,
      enums: b.enums,
      args: { dir: visPath(world.scripts) },
      root: world.root,
      workspaceRoot: world.workspace,
      runDir: runDir(world),
      runner: g.runner,
      natives: recorder().natives,
      allowApiKey: true,
    });
    await g.entered;
    expect((await settledWithin(p, 200)).state).toBe("pending");
    expect(f.keys()).toEqual(["Maker.init"]);
    g.release();
    expect((await settledWithin(p, 10_000)).state).toBe("resolved");
    expect(g.count()).toBe(1);
  });

  it("P.gated: 'quit' on stdin makes HumanGate pause (GatePaused in the cause chain); an answer goes through", async () => {
    const run = await loadRunProgram();
    world = makeWorld();
    const b = build(P.gated);
    const doc = writeDoc(world.root, "Author", "a1", "public", "draft.md");
    const out1 = sink();
    const f = fake(world, b, { "Maker.init": [[]], "Maker.work": [[{ structured: OK }]] });
    const opts = (natives: ReturnType<typeof recorder>["natives"], runner = f.manager) => ({
      program: b.program,
      classes: b.classes,
      enums: b.enums,
      args: { doc },
      root: world?.root as string,
      workspaceRoot: world?.workspace as string,
      runDir: runDir(world as World),
      runner,
      natives,
      allowApiKey: true,
    });
    const e = await rejection(run(opts(recorder(b, world.root, { input: scripted("quit\n"), output: out1 }).natives)));
    expect(causedBy(e, "GatePaused") || (e as { exitCode?: unknown }).exitCode === 75).toBe(true);
    expect(out1.text()).toContain("Ship it?");

    const w2 = makeWorld();
    try {
      const f2 = fake(w2, b, { "Maker.init": [[]], "Maker.work": [[{ structured: OK }], [{ structured: OK }]] });
      const doc2 = writeDoc(w2.root, "Author", "a1", "public", "draft.md");
      const r = await run({
        ...opts(recorder(b, w2.root, { input: scripted("approve\nlooks good\n"), output: sink() }).natives, f2.manager),
        args: { doc: doc2 },
        root: w2.root,
        workspaceRoot: w2.workspace,
        runDir: runDir(w2),
      });
      expect(r.value).toEqual({ gate: "approve", b: "approve" });
      expect(f2.driver.requests[2]?.prompt).toContain("Make 2: looks good");
    } finally {
      w2.cleanup();
    }
  });

  it("P.retry: round 1 fails with MaxTurns, round 2 passes, the last call pauses", async () => {
    const run = await loadRunProgram();
    world = makeWorld();
    const b = build(P.retry);
    const f = fake(world, b, {
      "Plain.work": [[{ error: "error_max_turns" }], [{ structured: OK }], [{ usageLimit: true }]],
    });
    const esc = stubEscalator();
    const e = await rejection(
      run({
        program: b.program,
        classes: b.classes,
        enums: b.enums,
        args: {},
        root: world.root,
        workspaceRoot: world.workspace,
        runDir: runDir(world),
        runner: f.manager,
        escalators: { Esc: () => esc },
        allowApiKey: true,
      }),
    );
    expect(e.kind).toBe("UsageLimit");
    expect(f.keys()).toEqual(["Plain.work", "Plain.work", "Plain.work"]);
    expect(f.driver.requests[1]?.prompt).toContain("Note: MaxTurns");
    expect(esc.calls).toHaveLength(0);
  });

  it("P.escalate: one escalation, then the call pauses", async () => {
    const run = await loadRunProgram();
    world = makeWorld();
    const b = build(P.escalate);
    const f = fake(world, b, { "Plain.work": [[{ usageLimit: true }]] });
    const esc = stubEscalator();
    const e = await rejection(
      run({
        program: b.program,
        classes: b.classes,
        enums: b.enums,
        args: {},
        root: world.root,
        workspaceRoot: world.workspace,
        runDir: runDir(world),
        runner: f.manager,
        escalators: { Esc: () => esc },
        allowApiKey: true,
      }),
    );
    expect(e.kind).toBe("UsageLimit");
    expect(esc.calls).toHaveLength(1);
    expect(esc.calls[0]?.kind).toBe("CommandFailed");
  });

  it("P.news: two constructor sessions (one generated id), then the second object's call pauses", async () => {
    const run = await loadRunProgram();
    world = makeWorld();
    const b = build(P.news);
    const f = fake(world, b, { "Maker.init": [[], []], "Maker.work": [[{ structured: OK }], [{ usageLimit: true }]] });
    const e = await rejection(
      run({
        program: b.program,
        classes: b.classes,
        enums: b.enums,
        args: {},
        root: world.root,
        workspaceRoot: world.workspace,
        runDir: runDir(world),
        runner: f.manager,
        allowApiKey: true,
      }),
    );
    expect(e.kind).toBe("UsageLimit");
    expect(f.keys()).toEqual(["Maker.init", "Maker.init", "Maker.work", "Maker.work"]);
    const dirs = objectDirs(world.root, "Maker");
    expect(dirs).toHaveLength(2);
    expect(dirs).toContain("m1");
  });

  it("P.docs: the native's arg is the doc's status, read from the file the agent wrote", async () => {
    const run = await loadRunProgram();
    world = makeWorld();
    const b = build(P.docs);
    const f = fake(world, b, {
      "Plain.write": [
        [
          { tool: "Write", input: { file_path: "public/note.md", content: "---\nstatus: plain\n---\nbody\n" } },
          { structured: "vis://Plain/p1/public/note.md" },
        ],
      ],
      "Plain.work": [[{ usageLimit: true }]],
    });
    const rec = recorder();
    const e = await rejection(
      run({
        program: b.program,
        classes: b.classes,
        enums: b.enums,
        args: {},
        root: world.root,
        workspaceRoot: world.workspace,
        runDir: runDir(world),
        runner: f.manager,
        natives: rec.natives,
        allowApiKey: true,
      }),
    );
    expect(e.kind).toBe("UsageLimit");
    expect(rec.notes).toEqual(["plain"]);
  });
});
