// T02 acceptance, round 2 additions by the independent tester: the nesting limit and long inputs.
// Contract: parse(file) never throws. `{ [ (` nested deeper than the documented limit (64 in round 2)
// give one "Nesting too deep" error at the offending token; brackets inside prompts, strings and
// comments do not count; flat repetition (member chains, argument lists, statements) has no limit.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "../../../src/language/parse.js";

type Diag = { severity: string; message: string; line: number; column: number };
const tmp = mkdtempSync(join(tmpdir(), "ultron t02 limits "));
let n = 0;
async function parseText(src: string) {
  const file = join(tmp, `case ${n++}.vis`);
  writeFileSync(file, src, "utf8");
  return (await parse(file)) as unknown as { diagnostics: Diag[] };
}
const prog = (body: string) => `program P(x: bool) {\n${body}\n}\n`;
const fmt = (d: Diag[]) => d.map((x) => `${x.line}:${x.column} ${x.message}`).join("\n");

describe("T02 limits: brackets that are not code do not count", () => {
  const many = "{[(".repeat(500);
  it("brackets inside a prompt body", async () => {
    const res = await parseText(`agent A {\n  go() -> text """${many}"""\n}\n`);
    expect(res.diagnostics, fmt(res.diagnostics)).toEqual([]);
  });
  it("brackets inside a string", async () => {
    const res = await parseText(`agent A {\n  model: "${many}"\n}\n`);
    expect(res.diagnostics, fmt(res.diagnostics)).toEqual([]);
  });
  it("brackets inside // and /// comments", async () => {
    const res = await parseText(`// ${many}\n/// ${many}\nenum E { a }\n`);
    expect(res.diagnostics, fmt(res.diagnostics)).toEqual([]);
  });
});

describe("T02 limits: nesting just under the limit parses", () => {
  const d = 62; // + the program's own `{` = 63 levels
  const cases: Record<string, string> = {
    "nested if": `${"if x {\n".repeat(d)}return x\n${"}\n".repeat(d)}`,
    "nested new": `let y = ${"new X(a: ".repeat(d)}x${")".repeat(d)}`,
    "nested fn call": `let y = ${"f(a: ".repeat(d)}x${")".repeat(d)}`,
    "nested method call": `let y = ${"a.m(b: ".repeat(d)}x${")".repeat(d)}`,
    "nested approval": `let y = ${"await approval(".repeat(d)}x${", by: g)".repeat(d)}`,
    "nested list": `let y = ${"[".repeat(d)}${"]".repeat(d)}`,
    "nested object": `let y = ${"{ a: ".repeat(d)}1${" }".repeat(d)}`,
    "else-if chain of 60": `if x { return x }${" else if x { return x }".repeat(60)}`,
  };
  for (const [name, body] of Object.entries(cases)) {
    it(name, async () => {
      const res = await parseText(prog(body));
      expect(res.diagnostics, fmt(res.diagnostics)).toEqual([]);
    });
  }
});

describe("T02 limits: nesting over the limit is one clear error, and the parser still works after", () => {
  it("70 nested `if` blocks give 'Nesting too deep' on the offending line", async () => {
    const res = await parseText(prog(`${"if x {\n".repeat(70)}return x\n${"}\n".repeat(70)}`));
    const errs = res.diagnostics.filter((x) => x.severity === "error");
    expect(errs.length).toBeGreaterThan(0);
    expect(errs[0]?.message).toMatch(/nesting too deep/i);
    expect(errs[0]?.line).toBeGreaterThan(1);
    expect(errs[0]?.line).toBeLessThanOrEqual(70);
  });

  it("5000 nested `(` then a normal file: the normal file parses cleanly", async () => {
    const bad = await parseText(prog(`let y = ${"f(a: ".repeat(5000)}x`));
    expect(bad.diagnostics.length).toBeGreaterThan(0);
    const ok = await parseText("enum E { a }\n");
    expect(ok.diagnostics).toEqual([]);
  });
});

describe("T02 limits: flat repetition has no limit", () => {
  const cases: Record<string, string> = {
    "member chain x5000": `let y = a${".b".repeat(5000)}`,
    "call chain x5000": `let y = a${".m()".repeat(5000)}`,
    "5000 named args": `let y = f(${Array.from({ length: 5000 }, (_, i) => `a${i}: 1`).join(", ")})`,
    "20000 list items": `let y = [${"1, ".repeat(20000)}1]`,
    "20000 statements": "let y = 1\n".repeat(20000),
  };
  for (const [name, body] of Object.entries(cases)) {
    it(name, async () => {
      const res = await parseText(prog(body));
      expect(res.diagnostics, fmt(res.diagnostics).slice(0, 500)).toEqual([]);
    });
  }

  it("a 200k-token garbage file returns quickly with diagnostics", async () => {
    const t = Date.now();
    const res = await parseText("} ] ) ".repeat(70000));
    expect(res.diagnostics.length).toBeGreaterThan(0);
    expect(Date.now() - t).toBeLessThan(5000);
  });
});
