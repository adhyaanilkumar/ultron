// Wave 7 integration unit tests (T12 journal x T13 parallel for x T25 question ids, decision 37): a gate
// asked inside a `parallel for` journals `<gate id>@[i]` (the same string HumanGate prints), a pause records
// the open questions, and a resume replays answered ones and re-asks the open ones in iteration order.
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type ClassIR, compile, type ProgramIR } from "../../src/compiler/index.js";
import { parseString } from "../../src/language/parse.js";
import { gateQuestionId, readJournal, resumeRun, startRun } from "../../src/runtime/journal.js";
import { NativeRegistry } from "../../src/runtime/natives.js";
import type { SessionRunner } from "../../src/session/index.js";
import { GatePaused, questionId } from "../../src/std/natives.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const SRC = `package unit
enum Verdict { approve, changes, reject, sendBack }
type Decision {
  verdict: Verdict
  comment: text
}
interface Gate {
  approve(ask: text) -> Decision
}
agent StubG implements Gate {
  native approve(ask: text) -> Decision
}
program P(xs: text[]) {
  let g = new StubG() as "g1"
  let out = []
  parallel for x in xs (max: 2) {
    let d = g.approve(ask: x)
  }
  return "done"
}
`;

function built(): { program: ProgramIR; classes: Record<string, ClassIR> } {
  const { ast, diagnostics } = parseString(SRC, "w7g.vis");
  expect(diagnostics).toEqual([]);
  const r = compile(ast, { package: "unit" });
  return { program: r.program as ProgramIR, classes: Object.fromEntries(r.classes.map((c) => [c.name, c])) };
}

const noRunner: SessionRunner = {
  async call() {
    throw new Error("no session call expected");
  },
};
const turn = () => new Promise<void>((r) => setImmediate(r));
const ENUMS = { Verdict: ["approve", "changes", "reject", "sendBack"] };

/** A gate that records each question id it is asked (built like HumanGate's) and answers or pauses. */
function gate(answer: (ask: string) => "approve" | "pause") {
  const asked: string[] = [];
  const reg = new NativeRegistry();
  reg.register("StubG", "approve", async (self, a, ctx) => {
    const id = questionId(self, ctx?.iteration ?? []);
    asked.push(id);
    await turn();
    if (answer(String(a.ask)) === "pause") throw new GatePaused(String(a.ask), undefined, "EOF", id);
    return { verdict: "approve", comment: id };
  });
  return { reg, asked };
}

describe("wave 7: gate question ids reach the journal and drive resume (decision 37)", () => {
  it("journals g1@[0] and g1@[1]; a resume replays the answered one and re-asks the open one", async () => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), "w7g-unit-")));
    const b = built();
    const first = gate((ask) => (ask === "a" ? "pause" : "approve"));
    const o1 = await startRun({
      ...b,
      enums: ENUMS,
      args: { xs: ["a", "b"] },
      root: dir,
      runner: noRunner,
      natives: first.reg,
      runId: "g",
    });
    expect(o1).toMatchObject({ status: "paused", exitCode: 75 });
    expect(first.asked).toEqual(["g1@[0]", "g1@[1]"]);
    const runDir = join(dir, ".ultron", "runs", "g");
    const gates = readJournal(runDir).filter((e) => e.key === "StubG.approve");
    expect(gates.map((e) => [e.question, e.output])).toEqual([["g1@[1]", { verdict: "approve", comment: "g1@[1]" }]]);
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as { pending?: string[] };
    expect(run.pending).toEqual(["g1@[0]"]);
    // T12's fallback id and T25's are one string.
    expect(gateQuestionId("g1", [0])).toBe(questionId({ class: "StubG", id: "g1" }, [0]));

    const second = gate(() => "approve");
    const o2 = await resumeRun({ ...b, enums: ENUMS, root: dir, runner: noRunner, natives: second.reg, runId: "g" });
    expect(o2).toMatchObject({ status: "finished", value: "done" });
    expect(second.asked).toEqual(["g1@[0]"]);
  });

  it("two open questions paused out of order are re-asked in iteration order", async () => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), "w7g-unit-")));
    const b = built();
    const first = gate(() => "pause");
    const o1 = await startRun({
      ...b,
      enums: ENUMS,
      args: { xs: ["a", "b"] },
      root: dir,
      runner: noRunner,
      natives: first.reg,
      runId: "h",
    });
    expect(o1).toMatchObject({ status: "paused", exitCode: 75 });
    const run = JSON.parse(readFileSync(join(dir, ".ultron", "runs", "h", "run.json"), "utf8")) as {
      pending?: string[];
    };
    expect([...(run.pending ?? [])].sort()).toEqual(["g1@[0]", "g1@[1]"]);
    const second = gate(() => "approve");
    const o2 = await resumeRun({ ...b, enums: ENUMS, root: dir, runner: noRunner, natives: second.reg, runId: "h" });
    expect(o2).toMatchObject({ status: "finished" });
    expect(second.asked).toEqual(["g1@[0]", "g1@[1]"]);
    const gates = readJournal(join(dir, ".ultron", "runs", "h")).filter((e) => e.key === "StubG.approve");
    expect(gates.map((e) => e.question).sort()).toEqual(["g1@[0]", "g1@[1]"]);
  });
});
