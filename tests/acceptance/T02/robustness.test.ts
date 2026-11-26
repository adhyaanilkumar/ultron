// T02 acceptance, round 1 additions by the independent tester: parser robustness.
// Contract (same as parse.test.ts): parse(file) never throws on bad input; problems come back as diagnostics.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "../../../src/language/parse.js";

type Diag = { severity: string; message: string; line: number; column: number };
const tmp = mkdtempSync(join(tmpdir(), "ultron t02 robust "));
let n = 0;
async function parseText(src: string) {
  const file = join(tmp, `case ${n++}.vis`);
  writeFileSync(file, src, "utf8");
  return (await parse(file)) as unknown as { ast: { $type: string }; diagnostics: Diag[] };
}

describe("T02 robustness: parse never throws", () => {
  it("1000 unclosed `[` in a setting returns error diagnostics instead of throwing", async () => {
    const res = await parseText(`agent A {\n  tools: ${"[".repeat(1000)}\n}\n`);
    expect(res.diagnostics.filter((d) => d.severity === "error").length).toBeGreaterThan(0);
  });

  it("300 nested `if` blocks return without throwing (diagnostics allowed)", async () => {
    const src = `program P(x: bool) {\n${"if x {\n".repeat(300)}return x\n${"}\n".repeat(300)}}\n`;
    const res = await parseText(src);
    expect(Array.isArray(res.diagnostics)).toBe(true);
  });

  it("a garbage file of 300 unclosed `if x {` returns error diagnostics instead of throwing", async () => {
    const res = await parseText(`program P(x: bool) {\n${"if x {\n".repeat(300)}`);
    expect(res.diagnostics.filter((d) => d.severity === "error").length).toBeGreaterThan(0);
  });
});

describe("T02 robustness: inputs that must parse", () => {
  it("a UTF-8 BOM at the start of a file is accepted", async () => {
    const res = await parseText(`${String.fromCodePoint(0xfeff)}package a.b\nenum E { a }\n`);
    expect(res.diagnostics).toEqual([]);
  });

  it("path-level workspace rules (decision 22) parse as a setting value", async () => {
    const src = [
      "agent Developer {",
      '  workspace: { read: ["**"], write: ["src/**", "tests/unit/**"], deny: ["tests/acceptance/**"] }',
      "  maxTurns: 40",
      "  budget: 2.5",
      "}",
      "",
    ].join("\n");
    const res = await parseText(src);
    expect(res.diagnostics).toEqual([]);
  });

  it("an unterminated prompt at end of file reports an error on the prompt's opening line", async () => {
    const res = await parseText('agent A {\n  go() -> text """never closed\n');
    const errs = res.diagnostics.filter((d) => d.severity === "error");
    expect(errs.length).toBeGreaterThan(0);
    expect(Math.min(...errs.map((d) => d.line))).toBe(2);
  });

  it("a 3000-agent file parses with no diagnostics in under 5 s", async () => {
    let src = "";
    for (let i = 0; i < 3000; i++)
      src += `agent A${i} {\n  model: "sonnet"\n  go${i}(x: text) -> text """do {{x}}"""\n}\n`;
    const t = Date.now();
    const res = await parseText(src);
    expect(res.diagnostics).toEqual([]);
    expect(Date.now() - t).toBeLessThan(5000);
  });
});
