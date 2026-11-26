// T02 developer unit tests for src/language/parse.ts (the tester's acceptance tests live in tests/acceptance/T02).
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "../../src/language/parse.js";

type Node = { $type?: string; [k: string]: unknown };

const dir = mkdtempSync(join(tmpdir(), "ultron unit "));
let n = 0;
async function parseText(src: string) {
  const file = join(dir, `u${n++}.ult`);
  writeFileSync(file, src, "utf8");
  return parse(file);
}
function all(x: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(x)) for (const y of x) all(y, out);
  else if (x && typeof x === "object" && typeof (x as Node).$type === "string") {
    out.push(x as Node);
    for (const [k, v] of Object.entries(x)) if (!k.startsWith("$")) all(v, out);
  }
  return out;
}
const ofType = (ast: unknown, t: string) => all(ast).filter((x) => x.$type === t);

describe("parse: soft keywords as names", () => {
  it("allows `doc`, `type`, `text`, `model`, `max` as parameter, field and variable names", async () => {
    const src = [
      "type T { type: text\n model: text }",
      "program P(doc: text, max: number) {",
      "  let text = doc",
      "  return text",
      "}",
      "",
    ].join("\n");
    const { ast, diagnostics } = await parseText(src);
    expect(diagnostics).toEqual([]);
    expect(ofType(ast, "Field").map((f) => f.name)).toEqual(["type", "model"]);
    expect(ofType(ast, "Param").map((p) => p.name)).toEqual(["doc", "max"]);
  });
});

describe("parse: expressions", () => {
  it("free calls take positional args (ensures exists(x)) or named args (gated(a: x))", async () => {
    const src = [
      "agent A {",
      '  go() -> text ensures exists(notes), valid(notes) """x"""',
      "}",
      "program P(x: text) {",
      "  let y = gated(stage: x, by: x)",
      "  return y",
      "}",
      "",
    ].join("\n");
    const { ast, diagnostics } = await parseText(src);
    expect(diagnostics).toEqual([]);
    const calls = ofType(ast, "FnCall");
    expect(calls.map((c) => c.fn)).toEqual(["exists", "valid", "gated"]);
    expect(ofType(ast, "Method")[0]?.ensures).toHaveLength(2);
  });

  it("compare, member access and method calls build Binary / Access / Call nodes", async () => {
    const src = "program P(r: text) {\n  if r.a.b(x: 1) != 0 { return r }\n}\n";
    const { ast, diagnostics } = await parseText(src);
    expect(diagnostics).toEqual([]);
    const bin = ofType(ast, "Binary")[0];
    expect(bin?.op).toBe("!=");
    expect((bin?.left as Node | undefined)?.$type).toBe("Call");
    expect(((bin?.left as Node | undefined)?.receiver as Node | undefined)?.$type).toBe("Access");
  });

  it("a for collection is a member path, so `(max: n)` is never read as call args", async () => {
    const src = "program P(w: text) {\n  parallel for t in w.tasks (max: 2) { return t }\n}\n";
    const { ast, diagnostics } = await parseText(src);
    expect(diagnostics).toEqual([]);
    const f = ofType(ast, "For")[0];
    expect(f?.max).toBe(2);
    expect((f?.coll as Node | undefined)?.$type).toBe("Access");
  });
});

describe("parse: values", () => {
  it("prompt bodies drop the triple quotes and turn CRLF into LF", async () => {
    const { ast } = await parseText('agent A {\r\n  go() -> text """a\r\nb"""\r\n}\r\n');
    expect(ofType(ast, "Method")[0]?.body).toBe("a\nb");
  });

  it("consecutive `///` lines form one doc comment without the slashes", async () => {
    const { ast, diagnostics } = await parseText("type T {\n  /// one\n  /// two\n  a: text\n}\n");
    expect(diagnostics).toEqual([]);
    expect(ofType(ast, "Field")[0]?.doc).toBe("one\ntwo");
  });

  it("strings drop their quotes; numbers are numbers", async () => {
    const { ast, diagnostics } = await parseText('agent A {\n  model: "sonnet"\n  maxTurns: 12\n  budget: 2.5\n}\n');
    expect(diagnostics).toEqual([]);
    const vals = ofType(ast, "Setting").map((s) => (s.value as Node).value);
    expect(vals).toEqual(["sonnet", 12, 2.5]);
  });
});

describe("parse: diagnostics", () => {
  it("an error at end of input still has a positive line and column", async () => {
    const { diagnostics } = await parseText("agent A {\n  model: ");
    expect(diagnostics.length).toBeGreaterThan(0);
    for (const d of diagnostics) {
      expect(d.severity).toBe("error");
      expect(d.line).toBeGreaterThanOrEqual(1);
      expect(d.column).toBeGreaterThanOrEqual(1);
      expect(Number.isInteger(d.line) && Number.isInteger(d.column)).toBe(true);
    }
    expect(Math.min(...diagnostics.map((d) => d.line))).toBe(2);
  });

  it("a lexer error reports its 1-based position", async () => {
    const { diagnostics } = await parseText("enum E {\n  a, #b\n}\n");
    const first = diagnostics[0];
    expect(first?.line).toBe(2);
    expect(first?.column).toBe(6);
  });
});
