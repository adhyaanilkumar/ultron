// T02 acceptance: ultron grammar + parser (tasks.md T02; spec 3.1, 3.2, 3.4-3.6, 6.2).
// Written by the independent tester before any implementation exists. Developers never edit this file.
//
// ---------------------------------------------------------------------------------------------
// Expected public API (implement to this contract), module `src/language/parse.ts`:
//
//   export interface ParseDiagnostic {
//     severity: "error" | "warning";
//     message: string;     // for parser errors, includes the offending token text (Langium/Chevrotain default)
//     line: number;        // 1-based line of the diagnostic's start
//     column: number;      // 1-based column of the diagnostic's start
//   }
//   export interface ParseResult {
//     ast: Module;                     // Langium AST root; `$type === "Module"`
//     diagnostics: ParseDiagnostic[];  // lexer + parser errors ONLY (no linking / checker diagnostics;
//                                      // names like Decision, Gate, HumanGate come from std/ and T03 checks them)
//   }
//   export function parse(file: string): ParseResult | Promise<ParseResult>;  // `file` = path on disk
//
// AST shape follows the grammar sketch in spec 3.2: node `$type` = rule name (Module, Import, Enum,
// TypeDecl, DocDecl, Field, Interface, Agent, Constructor, Method, Program, Bind, Fn, For, Try, ...),
// properties as named there (`pkg`, `imports`, `decls`, `name`, `abstract`, `parent`, `parallel`,
// `max`, `body`, ...). STRING and PROMPT values are stored without their quotes / triple quotes.
// Cross-references (e.g. `parent=[Agent:ID]`) expose `$refText`.
// `parse` must accept CRLF input and file paths containing spaces.
// ---------------------------------------------------------------------------------------------
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "../../../src/language/parse.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const badDir = join(root, "tests", "fixtures", "bad");

type Node = { $type?: string; [k: string]: unknown };
type Diag = { severity: string; message: string; line: number; column: number };

/** Every AST node reachable from `n` (own non-`$` properties only, so no parent/CST cycles). */
function nodes(n: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(n)) {
    for (const x of n) nodes(x, out);
  } else if (n && typeof n === "object" && typeof (n as Node).$type === "string") {
    out.push(n as Node);
    for (const [k, v] of Object.entries(n)) if (!k.startsWith("$")) nodes(v, out);
  }
  return out;
}
/** Every string value under `n` (own non-`$` properties only). */
function strings(n: unknown, out: string[] = []): string[] {
  if (typeof n === "string") out.push(n);
  else if (Array.isArray(n)) for (const x of n) strings(x, out);
  else if (n && typeof n === "object") for (const [k, v] of Object.entries(n)) if (!k.startsWith("$")) strings(v, out);
  return out;
}
const ofType = (ast: unknown, t: string) => nodes(ast).filter((n) => n.$type === t);
const named = (ast: unknown, t: string, name: string) => {
  const hit = ofType(ast, t).find((n) => n.name === name);
  expect(hit, `${t} ${name}`).toBeDefined();
  return hit as Node;
};
const errors = (diags: Diag[]) => diags.filter((d) => d.severity === "error");
const fmt = (diags: Diag[]) => diags.map((d) => `${d.line}:${d.column} ${d.message}`).join("\n");

const tmp = mkdtempSync(join(tmpdir(), "ultron t02 "));
let counter = 0;
/** Write `src` to a fresh temp file (the temp dir name has spaces) and parse it. */
async function parseText(src: string, dir = tmp) {
  const file = join(dir, `case ${counter++}.ult`);
  writeFileSync(file, src, "utf8");
  return (await parse(file)) as { ast: Node; diagnostics: Diag[] };
}

describe("T02 criterion 1: the spec examples parse with zero diagnostics", () => {
  const examples = ["examples/hello.ult", "examples/reviewers.ult", "examples/sdlc/sdlc.ult"];
  for (const ex of examples) {
    it(`${ex} parses with no diagnostics`, async () => {
      const res = (await parse(join(root, ex))) as { ast: Node; diagnostics: Diag[] };
      expect(res.diagnostics, fmt(res.diagnostics)).toEqual([]);
      expect(res.ast.$type).toBe("Module");
    });
  }

  it("hello.vis has the declarations in order, with the prompt body and {{path}} kept", async () => {
    const { ast } = (await parse(join(root, "examples/hello.ult"))) as { ast: Node };
    expect((ast.decls as Node[]).map((d) => d.$type)).toEqual(["Enum", "TypeDecl", "Agent", "Program"]);
    expect(named(ast, "Enum", "Tone").values).toEqual(["plain", "formal"]);
    const m = named(ast, "Method", "summarize");
    expect(m.body).toContain("{{path}}");
    expect(String(m.body)).not.toMatch(/^"/);
    const ctor = ofType(ast, "Constructor")[0];
    expect(ctor?.body).toContain("{{tone}}");
    const state = ofType(ast, "StateDecl")[0];
    expect(state?.access).toBe("private");
    expect(state?.name).toBe("notes");
  });

  it("reviewers.vis: abstract agent, extends, implements, named constructor, override, ensures", async () => {
    const { ast } = (await parse(join(root, "examples/reviewers.ult"))) as { ast: Node };
    expect(named(ast, "Agent", "Critic").abstract).toBe(true);
    expect(named(ast, "Agent", "StyleCritic").abstract).toBeFalsy();
    expect((named(ast, "Agent", "StyleCritic").parent as Node).$refText).toBe("Critic");
    expect((named(ast, "Agent", "CriticGate").ifaces as Node[]).map((r) => r.$refText)).toEqual(["Gate"]);
    const ctors = ofType(named(ast, "Agent", "StyleCritic"), "Constructor");
    expect(ctors.map((c) => c.name ?? "")).toEqual(["", "fromFile"]);
    const methods = ofType(ast, "Method").filter((m) => m.name === "review");
    expect(methods.some((m) => m.abstract === true && !m.body)).toBe(true);
    const ov = methods.find((m) => m.override === true);
    expect(ov).toBeDefined();
    expect(ov?.ensures).toHaveLength(1);
    const st = ofType(ast, "StateDecl")[0];
    expect(st?.access).toBe("protected");
    expect(st?.path).toBe("findings.md");
    expect(ofType(ast, "Bind")).toHaveLength(1);
    expect(ofType(ast, "Approval")).toHaveLength(1);
    expect(ofType(ast, "Match")).toHaveLength(1);
    expect(ofType(ast, "Raise")).toHaveLength(1);
  });

  it("sdlc.vis: import, binds, fn, parallel for with max, try/escalate, exec", async () => {
    const { ast } = (await parse(join(root, "examples/sdlc/sdlc.ult"))) as { ast: Node };
    expect((ast.imports as Node[]).map((i) => i.path)).toEqual(["std/sdlc.ult"]);
    const prog = named(ast, "Program", "Sdlc");
    expect(prog.binds as Node[]).toHaveLength(2);
    expect((prog.fns as Node[]).map((f) => f.name)).toEqual(["gated"]);
    const fors = ofType(ast, "For");
    expect(fors).toHaveLength(2);
    const par = fors.filter((f) => f.parallel === true);
    expect(par).toHaveLength(1);
    expect(par[0]?.item).toBe("t");
    expect(Number(par[0]?.max)).toBe(3);
    const seq = fors.find((f) => !f.parallel);
    expect(seq?.max).toBeUndefined();
    const tries = ofType(ast, "Try");
    expect(tries).toHaveLength(1);
    expect(Number(tries[0]?.rounds)).toBe(3);
    expect(tries[0]?.err).toBe("e");
    expect(ofType(ast, "Exec")).toHaveLength(1);
    // Two: gated()'s revise loop, and the end-of-wave `changes` loop that decision 51 (T27, owner 2026-11-25) adds.
    expect(ofType(ast, "While")).toHaveLength(2);
    expect(named(ast, "Agent", "Stage").abstract).toBe(true);
    expect(ofType(ast, "Agent")).toHaveLength(6);
  });

  it("every std/*.vis that exists parses with no diagnostics (spec 6.2)", async () => {
    let files: string[] = [];
    try {
      files = readdirSync(join(root, "std")).filter((f) => f.endsWith(".ult"));
    } catch {
      files = [];
    }
    for (const f of files) {
      const res = (await parse(join(root, "std", f))) as { diagnostics: Diag[] };
      expect(res.diagnostics, `${f}\n${fmt(res.diagnostics)}`).toEqual([]);
    }
  });
});

describe("T02 criterion 2: each tests/fixtures/bad/syntax-*.vis gives its expected diagnostic and line", () => {
  const bad = readdirSync(badDir).filter((f) => /^syntax-.*\.ult$/.test(f));

  it("there are at least 8 syntax fixtures", () => {
    expect(bad.length).toBeGreaterThanOrEqual(8);
  });

  for (const f of bad) {
    const src = readFileSync(join(badDir, f), "utf8");
    const line = Number(/^\/\/ expect-line: (\d+)$/m.exec(src)?.[1]);
    const msg = new RegExp(/^\/\/ expect-message: (.+)$/m.exec(src)?.[1] ?? "^$");

    it(`${f}: first error on line ${line}, message matches ${msg}`, async () => {
      expect(Number.isInteger(line)).toBe(true);
      const res = (await parse(join(badDir, f))) as { ast: Node; diagnostics: Diag[] };
      const errs = errors(res.diagnostics);
      expect(errs.length, fmt(res.diagnostics)).toBeGreaterThan(0);
      const first = [...errs].sort((a, b) => a.line - b.line || a.column - b.column)[0] as Diag;
      expect(first.line, fmt(errs)).toBe(line);
      expect(first.column).toBeGreaterThanOrEqual(1);
      expect(first.message).toMatch(msg);
    });

    it(`${f}: same first error line when the file has CRLF line endings`, async () => {
      const res = await parseText(src.replace(/\r?\n/g, "\r\n"));
      const errs = errors(res.diagnostics);
      expect(errs.length).toBeGreaterThan(0);
      expect(Math.min(...errs.map((d) => d.line)), fmt(errs)).toBe(line);
    });
  }
});

describe("T02 adversarial cases", () => {
  it("`package a.b` as the first line sets ast.pkg", async () => {
    const { ast, diagnostics } = await parseText('package ultron.sdlc\nimport "std/sdlc.ult"\nenum E { a }\n');
    expect(diagnostics, fmt(diagnostics)).toEqual([]);
    expect(ast.pkg).toBe("ultron.sdlc");
    expect(ast.imports as Node[]).toHaveLength(1);
  });

  it("a file without `package` has no pkg", async () => {
    const { ast, diagnostics } = await parseText("enum E { a, b, }\n");
    expect(diagnostics, fmt(diagnostics)).toEqual([]);
    expect(ast.pkg).toBeUndefined();
  });

  it("`trusted` is not a modifier: `trusted agent` is an error", async () => {
    const { diagnostics } = await parseText('trusted agent X {\n  model: "sonnet"\n}\n');
    expect(errors(diagnostics).length).toBeGreaterThan(0);
    expect(errors(diagnostics)[0]?.line).toBe(1);
  });

  it("`abstract trusted agent` is an error too", async () => {
    const { diagnostics } = await parseText('\nabstract trusted agent X {\n  model: "sonnet"\n}\n');
    expect(errors(diagnostics).length).toBeGreaterThan(0);
    expect(Math.min(...errors(diagnostics).map((d) => d.line))).toBe(2);
  });

  it("`parallel for … (max: n)` parses and keeps max; plain `parallel for` has no max", async () => {
    const src = [
      "program P(xs: text[]) {",
      "  parallel for x in xs (max: 5) {",
      "    return x",
      "  }",
      "  parallel for y in xs {",
      "    return y",
      "  }",
      "}",
      "",
    ].join("\n");
    const { ast, diagnostics } = await parseText(src);
    expect(diagnostics, fmt(diagnostics)).toEqual([]);
    const fors = ofType(ast, "For");
    expect(fors.map((f) => f.parallel)).toEqual([true, true]);
    expect(Number(fors[0]?.max)).toBe(5);
    expect(fors[1]?.max).toBeUndefined();
  });

  it("`(max: n)` with a non-integer is an error on that line", async () => {
    const src = 'program P(xs: text[]) {\n  parallel for x in xs (max: "two") {\n    return x\n  }\n}\n';
    const { diagnostics } = await parseText(src);
    expect(errors(diagnostics).length).toBeGreaterThan(0);
    expect(Math.min(...errors(diagnostics).map((d) => d.line))).toBe(2);
  });

  it("`///` doc comments before fields, params and methods parse, and the text is kept on the node", async () => {
    const src = [
      "type T {",
      "  /// The headline shown first",
      "  title: text",
      "  // a plain comment is ignored",
      "  count?: number = 3",
      "}",
      "interface I {",
      "  /// Does the thing",
      "  run(/// the input file",
      "      file: uri) -> T",
      "}",
      "",
    ].join("\n");
    const { ast, diagnostics } = await parseText(src);
    expect(diagnostics, fmt(diagnostics)).toEqual([]);
    const field = named(ast, "Field", "title");
    const own = Object.entries(field)
      .filter(([k, v]) => !k.startsWith("$") && typeof v === "string")
      .map(([, v]) => v as string);
    const cstText = (field.$cstNode as { text?: string } | undefined)?.text ?? "";
    expect([...own, cstText].some((s) => s.includes("The headline shown first"))).toBe(true);
    expect(named(ast, "Field", "count").optional).toBe(true);
  });

  it("prompt bodies: multi-line, {{x}} kept, inner quotes and `//` are not comments", async () => {
    const src = [
      "agent A {",
      '  model: "sonnet"',
      '  prompt: """You are "careful". See https://example.com/x // not a comment',
      'Second line with {{name}} and a "quoted" word."""',
      '  go(name: text) -> text """Hello {{name}}, read file:///a b/c.md"""',
      "}",
      "",
    ].join("\n");
    const { ast, diagnostics } = await parseText(src);
    expect(diagnostics, fmt(diagnostics)).toEqual([]);
    const m = named(ast, "Method", "go");
    expect(m.body).toBe("Hello {{name}}, read file:///a b/c.md");
    const settingsText = strings(ofType(ast, "Setting")).join(" | ");
    expect(settingsText).toContain("// not a comment");
    expect(settingsText).toContain("{{name}}");
  });

  it("two prompts on adjacent lines do not merge (PROMPT is non-greedy)", async () => {
    const src = ["agent A {", '  a() -> text """first"""', '  b() -> text """second"""', "}", ""].join("\n");
    const { ast, diagnostics } = await parseText(src);
    expect(diagnostics, fmt(diagnostics)).toEqual([]);
    expect(ofType(ast, "Method").map((m) => m.body)).toEqual(["first", "second"]);
  });

  it("string paths with spaces parse (state `at`, import)", async () => {
    const src = [
      'import "lib/my types.ult"',
      "agent A {",
      '  private state notes: markdown at "my notes/today file.md"',
      "}",
      "",
    ].join("\n");
    const { ast, diagnostics } = await parseText(src);
    expect(diagnostics, fmt(diagnostics)).toEqual([]);
    expect((ast.imports as Node[])[0]?.path).toBe("lib/my types.ult");
    expect(ofType(ast, "StateDecl")[0]?.path).toBe("my notes/today file.md");
  });

  it("a file in a directory whose path has spaces parses (examples copied there)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dir with spaces "));
    const res = await parseText(readFileSync(join(root, "examples/reviewers.ult"), "utf8"), dir);
    expect(res.diagnostics, fmt(res.diagnostics)).toEqual([]);
  });

  it("CRLF versions of all three examples parse with zero diagnostics", async () => {
    for (const ex of ["examples/hello.ult", "examples/reviewers.ult", "examples/sdlc/sdlc.ult"]) {
      const crlf = readFileSync(join(root, ex), "utf8").replace(/\r?\n/g, "\r\n");
      const res = await parseText(crlf);
      expect(res.diagnostics, `${ex}\n${fmt(res.diagnostics)}`).toEqual([]);
    }
  });

  it("CRLF inside a prompt body still parses and keeps {{x}}", async () => {
    const src = 'agent A {\r\n  go(x: text) -> text\r\n    """Line one {{x}}\r\nLine two"""\r\n}\r\n';
    const { ast, diagnostics } = await parseText(src);
    expect(diagnostics, fmt(diagnostics)).toEqual([]);
    expect(named(ast, "Method", "go").body).toContain("{{x}}");
  });

  it("CRLF: an error after CRLF lines is reported on the right 1-based line", async () => {
    const src = 'enum E { a }\r\n\r\nagent A {\r\n  model "sonnet"\r\n}\r\n';
    const { diagnostics } = await parseText(src);
    expect(errors(diagnostics).length).toBeGreaterThan(0);
    expect(Math.min(...errors(diagnostics).map((d) => d.line))).toBe(4);
  });

  it("all call arguments are named; `await approval(subject, by: g)` keeps its positional subject", async () => {
    const src = [
      "program P(d: text) {",
      "  let g = new G()",
      '  let x = await approval(d, by: g, ask: "ok?")',
      '  let y = g.approve(subject: d, ask: "ok?")',
      "  return y",
      "}",
      "",
    ].join("\n");
    const { ast, diagnostics } = await parseText(src);
    expect(diagnostics, fmt(diagnostics)).toEqual([]);
    expect(ofType(ast, "Approval")).toHaveLength(1);
    expect(ofType(ast, "Call").length).toBeGreaterThanOrEqual(1);
  });

  it("an empty file parses to an empty Module with no diagnostics", async () => {
    const { ast, diagnostics } = await parseText("");
    expect(diagnostics).toEqual([]);
    expect(ast.$type).toBe("Module");
    expect(ast.decls ?? []).toEqual([]);
  });

  it("does not throw on garbage; returns diagnostics instead", async () => {
    const res = await parseText("@@@ }}} agent {");
    expect(errors(res.diagnostics).length).toBeGreaterThan(0);
  });
});
