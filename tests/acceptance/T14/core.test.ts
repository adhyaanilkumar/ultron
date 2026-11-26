// T14 acceptance: std/core.ult parses, compiles, and its types give the expected JSON Schemas (spec 3.3, 3.5,
// 4 Gates row, 5.1 std/). Tester-written (round 0), red first: std/core.ult does not exist yet.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scanText } from "../../../scripts/lint-chars.mjs";
import { writeEscalationDoc } from "../../../src/escalation/doc.js";
import { ERROR_KINDS } from "../../../src/escalation/index.js";
import { parseString } from "../../../src/language/parse.js";
import { CORE_PATH, cleanup, compileOk, REPO, readCore, readDoc, tempRoot, validator } from "./helpers.js";

const core = () => compileOk(readCore());

describe("T14 std/core.vis exists, parses and compiles (spec 5.1, 5.6, 6.2 Parser row)", () => {
  it("std/core.vis exists at the repo root's std/ folder", () => {
    expect(existsSync(CORE_PATH), `${CORE_PATH} is missing`).toBe(true);
  });

  it("parses with zero diagnostics", () => {
    const { diagnostics } = parseString(readCore(), CORE_PATH);
    expect(diagnostics).toEqual([]);
  });

  it("compiles on its own with zero error diagnostics and declares no program", () => {
    const c = core();
    expect(c.result.program).toBeUndefined();
    expect(c.schemas.diagnostics).toEqual([]);
  });

  it("passes lint-chars (no BOM, invisible, bidi or control characters)", () => {
    expect(scanText(readFileSync(CORE_PATH, "utf8"))).toEqual([]);
  });

  it("replaces the T05/T09 std stub: core.vis + examples/reviewers.vis compiles with zero errors", () => {
    const rev = readFileSync(join(REPO, "examples", "reviewers.ult"), "utf8");
    const c = compileOk(`${readCore()}\n${rev}`);
    expect(Object.keys(c.result.contracts)).toEqual(expect.arrayContaining(["StyleCritic", "CriticGate"]));
  });
});

describe("T14 core types -> JSON Schema (spec 3.3, 4 Gates row)", () => {
  it("Verdict is the enum approve | changes | reject | sendBack, in that order", () => {
    const v = core().schemas.types.Verdict;
    expect(v?.type).toBe("string");
    expect(v?.enum).toEqual(["approve", "changes", "reject", "sendBack"]);
  });

  it("Decision is a closed `type` (not a doc): verdict (Verdict), optional to (text), comment (text)", () => {
    const s = core().schemas;
    expect(s.docs.Decision, "Decision must be a `type`, so `d.verdict` works on the returned value").toBeUndefined();
    const d = s.types.Decision;
    expect(d?.type).toBe("object");
    expect(d?.additionalProperties).toBe(false);
    expect([...((d?.required as string[]) ?? [])].sort()).toEqual(["comment", "verdict"]);
    const props = d?.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(props).sort()).toEqual(["comment", "to", "verdict"]);
    expect(props.verdict?.enum).toEqual(["approve", "changes", "reject", "sendBack"]);
    expect(props.comment?.type).toBe("string");
    expect(props.to?.type).toBe("string");
  });

  it("the Decision schema accepts good decisions and rejects bad ones (Ajv)", () => {
    const ok = validator(core().schemas.types.Decision ?? {});
    expect(ok({ verdict: "approve", comment: "" })).toBe(true);
    expect(ok({ verdict: "changes", comment: "fix the intro" })).toBe(true);
    expect(ok({ verdict: "sendBack", to: "Planner", comment: "redo" })).toBe(true);
    expect(ok({ verdict: "approve" })).toBe(false); // comment missing
    expect(ok({ verdict: "maybe", comment: "" })).toBe(false); // not a Verdict
    expect(ok({ verdict: "Approve", comment: "" })).toBe(false); // enums are case-sensitive
    expect(ok({ verdict: "approve", comment: "", extra: 1 })).toBe(false); // closed
    expect(ok({ verdict: "sendBack", to: 5, comment: "" })).toBe(false);
    expect(ok({ verdict: "approve", comment: null })).toBe(false);
    expect(ok("approve")).toBe(false);
  });

  it("ErrorKind lists every T15 error kind (spec 4 Errors row) and nothing unknown", () => {
    const e = core().schemas.types.ErrorKind;
    const values = (e?.enum as string[]) ?? [];
    expect(values).toEqual(expect.arrayContaining([...ERROR_KINDS]));
    // WriteConflict is raised by `parallel for` (spec 4.1) and may be listed too.
    for (const v of values) expect([...ERROR_KINDS, "WriteConflict"]).toContain(v);
  });

  it("Doc is a doc type, so `ref<Doc>` resolves (reviewers.vis and sdlc.vis use it)", () => {
    expect(core().schemas.docs.Doc).toBeDefined();
  });

  it("Escalation is a doc whose frontmatter schema accepts what T15's writeEscalationDoc writes", async () => {
    const schema = core().schemas.docs.Escalation;
    expect(schema, "doc Escalation missing").toBeDefined();
    const ok = validator(schema ?? {});
    const root = tempRoot();
    try {
      const r = await writeEscalationDoc({
        runDir: root,
        className: "Developer",
        objectId: "d1",
        method: "build",
        kind: "CommandFailed",
        rounds: [
          { round: 1, did: "edited src/a.js", error: "test failed" },
          { round: 2, did: "edited src/b.js", error: "test failed again" },
        ],
        lastErrors: ["exit 1"],
        links: ["file:///tmp/log1.txt"],
      });
      const fm = readDoc(r.path).frontmatter as Record<string, unknown>;
      expect(ok(fm), `T15 frontmatter must validate: ${JSON.stringify(fm)}`).toBe(true);
      expect(ok({ ...fm, issue: "ESC-12" }), "with the Jira key set by setEscalationIssue").toBe(true);
      expect(ok({ ...fm, kind: "Oops" })).toBe(false);
      const { class: _drop, ...noClass } = fm;
      expect(ok(noClass)).toBe(false);
    } finally {
      cleanup(root);
    }
  });
});

describe("T14 Gate interface and the native gate classes (spec 3.5, 4 Gates and Native methods rows)", () => {
  it("interface Gate has approve(subject: ref<Doc>, ask?: text) -> Decision", () => {
    const src = readCore();
    expect(src).toMatch(/interface\s+Gate\s*\{/);
    // Compiled through a concrete implementer: the method's input requires only `subject`.
    const c = core();
    for (const name of ["HumanGate", "AutoGate"]) {
      const ir = c.classes[name];
      expect(ir, `${name} missing`).toBeDefined();
      expect(ir?.implements).toContain("Gate");
    }
  });

  for (const name of ["HumanGate", "AutoGate"]) {
    it(`${name} is concrete and its approve is native, takes subject (ref) + optional ask, returns Decision`, () => {
      const c = core();
      const ir = c.classes[name];
      expect(ir?.instantiable).toBe(true);
      const m = ir?.methods.approve;
      expect(m?.native).toBe(true);
      expect(m?.prompt).toBeUndefined();
      expect(m?.input.required).toEqual(["subject"]);
      const props = m?.input.properties as Record<string, Record<string, unknown>>;
      expect(Object.keys(props).sort()).toEqual(["ask", "subject"]);
      expect(props.subject?.["x-ultron-ref"]).toBe("Doc");
      expect(props.ask?.type).toBe("string");
      expect(m?.output.properties).toEqual(c.schemas.types.Decision?.properties);
      expect(m?.output.required).toEqual(c.schemas.types.Decision?.required);
      expect(c.result.contracts[name]?.methods.approve).toBeDefined();
    });

    it(`${name} has no prompted constructor (a gate needs no Agent SDK session) and accepts name: text`, () => {
      const ir = core().classes[name];
      for (const k of ir?.constructors ?? []) expect(k.prompt).toBeUndefined();
      const props = ir?.constructors.flatMap((k) => k.params.map((p) => p.name)) ?? [];
      expect(props).toContain("name");
    });
  }

  it("AutoGate can be configured with a fixed verdict: Verdict", () => {
    const ir = core().classes.AutoGate;
    const p = ir?.constructors.flatMap((k) => k.params).find((x) => x.name === "verdict");
    expect(p?.optional).toBe(true);
    expect(p?.schema.enum).toEqual(["approve", "changes", "reject", "sendBack"]);
  });
});
