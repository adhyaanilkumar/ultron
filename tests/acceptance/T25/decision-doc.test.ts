// T25 item 4 (spec decision 35): `Decision` stays a plain `type`; the decision `.md` files gates write get
// their own `doc` schema in std/core.ult (`doc DecisionDoc`), so the T08 write hook can check them.
// Tester-written (round 0), red first. Developers never edit this folder.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonSchema } from "../../../src/compiler/schema.js";
import { edit, expectAllowed, expectDenied, factory, run, write } from "../T08/helpers.js";
import {
  cleanup,
  compileOk,
  make,
  markdownFiles,
  readCore,
  readDoc,
  refOf,
  scripted,
  validator,
  world,
} from "../T14/helpers.js";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) cleanup(r);
});

function decisionDoc(): JsonSchema {
  const s = compileOk(readCore()).schemas;
  const d = s.docs.DecisionDoc;
  expect(d, "std/core.ult must declare `doc DecisionDoc`").toBeDefined();
  return d as JsonSchema;
}

/** A HumanGate answers `answers`; returns the path and text of the one decision file it wrote. */
async function gateFile(answers: string): Promise<{ path: string; text: string; dir: string; decision: unknown }> {
  const w = await world(scripted(answers));
  roots.push(w.root);
  const gate = await make(w.root, w.c, "HumanGate", { name: "owner" }, "owner");
  const writer = await make(w.root, w.c, "Writer", {}, "w1");
  const decision = await w.approve(gate, { subject: refOf(writer, "public", "spec.md"), ask: "Ok?" });
  const files = markdownFiles(gate.dir);
  expect(files).toHaveLength(1);
  const path = files[0] ?? "";
  return { path, text: readFileSync(path, "utf8"), dir: gate.dir, decision };
}

describe("T25 doc DecisionDoc in std/core.vis (decision 35)", () => {
  it("is a closed doc schema: verdict (Verdict), optional to (text), comment (text)", () => {
    const d = decisionDoc();
    expect(d.type).toBe("object");
    expect(d.additionalProperties).toBe(false);
    expect([...((d.required as string[]) ?? [])].sort()).toEqual(["comment", "verdict"]);
    const props = d.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(props).sort()).toEqual(["comment", "to", "verdict"]);
    expect(props.verdict?.enum).toEqual(["approve", "changes", "reject", "sendBack"]);
  });

  it("Decision is still a type, not a doc (d.verdict works on the returned value)", () => {
    const s = compileOk(readCore()).schemas;
    expect(s.types.Decision).toBeDefined();
    expect(s.docs.Decision).toBeUndefined();
  });

  it("every file a HumanGate writes validates against it (approve, and sendBack with to)", async () => {
    const ok = validator(decisionDoc());
    for (const answers of ["approve\nlooks good\n", "sendBack\nDesign\nredo it\n"]) {
      const f = await gateFile(answers);
      const fm = readDoc(f.path).frontmatter;
      expect(fm).toEqual(f.decision);
      expect(ok(fm), `gate frontmatter must validate: ${JSON.stringify(fm)}`).toBe(true);
    }
    expect(ok({ verdict: "maybe", comment: "x" })).toBe(false);
    expect(ok({ verdict: "approve" })).toBe(false);
    expect(ok({ verdict: "approve", comment: "x", extra: 1 })).toBe(false);
  });
});

describe("T25 the T08 doc validator checks decision files with DecisionDoc (decision 35)", () => {
  it("allows a gate-written decision file, refuses a bad verdict, an extra key and a breaking Edit", async () => {
    const f = await gateFile("reject\nwrong problem\n");
    const hooks = factory()({ cwd: f.dir, stateFiles: { [f.path]: { kind: "doc", schema: decisionDoc() } } }).hooks
      .PreToolUse;
    expectAllowed(await run(hooks, "Write", write(f.path, f.text), f.dir));
    expectDenied(await run(hooks, "Write", write(f.path, f.text.replace("verdict: reject", "verdict: maybe")), f.dir));
    expectDenied(
      await run(hooks, "Write", write(f.path, f.text.replace("verdict: reject", "verdict: reject\nextra: 1")), f.dir),
      "extra",
    );
    expectDenied(await run(hooks, "Edit", edit(f.path, "verdict: reject", "verdict: perhaps"), f.dir));
    expectAllowed(await run(hooks, "Edit", edit(f.path, "verdict: reject", "verdict: changes"), f.dir));
  });
});
