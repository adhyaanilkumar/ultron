// `to` is a soft keyword (T04 round 1, orchestrator decision): a field may be named `to`, and `bind I to C` still parses.
import { describe, expect, it } from "vitest";
import { parseString } from "../../src/language/parse.js";

type Json = Record<string, unknown>;

describe("soft keyword `to`", () => {
  it("a field named `to` parses", () => {
    const { ast, diagnostics } = parseString("type Edge {\n  from: text\n  to: text\n}\n");
    expect(diagnostics).toEqual([]);
    const edge = (ast.decls as unknown as Json[])[0] as Json;
    expect((edge.fields as Json[]).map((f) => f.name)).toEqual(["from", "to"]);
  });

  it("`bind Gate to HumanGate` still parses", () => {
    const { ast, diagnostics } = parseString("program P() {\n  bind Gate to HumanGate\n  let to = 1\n  return to\n}\n");
    expect(diagnostics).toEqual([]);
    const program = (ast.decls as unknown as Json[])[0] as Json;
    const bind = (program.binds as Json[])[0] as Json;
    expect((bind.iface as Json).$refText).toBe("Gate");
    expect((bind.cls as Json).$refText).toBe("HumanGate");
    expect((program.body as Json[]).length).toBe(2);
  });
});
