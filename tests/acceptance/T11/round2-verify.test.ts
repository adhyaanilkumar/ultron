// T11 round 2 verification (independent tester): probes of the round-2 changes. The shared `parseRef`,
// the atomic object.json merge, escalations with no objectId, and runtime-only kinds raised by user code.
// Each test says REAL GAP (fails until fixed) or PROBE (passes; some carry an advisory).
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseRef } from "../../../src/compiler/schema.js";
import { ERROR_KINDS, FileEscalator } from "../../../src/escalation/index.js";
import { parseState } from "../../../src/guard/docparse.js";
import type { FakeStep, SessionCall, SessionRunner } from "../../../src/session/index.js";
import {
  buildProgram,
  fake,
  loadInterpreter,
  makeWorld,
  noRunner,
  options,
  rejection,
  stubEscalator,
  type World,
} from "./helpers.js";
import { P } from "./programs.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

const OK = { verdict: "approve", comment: "c" };
const NOTE = "---\nstatus: formal\n---\nbody\n";

describe("T11 round 2: parseRef edge cases (shared by the interpreter and T10 checkDocRef)", () => {
  it.each([
    "vis://Doer/d1/public/../private/x.md",
    "vis://Doer/d1/public/./x.md",
    "vis://Doer/d1/public//x.md",
    "vis://Doer/d1/public/a\\b.md",
    "vis://Doer/d1/public/a%2e%2e.md",
    "vis://Doer/d1/public/a b.md",
    "vis://Doer/.d1/public/x.md",
    "vis://Doer/d1/secret/x.md",
    "vis://Doer/d1/public/",
    "vis://Doer/d1/public",
    "vis://1Doer/d1/public/x.md",
    "vis://t11..Doer/d1/public/x.md",
    "vis://Doer/d1/public/x.md\n",
    "VIS://Doer/d1/public/x.md",
    "",
  ])("PROBE: refuses %j", (ref) => {
    expect(parseRef(ref)).toBeUndefined();
  });

  it("PROBE: a qualified ref keeps the last segment as the class and splits the path", () => {
    expect(parseRef("vis://a.b.Doer/d1/protected/dir/x.md")).toEqual({
      className: "Doer",
      qualified: "a.b.Doer",
      id: "d1",
      access: "protected",
      segments: ["dir", "x.md"],
    });
    expect(parseRef(42)).toBeUndefined();
  });

  it("PROBE (advisory): parseRef accepts Windows aliases (trailing dot, ':' streams, device names); only the interpreter adds realpath containment and idProblem", () => {
    for (const ref of [
      "vis://Doer/d1/public/note.md.",
      "vis://Doer/d1/public/note.md:zone",
      "vis://Doer/d1/public/nul",
    ]) {
      expect(parseRef(ref), ref).toBeDefined();
    }
  });

  it("PROBE: the interpreter reads a qualified ref (x.y.Doer)", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.docAccess);
    const write: FakeStep = { tool: "Write", input: { file_path: "public/note.md", content: NOTE } };
    const f = fake(world, built, { "Doer.write": [[write, { structured: "vis://x.y.Doer/d1/public/note.md" }]] });
    expect((await api.runProgram(options(world, built, f.manager))).value).toBe("formal");
  });

  it("PROBE: a ':' stream segment cannot be used to read past the doc (fails closed or reads inside .agents)", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(`program P() {
  let d = new Doer() as "d1"
  let n = d.write()
  return n.status
}`);
    const write: FakeStep = { tool: "Write", input: { file_path: "public/note.md", content: NOTE } };
    const f = fake(world, built, { "Doer.write": [[write, { structured: "vis://Doer/d1/public/note.md:zone" }]] });
    try {
      const out = await api.runProgram(options(world, built, f.manager));
      expect(out.value).toBe("formal");
    } catch (e) {
      expect((e as { kind?: string }).kind).toBeTypeOf("string");
    }
  });
});

describe("T11 round 2: atomic object.json merge", () => {
  it("PROBE: keeps T09 fields and a field another task writes during the call (a neutral field, plus T23 sessionCostUsd as a map); no temp file left", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.resume);
    const f = fake(world, built, { "Doer.work": [[{ structured: OK }], [{ structured: OK }]] });
    const runner: SessionRunner = {
      async call(c: SessionCall) {
        const file = join(c.objectDir, "object.json");
        const o = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        o.otherTaskField = { kept: true };
        writeFileSync(file, JSON.stringify(o), "utf8");
        return f.manager.call(c);
      },
    };
    await api.runProgram(options(world, built, runner));
    const dir = join(world.root, ".agents", "Doer");
    const id = readdirSync(dir).find((n) => !n.startsWith(".")) as string;
    const obj = JSON.parse(readFileSync(join(dir, id, "object.json"), "utf8")) as Record<string, unknown>;
    expect(obj.otherTaskField).toEqual({ kept: true });
    // T23 stores the cost per session id: {[sessionId]: number}; the merge must keep it.
    const cost = obj.sessionCostUsd as Record<string, unknown> | undefined;
    expect(cost === undefined || (typeof cost === "object" && cost !== null && !Array.isArray(cost))).toBe(true);
    expect(obj.sessionId).toBe(f.driver.requests[1]?.options.resume);
    for (const k of ["class", "id", "package", "classChain", "ctor", "args", "classHash", "createdAt"]) {
      expect(obj, k).toHaveProperty(k);
    }
    expect(readdirSync(join(dir, id)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("PROBE: an object.json that is not a JSON object is left as is and leaves no temp file", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.resume);
    const f = fake(world, built, { "Doer.work": [[{ structured: OK }], [{ structured: OK }]] });
    let dirSeen = "";
    const runner: SessionRunner = {
      async call(c: SessionCall) {
        dirSeen = c.objectDir;
        const r = await f.manager.call(c);
        writeFileSync(join(c.objectDir, "object.json"), "[1,2]", "utf8");
        return r;
      },
    };
    await rejection(api.runProgram(options(world, built, runner)));
    expect(readFileSync(join(dirSeen, "object.json"), "utf8")).toBe("[1,2]");
    expect(readdirSync(dirSeen).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });
});

describe("T11 round 2: escalations with no objectId", () => {
  it("PROBE: a raise with no object call gives a doc with no `object` field that still parses", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(`program P() {
  let esc = new StubEsc()
  try (rounds: 2) { raise CommandFailed("tests failed") } escalate (e) to esc
  return "after"
}`);
    const file = new FileEscalator();
    const out = await api.runProgram(options(world, built, noRunner(), { escalators: { StubEsc: () => file } }));
    expect(out.value).toBe("after");
    const path = join(world.runDir, "escalations", "E1.md");
    expect(existsSync(path)).toBe(true);
    const parsed = parseState("doc", readFileSync(path, "utf8"));
    expect(parsed.ok).toBe(true);
    const fm = (parsed as { value: Record<string, unknown> }).value;
    expect(fm).not.toHaveProperty("object");
    expect(fm.kind).toBe("CommandFailed");
    expect((fm.rounds as { did: string }[]).every((r) => r.did.includes("CommandFailed"))).toBe(true);
  });

  it("PROBE: a raise after an object call names that object", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(`program P() {
  let esc = new StubEsc()
  let w = new Doer() as "w9"
  try (rounds: 1) {
    let d = w.work(note: "x", n: 1)
    raise CommandFailed("after work")
  } escalate (e) to esc
  return "after"
}`);
    const f = fake(world, built, { "Doer.work": [[{ structured: OK }]] });
    const stub = stubEscalator();
    await api.runProgram(options(world, built, f.manager, { escalators: { StubEsc: () => stub } }));
    expect(stub.calls[0]?.objectId).toBe("w9");
    expect(stub.calls[0]?.className).toBe("Doer");
  });
});

describe("T11 round 2: runtime-only kinds raised by user code become Raised", () => {
  const runtimeOnly = (ERROR_KINDS as readonly string[]).filter(
    (k) => !["Rejected", "CommandFailed", "Raised"].includes(k),
  );

  it.each(runtimeOnly)("PROBE: raise %s(..) outside try ends as Raised with the name in the message", async (k) => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(`program P() {
  raise ${k}("from user code")
}`);
    const e = await rejection(api.runProgram(options(world, built, noRunner())));
    expect(e.kind).toBe("Raised");
    expect(e.message).toContain(k);
    expect(e.message).toContain("from user code");
  });

  it.each(runtimeOnly)("PROBE: raise %s(..) inside try is caught and escalated as Raised", async (k) => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(`program P() {
  let esc = new StubEsc()
  try (rounds: 2) { raise ${k}("x") } escalate (e) to esc
  return "after"
}`);
    const stub = stubEscalator();
    const out = await api.runProgram(options(world, built, noRunner(), { escalators: { StubEsc: () => stub } }));
    expect(out.value).toBe("after");
    expect(stub.calls[0]?.kind).toBe("Raised");
  });

  it.each(["Rejected", "CommandFailed", "Raised"])("PROBE: raise %s keeps its kind", async (k) => {
    const api = await loadInterpreter();
    world = makeWorld();
    const e = await rejection(
      api.runProgram(options(world, buildProgram(`program P() {\n  raise ${k}("m")\n}`), noRunner())),
    );
    expect(e.kind).toBe(k);
  });

  it("PROBE: a real session UsageLimit still pauses (not turned into Raised)", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.tryWork);
    const f = fake(world, built, { "Doer.work": [[{ usageLimit: true }]] });
    const stub = stubEscalator();
    const e = await rejection(
      api.runProgram(options(world, built, f.manager, { escalators: { StubEsc: () => stub } })),
    );
    expect(e.kind).toBe("UsageLimit");
    expect(stub.calls).toHaveLength(0);
  });
});
