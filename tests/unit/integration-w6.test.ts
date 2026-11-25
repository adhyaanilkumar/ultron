// Wave 6 integration developer unit tests: one source of truth for name/segment checks, parseRef aliases,
// and program exec through T23's runner.
import { describe, expect, it } from "vitest";
import * as classes from "../../src/compiler/classes.js";
import * as names from "../../src/compiler/names.js";
import { parseRef } from "../../src/compiler/schema.js";
import * as objects from "../../src/runtime/objects.js";
import * as programExec from "../../src/runtime/program-exec.js";

describe("shared name checks", () => {
  it("classes.ts and objects.ts re-export the one implementation", () => {
    expect(classes.statePathProblem).toBe(names.statePathProblem);
    expect(objects.idProblem).toBe(names.idProblem);
    expect(objects.classNameProblem).toBe(names.classNameProblem);
    expect(objects.MAX_ID_LENGTH).toBe(names.MAX_ID_LENGTH);
  });
});

describe("parseRef uses the shared checks", () => {
  it.each(["x.md.", "x.md ", "x.md::$DATA", "aux.md", ".x.md", "a*b"])("refuses the segment %j", (seg) => {
    expect(parseRef(`vis://A/a1/public/${seg}`)).toBeUndefined();
  });
  it.each(["a1.", "nul", "lpt1.x"])("refuses the id %j", (id) => {
    expect(parseRef(`vis://A/${id}/public/x.md`)).toBeUndefined();
  });
  it("refuses a device-name class and keeps qualified refs", () => {
    expect(parseRef("vis://pkg.prn/a1/public/x.md")).toBeUndefined();
    expect(parseRef("vis://pkg.A/a1/public/d/x.md")).toMatchObject({ className: "A", segments: ["d", "x.md"] });
  });
});

describe("program exec through T23's runner", () => {
  it("has no whitespace split of its own", () => {
    expect((programExec as Record<string, unknown>).execArgv).toBeUndefined();
  });
  it("execRequest keeps the command text for runCommand and the quoted argv", () => {
    const r = programExec.execRequest({ cmd: 'node "a b"', timeout: "2s" }, "/w");
    expect(r.command).toBe('node "a b"');
    expect(r.argv).toEqual(["node", "a b"]);
    expect(r.timeoutMs).toBe(2000);
  });
});
