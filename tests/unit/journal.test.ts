// T12 developer unit tests: journal parsing edges, the input hash, gate question ids and the interpreter's
// effect hook. The acceptance suite (tests/acceptance/T12) pins the end-to-end behaviour.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type ClassIR, compile, type ProgramIR } from "../../src/compiler/index.js";
import { parseString } from "../../src/language/parse.js";
import { type Effect, runProgram } from "../../src/runtime/interpreter.js";
import {
  gateQuestionId,
  inputHash,
  programHash,
  RunError,
  readJournal,
  resumeRun,
  startRun,
} from "../../src/runtime/journal.js";
import { NativeRegistry } from "../../src/runtime/natives.js";
import type { SessionRunner } from "../../src/session/index.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function tmp(): string {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "t12-unit-")));
  return dir;
}

const H = `sha256:${"a".repeat(64)}`;
const line = (o: Record<string, unknown>) => `${JSON.stringify(o)}\n`;
const entry = (seq: number, extra: Record<string, unknown> = {}) => ({
  v: 1,
  seq,
  iteration: [],
  kind: "native",
  key: "Rec.note",
  object: "r1",
  inputHash: H,
  output: "x",
  at: "2026-11-25T00:00:00.000Z",
  ...extra,
});

function codeOf(f: () => unknown): string | undefined {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(RunError);
    return (e as RunError).code;
  }
  return undefined;
}

describe("readJournal", () => {
  it("a missing journal is empty", () => {
    expect(readJournal(tmp())).toEqual([]);
  });

  it("an empty file and a lone torn line are empty", () => {
    const d = tmp();
    writeFileSync(join(d, "journal.jsonl"), "", "utf8");
    expect(readJournal(d)).toEqual([]);
    writeFileSync(join(d, "journal.jsonl"), JSON.stringify(entry(1)), "utf8");
    expect(readJournal(d)).toEqual([]);
  });

  it("a fault line needs no inputHash but must carry a fatal error", () => {
    const d = tmp();
    const fault = {
      v: 1,
      seq: 2,
      iteration: [],
      kind: "fault",
      key: "ProgramError",
      error: { kind: "ProgramError", message: "m", errors: [] },
      at: "2026-11-25T00:00:00.000Z",
    };
    writeFileSync(join(d, "journal.jsonl"), line(entry(1)) + line(fault), "utf8");
    expect(readJournal(d)).toHaveLength(2);
    const bad = { ...fault, error: { kind: "MaxTurns", message: "m", errors: [] } };
    writeFileSync(join(d, "journal.jsonl"), line(entry(1)) + line(bad), "utf8");
    expect(codeOf(() => readJournal(d))).toBe("corrupt");
  });

  it.each([
    ["a negative iteration index", { iteration: [-1] }],
    ["an unknown field", { extra: 1 }],
    ["v 2", { v: 2 }],
    ["a bad time", { at: "yesterday" }],
    ["an error with no errors list", { output: undefined, error: { kind: "MaxTurns", message: "m" } }],
    ["a short hash", { inputHash: "sha256:abc" }],
  ])("%s is corrupt", (_name, extra) => {
    const d = tmp();
    writeFileSync(join(d, "journal.jsonl"), line(entry(1)) + line(entry(2, extra)), "utf8");
    expect(codeOf(() => readJournal(d))).toBe("corrupt");
  });

  it("a CR before the LF is corrupt (LF-only file)", () => {
    const d = tmp();
    writeFileSync(join(d, "journal.jsonl"), `${JSON.stringify(entry(1))}\r\n`, "utf8");
    expect(codeOf(() => readJournal(d))).toBe("corrupt");
  });
});

describe("input hash and program hash", () => {
  it("ignores key order and undefined fields, but not values", () => {
    const a = inputHash({ kind: "call", key: "A.m", object: "o", args: { x: 1, y: [1, { b: 2, a: 1 }] } });
    const b = inputHash({ kind: "call", key: "A.m", object: "o", args: { y: [1, { a: 1, b: 2 }], x: 1 } });
    expect(a).toBe(b);
    expect(a).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(inputHash({ kind: "call", key: "A.m", object: "p", args: { x: 1 } })).not.toBe(
      inputHash({ kind: "call", key: "A.m", object: "o", args: { x: 1 } }),
    );
    expect(inputHash({ kind: "exec", key: "exec", args: {} })).toBe(
      inputHash({ kind: "exec", key: "exec", object: undefined, args: {} }),
    );
  });

  it("programHash changes with binds", () => {
    const base = { program: { name: "P" }, classes: {}, enums: {} } as never;
    expect(programHash(base)).toBe(programHash({ ...(base as object), binds: {} } as never));
    expect(programHash(base)).not.toBe(programHash({ ...(base as object), binds: { Gate: "AutoGate" } } as never));
  });
});

describe("gate question ids", () => {
  it("name the gate object and the iteration path", () => {
    expect(gateQuestionId("owner", [])).toBe("owner@[]");
    expect(gateQuestionId("g1", [0])).toBe("g1@[0]");
    expect(gateQuestionId("g1", [0, 2])).toBe("g1@[0,2]");
  });
});

describe("the interpreter's effect hook", () => {
  const SRC = `agent Rec {
  native note(x: text) -> text
}
program P() {
  let r = new Rec() as "r1"
  let a = r.note(x: "hi")
  return a
}`;

  function built(): { program: ProgramIR; classes: Record<string, ClassIR> } {
    const { ast, diagnostics } = parseString(SRC, "u.ult");
    expect(diagnostics).toEqual([]);
    const r = compile(ast, { package: "unit" });
    return { program: r.program as ProgramIR, classes: Object.fromEntries(r.classes.map((c) => [c.name, c])) };
  }
  const runner: SessionRunner = {
    async call() {
      throw new Error("no session call expected");
    },
  };

  it("sees every effect with its key, object and args, and may replace the result", async () => {
    const root = tmp();
    const b = built();
    const natives = new NativeRegistry();
    natives.register("Rec", "note", (_s, a) => a.x);
    const seen: Effect[] = [];
    const out = await runProgram({
      ...b,
      enums: {},
      args: {},
      root,
      runDir: join(root, "run"),
      runner,
      natives,
      effects: {
        async run(e, live) {
          seen.push(e);
          const v = await live();
          return e.kind === "native" ? `${String(v)}!` : v;
        },
      },
    });
    expect(seen.map((e) => [e.kind, e.key, e.object])).toEqual([
      ["new", "Rec", undefined],
      ["native", "Rec.note", "r1"],
    ]);
    expect(seen[0]?.args).toEqual({ args: {}, id: "r1" });
    expect(seen[1]?.args).toEqual({ x: "hi" });
    expect(out.value).toBe("hi!");
  });

  it("a replayed error gets the call site again", async () => {
    const root = tmp();
    const b = built();
    const natives = new NativeRegistry();
    natives.register("Rec", "note", (_s, a) => a.x);
    const err = await runProgram({
      ...b,
      enums: {},
      args: {},
      root,
      runDir: join(root, "run"),
      runner,
      natives,
      effects: {
        async run(e, live) {
          if (e.kind === "native") throw Object.assign(new Error("boom"), { kind: "MaxTurns" });
          return live();
        },
      },
    }).then(
      () => ({}) as { kind?: string; call?: unknown },
      (e: unknown) => e as { kind?: string; call?: unknown },
    );
    expect(err.kind).toBe("MaxTurns");
    expect(err.call).toEqual({ className: "Rec", method: "note", objectId: "r1" });
  });

  it("a stale lock (dead pid) is taken over; the resume replays and leaves no lock behind", async () => {
    const root = tmp();
    const b = built();
    const natives = () => {
      const n = new NativeRegistry();
      n.register("Rec", "note", (_s, a) => a.x);
      return n;
    };
    const o0 = await startRun({ ...b, enums: {}, args: {}, root, runner, natives: natives(), runId: "s" });
    expect(o0).toMatchObject({ status: "finished", recorded: 2 });
    const runDir = join(root, ".ultron", "runs", "s");
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(runDir, "run.json"), JSON.stringify({ ...run, status: "failed" }), "utf8");
    mkdirSync(join(runDir, "run.lock"));
    writeFileSync(join(runDir, "run.lock", "owner.json"), JSON.stringify({ pid: 2 ** 30, createdAt: "x" }), "utf8");
    const o1 = await resumeRun({ ...b, enums: {}, root, runner, natives: natives(), runId: "s" });
    expect(o1).toMatchObject({ status: "finished", replayed: 2, recorded: 0, value: "hi" });
    expect(existsSync(join(runDir, "run.lock"))).toBe(false);
  });

  async function lostNewLine(edit: (o: Record<string, unknown>) => Record<string, unknown>) {
    const root = tmp();
    const b = built();
    const natives = () => {
      const n = new NativeRegistry();
      n.register("Rec", "note", (_s, a) => a.x);
      return n;
    };
    await startRun({ ...b, enums: {}, args: {}, root, runner, natives: natives(), runId: "a" });
    const runDir = join(root, ".ultron", "runs", "a");
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(runDir, "run.json"), JSON.stringify({ ...run, status: "failed" }), "utf8");
    writeFileSync(join(runDir, "journal.jsonl"), "", "utf8");
    const oj = join(root, ".agents", "Rec", "r1", "object.json");
    writeFileSync(oj, JSON.stringify(edit(JSON.parse(readFileSync(oj, "utf8")) as Record<string, unknown>)), "utf8");
    return resumeRun({ ...b, enums: {}, root, runner, natives: natives(), runId: "a" });
  }

  it("a lost `new` line adopts the object when object.json matches", async () => {
    const out = await lostNewLine((o) => o);
    expect(out).toMatchObject({ status: "finished", recorded: 2, value: "hi" });
  });

  it("a lost `new` line whose object.json no longer matches fails closed (diverged)", async () => {
    const e = await lostNewLine((o) => ({ ...o, classHash: "0".repeat(64) })).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RunError);
    expect((e as RunError).code).toBe("diverged");
    expect((e as RunError).message).toContain("Rec/r1");
  });

  it("new objects record the run that made them (createdByRun), next to T09's fields", async () => {
    await lostNewLine((o) => {
      expect(o).toMatchObject({ class: "Rec", id: "r1", createdByRun: "a" });
      expect(typeof o.classHash).toBe("string");
      return o;
    });
  });

  it("an object another run made (or with no createdByRun) is never adopted: diverged", async () => {
    for (const edit of [
      (o: Record<string, unknown>) => ({ ...o, createdByRun: "other" }),
      ({ createdByRun: _r, ...o }: Record<string, unknown>) => o,
    ]) {
      const e = await lostNewLine(edit).catch((x: unknown) => x);
      expect((e as RunError).code).toBe("diverged");
      expect((e as RunError).message).toContain("Rec/r1");
      rmSync(dir as string, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it("a run.json skip naming a line that is not an uncaught error is corrupt", async () => {
    const root = tmp();
    const b = built();
    const natives = new NativeRegistry();
    natives.register("Rec", "note", (_s, a) => a.x);
    await startRun({ ...b, enums: {}, args: {}, root, runner, natives, runId: "k" });
    const runDir = join(root, ".ultron", "runs", "k");
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(runDir, "run.json"), JSON.stringify({ ...run, status: "failed", skip: [2] }), "utf8");
    const e = await resumeRun({ ...b, enums: {}, root, runner, natives, runId: "k" }).catch((x: unknown) => x);
    expect((e as RunError).code).toBe("corrupt");
    expect((e as RunError).message).toContain("2");
  });
});
