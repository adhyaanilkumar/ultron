// T11 round 1 verification (independent tester): adversarial probes past the round-0 acceptance tests.
// Each test says REAL GAP (fails until fixed) or PROBE (passes; documents behaviour, some with an advisory).
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ERROR_KINDS } from "../../../src/escalation/index.js";
import type { FakeStep } from "../../../src/session/index.js";
import {
  buildProgram,
  fake,
  loadInterpreter,
  makeWorld,
  noRunner,
  options,
  readLog,
  recorder,
  rejection,
  stubEscalator,
  type World,
  writeScripts,
} from "./helpers.js";
import { P } from "./programs.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

const OK = { verdict: "approve", comment: "c" };
const KINDS = ERROR_KINDS as readonly string[];

describe("T11 round 1: REAL GAP", () => {
  it("REAL GAP: member access on a package-qualified doc ref (vis://t11.Doer/...) reads the frontmatter", async () => {
    // spec 3.3 / REF_PATTERN allow a package-qualified class, and T10's checkDocRef accepts it (it takes the
    // last dotted segment). The interpreter's DOC_REF only takes a bare class, so a ref the contract check
    // accepted cannot be read.
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.docAccess);
    const steps: FakeStep[] = [
      { tool: "Write", input: { file_path: "public/note.md", content: "---\nstatus: formal\n---\nbody\n" } },
      { structured: "vis://t11.Doer/d1/public/note.md" },
    ];
    const f = fake(world, built, { "Doer.write": [steps] });
    const out = await api.runProgram(options(world, built, f.manager));
    expect(out.value).toBe("formal");
  });
});

describe("T11 round 1: probes (pass)", () => {
  it("PROBE: an unchecked fn arg of the wrong type is still refused by the method contract, with no request", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(`program P() {
  fn go(w: Doer, n: number) -> Decision { return w.work(note: "x", n: n) }
  let w = new Doer()
  return go(w: w, n: "not a number")
}`);
    const f = fake(world, built, { "Doer.work": [[{ structured: OK }]] });
    const e = await rejection(api.runProgram(options(world, built, f.manager)));
    expect(e.kind).toBe("ContractViolation");
    expect(f.driver.requests).toHaveLength(0);
  });

  it("PROBE (advisory): a program bug inside try is fatal, not retried or escalated; its kind is not an ErrorKind", async () => {
    // Spec 4: the try row retries "an error"; the ErrorKind list is closed, so treating program bugs
    // (unknown names) as fatal is a defensible reading. T16 must map ProgramError/LimitExceeded/Internal to exit 1.
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(`program P() {
  let r = new Rec()
  let esc = new StubEsc()
  try (rounds: 3) {
    r.count(n: round)
    return nope
  } escalate (e) to esc
  return "after"
}`);
    const rec = recorder();
    const stub = stubEscalator();
    const e = await rejection(
      api.runProgram(options(world, built, noRunner(), { natives: rec.natives, escalators: { StubEsc: () => stub } })),
    );
    expect(rec.counts).toEqual([1]);
    expect(stub.calls).toHaveLength(0);
    expect(e.kind).toBe("ProgramError");
    expect(KINDS).not.toContain(e.kind);
  });

  it("PROBE: recursion up to a large depth limit (3000) ends with LimitExceeded, not a stack overflow", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.recurseForever);
    const e = await rejection(api.runProgram(options(world, built, noRunner(), { limits: { maxCallDepth: 3000 } })));
    expect(e).not.toBeInstanceOf(RangeError);
    expect(e.message).toMatch(/depth/i);
    expect(e.message).not.toMatch(/call stack/i);
  }, 60_000);

  it("PROBE: a 200k-item list and a 5 MB string flow through for, fn and match error messages", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(`program P(xs: text[], big: text) {
  fn id(s: text) -> text { return s }
  let last = "none"
  for x in xs { last = x }
  let b = id(s: big)
  match b { plain => { return last } }
}`);
    const xs = Array.from({ length: 200_000 }, (_, i) => `item${i}`);
    const big = "z".repeat(5_000_000);
    const started = Date.now();
    const e = await rejection(api.runProgram(options(world, built, noRunner(), { args: { xs, big } })));
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(e.message.length).toBeLessThan(2000);
  }, 60_000);

  it("PROBE: the exec timeout kills the whole process tree (no orphan grandchild)", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const dir = join(world.workspace, "scripts");
    writeScripts(dir);
    writeFileSync(
      join(dir, "parent.cjs"),
      "require('node:child_process').spawn(process.execPath, ['sleeper.cjs'], { stdio: 'inherit' }); setInterval(() => {}, 1000);\n",
      "utf8",
    );
    const built = buildProgram(`program X(dir: text) {
  return exec(cmd: "node parent.cjs", cwd: dir, timeout: "1s")
}`);
    const out = await api.runProgram(options(world, built, noRunner(), { args: { dir } }));
    expect((out.value as { exitCode: number }).exitCode).not.toBe(0);
    await new Promise((r) => setTimeout(r, 4000));
    expect(existsSync(join(dir, "late.txt"))).toBe(false);
  }, 30_000);

  it("PROBE: exec quotes and redirection stay literal args", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const dir = join(world.workspace, "scripts");
    writeScripts(dir);
    const built = buildProgram(`program X(dir: text) {
  return exec(cmd: "node args.cjs 'a b' 2>err.txt <in.txt ^& ; rm -rf /", cwd: dir, timeout: "30s")
}`);
    const out = await api.runProgram(options(world, built, noRunner(), { args: { dir } }));
    const log = readLog((out.value as { log: string }).log).text;
    for (const a of ["'a", "b'", "2>err.txt", "<in.txt", "^&", ";", "rm", "-rf", "/"]) {
      expect(log).toContain(JSON.stringify(a));
    }
    expect(existsSync(join(dir, "err.txt"))).toBe(false);
  });

  it("PROBE (advisory): on Windows a .cmd shim (npm) cannot start without a shell: nonzero exit, no crash", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(`program X(dir: text) {
  let r = exec(cmd: "npm --version", cwd: dir, timeout: "30s")
  return r.exitCode
}`);
    const out = await api.runProgram(options(world, built, noRunner(), { args: { dir: world.workspace } }));
    if (process.platform === "win32") expect(out.value).not.toBe(0);
    else expect(typeof out.value).toBe("number");
  }, 30_000);

  it("PROBE: --bind to an abstract class that implements the interface is refused with no request", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(`abstract agent AbsWorker implements Worker {
  model: "haiku"
  tools: ["Read"]
  abstract work(note: text, n: number) -> Decision
}
${P.bindWorker}`);
    const f = fake(world, built, {});
    await rejection(api.runProgram(options(world, built, f.manager, { binds: { Worker: "AbsWorker" } })));
    expect(f.driver.requests).toHaveLength(0);
    expect(existsSync(join(world.root, ".agents", "AbsWorker"))).toBe(false);
  });

  it("PROBE: --bind of a class name to another class (not an interface) is refused", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.resume);
    const f = fake(world, built, {});
    await rejection(api.runProgram(options(world, built, f.manager, { binds: { Doer: "Lazy" } })));
    expect(f.driver.requests).toHaveLength(0);
  });

  it("PROBE: match on plain text and on a number uses the case name, then _", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(`program P(s: text, n: number) {
  let a = "none"
  match s { plain => { a = "P" } _ => { a = "D" } }
  let b = "none"
  match n { plain => { b = "P" } _ => { b = "D" } }
  return { a: a, b: b }
}`);
    const out = await api.runProgram(options(world, built, noRunner(), { args: { s: "plain", n: 1 } }));
    expect(out.value).toEqual({ a: "P", b: "D" });
  });

  it("PROBE: each escalation round records its own error; every escalated kind is an ErrorKind", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.tryWork);
    const f = fake(world, built, {
      "Doer.work": [
        [{ error: "error_max_turns" }],
        [{ error: "error_max_budget_usd" }],
        [{ error: "error_during_execution" }],
      ],
    });
    const stub = stubEscalator();
    await api.runProgram(options(world, built, f.manager, { escalators: { StubEsc: () => stub } }));
    const call = stub.calls[0];
    expect(call?.rounds.map((r) => r.error.split(":")[0])).toEqual(["MaxTurns", "Budget", "ApiError"]);
    expect(KINDS).toContain(call?.kind);
    expect(call?.kind).toBe("ApiError");
    for (const r of call?.rounds ?? []) expect(r.did.length).toBeGreaterThan(0);
  });

  it("PROBE: an agent cannot write its own object.json, so the saved session id stays the runtime's", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.resume);
    const tamper: FakeStep = { tool: "Write", input: { file_path: "object.json", content: '{"sessionId":"evil"}' } };
    const f = fake(world, built, { "Doer.work": [[tamper, { structured: OK }], [{ structured: OK }]] });
    await api.runProgram(options(world, built, f.manager));
    expect(f.driver.requests[1]?.options.resume).not.toBe("evil");
    const dir = join(world.root, ".agents", "Doer");
    const id = readdirSync(dir).find((n) => !n.startsWith(".")) as string;
    const obj = JSON.parse(readFileSync(join(dir, id, "object.json"), "utf8")) as Record<string, unknown>;
    expect(obj.sessionId).toBe(f.driver.requests[1]?.options.resume);
    expect(obj.classHash).toBeTypeOf("string");
    expect(obj.class).toBe("Doer");
  });

  it("PROBE: a corrupted object.json between calls makes the next call fail closed (no crash, no resume)", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(`program P() {
  let r = new Rec()
  let w = new Doer() as "w1"
  w.work(note: "a", n: 1)
  r.note(x: "between")
  w.work(note: "b", n: 2)
  return "ok"
}`);
    const rec = recorder();
    const root = world.root;
    const f = fake(world, built, { "Doer.work": [[{ structured: OK }], [{ structured: OK }]] });
    const notes = rec.notes;
    const origPush = notes.push.bind(notes);
    notes.push = (...items: string[]) => {
      writeFileSync(join(root, ".agents", "Doer", "w1", "object.json"), "not json", "utf8");
      return origPush(...items);
    };
    const e = await rejection(api.runProgram(options(world, built, f.manager, { natives: rec.natives })));
    expect(typeof e.kind).toBe("string");
    expect(f.driver.requests).toHaveLength(1);
  });

  it("PROBE (updated round 2): raise UsageLimit from user code becomes Raised, so try catches it (no fake pause)", async () => {
    // Orchestrator decision (round 2): user code may raise only Rejected, CommandFailed and Raised.
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(`program P() {
  let esc = new StubEsc()
  try (rounds: 2) { raise UsageLimit("fake") } escalate (e) to esc
  return "after"
}`);
    const stub = stubEscalator();
    const out = await api.runProgram(options(world, built, noRunner(), { escalators: { StubEsc: () => stub } }));
    expect(out.value).toBe("after");
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]?.kind).toBe("Raised");
    expect(stub.calls[0]?.rounds).toHaveLength(2);
  });
});
