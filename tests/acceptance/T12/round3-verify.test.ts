// T12 round 3 verification (tester, final round). PROBEs record behaviour; only a real spec failure fails.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  base,
  build,
  checkJournal,
  dropLine,
  fake,
  journalPath,
  loadJournal,
  makeWorld,
  OK,
  objectJson,
  P,
  pauseFixtures,
  readJournalText,
  readRunJson,
  recorder,
  rejection,
  resumeFixtures,
  visPath,
  type World,
  writeRunJson,
} from "./helpers.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

const SAME_INPUT_RETRY = `program Same() {
  let esc = new Esc() as "esc"
  let w = new Plain() as "p1"
  let last = "none"
  try (rounds: 2) {
    let d = w.work(note: "same", n: 1)
    last = d.verdict
  } escalate (e) to esc
  let x = w.work(note: "after", n: 9)
  return { last: last, x: x.verdict }
}`;

const esc = {
  async escalate() {
    return { id: "E1", path: "E1.md" };
  },
};

describe("T12 round 3: a caught error retried with the same input (the developer's stated risk)", () => {
  it("PROBE: a forged skip on it never runs a recorded effect twice; it is refused or replays the same effects", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(SAME_INPUT_RETRY);
    const f0 = fake(world, b, {
      "Plain.work": [[{ error: "error_max_turns" }], [{ structured: OK }], [{ usageLimit: true }]],
    });
    const o0 = await api.startRun({
      ...base(world, b, f0.manager),
      args: {},
      runId: "s",
      escalators: { Esc: () => esc },
    });
    expect(o0.exitCode).toBe(75);
    expect(readRunJson(world.root, "s").skip ?? []).toEqual([]);
    const e = checkJournal(readJournalText(world.root, "s"));
    expect(e[2]?.inputHash).toBe(e[3]?.inputHash);
    writeRunJson(world.root, "s", { ...readRunJson(world.root, "s"), skip: [3] });

    const f = fake(world, b, { "Plain.work": [[{ structured: OK }], [{ structured: OK }]] });
    let out: unknown;
    try {
      out = await api.resumeRun({ ...base(world, b, f.manager), runId: "s", escalators: { Esc: () => esc } });
    } catch (err) {
      out = err;
    }
    // Either way only the unrecorded "after" call may reach the driver: the recorded success is never redone.
    expect(f.keys().length).toBeLessThanOrEqual(1);
    for (const r of f.driver.requests) expect(r.prompt).toContain("Note: after");
    if ((out as { status?: string }).status === "finished") {
      expect(out).toMatchObject({ value: { last: "approve", x: "approve" } });
    } else {
      expect((out as { name?: string }).name).toBe("RunError");
    }
    checkJournal(readJournalText(world.root, "s"));
  });

  it("PROBE: the runtime itself never writes a skip for a caught error", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(SAME_INPUT_RETRY);
    const f0 = fake(world, b, {
      "Plain.work": [[{ error: "error_max_turns" }], [{ structured: OK }], [{ error: "error_during_execution" }]],
    });
    const o0 = await api.startRun({
      ...base(world, b, f0.manager),
      args: {},
      runId: "s2",
      escalators: { Esc: () => esc },
    });
    expect(o0).toMatchObject({ status: "failed", exitCode: 1 });
    expect(readRunJson(world.root, "s2").skip).toEqual([5]);
    const f = fake(world, b, { "Plain.work": [[{ structured: OK }]] });
    const out = await api.resumeRun({ ...base(world, b, f.manager), runId: "s2", escalators: { Esc: () => esc } });
    expect(f.keys()).toEqual(["Plain.work"]);
    expect(f.driver.requests[0]?.prompt).toContain("Note: after");
    expect(out).toMatchObject({ status: "finished", value: { last: "approve", x: "approve" } });
  });
});

describe("T12 round 3: checked skip and createdByRun", () => {
  it("PROBE: a duplicated or unordered skip list is refused as corrupt", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.pause);
    const f0 = fake(world, b, {
      "Maker.init": [[]],
      "Maker.work": [[{ structured: OK }], [{ error: "error_during_execution" }]],
    });
    await api.startRun({
      ...base(world, b, f0.manager, recorder().natives),
      args: { dir: visPath(world.scripts) },
      runId: "f",
    });
    writeRunJson(world.root, "f", { ...readRunJson(world.root, "f"), skip: [6, 6] });
    const f = fake(world, b, resumeFixtures());
    const e = await rejection(api.resumeRun({ ...base(world, b, f.manager, recorder().natives), runId: "f" }));
    expect((e as { code?: string }).code).toBe("corrupt");
    expect(f.keys()).toEqual([]);
  });

  it("PROBE: objects a run makes carry createdByRun = that run id", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.pause);
    const f0 = fake(world, b, pauseFixtures());
    await api.startRun({
      ...base(world, b, f0.manager, recorder().natives),
      args: { dir: visPath(world.scripts) },
      runId: "c1",
    });
    expect(objectJson(world.root, "Maker", "m1").createdByRun).toBe("c1");
    expect(objectJson(world.root, "Rec", "r1").createdByRun).toBe("c1");
  });

  it("PROBE: an object with no createdByRun (made outside any run) is never adopted", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.pause);
    const f0 = fake(world, b, pauseFixtures());
    await api.startRun({
      ...base(world, b, f0.manager, recorder().natives),
      args: { dir: visPath(world.scripts) },
      runId: "r1",
    });
    const text = readJournalText(world.root, "r1");
    writeFileSync(journalPath(world.root, "r1"), dropLine(dropLine(dropLine(text, 5), 4), 3), "utf8");
    const oj = join(world.root, ".agents", "Rec", "r1", "object.json");
    const { createdByRun: _c, ...rest } = JSON.parse(readFileSync(oj, "utf8")) as Record<string, unknown>;
    writeFileSync(oj, JSON.stringify(rest, null, 2), "utf8");
    const rec = recorder();
    const f = fake(world, b, resumeFixtures());
    let out: unknown;
    try {
      out = await api.resumeRun({ ...base(world, b, f.manager, rec.natives), runId: "r1" });
    } catch (e) {
      out = e;
    }
    expect((out as { status?: string }).status).not.toBe("finished");
    expect(rec.notes).toEqual([]);
    expect(JSON.parse(readFileSync(oj, "utf8"))).toEqual(rest);
  });

  it("PROBE: an object the resume itself makes is stamped with the same run id", async () => {
    const api = await loadJournal();
    world = makeWorld();
    const b = build(P.news);
    const f0 = fake(world, b, { "Maker.init": [[]], "Maker.work": [] });
    // Kill the run inside the second constructor: the second object is rebuilt live on resume.
    const killer = {
      n: 0,
      async call(c: Parameters<typeof f0.manager.call>[0]) {
        if (c.method === "init" && ++killer.n === 2) throw new Error("simulated kill");
        return f0.manager.call(c);
      },
    };
    const o0 = await api.startRun({ ...base(world, b, killer), args: {}, runId: "n" });
    expect(o0.status).toBe("failed");
    const f = fake(world, b, { "Maker.init": [[]], "Maker.work": [[{ structured: OK }], [{ structured: OK }]] });
    const out = await api.resumeRun({ ...base(world, b, f.manager), runId: "n" });
    expect(out.status).toBe("finished");
    const id = String(
      (
        checkJournal(readJournalText(world.root, "n")).find(
          (e, i) => i > 0 && e.kind === "new" && e.output !== undefined,
        )?.output as { id?: string } | undefined
      )?.id,
    );
    expect(objectJson(world.root, "Maker", id).createdByRun).toBe("n");
  });
});
