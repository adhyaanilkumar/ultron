// T38 round 2: a doc ref in a call's args is also named as a file path the agent's tools can open (`refNotes`).
// Developer unit tests; the acceptance pin is tests/acceptance/T38/round1-prompts.test.ts.
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { ClassIR } from "../../../src/compiler/index.js";
import { refNotes, resultNote } from "../../../src/session/contracts.js";

const root = resolve("some project");
const tester = join(root, ".agents", "Tester", "t1");
const spec = "ult://Planner/p1/public/spec.md";

describe("refNotes", () => {
  it("is empty when the args hold no doc ref", () => {
    expect(refNotes({}, tester, root)).toBe("");
    expect(refNotes({ a: "text", b: 3, c: null, d: ["x"], e: "ult://Planner/p1", f: "ult://nope" }, tester, root)).toBe(
      "",
    );
  });

  it("names another object's doc from the caller's own folder, with forward slashes", () => {
    const note = refNotes({ spec }, tester, root);
    expect(note.split("\n")).toEqual([
      "Documents named above, as file paths from your working directory (use these with Read):",
      `- ${spec} is the file ../../Planner/p1/public/spec.md`,
    ]);
    expect(resolve(tester, "../../Planner/p1/public/spec.md")).toBe(
      join(root, ".agents", "Planner", "p1", "public", "spec.md"),
    );
  });

  it("names the caller's own doc and nested paths, each ref once, nested args too", () => {
    const own = "ult://Tester/t1/protected/notes/a.md";
    const note = refNotes({ list: [spec, { deep: own }], again: spec }, tester, root);
    const lines = note.split("\n").slice(1);
    expect(lines).toHaveLength(2);
    expect(lines).toContain(`- ${spec} is the file ../../Planner/p1/public/spec.md`);
    expect(lines).toContain(`- ${own} is the file protected/notes/a.md`);
  });

  it("does not turn an unsafe ref into a path", () => {
    for (const bad of [
      "ult://Planner/p1/public/../../../x.md",
      "ult://Planner/../public/spec.md",
      "ult://Planner/p1/secret/spec.md",
      "file:///etc/passwd",
    ]) {
      expect(refNotes({ bad }, tester, root), bad).toBe("");
    }
  });

  it("stops at 20 refs", () => {
    const many = Array.from({ length: 50 }, (_, i) => `ult://Planner/p${i}/public/spec.md`);
    expect(refNotes({ many }, tester, root).split("\n")).toHaveLength(21);
  });
});

describe("resultNote", () => {
  const planner = join(root, ".agents", "Planner", "p1");
  const ir = {
    state: [
      { name: "spec", type: "Spec", access: "public", path: "spec.md" },
      { name: "log", type: "markdown", access: "protected", path: "log.md" },
      { name: "draft", type: "Spec", access: "private", path: "drafts/spec.md" },
    ],
  } as unknown as ClassIR;
  const docOut = { type: "string", "x-ultron-ref": "Spec" };

  it("is empty unless the result is a doc ref", () => {
    expect(resultNote(undefined, ir, planner)).toBe("");
    expect(resultNote({ type: "string" }, ir, planner)).toBe("");
    expect(resultNote({ type: "object", properties: { a: docOut } }, ir, planner)).toBe("");
  });

  it("names the object's own ref and the ref of each state file of the result's doc type", () => {
    const lines = resultNote(docOut, ir, planner).split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("This object is ult://Planner/p1,");
    expect(lines[1]).toBe("- the file public/spec.md has the ref ult://Planner/p1/public/spec.md");
    expect(lines[2]).toBe("- the file private/drafts/spec.md has the ref ult://Planner/p1/private/drafts/spec.md");
  });

  it("gives only the object's ref when no state field has that doc type", () => {
    const note = resultNote({ type: "string", "x-ultron-ref": "Doc" }, ir, planner);
    expect(note.split("\n")).toHaveLength(1);
    expect(note).toContain("ult://Planner/p1/<access>/<path>");
  });
});
