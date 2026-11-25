// T12 acceptance, adversarial: torn and corrupt journals, tampering, changed source, unknown/finished runs,
// bad run ids, concurrent resumes. Every refusal must change nothing. Tester-written (round 0), red first.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  base,
  build,
  checkJournal,
  dropLine,
  duplicateLine,
  editEntry,
  editLine,
  execCount,
  fake,
  flipHash,
  gatedRunner,
  journalPath,
  loadJournal,
  makeWorld,
  OK,
  P,
  pauseFixtures,
  readJournalText,
  readRunJson,
  recorder,
  rejection,
  resumeFixtures,
  scripted,
  settledWithin,
  sink,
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

async function pausedRun(runId = "r1") {
  const api = await loadJournal();
  world = makeWorld();
  const b = build(P.pause);
  const f = fake(world, b, pauseFixtures());
  const out = await api.startRun({
    ...base(world, b, f.manager, recorder().natives),
    args: { dir: visPath(world.scripts) },
    runId,
  });
  expect(out.exitCode).toBe(75);
  return { api, b, w: world, text: readJournalText(world.root, runId) };
}

/** Resumes P.pause and expects a RunError `code`; checks that nothing happened. */
async function refused(
  api: Awaited<ReturnType<typeof loadJournal>>,
  w: World,
  b: ReturnType<typeof build>,
  code: string | string[],
  runId = "r1",
) {
  const before = existsSync(journalPath(w.root, runId)) ? readJournalText(w.root, runId) : undefined;
  const status = existsSync(join(w.root, ".ultron", "runs", runId, "run.json"))
    ? readRunJson(w.root, runId).status
    : undefined;
  const execs = execCount(w);
  const f = fake(w, b, resumeFixtures());
  const rec = recorder();
  const e = await rejection(api.resumeRun({ ...base(w, b, f.manager, rec.natives), runId }));
  expect(e.name).toBe("RunError");
  expect(e).toBeInstanceOf(api.RunError);
  expect(Array.isArray(code) ? code : [code]).toContain(e.code);
  expect(f.keys(), "no driver request on a refusal").toEqual([]);
  expect(rec.notes, "no native call on a refusal").toEqual([]);
  expect(execCount(w), "no exec on a refusal").toBe(execs);
  if (before !== undefined) expect(readJournalText(w.root, runId), "the journal is unchanged").toBe(before);
  if (status !== undefined) expect(readRunJson(w.root, runId).status).toBe(status);
  return e;
}

describe("T12 crash mid-write: a torn last line", () => {
  it("a cut-off last line is dropped and that effect is redone live; the journal is whole again", async () => {
    const { api, b, w, text } = await pausedRun();
    writeFileSync(journalPath(w.root, "r1"), `${text}{"v":1,"seq":6,"kind":"cal`, "utf8");
    const f = fake(w, b, resumeFixtures());
    const out = await api.resumeRun({ ...base(w, b, f.manager, recorder().natives), runId: "r1" });
    expect(f.keys()).toEqual(["Maker.work"]);
    expect(out).toMatchObject({ status: "finished", replayed: 5 });
    const after = readJournalText(w.root, "r1");
    expect(after.startsWith(text)).toBe(true);
    expect(checkJournal(after)).toHaveLength(7);
  });

  it("a last line that parses but lacks its LF counts as torn: the exec is redone live", async () => {
    const { api, b, w, text } = await pausedRun();
    writeFileSync(journalPath(w.root, "r1"), text.slice(0, -1), "utf8");
    const f = fake(w, b, resumeFixtures());
    const out = await api.resumeRun({ ...base(w, b, f.manager, recorder().natives), runId: "r1" });
    expect(out).toMatchObject({ status: "finished", replayed: 4 });
    expect(execCount(w)).toBe(2);
    expect(checkJournal(readJournalText(w.root, "r1"))).toHaveLength(7);
  });

  it("readJournal drops the torn tail and throws `corrupt` on a bad middle line", async () => {
    const { api, w, text } = await pausedRun();
    const dir = join(w.root, ".ultron", "runs", "r1");
    writeFileSync(journalPath(w.root, "r1"), `${text}{"v":1,"se`, "utf8");
    expect(api.readJournal(dir)).toHaveLength(5);
    writeFileSync(
      journalPath(w.root, "r1"),
      editLine(text, 3, () => "{oops"),
      "utf8",
    );
    let err: unknown;
    try {
      api.readJournal(dir);
    } catch (e) {
      err = e;
    }
    expect((err as { code?: string })?.code).toBe("corrupt");
    expect(String((err as Error)?.message)).toMatch(/\b3\b/);
  });
});

describe("T12 corrupt or tampered journal: refused, nothing run, nothing changed", () => {
  const cases: [string, (t: string) => string, string][] = [
    ["a middle line that is not JSON", (t) => editLine(t, 2, () => "garbage"), "corrupt"],
    ["a seq gap (line 2 deleted)", (t) => dropLine(t, 2), "corrupt"],
    ["a duplicated line", (t) => duplicateLine(t, 2), "corrupt"],
    ["lines out of order", (t) => swapLines(t, 3, 4), "corrupt"],
    ["seq as text", (t) => editEntry(t, 4, (e) => ({ ...e, seq: "4" })), "corrupt"],
    ["an unknown kind", (t) => editEntry(t, 1, (e) => ({ ...e, kind: "shell" })), "corrupt"],
    ["an entry with no inputHash", (t) => editEntry(t, 2, ({ inputHash: _h, ...e }) => e), "corrupt"],
    [
      "an entry with both output and error",
      (t) => editEntry(t, 2, (e) => ({ ...e, error: { kind: "MaxTurns", message: "x", errors: [] } })),
      "corrupt",
    ],
    ["a BOM before the first line", (t) => String.fromCodePoint(0xfeff) + t, "corrupt"],
    [
      "a call output that breaks the method contract",
      (t) => editEntry(t, 2, (e) => ({ ...e, output: { verdict: "maybe", comment: "x" } })),
      "corrupt",
    ],
    [
      "a `new` output with an unsafe id",
      (t) => editEntry(t, 3, (e) => ({ ...e, output: { class: "Rec", id: "../../evil" } })),
      "corrupt",
    ],
    [
      "a `new` output naming an object that does not exist",
      (t) => editEntry(t, 3, (e) => ({ ...e, output: { class: "Rec", id: "ghost" } })),
      "corrupt",
    ],
    [
      "a `new` output naming another class",
      (t) => editEntry(t, 3, (e) => ({ ...e, output: { class: "Maker", id: "m1" } })),
      "corrupt",
    ],
    [
      "a changed inputHash",
      (t) => editEntry(t, 2, (e) => ({ ...e, inputHash: flipHash(e.inputHash as string) })),
      "input-changed",
    ],
    ["a changed key", (t) => editEntry(t, 4, (e) => ({ ...e, key: "Rec.other" })), "diverged"],
    ["a changed kind (call as native)", (t) => editEntry(t, 2, (e) => ({ ...e, kind: "native" })), "diverged"],
    ["a changed object id", (t) => editEntry(t, 4, (e) => ({ ...e, object: "r2" })), "diverged"],
  ];
  for (const [name, tamper, code] of cases) {
    it(name, async () => {
      const { api, b, w, text } = await pausedRun();
      writeFileSync(journalPath(w.root, "r1"), tamper(text), "utf8");
      expect(existsSync(join(w.root, ".agents", "evil"))).toBe(false);
      await refused(api, w, b, code);
      expect(existsSync(join(w.root, ".agents", "evil"))).toBe(false);
      expect(existsSync(join(w.root, ".agents", "Rec", "ghost"))).toBe(false);
    }, 30_000);
  }

  it("the refusal names the line or seq", async () => {
    const { api, b, w, text } = await pausedRun();
    writeFileSync(
      journalPath(w.root, "r1"),
      editEntry(text, 4, (e) => ({ ...e, key: "Rec.other" })),
      "utf8",
    );
    const e = await refused(api, w, b, "diverged");
    expect(e.message).toMatch(/\b4\b/);
    expect(e.message).toContain("Rec.other");
  });
});

describe("T12 changed input on replay stops with a clear error (tasks.md T12)", () => {
  it("a doc edited between run and resume changes a native's input: input-changed, no stale output used", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.docs);
    const f0 = fake(world, b, {
      "Plain.write": [
        [
          { tool: "Write", input: { file_path: "public/note.md", content: "---\nstatus: plain\n---\nbody\n" } },
          { structured: "vis://Plain/p1/public/note.md" },
        ],
      ],
      "Plain.work": [[{ usageLimit: true }]],
    });
    const o0 = await api.startRun({ ...base(world, b, f0.manager, recorder().natives), args: {}, runId: "d" });
    expect(o0.exitCode).toBe(75);
    const text = readJournalText(world.root, "d");
    expect(checkJournal(text).map((e) => e.kind)).toEqual(["new", "call", "new", "native"]);
    writeFileSync(
      join(world.root, ".agents", "Plain", "p1", "public", "note.md"),
      "---\nstatus: formal\n---\nbody\n",
      "utf8",
    );

    const f = fake(world, b, { "Plain.work": [[{ structured: OK }]] });
    const rec = recorder();
    const e = await rejection(api.resumeRun({ ...base(world, b, f.manager, rec.natives), runId: "d" }));
    expect(e.name).toBe("RunError");
    expect(e.code).toBe("input-changed");
    expect(e.message).toMatch(/\b4\b/);
    expect(e.message).toContain("Rec.note");
    expect(rec.notes).toEqual([]);
    expect(f.keys()).toEqual([]);
    expect(readJournalText(world.root, "d")).toBe(text);
    expect(readRunJson(world.root, "d").status).not.toBe("finished");
  });
});

describe("T12 program source changed between run and resume", () => {
  it("a paused run refuses a changed program (program-changed)", async () => {
    const { api, w } = await pausedRun();
    await refused(api, w, build(P.pauseEdited), "program-changed");
  });

  it("a paused run refuses a changed bind (binds are part of programHash)", async () => {
    const { api, b, w } = await pausedRun();
    const f = fake(w, b, resumeFixtures());
    const e = await rejection(
      api.resumeRun({ ...base(w, b, f.manager, recorder().natives), runId: "r1", binds: { Gate: "AutoGate" } }),
    );
    expect((e as { code?: string }).code).toBe("program-changed");
    expect(f.keys()).toEqual([]);
  });

  it("a fresh compile of the same source is not a change", async () => {
    const { api, w } = await pausedRun();
    const again = build(P.pause);
    const f = fake(w, again, resumeFixtures());
    const out = await api.resumeRun({ ...base(w, again, f.manager, recorder().natives), runId: "r1" });
    expect(out.status).toBe("finished");
  });
});

describe("T12 unknown, finished and bad run ids", () => {
  it("an unknown run: unknown-run, and no run dir is created", async () => {
    const api = await loadJournal();
    world = makeWorld();
    await refused(api, world, build(P.pause), "unknown-run", "nope");
    expect(existsSync(join(world.root, ".ultron", "runs", "nope"))).toBe(false);
  });

  it("a finished run: finished, nothing replayed or run", async () => {
    const { api, b, w } = await pausedRun();
    const f = fake(w, b, resumeFixtures());
    await api.resumeRun({ ...base(w, b, f.manager, recorder().natives), runId: "r1" });
    await refused(api, w, b, "finished");
  });

  for (const id of [
    "../r1",
    "..",
    "a/b",
    "a\\b",
    "",
    " r1",
    "r1.",
    "C:x",
    "x".repeat(65),
    `r${String.fromCodePoint(0x200b)}1`,
  ]) {
    it(`a bad run id ${JSON.stringify(id)} is refused for resume and start; nothing created`, async () => {
      const api = await loadJournal();
      world = makeWorld();
      const b = build(P.pause);
      const before = existsSync(join(world.root, ".ultron")) ? readdirSync(join(world.root, ".ultron")) : [];
      const f = fake(world, b, pauseFixtures());
      const e1 = await rejection(api.resumeRun({ ...base(world, b, f.manager, recorder().natives), runId: id }));
      expect((e1 as { code?: string }).code).toBe("bad-run-id");
      const e2 = await rejection(
        api.startRun({
          ...base(world, b, f.manager, recorder().natives),
          args: { dir: visPath(world.scripts) },
          runId: id,
        }),
      );
      expect((e2 as { code?: string }).code).toBe("bad-run-id");
      expect(f.keys()).toEqual([]);
      expect(existsSync(join(world.root, ".ultron")) ? readdirSync(join(world.root, ".ultron")) : []).toEqual(before);
      expect(execCount(world)).toBe(0);
    });
  }

  it("startRun with a used runId: exists, the old journal untouched", async () => {
    const { api, b, w, text } = await pausedRun();
    const f = fake(w, b, pauseFixtures());
    const e = await rejection(
      api.startRun({ ...base(w, b, f.manager, recorder().natives), args: { dir: visPath(w.scripts) }, runId: "r1" }),
    );
    expect((e as { code?: string }).code).toBe("exists");
    expect(f.keys()).toEqual([]);
    expect(readJournalText(w.root, "r1")).toBe(text);
  });
});

describe("T12 concurrent resumes of one run", () => {
  it("two resumes at once: exactly one runs, the other is busy; the live call happens once", async () => {
    const { api, b, w, text } = await pausedRun();
    const fa = fake(w, b, resumeFixtures());
    const fb = fake(w, b, resumeFixtures());
    const ga = gatedRunner(fa.manager, "Maker.work");
    const gb = gatedRunner(fb.manager, "Maker.work");
    const pa = api.resumeRun({ ...base(w, b, ga.runner, recorder().natives), runId: "r1" });
    const pb = api.resumeRun({ ...base(w, b, gb.runner, recorder().natives), runId: "r1" });
    const [sa, sb] = await Promise.all([settledWithin(pa, 10_000), settledWithin(pb, 10_000)]);
    const states = [sa.state, sb.state].sort();
    expect(states, "one is refused, one waits on the live call").toEqual(["pending", "rejected"]);
    const loser = sa.state === "rejected" ? sa : sb;
    expect((loser as { error: { code?: string } }).error.code).toBe("busy");
    ga.release();
    gb.release();
    const winner = await (sa.state === "pending" ? pa : pb);
    expect(winner).toMatchObject({ status: "finished", exitCode: 0 });
    expect(ga.count() + gb.count()).toBe(1);
    expect(fa.keys().length + fb.keys().length).toBe(1);
    const after = readJournalText(w.root, "r1");
    expect(after.startsWith(text)).toBe(true);
    expect(checkJournal(after)).toHaveLength(7);
    expect(execCount(w)).toBe(1);
  }, 30_000);

  it("resume while the first run is still going: busy; afterwards the run is not left locked", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.basic);
    const f = fake(world, b, { "Maker.init": [[]], "Maker.work": [[{ structured: OK }]] });
    const g = gatedRunner(f.manager, "Maker.work");
    const p = api.startRun({
      ...base(world, b, g.runner, recorder().natives),
      args: { dir: visPath(world.scripts) },
      runId: "live",
    });
    await g.entered;
    const f2 = fake(world, b, {});
    const e = await rejection(api.resumeRun({ ...base(world, b, f2.manager, recorder().natives), runId: "live" }));
    expect((e as { code?: string }).code).toBe("busy");
    expect(f2.keys()).toEqual([]);
    g.release();
    expect(await p).toMatchObject({ status: "finished", exitCode: 0 });
    const e2 = await rejection(api.resumeRun({ ...base(world, b, f2.manager, recorder().natives), runId: "live" }));
    expect((e2 as { code?: string }).code).toBe("finished");
  });

  it("a paused run is not left locked: resume after a pause is never busy", async () => {
    const { api, b, w } = await pausedRun();
    const f = fake(w, b, resumeFixtures());
    const out = await api.resumeRun({ ...base(w, b, f.manager, recorder().natives), runId: "r1" });
    expect(out.status).toBe("finished");
  });
});

describe("T12 journal content is data, never code", () => {
  it("a recorded gate answer for a different question is not used", async () => {
    // Swap in a gate entry whose question id does not match: replay must not hand it to the program.
    const api = await loadJournal();
    world = makeWorld();
    const doc = writeDoc(world.root, "Author", "a1", "public", "draft.md");
    const b = build(P.gated);
    const f0 = fake(world, b, { "Maker.init": [[]], "Maker.work": [[{ structured: OK }], [{ usageLimit: true }]] });
    await api.startRun({
      ...base(
        world,
        b,
        f0.manager,
        recorder(b, world.root, { input: scripted("approve\nfine\n"), output: sink() }).natives,
      ),
      args: { doc },
      runId: "q",
    });
    const text = readJournalText(world.root, "q");
    const tampered = editEntry(text, 4, (e) => ({ ...e, question: `${String(e.question)}-other` }));
    writeFileSync(journalPath(world.root, "q"), tampered, "utf8");
    const f = fake(world, b, { "Maker.work": [[{ structured: OK }]] });
    const e = await rejection(
      api.resumeRun({
        ...base(world, b, f.manager, recorder(b, world.root, { input: scripted(""), output: sink() }).natives),
        runId: "q",
      }),
    );
    expect(["diverged", "corrupt"]).toContain((e as { code?: string }).code);
    expect(f.keys()).toEqual([]);
    expect(readFileSync(journalPath(world.root, "q"), "utf8")).toBe(tampered);
  });
});
