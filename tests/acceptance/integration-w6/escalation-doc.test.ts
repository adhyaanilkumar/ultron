// Wave 6 integration 2: std/core.vis `doc Escalation` makes `object` optional, so the doc T15 writes for a
// bare program `raise` (no object involved, T11 round 2) validates against the compiled schema.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type EscalationInput, FileEscalator, writeEscalationDoc } from "../../../src/escalation/index.js";
import { parseState } from "../../../src/guard/docparse.js";
import { errorsText, isValid } from "../../../src/runtime/ajv.js";
import { buildProgram, loadInterpreter, makeWorld, noRunner, options, type World } from "../T11/helpers.js";
import { escalationSchema } from "./helpers.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

function input(runDir: string, objectId?: string): EscalationInput {
  return {
    runDir,
    className: "Sdlc",
    ...(objectId !== undefined ? { objectId } : {}),
    method: "raise",
    kind: "CommandFailed",
    rounds: [{ round: 1, did: 'raise CommandFailed("x")', error: "CommandFailed: x" }],
    lastErrors: ["CommandFailed: x"],
  };
}

function frontmatter(path: string): unknown {
  const parsed = parseState("doc", readFileSync(path, "utf8"));
  expect(parsed.ok, "escalation doc must have parseable frontmatter").toBe(true);
  return (parsed as { value: unknown }).value;
}

describe("wave 6: Escalation doc schema", () => {
  it("a doc without an object (bare program raise) validates against std/core.vis doc Escalation", async () => {
    world = makeWorld();
    const r = await writeEscalationDoc(input(world.runDir));
    const fm = frontmatter(r.path);
    expect(fm).not.toHaveProperty("object");
    const schema = escalationSchema();
    expect(isValid(schema, fm), errorsText(schema)).toBe(true);
  });

  it("end to end: try { raise } escalate to a FileEscalator writes a doc that validates", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(`program P() {
  let esc = new StubEsc()
  try (rounds: 2) { raise CommandFailed("tests failed") } escalate (e) to esc
  return "after"
}`);
    const out = await api.runProgram(
      options(world, built, noRunner(), { escalators: { StubEsc: () => new FileEscalator() } }),
    );
    expect(out.escalations).toHaveLength(1);
    const fm = frontmatter(join(world.runDir, "escalations", "E1.md"));
    const schema = escalationSchema();
    expect(isValid(schema, fm), errorsText(schema)).toBe(true);
  });

  it("object stays a text field when present: a non-text object is refused", () => {
    const schema = escalationSchema();
    const fm = {
      id: "E1",
      class: "C",
      object: 7,
      method: "m",
      kind: "Raised",
      rounds: [],
      lastErrors: [],
      links: [],
    };
    expect(isValid(schema, fm)).toBe(false);
  });
});
