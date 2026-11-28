// T09 developer unit tests: objects, constructors, overloads (spec 4, 5.1).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type ClassIR, compile } from "../../src/compiler/index.js";
import { parseString } from "../../src/language/parse.js";
import {
  chooseConstructor,
  classHash,
  classNameProblem,
  idProblem,
  newObject,
  ObjectError,
} from "../../src/runtime/objects.js";
import type { SessionCall, SessionResult, SessionRunner } from "../../src/session/index.js";

const SRC = `package unit
type Box { n: number }
doc Note { title: text }
agent A {
  model: "haiku"
  tools: ["Read"]
  private state memo: text = "hi"
  private state box: Box
  public state note: Note
  protected state flag: bool = true
  constructor(name: text) """Hello {{name}}"""
  constructor quiet(n?: number)
}
agent Lone {
  model: "haiku"
  tools: ["Read"]
}
`;

function classes(): Record<string, ClassIR> {
  const { ast, diagnostics } = parseString(SRC, "u.ult");
  expect(diagnostics).toEqual([]);
  const r = compile(ast, { package: "unit" });
  expect(r.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return Object.fromEntries(r.classes.map((c) => [c.name, c]));
}
const C = classes();
const A = C.A as ClassIR;
const Lone = C.Lone as ClassIR;

class Runner implements SessionRunner {
  calls: SessionCall[] = [];
  constructor(private readonly result: Partial<SessionResult> | Error = {}) {}
  async call(c: SessionCall): Promise<SessionResult> {
    this.calls.push(c);
    if (this.result instanceof Error) throw this.result;
    return { sessionId: "s1", subtype: "success", errors: [], costUsd: 0, turns: 1, ...this.result };
  }
}

const temps: string[] = [];
function root(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t09 unit ")));
  temps.push(d);
  return d;
}
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

function code(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(ObjectError);
    return (e as ObjectError).code;
  }
  return "no error";
}
async function codeAsync(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ObjectError);
    return (e as ObjectError).code;
  }
  return "no error";
}

describe("name checks", () => {
  it("ids: allowlist, length, trailing dot, device names", () => {
    for (const ok of ["a", "a.b", "_1", "-x", "com0", "con1", "x".repeat(64)]) {
      expect(idProblem(ok), ok).toBeUndefined();
    }
    const bad = ["", ".", "..", ".a", "a.", "a b", "a/b", "CON", "lpt1.txt", "x".repeat(65)];
    for (const b of [...bad, `caf${String.fromCodePoint(0xe9)}`]) expect(idProblem(b), b).toBeDefined();
  });

  it("class names: ASCII ID, not a device name", () => {
    expect(classNameProblem("Writer")).toBeUndefined();
    for (const bad of ["", "1a", "a-b", "Aux", "COM3", "a.b"]) expect(classNameProblem(bad), bad).toBeDefined();
  });
});

describe("chooseConstructor", () => {
  it("chooses by shape and Ajv", () => {
    expect(chooseConstructor(A, { name: "x" })).toEqual({ index: 0 });
    expect(chooseConstructor(A, {})).toEqual({ index: 1, name: "quiet" });
    expect(chooseConstructor(A, { n: 2 })).toEqual({ index: 1, name: "quiet" });
    expect(code(() => chooseConstructor(A, { n: "2" }))).toBe("no-constructor-match");
    expect(code(() => chooseConstructor(A, [] as unknown as Record<string, unknown>))).toBe("no-constructor-match");
  });

  it("factories", () => {
    expect(chooseConstructor(A, {}, "quiet")).toEqual({ index: 1, name: "quiet" });
    expect(code(() => chooseConstructor(A, { name: "x" }, "quiet"))).toBe("bad-args");
    expect(code(() => chooseConstructor(A, {}, "loud"))).toBe("unknown-factory");
    expect(code(() => chooseConstructor(A, {}, "toString"))).toBe("unknown-factory");
  });

  it("a schema that does not compile fails closed", () => {
    const bad = structuredClone(A);
    (bad.constructors[1] as { input: Record<string, unknown> }).input = { type: "nonsense-type" };
    expect(code(() => chooseConstructor(bad, {}))).toBe("no-constructor-match");
  });
});

describe("classHash", () => {
  it("ignores key order and changes with content", () => {
    const h = classHash(A);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(classHash(structuredClone(A))).toBe(h);
    const swapped = Object.fromEntries(Object.entries(A).reverse()) as ClassIR;
    expect(classHash(swapped)).toBe(h);
    expect(classHash({ ...A, model: "opus" })).not.toBe(h);
  });
});

describe("newObject", () => {
  it("writes templates: text init, JSON init, doc skeleton, no struct file", async () => {
    const r = root();
    const ref = await newObject({ root: r, classIr: A, args: { n: 1 }, id: "a1", runner: new Runner() });
    expect(readFileSync(join(ref.dir, "private", "memo.md"), "utf8")).toBe("hi");
    expect(JSON.parse(readFileSync(join(ref.dir, "protected", "flag.json"), "utf8"))).toBe(true);
    expect(readFileSync(join(ref.dir, "public", "note.md"), "utf8")).toBe("---\n---\n");
    expect(existsSync(join(ref.dir, "private", "box.json"))).toBe(false);
    expect(ref.sessionId).toBeNull();
  });

  it("runs the prompted constructor and records the session", async () => {
    const r = root();
    const runner = new Runner({ sessionId: "abc" });
    const ref = await newObject({ root: r, classIr: A, args: { name: "z" }, id: "a2", runner });
    expect(runner.calls).toEqual([{ objectDir: ref.dir, className: "A", method: "init", args: { name: "z" } }]);
    const o = JSON.parse(readFileSync(join(ref.dir, "object.json"), "utf8"));
    expect(o).toMatchObject({ sessionId: "abc", package: "unit", classChain: ["A"], ctor: { index: 0 } });
  });

  it("constructor failure: code, message, object.json records it", async () => {
    const r = root();
    const runner = new Runner({ subtype: "error_during_execution", errors: ["boom"] });
    const err = await newObject({ root: r, classIr: A, args: { name: "z" }, id: "f1", runner }).catch((e) => e);
    expect(err).toBeInstanceOf(ObjectError);
    expect(err.code).toBe("constructor-failed");
    expect(err.message).toContain("boom");
    const o = JSON.parse(readFileSync(join(r, ".agents", "A", "f1", "object.json"), "utf8"));
    expect(o.failed).toContain("error_during_execution");
    const empty = new Runner({ sessionId: "" });
    expect(await codeAsync(newObject({ root: r, classIr: A, args: { name: "z" }, id: "f2", runner: empty }))).toBe(
      "constructor-failed",
    );
    const thrower = new Runner(new Error("x"));
    expect(await codeAsync(newObject({ root: r, classIr: A, args: { name: "z" }, id: "f3", runner: thrower }))).toBe(
      "constructor-failed",
    );
  });

  it("refuses an empty package (fail closed) and a chain that does not end in the class", async () => {
    const r = root();
    const noPkg = { ...structuredClone(Lone), package: "" };
    expect(await codeAsync(newObject({ root: r, classIr: noPkg, args: {}, id: "x", runner: new Runner() }))).toBe(
      "bad-class",
    );
    const badChain = { ...structuredClone(Lone), chain: ["Other"] };
    expect(await codeAsync(newObject({ root: r, classIr: badChain, args: {}, id: "x", runner: new Runner() }))).toBe(
      "bad-class",
    );
    expect(existsSync(join(r, ".agents"))).toBe(false);
  });

  it("refuses a file/folder clash between state paths", async () => {
    const r = root();
    const ir = structuredClone(A);
    const memo = ir.state.find((s) => s.name === "memo");
    const box = ir.state.find((s) => s.name === "box");
    if (!memo || !box) throw new Error("state missing");
    memo.path = "Box";
    memo.access = "private";
    box.path = "box/inner.json";
    expect(await codeAsync(newObject({ root: r, classIr: ir, args: {}, id: "x", runner: new Runner() }))).toBe(
      "bad-state-path",
    );
    expect(existsSync(join(r, ".agents"))).toBe(false);
  });

  it("exists: an existing case-variant dir blocks the id", async () => {
    const r = root();
    mkdirSync(join(r, ".agents", "A", "ID9"), { recursive: true });
    expect(await codeAsync(newObject({ root: r, classIr: A, args: {}, id: "id9", runner: new Runner() }))).toBe(
      "exists",
    );
  });
});
