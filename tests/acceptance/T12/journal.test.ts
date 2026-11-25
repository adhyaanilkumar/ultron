// T12 acceptance: journal.jsonl per run (spec 5.1 runtime/journal, 6.2 Journal/resume row). Tester-written
// (round 0), red first: src/runtime/journal.ts does not exist yet.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  base,
  build,
  checkJournal,
  execCount,
  fake,
  journalPath,
  loadJournal,
  makeWorld,
  OK,
  P,
  readJournalText,
  readRunJson,
  recorder,
  runDirOf,
  visPath,
  type World,
} from "./helpers.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

const BASIC_FIXTURES = () => ({ "Maker.init": [[]], "Maker.work": [[{ structured: OK }]] });

describe("T12 journal.jsonl: one line per effect", () => {
  it("a finished run writes run.json and one journal line per effect, in order", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.basic);
    const f = fake(world, b, BASIC_FIXTURES());
    const rec = recorder();
    const out = await api.startRun({
      ...base(world, b, f.manager, rec.natives),
      args: { dir: visPath(world.scripts) },
      runId: "basic-1",
    });
    expect(out).toMatchObject({ runId: "basic-1", status: "finished", exitCode: 0, replayed: 0, recorded: 7 });
    expect(out.value).toEqual({ verdict: "approve", exit: 7 });
    expect(out.runDir).toBe(runDirOf(world.root, "basic-1"));
    expect(existsSync(journalPath(world.root, "basic-1"))).toBe(true);

    const entries = checkJournal(readJournalText(world.root, "basic-1"));
    expect(entries.map((e) => [e.kind, e.key])).toEqual([
      ["new", "Maker"],
      ["call", "Maker.work"],
      ["new", "Rec"],
      ["native", "Rec.note"],
      ["native", "Rec.note"],
      ["native", "Rec.note"],
      ["exec", "exec"],
    ]);
    for (const e of entries) expect(e.iteration).toEqual([]);
    expect(entries[0]?.output).toMatchObject({ class: "Maker", id: "m1" });
    expect(entries[1]).toMatchObject({ object: "m1", output: OK });
    expect(entries[2]?.output).toMatchObject({ class: "Rec", id: "r1" });
    expect(entries[3]).toMatchObject({ object: "r1", output: "a" });
    expect(entries[6]?.output).toMatchObject({ exitCode: 7 });

    const run = readRunJson(world.root, "basic-1");
    expect(run).toMatchObject({ v: 1, runId: "basic-1", status: "finished", args: { dir: visPath(world.scripts) } });
    expect(run.programHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(run.program).toBe("Basic");
  });

  it("input hash: equal inputs give equal hashes (no seq or time in it); different inputs differ", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.basic);
    const f = fake(world, b, BASIC_FIXTURES());
    await api.startRun({
      ...base(world, b, f.manager, recorder().natives),
      args: { dir: visPath(world.scripts) },
      runId: "h",
    });
    const e = checkJournal(readJournalText(world.root, "h"));
    expect(e[3]?.inputHash).toBe(e[4]?.inputHash); // r.note(x: "a") twice
    expect(e[5]?.inputHash).not.toBe(e[4]?.inputHash); // r.note(x: "b")
    expect(new Set(e.map((x) => x.inputHash)).size).toBe(6);
  });

  it("a generated runId matches the run-id pattern, and two runs get different ids and dirs", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.basic);
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const f = fake(world, b, BASIC_FIXTURES());
      // Fresh objects each time: the program names fixed ids, so use a fresh world root per run.
      const w = makeWorld();
      try {
        const out = await api.startRun({
          ...base(w, b, f.manager, recorder().natives),
          args: { dir: visPath(w.scripts) },
        });
        expect(out.runId).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
        expect(out.runDir).toBe(join(w.root, ".ultron", "runs", out.runId));
        ids.push(out.runId);
      } finally {
        w.cleanup();
      }
    }
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("readJournal returns the parsed lines of a run", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.basic);
    const f = fake(world, b, BASIC_FIXTURES());
    const out = await api.startRun({
      ...base(world, b, f.manager, recorder().natives),
      args: { dir: visPath(world.scripts) },
      runId: "rj",
    });
    const text = readJournalText(world.root, "rj");
    expect(checkJournal(text)).toHaveLength(7);
    expect(api.readJournal(out.runDir)).toEqual(checkJournal(text));
    expect(execCount(world)).toBe(1);
  });

  it("an escalation is an `escalate` line and makes the finished run exit 3", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.escalate);
    const f = fake(world, b, { "Plain.work": [[{ structured: OK }]] });
    const esc = {
      calls: 0,
      async escalate() {
        esc.calls++;
        return { id: "E1", path: "E1.md" };
      },
    };
    const out = await api.startRun({
      ...base(world, b, f.manager),
      args: {},
      runId: "esc",
      escalators: { Esc: () => esc },
    });
    expect(out).toMatchObject({ status: "finished", exitCode: 3 });
    expect(out.escalations).toHaveLength(1);
    const e = checkJournal(readJournalText(world.root, "esc"));
    expect(e.map((x) => x.kind)).toEqual(["new", "new", "escalate", "call"]);
    expect(e[2]).toMatchObject({ key: "Esc.escalate", object: "esc", output: { id: "E1" } });
  });

  it("the journal is LF-only JSON lines, with no BOM, readable as UTF-8", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.basic);
    const f = fake(world, b, BASIC_FIXTURES());
    await api.startRun({
      ...base(world, b, f.manager, recorder().natives),
      args: { dir: visPath(world.scripts) },
      runId: "lf",
    });
    const raw = readFileSync(journalPath(world.root, "lf"));
    expect(raw[0]).not.toBe(0xef);
    expect(raw.includes(13)).toBe(false);
    expect(checkJournal(raw.toString("utf8"))).toHaveLength(7);
  });
});
