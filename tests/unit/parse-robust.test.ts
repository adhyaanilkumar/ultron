// T02 round 2 developer unit tests: nesting limit, parser reset after failure, BOM.
import { describe, expect, it } from "vitest";
import { MAX_NESTING, parseString } from "../../src/language/parse.js";

const deepIf = (n: number) => `program P(x: bool) {\n${"if x {\n".repeat(n)}return x\n${"}\n".repeat(n)}}\n`;

describe("parse: nesting limit", () => {
  it("nesting deeper than MAX_NESTING gives one error at the first bracket past the limit", () => {
    const { ast, diagnostics } = parseString(deepIf(MAX_NESTING + 5));
    expect(ast.$type).toBe("Module");
    expect(diagnostics).toHaveLength(1);
    const d = diagnostics[0];
    expect(d?.severity).toBe("error");
    expect(d?.message).toMatch(/nest/i);
    // line 1 opens the program brace (depth 1); `if x {` on line k opens depth k.
    expect(d?.line).toBe(MAX_NESTING + 1);
    expect(d?.column).toBe(6);
  });

  it("nesting just inside the limit parses clean", () => {
    expect(parseString(deepIf(MAX_NESTING - 1)).diagnostics).toEqual([]);
  });

  it("brackets inside strings, prompts and comments do not count", () => {
    const src = `agent A {\n  // ${"{".repeat(500)}\n  model: "${"[".repeat(500)}"\n  go() -> text """${"(".repeat(500)}"""\n}\n`;
    expect(parseString(src).diagnostics).toEqual([]);
  });

  it("a 5000-link `else if` chain gives a nesting diagnostic instead of overflowing the stack", () => {
    const src = `program P(x: bool) {\n  if x { return x }${" else if x { return x }".repeat(5000)}\n}\n`;
    const { diagnostics } = parseString(src);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toMatch(/Nesting too deep/);
    expect(diagnostics[0]?.line).toBe(2);
  });

  it("many short `else if` chains in one block are not summed", () => {
    const chain = `  if x { return x }${" else if x { return x }".repeat(20)}\n`;
    expect(parseString(`program P(x: bool) {\n${chain.repeat(10)}}\n`).diagnostics).toEqual([]);
  });

  it("1000 unclosed `[` gives a diagnostic, and the next parse is clean", () => {
    const bad = parseString(`agent A {\n  tools: ${"[".repeat(1000)}\n}\n`);
    expect(bad.diagnostics.length).toBeGreaterThan(0);
    expect(parseString('enum E { a }\nagent A {\n  model: "x"\n}\n').diagnostics).toEqual([]);
  });
});

describe("parse: BOM", () => {
  it("a leading BOM is dropped, so columns on line 1 are unchanged", () => {
    const { diagnostics } = parseString(`${String.fromCodePoint(0xfeff)}enum E { a b }\n`);
    expect(diagnostics[0]?.line).toBe(1);
    expect(diagnostics[0]?.column).toBe(12);
  });
});
