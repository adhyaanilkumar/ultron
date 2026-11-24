// T05 round-2 verification: state `at` paths that are unsafe on Windows or collide (tester, 2026-11-25).
// Written by the independent tester. Developers never edit this file.
// Rule tested: every state file must be its own file on Windows (case-insensitive; trailing dots and spaces
// are stripped; device names like NUL/CON are not files) and addressable by a vis:// ref (T04 REF_PATTERN
// segments: no whitespace, `%`, `\`). A bad path or a collision gives an error diagnostic.
import { beforeAll, describe, expect, it } from "vitest";
import { type CompileResult, type CompilerApi, loadCompiler, parseOk } from "./helpers.js";

let api: CompilerApi;

beforeAll(async () => {
  api = await loadCompiler();
});

function errors(result: CompileResult): string[] {
  return result.diagnostics
    .filter((d) => (d as { severity?: string }).severity !== "warning")
    .map((d) => `${d.code}: ${d.message}`);
}

function compileAgent(body: string): CompileResult {
  return api.compile(parseOk(`agent S {\n  tools: ["Read"]\n${body}\n}\n`));
}

describe("T05 verify r2: Windows-unsafe or unaddressable state paths", () => {
  it.each([
    ["trailing dot", "x.md."],
    ["trailing space", "x.md "],
    ["space in a segment", "my dir/x.md"],
    ["device name NUL", "nul"],
    ["device name CON", "CON"],
    ["device name with extension", "logs/aux.md"],
    ["device name COM1", "com1.json"],
    ["percent escape", "%2e%2e/x.md"],
    ["control character", `x${String.fromCharCode(1)}.md`],
  ])("`at` with a %s is an error", (_label, at) => {
    const result = compileAgent(`  private state a: markdown at ${JSON.stringify(at)}`);
    expect(errors(result).length, `state at ${JSON.stringify(at)} was accepted`).toBeGreaterThan(0);
  });

  it("ordinary paths stay accepted", () => {
    const result = compileAgent(
      `  private state a: markdown at "notes/run-1_final.v2.md"\n  public state b: markdown at "console.md"`,
    );
    expect(errors(result)).toEqual([]);
  });
});

describe("T05 verify r2: two state fields never share one file", () => {
  it("an `at` equal to another field's default path is an error", () => {
    const result = compileAgent(`  private state a: markdown\n  private state b: markdown at "a.md"`);
    expect(errors(result).length, "a and b both map to private/a.md").toBeGreaterThan(0);
  });

  it("paths that differ only in case are an error (Windows)", () => {
    const result = compileAgent(`  private state a: markdown at "Notes.md"\n  private state b: markdown at "notes.md"`);
    expect(errors(result).length).toBeGreaterThan(0);
  });

  it("a child field may not reuse a parent field's file", () => {
    const result = api.compile(
      parseOk(
        `agent P {\n  tools: ["Read"]\n  private state a: markdown\n}\nagent C extends P {\n  private state b: markdown at "a.md"\n}\n`,
      ),
    );
    expect(errors(result).length).toBeGreaterThan(0);
  });

  it("the same file name under different access dirs is fine", () => {
    const result = compileAgent(`  private state a: markdown\n  public state b: markdown at "a.md"`);
    expect(errors(result)).toEqual([]);
  });
});
