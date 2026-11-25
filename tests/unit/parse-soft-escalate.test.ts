// `escalate` is a soft keyword (T03 round 1, orchestrator ruling): a method may be named `escalate`
// (spec 4: `target.escalate(e)` on an `Escalator`), and `try … escalate (e) to x` still parses.
import { describe, expect, it } from "vitest";
import { parseString } from "../../src/language/parse.js";

type Json = Record<string, unknown>;

describe("soft keyword `escalate`", () => {
  it("an interface method and an agent method named `escalate` parse, and a call to it", () => {
    const src = `interface Escalator {
  escalate(error: Escalation) -> Escalation
}
agent FileEscalator implements Escalator {
  native escalate(error: Escalation) -> Escalation
}
program P(e: Escalation) {
  let j = new FileEscalator()
  let escalate = j.escalate(error: e)
  return escalate
}
`;
    const { ast, diagnostics } = parseString(src);
    expect(diagnostics).toEqual([]);
    const iface = (ast.decls as unknown as Json[])[0] as Json;
    expect(((iface.methods as Json[])[0] as Json).name).toBe("escalate");
    const agent = (ast.decls as unknown as Json[])[1] as Json;
    expect(((agent.members as Json[])[0] as Json).name).toBe("escalate");
  });

  it("`try … escalate (e) to x` still parses as a Try", () => {
    const { ast, diagnostics } = parseString(
      "program P() {\n  try (rounds: 2) {\n    let a = 1\n  } escalate (err) to jira {\n    let b = 2\n  }\n}\n",
    );
    expect(diagnostics).toEqual([]);
    const program = (ast.decls as unknown as Json[])[0] as Json;
    const body = program.body as Json[];
    expect(body.length).toBe(1);
    expect((body[0] as Json).$type).toBe("Try");
    expect((body[0] as Json).err).toBe("err");
  });
});
