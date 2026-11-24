// T04 acceptance, tester round-2 verification: $defs sharing, field names that look like keywords, scale,
// empty types and ref<T> variants. Written by the independent tester. Developers never edit this file.
import { describe, expect, it } from "vitest";
import { compileSchemas } from "../../../src/compiler/schema.js";
import { at, compileClean, expectAccepts, expectRejects, type Json, parseOk, validator, walk } from "./helpers.js";

/** Every local `$ref` in `schema` must point at an existing definition. */
function expectRefsResolve(schema: Json): void {
  walk(schema, (node, path) => {
    if (typeof node.$ref !== "string") return;
    const ref = node.$ref;
    expect(ref.startsWith("#/"), `${path}: ${ref}`).toBe(true);
    let target: unknown = schema;
    for (const part of ref.slice(2).split("/")) target = (target as Json | undefined)?.[part];
    expect(target, `${path}: dangling ${ref}`).toBeDefined();
  });
}

describe("T04 round 2: field names equal to JSON Schema data keywords", () => {
  it.each(["default", "const", "examples", "required", "properties", "items"])(
    "a field named %s holding a named type keeps its $defs entry",
    (name) => {
      for (const mode of ["validate", "output"] as const) {
        const set = compileClean(`type In {\n  a: text\n}\ntype T {\n  ${name}: In\n}\n`, mode);
        const t = at(set.types, "T");
        expectRefsResolve(t);
        validator(t);
        expectAccepts(t, { [name]: { a: "x" } });
        expectRejects(t, { [name]: { a: "x", b: 1 } });
      }
    },
  );

  it("a doc field named default holding a named type keeps its $defs entry", () => {
    const set = compileClean("type In {\n  a: text\n}\ndoc D {\n  default: In\n}\n");
    const d = at(set.docs, "D");
    expectRefsResolve(d);
    expectAccepts(d, { default: { a: "x" } });
  });
});

describe("T04 round 2: scale", () => {
  it("a 60-level diamond chain compiles fast with one $defs entry per type", () => {
    const depth = 60;
    const lines: string[] = [];
    for (let i = 0; i < depth; i++) lines.push(`type T${i} {\n  a: T${i + 1}\n  b: T${i + 1}\n}`);
    lines.push(`type T${depth} {\n  leaf: text\n}`);
    const ast = parseOk(`${lines.join("\n")}\n`);
    const start = Date.now();
    const set = compileSchemas(ast);
    expect(Date.now() - start).toBeLessThan(3000);
    expect(set.diagnostics).toEqual([]);
    const t0 = at(set.types, "T0");
    expect(Object.keys((t0.$defs as Json) ?? {}).length).toBe(depth);
    expect(JSON.stringify(t0).length).toBeLessThan(100_000);
    expectRefsResolve(t0);
    validator(t0);
  });
});

describe("T04 round 2: empty and same-named declarations", () => {
  it("an empty type is a closed empty object", () => {
    for (const mode of ["validate", "output"] as const) {
      const set = compileClean("type Empty {\n}\ntype T {\n  e: Empty\n}\n", mode);
      expectAccepts(at(set.types, "Empty"), {});
      expectRejects(at(set.types, "Empty"), { x: 1 });
      expectAccepts(at(set.types, "T"), { e: {} });
      expectRejects(at(set.types, "T"), { e: { x: 1 } });
    }
  });

  it("an empty doc frontmatter accepts only {}", () => {
    const d = at(compileClean("doc Blank {\n  body: markdown\n}\n").docs, "Blank");
    expectAccepts(d, {});
    expectRejects(d, { title: "x" });
  });

  it("a type and a doc with the same name never yield a dangling $ref", () => {
    const set = compileSchemas(parseOk("type X {\n  a: text\n}\ndoc X {\n  b: text\n}\ntype U {\n  x: X\n}\n"));
    for (const schema of [...Object.values(set.types), ...Object.values(set.docs)]) {
      expectRefsResolve(schema);
      validator(schema);
    }
  });

  it("the $defs of one schema do not leak into another", () => {
    const set = compileClean("type A {\n  a: text\n}\ntype B {\n  b: A\n}\ntype C {\n  c: number\n}\n");
    expect(at(set.types, "C").$defs).toBeUndefined();
    expect(Object.keys(at(set.types, "B").$defs as Json)).toEqual(["A"]);
  });
});

describe("T04 round 2: ref<T> variants", () => {
  const set = compileClean("doc Spec {\n  t: text\n}\ntype W {\n  v: ref<Spec>\n}\n");
  const root = at(set.types, "W");

  it.each([
    "VIS://Planner/p1/public/a.md",
    "vis://Planner/p1/PUBLIC/a.md",
    "vis://Planner/p1/public/%2e%2e/private/a.md",
    "vis://Planner/p1/public/..%2fprivate/a.md",
    "vis://Planner/p1/public/..\\private\\a.md",
    "vis://Planner/p1/public//a.md",
    "vis://Planner/p1/public/a.md/",
    `vis://Planner/p1/public/a${String.fromCodePoint(0x3000)}/b.md`,
    "vis://Planner/p1/public/a\nb.md",
    " vis://Planner/p1/public/a.md",
    "vis://Pl/anner/p1/public/a.md",
  ])("rejects %j", (bad) => {
    expectRejects(root, { v: bad });
  });

  it.each([
    "vis://Planner/p1/public/notes/résumé.md",
    "vis://Planner/p1/protected/.hidden",
    "vis://Planner/p1/private/a/...b",
    "vis://pkg.sub.Planner/p-1_x/public/a.md",
  ])("accepts %j", (good) => {
    expectAccepts(root, { v: good });
  });
});
