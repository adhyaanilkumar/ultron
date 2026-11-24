// Developer unit tests for src/compiler (T05). Acceptance tests live in tests/acceptance/T05.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { statePathProblem } from "../../src/compiler/classes.js";
import { ClassIRSchema, compile, ProgramIRSchema, writeBuild } from "../../src/compiler/index.js";
import { typeRefSchema } from "../../src/compiler/schema.js";
import type { Agent, Method } from "../../src/language/generated/ast.js";
import { parseString } from "../../src/language/parse.js";

type Json = Record<string, unknown>;

function compiled(source: string) {
  const { ast, diagnostics } = parseString(source);
  expect(diagnostics).toEqual([]);
  return compile(ast, { package: "test" });
}

function cls(result: ReturnType<typeof compile>, name: string): Json {
  const found = result.classes.find((c) => c.name === name);
  expect(found).toBeDefined();
  return found as unknown as Json;
}

describe("IR compiler unit", () => {
  it("hoists named type $defs to the root of a method input schema", () => {
    const r = compiled(`type P {\n  x: text\n}\nagent A {\n  m(p: P, q?: P[]) -> P """go"""\n}\n`);
    expect(r.diagnostics).toEqual([]);
    const input = (cls(r, "A").methods as Record<string, Json>).m?.input as Json;
    expect(input.required).toEqual(["p"]);
    expect(Object.keys(input.$defs as Json)).toEqual(["P"]);
    const props = input.properties as Record<string, Json>;
    expect(props.p).toMatchObject({ type: "object", additionalProperties: false });
    expect(props.q).toEqual({ type: "array", items: { $ref: "#/$defs/P" } });
  });

  it("state of a struct type is a .json file; text and markdown are .md", () => {
    const r = compiled(
      `type P {\n  x: text\n}\nagent A {\n  public state p: P\n  private state t: text\n  private state n: number\n}\n`,
    );
    const paths = (cls(r, "A").state as Json[]).map((s) => s.path);
    expect(paths).toEqual(["p.json", "t.md", "n.json"]);
  });

  it("interface methods not declared by a class become abstract vtable entries", () => {
    const r = compiled(`interface I {\n  m() -> text\n}\nabstract agent A implements I {\n}\n`);
    const m = (cls(r, "A").methods as Record<string, Json>).m as Json;
    expect(m).toMatchObject({ abstract: true, definedIn: "I" });
    expect(r.contracts).toEqual({});
  });

  it("unknown parent and inheritance cycles are diagnostics, never throws", () => {
    const r1 = compiled(`agent A extends Missing {\n}\n`);
    expect(r1.diagnostics.map((d) => d.code)).toContain("unknown-class");
    const r2 = compiled(`agent A extends B {\n}\nagent B extends A {\n}\n`);
    expect(r2.diagnostics.map((d) => d.code)).toContain("inheritance-cycle");
  });

  it("approval without by: is a diagnostic", () => {
    const r = compiled(`program P(x: text) {\n  let d = await approval(x, ask: "ok?")\n}\n`);
    expect(r.diagnostics.map((d) => d.code)).toContain("approval-without-gate");
  });

  it("expressions and statements compile to IR that validates", () => {
    const r = compiled(`program P(xs: text[], n: number) {
  fn f(a: text) -> text { return a }
  let y = not (n > 1 and n <= 3) or -n == 2
  let o = { a: [1, 2.5, true], b: "s" }
  y = f(a: "q")
  if y { return 1 } else if n > 2 { return 2 } else { return 3 }
  while n < 3 { n = n }
  parallel for x in xs (max: 2) { let z = x.length }
  try (rounds: 2) { raise Raised("boom") } escalate (e) to esc { return e }
  let e = exec(command: "test")
}
`);
    expect(r.diagnostics).toEqual([]);
    expect(ProgramIRSchema.safeParse(r.program).success).toBe(true);
    const body = r.program?.body as Json[];
    expect(body.map((s) => s.kind)).toEqual(["let", "let", "assign", "if", "while", "for", "try", "let"]);
    expect(r.program?.fns).toHaveLength(1);
    expect(body[5]).toMatchObject({ kind: "for", parallel: true, item: "x", max: 2 });
    expect(body[6]).toMatchObject({ kind: "try", rounds: 2, err: "e", target: { kind: "var", name: "esc" } });
    expect(JSON.stringify(r.program)).not.toMatch(/"\$(type|container|cstNode|document)"/);
  });

  it("every ClassIR of the sdlc example validates, and compile never throws", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "..", "examples", "sdlc", "sdlc.vis"), "utf8");
    const { ast } = parseString(source);
    const r = compile(ast);
    for (const c of r.classes) expect(ClassIRSchema.safeParse(c).success, String(c.name)).toBe(true);
    if (r.program) expect(ProgramIRSchema.safeParse(r.program).success).toBe(true);
  });

  it("package comes from the package line, else the option, else empty with a warning", () => {
    expect(cls(compiled(`package a.b\nagent A {\n}\n`), "A").package).toBe("a.b");
    const { ast } = parseString(`agent A {\n}\n`);
    expect(cls(compile(ast, { package: "dir" }), "A").package).toBe("dir");
    expect(cls(compile(ast), "A").package).toBe("");
  });

  it("StyleCritic.review output equals T04's schema of the declared result (AST looked up without cycles)", () => {
    const std = readFileSync(join(import.meta.dirname, "..", "acceptance", "T05", "helpers.ts"), "utf8");
    const stub = /STD_STUB = `([\s\S]*?)`;/.exec(std)?.[1] ?? "";
    const src = `${stub}\n${readFileSync(join(import.meta.dirname, "..", "..", "examples", "reviewers.vis"), "utf8")}`;
    const { ast } = parseString(src);
    const r = compile(ast, { package: "test" });
    expect(r.diagnostics).toEqual([]);
    const agent = ast.decls.find((d) => d.$type === "Agent" && d.name === "StyleCritic") as Agent;
    const decl = agent.members.find((m) => m.$type === "Method" && m.name === "review") as Method;
    const review = r.contracts.StyleCritic?.methods.review;
    expect(review?.output).toEqual(typeRefSchema(decl.result, ast));
    expect(review?.input).toMatchObject({ type: "object", additionalProperties: false, required: ["subject"] });
    expect(review?.errors).toContain("ContractViolation");
  });

  it("writeBuild writes every expected file, LF-terminated and with no BOM", async () => {
    const root = mkdtempSync(join(tmpdir(), "ultron T05 unit "));
    try {
      const r = compiled(`agent A {\n  m() -> text """go"""\n}\nabstract agent B {\n}\n`);
      const written = await writeBuild(root, r);
      expect(written).toHaveLength(4);
      const build = join(root, ".ultron", "build");
      expect(readdirSync(build).sort()).toEqual(["A", "A.json", "B.json"]);
      expect(readdirSync(join(build, "A")).sort()).toEqual(["card.json", "contract.json"]);
      const text = readFileSync(join(build, "A.json"), "utf8");
      expect(text.endsWith("}\n")).toBe(true);
      expect(text.charCodeAt(0)).toBe(0x7b);
      expect(text).not.toContain("\r");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("duplicate and case-clashing class names are error diagnostics; writeBuild refuses a clash", async () => {
    const dup = compiled(`agent A {\n}\nagent A {\n}\n`);
    expect(dup.diagnostics.map((d) => d.code)).toContain("duplicate-class");
    const clash = compiled(`agent Foo {\n}\nagent foo {\n}\n`);
    expect(clash.diagnostics.map((d) => d.code)).toContain("class-name-clash");
    const root = mkdtempSync(join(tmpdir(), "ultron T05 unit "));
    try {
      await expect(writeBuild(root, clash)).rejects.toThrow(/Foo|foo/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a concrete class left with an abstract method is not instantiable and gets a diagnostic", () => {
    const r = compiled(`abstract agent A {\n  abstract m() -> text\n}\nagent B extends A {\n}\n`);
    expect(cls(r, "B")).toMatchObject({ abstract: false, instantiable: false });
    expect(r.diagnostics.map((d) => d.code)).toContain("missing-implementation");
    expect(r.contracts.B).toBeUndefined();
  });

  it.each(["../x.md", "a/../../x.md", "/x.md", "C:/x.md", "c:x.md", String.raw`a\..\x.md`, "./x.md", "a//x.md", ""])(
    "state at %j is refused",
    (at) => {
      const r = compiled(`agent S {\n  private state a: markdown at ${JSON.stringify(at)}\n}\n`);
      expect(r.diagnostics.map((d) => d.code)).toContain("bad-state-path");
    },
  );

  it("a nested relative state path is fine", () => {
    const r = compiled(`agent S {\n  private state a: markdown at "logs/day-1/a.md"\n}\n`);
    expect(r.diagnostics).toEqual([]);
  });

  it("inherited parts are copies, not shared with the parent", () => {
    const r = compiled(
      `agent A {\n  hooks: [{ x: "1" }]\n  private state n: markdown\n  m() -> text """a"""\n}\nagent B extends A {\n}\n`,
    );
    const a = cls(r, "A");
    const b = cls(r, "B");
    expect(b.state).not.toBe(a.state);
    expect((b.state as Json[])[0]).not.toBe((a.state as Json[])[0]);
    expect((b.methods as Json).m).not.toBe((a.methods as Json).m);
    expect((b.hooks as Json[])[0]).not.toBe((a.hooks as Json[])[0]);
  });

  it("package defaults to the file directory relative to root, with / separators", () => {
    const base = join(tmpdir(), "ultron T05 pkg unit");
    const parse = (rel: string) => parseString(`agent P {\n}\n`, join(base, rel)).ast;
    expect(cls(compile(parse("a/b/x.vis"), { root: base }), "P").package).toBe("a/b");
    expect(cls(compile(parse("x.vis"), { root: base }), "P").package).toBe(".");
    const outside = compile(parse("../elsewhere/x.vis"), { root: base });
    expect(outside.diagnostics.map((d) => d.code)).toContain("package-outside-root");
    const none = compile(parse("x.vis"));
    expect(none.diagnostics).toEqual([expect.objectContaining({ code: "no-package", severity: "warning" })]);
  });

  it("statePathProblem allows only plain name segments and no device names", () => {
    for (const ok of ["a.md", "notes/run-1_final.v2.md", "console.md", "con1.md", "comma.md", "a/b/c.json"]) {
      expect(statePathProblem(ok), ok).toBeUndefined();
    }
    const bad = ["x.md.", "x.md ", "my dir/x.md", "nul", "CON", "logs/aux.md", "com1.json", "Lpt9.txt", "prn.a.b"];
    bad.push("%2e/x.md", `x${String.fromCharCode(1)}.md`, ".hidden", "a..b", "a/", "xé.md", "a\tb");
    for (const b of bad) expect(statePathProblem(b), JSON.stringify(b)).toBeDefined();
  });

  it("a state name that makes a device file name is an error too", () => {
    const r = compiled(`agent S {\n  private state con: markdown\n}\n`);
    expect(r.diagnostics.map((d) => d.code)).toContain("bad-state-path");
  });

  it("state files must not clash case-insensitively within one access dir, inherited ones included", () => {
    const codes = (src: string) => compiled(src).diagnostics.map((d) => d.code);
    expect(codes(`agent S {\n  private state a: markdown\n  private state b: markdown at "A.md"\n}\n`)).toContain(
      "state-path-clash",
    );
    expect(
      codes(
        `agent P {\n  private state a: markdown\n}\nagent C extends P {\n  private state b: markdown at "a.md"\n}\n`,
      ),
    ).toEqual(["state-path-clash"]);
    expect(
      codes(`agent P {\n  private state a: markdown\n}\nagent C extends P {\n  private state b: markdown\n}\n`),
    ).toEqual([]);
    expect(codes(`agent S {\n  private state a: markdown\n  public state b: markdown at "a.md"\n}\n`)).toEqual([]);
    // A clash in the parent is reported once, on the parent.
    const r = compiled(
      `agent P {\n  private state a: markdown\n  private state b: markdown at "a.md"\n}\nagent C extends P {\n}\n`,
    );
    expect(r.diagnostics.filter((d) => d.code === "state-path-clash").map((d) => d.name)).toEqual(["P.b"]);
  });
});
