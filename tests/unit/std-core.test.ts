// T14 developer unit tests: std/core.vis stays in sync with the runtime's TypeScript (spec 4 Errors row, 5.1).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compile } from "../../src/compiler/index.js";
import { compileSchemas } from "../../src/compiler/schema.js";
import { ERROR_KINDS } from "../../src/escalation/index.js";
import { parseString } from "../../src/language/parse.js";
import { kindOfSubtype } from "../../src/session/errors.js";

const CORE = join(import.meta.dirname, "..", "..", "std", "core.vis");

function core() {
  const { ast, diagnostics } = parseString(readFileSync(CORE, "utf8"), CORE);
  expect(diagnostics).toEqual([]);
  const result = compile(ast, { package: "std" });
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return { result, schemas: compileSchemas(ast) };
}

describe("std/core.vis ErrorKind", () => {
  it("lists exactly T15's ERROR_KINDS, in the same order", () => {
    expect(core().schemas.types.ErrorKind?.enum).toEqual([...ERROR_KINDS]);
  });

  it("covers every kind T10's session manager maps SDK subtypes to", () => {
    const kinds = core().schemas.types.ErrorKind?.enum as string[];
    for (const s of [
      "error_max_turns",
      "error_max_budget_usd",
      "error_max_structured_output_retries",
      "error_during_execution",
    ]) {
      expect(kinds).toContain(kindOfSubtype(s as Parameters<typeof kindOfSubtype>[0]));
    }
    for (const k of ["UsageLimit", "Stalled", "GuardViolation", "Rejected", "CommandFailed", "Raised"]) {
      expect(kinds).toContain(k);
    }
  });
});

describe("std/core.vis gates", () => {
  it("HumanGate and AutoGate are concrete, implement Gate and have a native approve", () => {
    const { result } = core();
    for (const name of ["HumanGate", "AutoGate"]) {
      const ir = result.classes.find((c) => c.name === name);
      expect(ir?.instantiable).toBe(true);
      expect(ir?.implements).toEqual(["Gate"]);
      expect(ir?.methods.approve?.native).toBe(true);
      expect(ir?.methods.approve?.definedIn).toBe(name);
    }
  });

  it("Escalation's issue and object fields are optional and the rest are required (wave 6)", () => {
    const e = core().schemas.docs.Escalation;
    expect([...((e?.required as string[]) ?? [])].sort()).toEqual(
      ["class", "id", "kind", "lastErrors", "links", "method", "rounds"].sort(),
    );
  });
});
