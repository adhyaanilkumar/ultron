// Wave 7 integration unit tests (T12 journal x T13 parallel for): a resumed run replays each iteration's
// effects by its own iteration path, and a replayed prompt call neither runs a session nor hands a session id
// to the live call queued behind it on the same object. No sleeps: held natives are released by the test.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type ClassIR, compile, type ProgramIR } from "../../src/compiler/index.js";
import { parseString } from "../../src/language/parse.js";
import { readJournal, resumeRun, startRun } from "../../src/runtime/journal.js";
import { NativeRegistry } from "../../src/runtime/natives.js";
import { type SessionCall, SessionError, type SessionResult, type SessionRunner } from "../../src/session/index.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function tmp(): string {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "w7-unit-")));
  return dir;
}

const SRC = `package unit
type Out {
  ok: bool
  note: text
}
agent Rec {
  native note(x: text) -> text
  native mark(x: text) -> text
}
agent Doer {
  model: "haiku"
  tools: ["Read"]
  prompt: """p"""
  work(x: text) -> Out """do {{x}}"""
}
`;

function built(program: string): { program: ProgramIR; classes: Record<string, ClassIR> } {
  const { ast, diagnostics } = parseString(`${SRC}\n${program}`, "w7.ult");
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

/** Marks a run failed so resumeRun takes it up again (as a crash would leave it). */
function markFailed(root: string, runId: string): void {
  const file = join(root, ".ultron", "runs", runId, "run.json");
  const run = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...run, status: "failed" }), "utf8");
}

describe("wave 7: resume replays parallel for iterations by iteration path", () => {
  const PROGRAM = `program P(xs: text[]) {
  let r = new Rec() as "r1"
  parallel for x in xs (max: 3) {
    let y = r.note(x: x)
    r.mark(x: y)
  }
  return "done"
}`;

  it("each iteration's journal lines carry its path, and a resume feeds each iteration its own results", async () => {
    const root = tmp();
    const b = built(PROGRAM);
    const gates = new Map<string, () => void>();
    const first = new NativeRegistry();
    first.register("Rec", "note", async (_s, a, ctx) => {
      await new Promise<void>((r) => gates.set(String(a.x), r));
      return `${String(a.x)}@${JSON.stringify(ctx?.iteration ?? null)}`;
    });
    first.register("Rec", "mark", (_s, a) => a.x);
    const run = startRun({
      ...b,
      enums: {},
      args: { xs: ["a", "b", "c"] },
      root,
      runner: noRunner,
      natives: first,
      runId: "p",
    });
    while (gates.size < 3) await turn();
    // Finish in reverse order, so journal order differs from iteration order.
    for (const x of ["c", "b", "a"]) {
      gates.get(x)?.();
      for (let i = 0; i < 20; i++) await turn();
    }
    expect(await run).toMatchObject({ status: "finished", value: "done" });

    const lines = readJournal(join(root, ".ultron", "runs", "p"));
    const notes = lines.filter((e) => e.kind === "native" && e.key === "Rec.note");
    expect(notes.map((e) => e.output)).toEqual(["c@[2]", "b@[1]", "a@[0]"]);
    expect(notes.map((e) => e.iteration)).toEqual([[2], [1], [0]]);
    for (const e of lines.filter((l) => l.key === "Rec.mark")) {
      expect(e.output, "mark gets its own iteration's note result").toBe(
        `${"abc"[e.iteration[0] as number]}@${JSON.stringify(e.iteration)}`,
      );
    }

    markFailed(root, "p");
    const never = new NativeRegistry();
    never.register("Rec", "note", () => {
      throw new Error("a replayed note must not run");
    });
    never.register("Rec", "mark", () => {
      throw new Error("a replayed mark must not run");
    });
    // mark's args hold note's replayed output: a result fed to the wrong iteration would change its input
    // hash and the resume would refuse it as diverged.
    const out = await resumeRun({ ...b, enums: {}, root, runner: noRunner, natives: never, runId: "p" });
    expect(out).toMatchObject({ status: "finished", value: "done", recorded: 0 });
    expect(out.replayed).toBe(7);
  });
});

describe("wave 7: a replayed prompt call takes no session", () => {
  const PROGRAM = `program P(xs: text[]) {
  let w = new Doer() as "w1"
  parallel for x in xs (max: 2) {
    w.work(x: x)
  }
  return "done"
}`;

  it("the replayed call runs no session; the live call queued on the same object resumes the saved session", async () => {
    const root = tmp();
    const b = built(PROGRAM);
    const calls: SessionCall[] = [];
    let limited = true;
    const runner: SessionRunner = {
      async call(c: SessionCall): Promise<SessionResult> {
        calls.push(structuredClone(c));
        if (c.args.x === "b" && limited) throw new SessionError("UsageLimit", "plan limit");
        return {
          sessionId: `s-${calls.length}`,
          subtype: "success",
          structured: { ok: true, note: String(c.args.x) },
          errors: [],
          costUsd: 0,
          turns: 1,
        };
      },
    };
    const o0 = await startRun({
      ...b,
      enums: {},
      args: { xs: ["a", "b"] },
      root,
      runner,
      runId: "q",
      allowApiKey: true,
    });
    expect(o0).toMatchObject({ status: "paused", exitCode: 75 });
    expect(calls.map((c) => [c.args.x, c.iteration, c.sessionId])).toEqual([
      ["a", [0], undefined],
      ["b", [1], "s-1"],
    ]);

    limited = false;
    calls.length = 0;
    const o1 = await resumeRun({ ...b, enums: {}, root, runner, runId: "q", allowApiKey: true });
    expect(o1).toMatchObject({ status: "finished", value: "done" });
    // Only b runs live; a is replayed from the journal and makes no session call.
    expect(calls.map((c) => [c.args.x, c.iteration])).toEqual([["b", [1]]]);
    // b resumes the session a really made (saved in object.json), not one the replay invented.
    expect(calls[0]?.sessionId).toBe("s-1");
  });
});
