// T13 round 2 developer unit tests: contract.json lists WriteConflict for prompt methods of classes that may
// write the workspace (spec 4 Contract row, 4.1 write claims).
import { describe, expect, it } from "vitest";
import { compile } from "../../src/compiler/index.js";
import { parseString } from "../../src/language/parse.js";

const src = (workspace: string, tools: string) => `package unit
type Out { ok: bool }
agent A {
  model: "haiku"
  tools: [${tools}]
  ${workspace}
  prompt: """p"""
  go(x: text) -> Out """do {{x}}"""
  native n(x: text) -> text
}
`;

function errors(workspace: string, tools: string) {
  const { ast } = parseString(src(workspace, tools), "a.vis");
  const r = compile(ast, { package: "unit" });
  const m = r.contracts.A?.methods;
  return { go: m?.go?.errors ?? [], n: m?.n?.errors ?? [] };
}

describe("contract errors and WriteConflict", () => {
  it("a class that may write the workspace lists WriteConflict on prompt methods only", () => {
    const e = errors('workspace: "write"', '"Read", "Write"');
    expect(e.go).toContain("WriteConflict");
    expect(e.go).toContain("GuardViolation");
    expect(e.n).not.toContain("WriteConflict");
  });

  it("write globs count; read-only, none, or no write tool do not", () => {
    expect(errors('workspace: { write: ["src/**"] }', '"Edit"').go).toContain("WriteConflict");
    expect(errors('workspace: "read"', '"Read", "Write"').go).not.toContain("WriteConflict");
    expect(errors("", '"Read", "Write"').go).not.toContain("WriteConflict");
    expect(errors('workspace: "write"', '"Read"').go).not.toContain("WriteConflict");
  });
});
