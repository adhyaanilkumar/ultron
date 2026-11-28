// T11 developer unit tests: values, exec helpers and interpreter edges the acceptance suite does not pin.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type ClassIR, compile, type ProgramIR } from "../../src/compiler/index.js";
import { parseString } from "../../src/language/parse.js";
import { runProgram } from "../../src/runtime/interpreter.js";
import { NativeRegistry } from "../../src/runtime/natives.js";
import { execRequest, parseTimeout } from "../../src/runtime/program-exec.js";
import { deepEqual, ObjHandle, toData, UltronError } from "../../src/runtime/values.js";
import type { SessionRunner } from "../../src/session/index.js";

const DECLS = `enum Tone { plain, formal }
agent Rec {
  native note(x: text) -> text
  native take(o: Rec) -> text
}
interface Escalator { }
agent Esc implements Escalator { }
`;

function build(program: string): { program: ProgramIR; classes: Record<string, ClassIR> } {
  const { ast, diagnostics } = parseString(`${DECLS}\n${program}`, "u.ult");
  expect(diagnostics).toEqual([]);
  const r = compile(ast, { package: "unit" });
  return {
    program: r.program as ProgramIR,
    classes: Object.fromEntries(r.classes.map((c) => [c.name, c])),
  };
}

const noRunner: SessionRunner = {
  async call() {
    throw new Error("no session call expected");
  },
};

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function world(): { root: string; runDir: string } {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "t11-unit-")));
  const runDir = join(root, ".ultron", "runs", "u");
  mkdirSync(runDir, { recursive: true });
  return { root, runDir };
}

async function run(program: string, extra: { natives?: NativeRegistry; args?: Record<string, unknown> } = {}) {
  const b = build(program);
  const w = world();
  return runProgram({
    program: b.program,
    classes: b.classes,
    enums: { Tone: ["plain", "formal"] },
    args: extra.args ?? {},
    root: w.root,
    runDir: w.runDir,
    runner: noRunner,
    ...(extra.natives ? { natives: extra.natives } : {}),
  });
}

async function failure(p: Promise<unknown>): Promise<UltronError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(UltronError);
    return e as UltronError;
  }
  throw new Error("expected a failure");
}

describe("values", () => {
  it("deepEqual compares data structurally and handles by identity", () => {
    expect(deepEqual({ a: [1, "x"] }, { a: [1, "x"] })).toBe(true);
    expect(deepEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(deepEqual([1], { 0: 1 })).toBe(false);
    const h = new ObjHandle({ class: "C", id: "c1", dir: "/x", sessionId: null });
    expect(deepEqual(h, h)).toBe(true);
    expect(deepEqual(h, new ObjHandle({ class: "C", id: "c1", dir: "/y", sessionId: null }))).toBe(false);
  });

  it("toData turns handles into ult:// object strings and keeps __proto__ keys as data", () => {
    const h = new ObjHandle({ class: "C", id: "c1", dir: "/x", sessionId: null });
    expect(toData({ o: h, l: [h] })).toEqual({ o: "ult://C/c1", l: ["ult://C/c1"] });
    const o: Record<string, unknown> = {};
    Object.defineProperty(o, "__proto__", { value: 1, enumerable: true, writable: true, configurable: true });
    expect(Object.keys(toData(o) as object)).toEqual(["__proto__"]);
  });
});

describe("exec helpers", () => {
  it("execRequest splits with T23's splitCommand (quotes group) and refuses an empty command", () => {
    expect(execRequest({ cmd: '  node  "a b"\tc ' }, "/w").argv).toEqual(["node", "a b", "c"]);
    expect(() => execRequest({ cmd: "   " }, "/w")).toThrow(/empty/);
  });

  it("parseTimeout reads ms, s, m and h and refuses anything else", () => {
    expect(parseTimeout("500ms")).toBe(500);
    expect(parseTimeout("30s")).toBe(30_000);
    expect(parseTimeout("20m")).toBe(1_200_000);
    expect(parseTimeout("1h")).toBe(3_600_000);
    for (const bad of ["", "10", "-1s", "1.5s", "0s", "1d", "s"]) expect(() => parseTimeout(bad)).toThrow();
  });
});

describe("interpreter edges", () => {
  it("program-bug errors are fatal: a try does not retry or escalate them", async () => {
    const e = await failure(
      run(`program P() {
  let esc = new Esc()
  try (rounds: 3) { let x = nope } escalate (e) to esc
  return "after"
}`),
    );
    expect(e.kind).toBe("ProgramError");
    expect(e.message).toContain("nope");
  });

  it("let twice in one block fails; shadowing in an inner block is allowed", async () => {
    const e = await failure(run(`program P() {\n  let a = "x"\n  let a = "y"\n  return a\n}`));
    expect(e.message).toContain("a");
    const ok = await run(`program P() {\n  let a = "x"\n  if true { let a = "y" }\n  return a\n}`);
    expect(ok.value).toBe("x");
  });

  it("a non-bool condition fails closed", async () => {
    const e = await failure(run(`program P() {\n  if "yes" { return 1 }\n  return 2\n}`));
    expect(e.kind).toBe("ProgramError");
  });

  it("comparing a number with text fails closed", async () => {
    const e = await failure(run(`program P() {\n  return 1 < "2"\n}`));
    expect(e.kind).toBe("ProgramError");
  });

  it("an object handle passed to a native becomes a ult:// object string", async () => {
    const natives = new NativeRegistry();
    const seen: unknown[] = [];
    natives.register("Rec", "take", (_s, a) => {
      seen.push(a.o);
      return "ok";
    });
    natives.register("Rec", "note", (_s, a) => a.x);
    const out = await run(`program P() {\n  let r = new Rec() as "r1"\n  return r.take(o: r)\n}`, { natives });
    expect(out.value).toBe("ok");
    expect(seen).toEqual(["ult://Rec/r1"]);
  });

  it("a returned object comes back as a plain ObjectRef", async () => {
    const out = await run(`program P() {\n  let r = new Rec() as "r1"\n  return r\n}`);
    expect(out.value).toMatchObject({ class: "Rec", id: "r1", sessionId: null });
    expect(out.value).not.toBeInstanceOf(ObjHandle);
  });

  it("a native call with no natives registry fails closed", async () => {
    const e = await failure(run(`program P() {\n  let r = new Rec()\n  return r.note(x: "a")\n}`));
    expect(e.message).toMatch(/native/i);
  });

  it("a doc ref with a dot segment is refused", async () => {
    const w = world();
    mkdirSync(join(w.root, ".agents", "A", "a1", "public"), { recursive: true });
    writeFileSync(join(w.root, ".agents", "A", "a1", "public", "x.md"), "---\nk: v\n---\n", "utf8");
    const b = build(`program P(d: text) {\n  return d.k\n}`);
    const go = (d: string) =>
      runProgram({
        program: b.program,
        classes: b.classes,
        enums: {},
        args: { d },
        root: w.root,
        runDir: w.runDir,
        runner: noRunner,
      });
    expect((await go("ult://A/a1/public/x.md")).value).toBe("v");
    await failure(go("ult://A/a1/public/../public/x.md"));
    await failure(go("ult://A/a1/public/missing.md"));
  });

  it("member access on a missing object field fails closed and names it", async () => {
    const e = await failure(run(`program P() {\n  let o = { a: 1 }\n  return o.b\n}`));
    expect(e.message).toContain("b");
  });

  it("an exec with a relative cwd that escapes nothing still needs a string cmd", async () => {
    const e = await failure(run(`program P() {\n  return exec(cmd: 3, cwd: ".", timeout: "1s")\n}`));
    expect(e.message).toContain("cmd");
  });
});
