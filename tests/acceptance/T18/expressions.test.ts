// T18 acceptance: expressions + spec grammar sync (tasks.md T18; spec decision 23, §3.2).
// Written by the independent tester before any implementation exists. Developers never edit this file.
//
// ---------------------------------------------------------------------------------------------
// Assumed AST shape for expressions (extends T02's departure 6; `parse(file) -> {ast, diagnostics}`):
//
//   Binary { op: "or" | "and" | "<" | "<=" | ">" | ">=" | "==" | "!=", left: Expr, right: Expr }
//   Unary  { op: "not" | "-", operand: Expr }
//   Parentheses are transparent: `(a)` yields the node for `a` (no wrapper). A wrapper node with a
//     single `expr` property (`$type` Paren / ParenExpr / Group) is tolerated and unwrapped here.
//   A negative number may be either Unary { op: "-", operand: NumberLit { value: 1 } } or
//     NumberLit { value: -1 }; both serialise to `(- 1)` below.
//   Access { receiver, member }, Call { receiver, method, args }, FnCall { fn, ... }, VarRef { name },
//     NumberLit { value: number } as in T02.
//
// Precedence (decision 23), low -> high: or, and, not, comparisons (< <= > >= == != , one level),
// unary minus, member/call. Binary operators are left-associative.
// Unary minus does not stack: `--1` is a syntax error.
// ---------------------------------------------------------------------------------------------
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "../../../src/language/parse.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

type Node = { $type?: string; [k: string]: unknown };
type Diag = { severity: string; message: string; line: number; column: number };

const tmp = mkdtempSync(join(tmpdir(), "ultron t18 "));
let counter = 0;
async function parseText(src: string) {
  const file = join(tmp, `case ${counter++}.ult`);
  writeFileSync(file, src, "utf8");
  return (await parse(file)) as unknown as { ast: Node; diagnostics: Diag[] };
}
const fmt = (d: Diag[]) => d.map((x) => `${x.line}:${x.column} ${x.message}`).join("\n");
const prog = (body: string) => `program P(a: bool) {\n${body}\n}\n`;

function nodes(n: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(n)) {
    for (const x of n) nodes(x, out);
  } else if (n && typeof n === "object" && typeof (n as Node).$type === "string") {
    out.push(n as Node);
    for (const [k, v] of Object.entries(n)) if (!k.startsWith("$")) nodes(v, out);
  }
  return out;
}

/** S-expression of an expression node, e.g. `(or a (and b (not (< c (- 1)))))`. */
function sx(n: unknown): string {
  const node = n as Node;
  if (!node || typeof node !== "object") return `?${String(n)}`;
  switch (node.$type) {
    case "Paren":
    case "ParenExpr":
    case "Group":
      return sx(node.expr);
    case "Binary":
      return `(${node.op} ${sx(node.left)} ${sx(node.right)})`;
    case "Unary":
      return `(${node.op} ${sx(node.operand)})`;
    case "VarRef":
      return String(node.name);
    case "NumberLit": {
      const v = Number(node.value);
      return v < 0 || Object.is(v, -0) ? `(- ${-v})` : String(v);
    }
    case "BoolLit":
      return String(node.value === true);
    case "StringLit":
      return JSON.stringify(node.value);
    case "Access":
      return `${sx(node.receiver)}.${node.member}`;
    case "Call":
      return `${sx(node.receiver)}.${node.method}()`;
    case "FnCall":
      return `${node.fn}()`;
    default:
      return `<${node.$type}>`;
  }
}

/** Parses `let y = <expr>` in a program and returns the value's S-expression; fails on any diagnostic. */
async function expr(src: string): Promise<string> {
  const res = await parseText(prog(`let y = ${src}`));
  expect(res.diagnostics, `${src}\n${fmt(res.diagnostics)}`).toEqual([]);
  const let_ = nodes(res.ast).find((n) => n.$type === "Let");
  expect(let_, "Let node").toBeDefined();
  return sx((let_ as Node).value);
}

describe("T18 precedence: one test per level (decision 23, low -> high)", () => {
  it("or is below and", async () => {
    expect(await expr("a or b and c")).toBe("(or a (and b c))");
    expect(await expr("a and b or c")).toBe("(or (and a b) c)");
  });
  it("and is below not", async () => {
    expect(await expr("not a and b")).toBe("(and (not a) b)");
    expect(await expr("a and not b")).toBe("(and a (not b))");
  });
  it("not is below comparisons", async () => {
    expect(await expr("not a < b")).toBe("(not (< a b))");
    expect(await expr("not a == b")).toBe("(not (== a b))");
  });
  it("every comparison operator parses at the comparison level", async () => {
    for (const op of ["<", "<=", ">", ">=", "==", "!="]) {
      expect(await expr(`a ${op} b and c`)).toBe(`(and (${op} a b) c)`);
    }
  });
  it("comparisons are below unary minus", async () => {
    expect(await expr("a < -b")).toBe("(< a (- b))");
    expect(await expr("-a >= b")).toBe("(>= (- a) b)");
  });
  it("unary minus is below member access and call", async () => {
    expect(await expr("-a.b")).toBe("(- a.b)");
    expect(await expr("-a.m()")).toBe("(- a.m())");
    expect(await expr("not a.b.c")).toBe("(not a.b.c)");
  });
  it("member/call bind tightest inside comparisons", async () => {
    expect(await expr("a.m() < b.c")).toBe("(< a.m() b.c)");
  });
  it("mixed: `a or b and not c < -1`", async () => {
    expect(await expr("a or b and not c < -1")).toBe("(or a (and b (not (< c (- 1)))))");
  });
  it("mixed: `not a or b == c and -d <= e.f`", async () => {
    expect(await expr("not a or b == c and -d <= e.f")).toBe("(or (not a) (and (== b c) (<= (- d) e.f)))");
  });
});

describe("T18 associativity: binary operators are left-associative", () => {
  it("or", async () => {
    expect(await expr("a or b or c")).toBe("(or (or a b) c)");
  });
  it("and", async () => {
    expect(await expr("a and b and c")).toBe("(and (and a b) c)");
  });
  it("comparisons (one level)", async () => {
    expect(await expr("a == b != c")).toBe("(!= (== a b) c)");
    expect(await expr("a < b == c")).toBe("(== (< a b) c)");
  });
});

describe("T18 parentheses override precedence", () => {
  it("(a or b) and c", async () => {
    expect(await expr("(a or b) and c")).toBe("(and (or a b) c)");
  });
  it("not (a and b)", async () => {
    expect(await expr("not (a and b)")).toBe("(not (and a b))");
  });
  it("a and (b or (c or d))", async () => {
    expect(await expr("a and (b or (c or d))")).toBe("(and a (or b (or c d)))");
  });
  it("-(a) and ((a))", async () => {
    expect(await expr("-(a)")).toBe("(- a)");
    expect(await expr("((a))")).toBe("a");
  });
  it("member access and call on a parenthesised expression", async () => {
    expect(await expr("(a).b")).toBe("a.b");
    expect(await expr("(a).m()")).toBe("a.m()");
  });
});

describe("T18 numbers: negative and decimal", () => {
  it("negative integer", async () => {
    expect(await expr("-1")).toBe("(- 1)");
  });
  it("decimals and negative decimals", async () => {
    expect(await expr("2.5")).toBe("2.5");
    expect(await expr("-0.25")).toBe("(- 0.25)");
    expect(await expr("a > -1.5")).toBe("(> a (- 1.5))");
  });
  it("no spaces: a<-1 and a>=-2", async () => {
    expect(await expr("a<-1")).toBe("(< a (- 1))");
    expect(await expr("a>=-2")).toBe("(>= a (- 2))");
  });
});

describe("T18 expressions in every expression position", () => {
  it("if / while conditions, ensures, return, named args", async () => {
    const src = `agent A {
  go(x: number) -> number ensures x >= 0 and not (x > 10), exists(x)
}
program P(a: bool, n: number) {
  fn f(v: number) -> bool { return v < -1 or v > 1 }
  if (a or n < 0) and not a { let z = -n } else if n <= -2.5 { let z = 1 }
  while not a and n != 0 { n = n }
  let r = f(v: -(n))
}
`;
    const res = await parseText(src);
    expect(res.diagnostics, fmt(res.diagnostics)).toEqual([]);
    const ifNode = nodes(res.ast).find((n) => n.$type === "If") as Node;
    expect(sx(ifNode.cond)).toBe("(and (or a (< n 0)) (not a))");
    const method = nodes(res.ast).find((n) => n.$type === "Method") as Node;
    expect(sx((method.ensures as unknown[])[0])).toBe("(and (>= x 0) (not (> x 10)))");
  });
});

describe("T18 nesting limit: parentheses count", () => {
  it("62 nested parens (63 levels with the program's `{`) parse", async () => {
    const res = await parseText(prog(`let y = ${"(".repeat(62)}a${")".repeat(62)}`));
    expect(res.diagnostics, fmt(res.diagnostics)).toEqual([]);
  });
  it("70 nested parens give one 'Nesting too deep' error and never throw", async () => {
    const res = await parseText(prog(`let y = ${"(".repeat(70)}a${")".repeat(70)}`));
    expect(res.diagnostics).toHaveLength(1);
    expect(res.diagnostics[0]?.message).toMatch(/nesting too deep/i);
    expect(res.diagnostics[0]?.line).toBe(2);
  });
  it("5000 nested `not (` then a normal file parses cleanly", async () => {
    const bad = await parseText(prog(`let y = ${"not (".repeat(5000)}a`));
    expect(bad.diagnostics.length).toBeGreaterThan(0);
    const ok = await parseText(prog("let y = (a or a) and not a"));
    expect(ok.diagnostics, fmt(ok.diagnostics)).toEqual([]);
  });
  it("long flat chains have no limit", async () => {
    const res = await parseText(prog(`let y = a${" and a or a".repeat(2000)}`));
    expect(res.diagnostics, fmt(res.diagnostics).slice(0, 500)).toEqual([]);
  });
  // Round 1 tester finding: a finished `not` must stop counting toward the nesting limit at the end of its
  // statement, so flat statements keep T02's "no limit" contract.
  it("200 flat expression statements starting with `not` have no limit", async () => {
    const res = await parseText(prog("not a\n".repeat(200)));
    expect(res.diagnostics, fmt(res.diagnostics).slice(0, 500)).toEqual([]);
  });
  it("200 flat statements alternating `not a` and `a.run()` have no limit", async () => {
    const res = await parseText(prog("not a\na.run()\n".repeat(100)));
    expect(res.diagnostics, fmt(res.diagnostics).slice(0, 500)).toEqual([]);
  });
  // Round 2 additions: `not` chains through `(` and `[`, split across lines, and the costliest levels.
  const alt = (n: number) => Array.from({ length: n }, (_, i) => (i % 2 ? "not [" : "not (")).join("");
  const close = (n: number) =>
    Array.from({ length: n }, (_, i) => (i % 2 ? "]" : ")"))
      .reverse()
      .join("");
  it("alternating `not (` / `not [` x31 (62 levels + program) parses", async () => {
    const res = await parseText(prog(`let y = ${alt(31)}a${close(31)}`));
    expect(res.diagnostics, fmt(res.diagnostics)).toEqual([]);
  });
  it("alternating `not (` / `not [` x33 gives one 'Nesting too deep' error", async () => {
    const res = await parseText(prog(`let y = ${alt(33)}a${close(33)}`));
    expect(res.diagnostics).toHaveLength(1);
    expect(res.diagnostics[0]?.message).toMatch(/nesting too deep/i);
  });
  it("a `not` chain split across lines inside brackets still counts", async () => {
    const ok = await parseText(prog(`let y = (${"not\n".repeat(40)}a)`));
    expect(ok.diagnostics, fmt(ok.diagnostics)).toEqual([]);
    const deep = await parseText(prog(`let y = (${"not\n".repeat(70)}a)`));
    expect(deep.diagnostics).toHaveLength(1);
    expect(deep.diagnostics[0]?.message).toMatch(/nesting too deep/i);
  });
  it("62 levels of `not -a.m(b: ` (uncounted not and minus per level) parse without an internal failure", async () => {
    const res = await parseText(prog(`let y = ${"not -a.m(b: ".repeat(62)}x${")".repeat(62)}`));
    expect(res.diagnostics, fmt(res.diagnostics)).toEqual([]);
  });
});

describe("T18 malformed expressions give diagnostics and never throw", () => {
  const bad: Record<string, string> = {
    "--1": "let y = --1",
    "( )": "let y = ( )",
    "a <": "let y = a <",
    not: "let y = not",
    "a and": "let y = a and",
    "or a": "let y = or a",
    "a < < b": "let y = a < < b",
    "unclosed (a": "let y = (a",
    "stray )": "let y = a)",
    "- alone": "let y = -",
  };
  for (const [name, body] of Object.entries(bad)) {
    it(name, async () => {
      let res: { diagnostics: Diag[] } | undefined;
      await expect(
        (async () => {
          res = await parseText(prog(body));
        })(),
      ).resolves.toBeUndefined();
      const errs = (res?.diagnostics ?? []).filter((d) => d.severity === "error");
      expect(errs.length, `${name} should give an error`).toBeGreaterThan(0);
      expect(fmt(errs)).not.toMatch(/internal parser failure/i);
      for (const e of errs) {
        expect(e.line).toBeGreaterThanOrEqual(1);
        expect(e.line).toBeLessThanOrEqual(3);
        expect(e.column).toBeGreaterThanOrEqual(1);
      }
    });
  }
  it("the error for `a <` is on the expression line or at end of file", async () => {
    const res = await parseText(prog("let y = a <"));
    expect(res.diagnostics[0]?.line).toBeGreaterThanOrEqual(2);
  });
});

describe("T18 regressions: examples still parse", () => {
  for (const ex of ["examples/hello.ult", "examples/reviewers.ult", "examples/sdlc/sdlc.ult"]) {
    it(`${ex} parses with no diagnostics`, async () => {
      const res = (await parse(join(root, ex))) as unknown as { diagnostics: Diag[] };
      expect(res.diagnostics, fmt(res.diagnostics)).toEqual([]);
    });
  }
  it("`x.m(file)` with a bad arg is still one error at the arg, not a parenthesised statement", async () => {
    const res = await parseText(prog("let s = a\ns.summarize(file)"));
    expect(res.diagnostics.length).toBeGreaterThan(0);
    expect(res.diagnostics[0]?.line).toBe(3);
  });
  it("`for x in xs (max: 3)` is still a capped loop, not a call", async () => {
    const res = await parseText(prog("parallel for x in a.items (max: 3) { let y = x }"));
    expect(res.diagnostics, fmt(res.diagnostics)).toEqual([]);
    const f = nodes(res.ast).find((n) => n.$type === "For") as Node;
    expect(f.max).toBe(3);
  });
});

// ---------------------------------------------------------------------------------------------
// Spec sync: the ```langium block in spec §3.2 defines exactly the rules of ultron.langium.
// A rule definition is a line starting at column 0 with an optional `entry` / `hidden` / `terminal` /
// `fragment` prefix, the rule name, an optional `returns X` / `infers X`, then `:`; or `type X =`.
// ---------------------------------------------------------------------------------------------
const RULE = /^(?:(?:entry|hidden|terminal|fragment)\s+)*([A-Za-z_]\w*)\s*(?:(?:returns|infers)\s+\w+\s*)?:/;
const TYPE = /^type\s+([A-Za-z_]\w*)\s*=/;
function ruleNames(text: string): Set<string> {
  const out = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = RULE.exec(line) ?? TYPE.exec(line);
    if (m?.[1]) out.add(m[1]);
  }
  return out;
}
function specGrammarBlock(): string {
  const spec = readFileSync(join(root, "sdlc", "v0", "spec.md"), "utf8");
  const start = spec.search(/^### 3\.2\b/m);
  expect(start, "spec has a §3.2 heading").toBeGreaterThanOrEqual(0);
  const rest = spec.slice(start);
  // Skip the §3.2 heading line itself, then stop at the next heading of any level.
  const bodyStart = rest.indexOf("\n") + 1;
  const next = rest.slice(bodyStart).search(/^#+ /m);
  const section = next >= 0 ? rest.slice(0, bodyStart + next) : rest;
  const m = /```langium\r?\n([\s\S]*?)```/.exec(section);
  expect(m, "§3.2 has a ```langium block").not.toBeNull();
  return m?.[1] ?? "";
}

describe("T18 spec §3.2 grammar matches ultron.langium", () => {
  const grammar = readFileSync(join(root, "src", "language", "ultron.langium"), "utf8");
  const real = ruleNames(grammar);

  it("the grammar defines the expression rules (sanity of the rule scanner)", () => {
    expect(real.has("Module")).toBe(true);
    expect(real.has("Expr")).toBe(true);
    expect(real.size).toBeGreaterThan(40);
  });
  it("every rule in ultron.langium is defined in the spec block", () => {
    const spec = ruleNames(specGrammarBlock());
    const missing = [...real].filter((r) => !spec.has(r));
    expect(missing, `missing from spec §3.2: ${missing.join(", ")}`).toEqual([]);
  });
  it("the spec block defines no rule that ultron.langium lacks", () => {
    const spec = ruleNames(specGrammarBlock());
    const stale = [...spec].filter((r) => !real.has(r));
    expect(stale, `stale in spec §3.2: ${stale.join(", ")}`).toEqual([]);
  });
  it("the spec block names the new operators", () => {
    const block = specGrammarBlock();
    for (const op of ["'or'", "'and'", "'not'", "'<='", "'>='", "'<'", "'>'", "'-'", "'('"]) {
      expect(block, `spec block mentions ${op}`).toContain(op);
    }
  });
});
