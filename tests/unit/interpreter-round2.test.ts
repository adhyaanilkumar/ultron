// T11 round 2 developer unit tests: package-qualified doc refs through the shared ref parser, runtime-only
// kinds raised by programs, atomic object.json merge, and what an escalation round records.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type ClassIR, compile, type ProgramIR } from "../../src/compiler/index.js";
import { parseRef } from "../../src/compiler/schema.js";
import type { EscalationInput } from "../../src/escalation/index.js";
import { parseString } from "../../src/language/parse.js";
import { runProgram } from "../../src/runtime/interpreter.js";
import { NativeRegistry } from "../../src/runtime/natives.js";
import { UltronError } from "../../src/runtime/values.js";
import type { SessionCall, SessionRunner } from "../../src/session/index.js";

const DECLS = `agent Rec {
  native note(x: text) -> text
}
interface Escalator { }
agent Esc implements Escalator { }
agent Pr {
  model: "haiku"
  tools: ["Read"]
  go() -> text """Go."""
}
`;

function build(program: string): { program: ProgramIR; classes: Record<string, ClassIR> } {
  const { ast, diagnostics } = parseString(`${DECLS}\n${program}`, "u.ult");
  expect(diagnostics).toEqual([]);
  const r = compile(ast, { package: "unit" });
  return { program: r.program as ProgramIR, classes: Object.fromEntries(r.classes.map((c) => [c.name, c])) };
}

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function world(): { root: string; runDir: string } {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "t11-unit2-")));
  const runDir = join(root, ".ultron", "runs", "u");
  mkdirSync(runDir, { recursive: true });
  return { root, runDir };
}

const noRunner: SessionRunner = {
  async call() {
    throw new Error("no session call expected");
  },
};

function natives(): NativeRegistry {
  const n = new NativeRegistry();
  n.register("Rec", "note", (_s, a) => a.x);
  return n;
}

async function go(program: string, extra: { runner?: SessionRunner; args?: Record<string, unknown> } = {}) {
  const b = build(program);
  const w = world();
  const calls: EscalationInput[] = [];
  const out = runProgram({
    program: b.program,
    classes: b.classes,
    enums: {},
    args: extra.args ?? {},
    root: w.root,
    runDir: w.runDir,
    runner: extra.runner ?? noRunner,
    natives: natives(),
    escalators: {
      Esc: () => ({
        async escalate(i: EscalationInput) {
          calls.push(structuredClone(i));
          return { id: `E${calls.length}`, path: join(w.runDir, `E${calls.length}.md`) };
        },
      }),
    },
  });
  return { out, calls, w };
}

describe("shared ref parser", () => {
  it("parses bare and package-qualified refs and refuses dot segments", () => {
    expect(parseRef("ult://A/a1/public/x.md")).toEqual({
      className: "A",
      qualified: "A",
      id: "a1",
      access: "public",
      segments: ["x.md"],
    });
    expect(parseRef("ult://pkg.sub.A/a1/private/d/x.md")?.className).toBe("A");
    expect(parseRef("ult://pkg.sub.A/a1/private/d/x.md")?.segments).toEqual(["d", "x.md"]);
    expect(parseRef("ult://A/a1/public/../private/x.md")).toBeUndefined();
    expect(parseRef("ult://A/a1/secret/x.md")).toBeUndefined();
    expect(parseRef("file:///x.md")).toBeUndefined();
  });
});

describe("doc refs in the interpreter", () => {
  it("reads a field through a package-qualified ref", async () => {
    const b = build(`program P(d: text) {\n  return d.k\n}`);
    const w = world();
    mkdirSync(join(w.root, ".agents", "A", "a1", "public"), { recursive: true });
    writeFileSync(join(w.root, ".agents", "A", "a1", "public", "x.md"), "---\nk: v\n---\n", "utf8");
    const out = await runProgram({
      program: b.program,
      classes: b.classes,
      enums: {},
      args: { d: "ult://unit.A/a1/public/x.md" },
      root: w.root,
      runDir: w.runDir,
      runner: noRunner,
    });
    expect(out.value).toBe("v");
  });
});

describe("runtime-only kinds raised by programs", () => {
  it.each(["UsageLimit", "Stalled", "GuardViolation", "MaxTurns"])(
    "raise %s becomes Raised (no fake pause)",
    async (k) => {
      const { out, calls } = await go(`program P() {
  let esc = new Esc()
  try { raise ${k}("fake") } escalate (e) to esc
  return "after"
}`);
      expect((await out).value).toBe("after");
      expect(calls[0]?.kind).toBe("Raised");
      expect(calls[0]?.rounds[0]?.error).toContain(k);
    },
  );

  it("outside a try it ends the run with kind Raised", async () => {
    const { out } = await go(`program P() {\n  raise UsageLimit("fake")\n}`);
    const e = await out.then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(UltronError);
    expect((e as UltronError).kind).toBe("Raised");
  });

  it("Rejected and CommandFailed keep their kinds", async () => {
    for (const k of ["Rejected", "CommandFailed"]) {
      const { out } = await go(`program P() {\n  raise ${k}("x")\n}`);
      await expect(out).rejects.toMatchObject({ kind: k });
    }
  });
});

describe("object.json session id write", () => {
  it("merges only sessionId into the latest content, atomically, keeping other fields", async () => {
    const runner: SessionRunner = {
      async call(c: SessionCall) {
        // Another task (T23) adds its own field while the call runs.
        const file = join(c.objectDir, "object.json");
        const o = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        o.sessionCostUsd = 0.25;
        writeFileSync(file, JSON.stringify(o), "utf8");
        return { sessionId: "s-1", subtype: "success", structured: "done", errors: [], costUsd: 0, turns: 1 };
      },
    };
    const { out, w } = await go(`program P() {\n  let p = new Pr() as "p1"\n  return p.go()\n}`, { runner });
    expect((await out).value).toBe("done");
    const dir = join(w.root, ".agents", "Pr", "p1");
    const o = JSON.parse(readFileSync(join(dir, "object.json"), "utf8")) as Record<string, unknown>;
    expect(o.sessionId).toBe("s-1");
    expect(o.sessionCostUsd).toBe(0.25);
    expect(o.class).toBe("Pr");
    expect(readdirSync(dir).filter((n) => n.includes("tmp"))).toEqual([]);
  });
});

describe("escalation rounds", () => {
  it("a failed method call: did names the method and the error", async () => {
    const runner: SessionRunner = {
      async call() {
        throw Object.assign(new Error("MaxTurns: Pr.go ended with error_max_turns"), { kind: "MaxTurns" });
      },
    };
    const { out, calls } = await go(
      `program P() {
  let esc = new Esc()
  let p = new Pr() as "p1"
  try (rounds: 2) { p.go() } escalate (e) to esc
  return "after"
}`,
      { runner },
    );
    expect((await out).value).toBe("after");
    const r = calls[0]?.rounds ?? [];
    expect(r).toHaveLength(2);
    for (const x of r) {
      expect(x.did).toContain("Pr.go");
      expect(x.did).toContain("p1");
      expect(x.did).toContain("MaxTurns");
    }
    expect(calls[0]?.objectId).toBe("p1");
  });

  it("a raise after a call on an object: objectId is that object's, did names the raise", async () => {
    const { out, calls } = await go(`program P() {
  let esc = new Esc()
  let r = new Rec() as "r9"
  try { r.note(x: "a")
    raise CommandFailed("tests red") } escalate (e) to esc
  return "after"
}`);
    await out;
    expect(calls[0]?.objectId).toBe("r9");
    expect(calls[0]?.className).toBe("Rec");
    expect(calls[0]?.rounds[0]?.did).toContain("raise CommandFailed");
    expect(calls[0]?.rounds[0]?.did).toContain("tests red");
  });

  it("a raise with no object used in the round omits objectId", async () => {
    const { out, calls } = await go(`program P() {
  let esc = new Esc()
  try { raise CommandFailed("x") } escalate (e) to esc
  return "after"
}`);
    await out;
    expect(calls[0] && Object.hasOwn(calls[0], "objectId")).toBe(false);
    expect(calls[0]?.className).toBe("P");
  });
});
