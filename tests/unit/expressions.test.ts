// T18 developer unit tests: expression AST shape, keywords, `not` run limit.
import { describe, expect, it } from "vitest";
import { MAX_NESTING, parseString } from "../../src/language/parse.js";

type Node = { $type?: string; [k: string]: unknown };

const prog = (body: string) => `program P(a: bool, b: bool) {\n${body}\n}\n`;

function letValue(src: string): Node {
  const { ast, diagnostics } = parseString(prog(`let y = ${src}`));
  expect(diagnostics).toEqual([]);
  const program = (ast.decls as unknown as Node[])[0] as Node;
  const stmt = (program.body as Node[])[0] as Node;
  expect(stmt.$type).toBe("Let");
  return stmt.value as Node;
}

const errors = (body: string) => parseString(prog(body)).diagnostics.filter((d) => d.severity === "error");

describe("expression AST shape", () => {
  it("binary operators build Binary {op, left, right}", () => {
    const v = letValue("a or b");
    expect(v.$type).toBe("Binary");
    expect(v.op).toBe("or");
    expect((v.left as Node).$type).toBe("VarRef");
    expect((v.right as Node).name).toBe("b");
  });

  it("not and unary minus build Unary {op, operand}", () => {
    const n = letValue("not a");
    expect(n).toMatchObject({ $type: "Unary", op: "not", operand: { $type: "VarRef", name: "a" } });
    const m = letValue("-2.5");
    expect(m).toMatchObject({ $type: "Unary", op: "-", operand: { $type: "NumberLit", value: 2.5 } });
  });

  it("parentheses leave no wrapper node", () => {
    expect(letValue("((a))")).toMatchObject({ $type: "VarRef", name: "a" });
  });

  it("`not` stacks, unary minus does not", () => {
    expect(letValue("not not a")).toMatchObject({ op: "not", operand: { op: "not", operand: { name: "a" } } });
    expect(errors("let y = --a").length).toBeGreaterThan(0);
    expect(letValue("-(-a)")).toMatchObject({ op: "-", operand: { op: "-", operand: { name: "a" } } });
  });

  it("comparison chains are left-associative on one level", () => {
    expect(letValue("a < b >= c")).toMatchObject({ op: ">=", left: { op: "<" }, right: { name: "c" } });
  });
});

describe("and / or / not are reserved", () => {
  it.each(["not", "a and", "or a", "a or", "and"])("`let y = %s` is an error", (body) => {
    expect(errors(`let y = ${body}`).length).toBeGreaterThan(0);
  });
  it("cannot name a variable", () => {
    expect(errors("let and = a").length).toBeGreaterThan(0);
  });
  it("names that only start with a keyword are plain names", () => {
    expect(letValue("notes or order")).toMatchObject({ op: "or", left: { name: "notes" }, right: { name: "order" } });
  });
});

describe("expressions in statement positions", () => {
  it("a parenthesised expression statement parses", () => {
    expect(parseString(prog("(a)")).diagnostics).toEqual([]);
  });
  it("`f(x)` stays a free call with a positional arg", () => {
    const v = letValue("f(a and b)");
    expect(v.$type).toBe("FnCall");
    expect((v.positional as Node[])[0]).toMatchObject({ op: "and" });
  });
});

describe("`not` runs count toward the nesting limit", () => {
  it("5000 stacked `not` give one nesting diagnostic instead of overflowing", () => {
    const { diagnostics } = parseString(prog(`let y = ${"not ".repeat(5000)}a`));
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toMatch(/Nesting too deep/);
    expect(diagnostics[0]?.line).toBe(2);
  });
  it("a run just inside the limit parses", () => {
    expect(parseString(prog(`let y = ${"not ".repeat(MAX_NESTING - 2)}a`)).diagnostics).toEqual([]);
  });
  it("many separate `not`s in a flat chain or across statements are not summed", () => {
    const flat = `let y = not a${" and not a".repeat(200)}`;
    expect(parseString(prog(flat)).diagnostics).toEqual([]);
    const stmts = "let y = not a\n".repeat(200);
    expect(parseString(prog(stmts)).diagnostics).toEqual([]);
  });
  it("parens and `not` add up", () => {
    const deep = `let y = ${"not (".repeat(40)}a${")".repeat(40)}`;
    expect(parseString(prog(deep)).diagnostics[0]?.message).toMatch(/Nesting too deep/);
  });
  it("flat `not` expression statements have no limit (a run ends at any other token)", () => {
    expect(parseString(prog("not a\n".repeat(200))).diagnostics).toEqual([]);
    expect(parseString(prog("not a.b < c\n(not a)\n".repeat(100))).diagnostics).toEqual([]);
    expect(parseString(prog(`let y = [${"not a, ".repeat(200)}a]`)).diagnostics).toEqual([]);
  });
  it("`not [` chains still count", () => {
    const deep = `let y = ${"not [".repeat(40)}a${"]".repeat(40)}`;
    expect(parseString(prog(deep)).diagnostics[0]?.message).toMatch(/Nesting too deep/);
  });
});

describe("`to` is a soft keyword (T04: `Edge { to: ... }`)", () => {
  it("a field and a param named `to` parse", () => {
    const src = "type Edge {\n  from: text\n  to: text\n}\ninterface I {\n  go(to: text) -> text\n}\n";
    expect(parseString(src).diagnostics).toEqual([]);
  });
  it("`bind Gate to HumanGate` still parses", () => {
    const src =
      "interface Gate {\n  ok(x: text) -> bool\n}\nagent HumanGate implements Gate {\n}\nprogram P(to: text) {\n  bind Gate to HumanGate\n  let y = to\n}\n";
    const { ast, diagnostics } = parseString(src);
    expect(diagnostics).toEqual([]);
    const program = (ast.decls as unknown as Node[])[2] as Node;
    expect((program.binds as Node[]).length).toBe(1);
  });
});
