// T25 developer unit tests: edges of the wave 6 research follow-ups the acceptance suite does not pin.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { type ClassIR, compile, type ProgramIR } from "../../src/compiler/index.js";
import { writeEscalationDoc } from "../../src/escalation/doc.js";
import { parseString } from "../../src/language/parse.js";
import * as execMod from "../../src/runtime/exec.js";
import { runProgram } from "../../src/runtime/interpreter.js";
import { NativeRegistry } from "../../src/runtime/natives.js";
import * as objects from "../../src/runtime/objects.js";
import { acquireSnapshotHelper, descendantsIn, releaseSnapshotHelper } from "../../src/runtime/procs.js";
import { UltronError } from "../../src/runtime/values.js";
import type { SessionRunner } from "../../src/session/index.js";
import { lineReader } from "../../src/std/lines.js";
import * as gates from "../../src/std/natives.js";

const DECLS = `enum Tone { plain, formal }
enum Verdict { approve, changes, reject, sendBack }
enum Choice { approve, skip }
agent Rec {
  native note(x: text) -> text
}
interface Escalator { }
agent Esc implements Escalator { }
`;

function build(program: string): { program: ProgramIR; classes: Record<string, ClassIR> } {
  const { ast, diagnostics } = parseString(`${DECLS}\n${program}`, "u.ult");
  expect(diagnostics).toEqual([]);
  const r = compile(ast, { package: "unit" });
  return { program: r.program as ProgramIR, classes: Object.fromEntries(r.classes.map((c) => [c.name, c])) };
}

const noRunner: SessionRunner = {
  async call() {
    throw new Error("no session call expected");
  },
};

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function temp(prefix = "t25-unit-"): string {
  const r = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(r);
  return r;
}

async function run(program: string, args: Record<string, unknown> = {}, natives?: NativeRegistry) {
  const b = build(program);
  const root = temp();
  const runDir = join(root, ".ultron", "runs", "u");
  mkdirSync(runDir, { recursive: true });
  return runProgram({
    program: b.program,
    classes: b.classes,
    enums: {
      Tone: ["plain", "formal"],
      Verdict: ["approve", "changes", "reject", "sendBack"],
      Choice: ["approve", "skip"],
    },
    args,
    root,
    runDir,
    runner: noRunner,
    ...(natives ? { natives } : {}),
    escalators: {
      Esc: () => ({ escalate: async () => ({ id: "E1", path: join(runDir, "E1.md") }) }),
    },
  });
}

async function failure(p: Promise<unknown>): Promise<UltronError> {
  const e = await p.then(
    () => expect.fail("expected the run to fail"),
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(UltronError);
  return e as UltronError;
}

describe("T25 enums (unit)", () => {
  it("parses a qualified case label into the IR as Enum.value text", () => {
    const b = build(`program P(v: Verdict) {
  match v {
    Verdict.approve => { return 1 }
    _ => { return 2 }
  }
}`);
    const m = b.program.body[0] as { kind: string; cases: { value?: string }[] };
    expect(m.cases[0]?.value).toBe("Verdict.approve");
  });

  it("a variable named like an enum (let or for) is a ProgramError naming the enum (round 2)", async () => {
    const e1 = await failure(
      run(`program P() {
  let Tone = { plain: 5 }
  return Tone.plain
}`),
    );
    expect(e1.kind).toBe("ProgramError");
    expect(e1.message).toContain("enum Tone");
    const e2 = await failure(
      run(
        `program P(xs: text[]) {
  for Choice in xs { }
  return 1
}`,
        { xs: ["a"] },
      ),
    );
    expect(e2.message).toContain("enum Choice");
  });

  it("a qualified case label of an unknown enum is a ProgramError", async () => {
    const b = `program P(v: Verdict) {
  match v {
    Nope.approve => { return 1 }
    _ => { return 2 }
  }
}`;
    const e = await failure(run(b, { v: "approve" }));
    expect(e.kind).toBe("ProgramError");
    expect(e.message).toContain("Nope");
  });

  it("a fn param or the escalate name that shadows an enum value is a ProgramError", async () => {
    const fnShadow = `program P() {
  fn f(skip: text) -> text { return skip }
  return f(skip: "x")
}`;
    const e1 = await failure(run(fnShadow));
    expect(e1.message).toContain("Choice.skip");
    const escShadow = `program P() {
  let esc = new Esc()
  try { raise Rejected("x") } escalate (plain) to esc
  return 1
}`;
    const e2 = await failure(run(escShadow));
    expect(e2.message).toContain("Tone.plain");
  });

  it("an ambiguous bare match subject is a ProgramError too", async () => {
    const e = await failure(
      run(`program P() {
  match approve {
    _ => { return 1 }
  }
}`),
    );
    expect(e.message).toContain("Choice.approve");
  });
});

describe("T25 raisedAs (unit)", () => {
  it("the handler's e has no raisedAs key for an allowed kind", async () => {
    const out = await run(`program P() {
  let esc = new Esc()
  let k = "none"
  try { raise CommandFailed("x") } escalate (e) to esc { k = e }
  return k
}`);
    // T27: e also names the escalation it filed (id, path); still no raisedAs key.
    expect(out.value).toEqual({ kind: "CommandFailed", message: "x", id: "E1", path: expect.any(String) });
  });

  it("the escalation body names the raised kind", async () => {
    const runDir = temp();
    const r = await writeEscalationDoc({
      runDir,
      className: "P",
      method: "raise",
      kind: "Raised",
      raisedAs: "Oops",
      rounds: [],
      lastErrors: ["x"],
    });
    expect(readFileSync(r.path, "utf8")).toContain("raised as `Oops`");
  });
});

describe("T25 native ctx (unit)", () => {
  it("invoke without a ctx gives the impl {iteration: []}; a ctx is copied, not shared", async () => {
    const b = build("program P() { return 1 }");
    const reg = new NativeRegistry();
    const seen: unknown[] = [];
    reg.register("Rec", "note", (_s, a, ctx) => {
      seen.push(ctx);
      return a.x;
    });
    const self = { class: "Rec", id: "r", dir: temp(), sessionId: null };
    await reg.invoke(b.classes.Rec as ClassIR, self, "note", { x: "a" });
    const it = [1];
    await reg.invoke(b.classes.Rec as ClassIR, self, "note", { x: "a" }, { iteration: it });
    it.push(9);
    expect(seen).toEqual([{}, { iteration: [1] }]);
  });

  it("questionId ignores non-integer path entries by refusing them", () => {
    expect(gates.questionId({ class: "HumanGate", id: "g" }, [0, 1])).toBe("g@[0,1]");
    expect(() => gates.questionId({ class: "HumanGate", id: "g" }, [1.5])).toThrow();
  });
});

describe("T25 LineReader.drop (unit)", () => {
  it("drops buffered lines and unread stream data, then reads new lines", async () => {
    const s = new PassThrough();
    s.write("a\nb\n");
    const r = lineReader(s);
    expect(await r.next()).toBe("a");
    s.write("c\n");
    await new Promise((x) => setImmediate(x));
    r.drop();
    s.write("d\n");
    expect(await r.next()).toBe("d");
  });
});

describe("T25 locks (unit)", () => {
  function lock(owner: unknown, old = false): string {
    const dir = join(temp(), ".lock-x");
    mkdirSync(dir);
    const f = join(dir, "owner.json");
    writeFileSync(f, JSON.stringify(owner), "utf8");
    if (old) {
      const t = new Date(Date.now() - 60 * 60_000);
      utimesSync(f, t, t);
      utimesSync(dir, t, t);
    }
    return dir;
  }

  it("another host's lock is never stale, even with no pid and older than the grace", async () => {
    expect(await objects.lockIsStale(lock({ host: "elsewhere" }, true))).toBe(false);
  });

  it("a T23-era lock (no host, no startedAt) with this live pid holds", async () => {
    expect(await objects.lockIsStale(lock({ pid: process.pid, createdAt: new Date().toISOString() }))).toBe(false);
  });

  it("a host that is not text fails closed", async () => {
    expect(await objects.lockIsStale(lock({ pid: 999999999, host: 7 }))).toBe(false);
  });

  it("lockOwner is cheap and stable across calls (no process per new)", async () => {
    const a = await objects.lockOwner();
    const b = await objects.lockOwner();
    expect(a.startedAt).toBe(b.startedAt);
    expect(a.host).toBe(hostname());
  });
});

describe("T25 snapshotTree (unit)", () => {
  it("lists a live child of this process; a dead pid has none", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 300));
      const snap = await execMod.snapshotTree(process.pid);
      expect(snap).toContain(child.pid);
      expect(snap).not.toContain(process.pid);
      expect(await execMod.snapshotTree(0x7ffffff0)).toEqual([]);
    } finally {
      child.kill("SIGKILL");
    }
  }, 30_000);

  it.runIf(process.platform === "win32")(
    "the shared helper is one per process, serves many listings, and closes when idle (round 2)",
    async () => {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
      const a = acquireSnapshotHelper();
      const b = acquireSnapshotHelper();
      try {
        expect(b).toBe(a);
        const end = Date.now() + 20_000;
        while (!a.ready && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
        expect(a.ready).toBe(true);
        const t = Date.now();
        const [l1, l2] = await Promise.all([a.take(), a.take()]);
        expect(Date.now() - t).toBeLessThan(3_000);
        expect(descendantsIn(l1, process.pid)).toContain(child.pid);
        expect(l2).toEqual(l1);
        expect(a.ready).toBe(true);
        expect(descendantsIn(await a.take(), process.pid)).toContain(child.pid);
      } finally {
        releaseSnapshotHelper();
        releaseSnapshotHelper();
        child.kill("SIGKILL");
      }
      const end = Date.now() + 10_000;
      while (!a.closed && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
      expect(a.closed, "closed after the idle time").toBe(true);
      const c = acquireSnapshotHelper();
      expect(c).not.toBe(a);
      releaseSnapshotHelper();
    },
    30_000,
  );
});
