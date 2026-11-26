// T04 acceptance, tester round-3 verification: $defs closure from the type graph.
// Written by the independent tester. Developers never edit this file.
import { describe, expect, it } from "vitest";
import { compileSchemas, typeRefSchema } from "../../../src/compiler/schema.js";
import { at, compileClean, expectAccepts, expectRejects, type Json, parseOk, validator } from "./helpers.js";

/** Every `#/...` ref resolves, found by a walk that ignores nothing. */
function expectRefsResolve(schema: Json): void {
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!node || typeof node !== "object") return;
    const ref = (node as Json).$ref;
    if (typeof ref === "string") {
      let target: unknown = schema;
      for (const part of ref.slice(2).split("/")) target = (target as Json | undefined)?.[part];
      expect(target, `dangling ${ref} in ${JSON.stringify(schema)}`).toBeDefined();
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(schema);
}

const SRC = `
type Leaf {
  default: text
  const?: number
}
type Mid {
  default?: Leaf[]
  enumish: Leaf
}
doc Other {
  t: text
}
type Holder {
  const: Mid[]
  other: ref<Other>
  items?: Mid
}
doc Main {
  default: Holder[]
  required?: Leaf
  link: ref<Other>
  body: markdown
}
type Unused {
  a: text
}
interface I {
  get() -> Holder[]
  one() -> Mid
}
`;

const holder = {
  const: [{ default: [{ default: "a", const: 1 }], enumish: { default: "b" } }],
  other: "ult://W/w1/public/o.md",
};

describe("T04 round 3: $defs closure", () => {
  for (const mode of ["validate", "output"] as const) {
    it(`keyword-named fields nested in lists, optionals and docs resolve (${mode})`, () => {
      const set = compileClean(SRC, mode);
      for (const schema of [...Object.values(set.types), ...Object.values(set.docs)]) {
        expectRefsResolve(schema);
        validator(schema);
      }
      const main = at(set.docs, "Main");
      expect(Object.keys((main.$defs as Json) ?? {}).sort()).toEqual(["Holder", "Leaf", "Mid"]);
      expectAccepts(main, { default: [holder], link: "ult://W/w1/public/o.md" });
      expectAccepts(main, { default: [], required: { default: "x" }, link: "ult://W/w1/public/o.md" });
      expectRejects(main, {
        default: [{ ...holder, const: [{ default: [{ default: "a", x: 1 }], enumish: { default: "b" } }] }],
        link: "ult://W/w1/public/o.md",
      });
      expectRejects(main, { default: [holder], link: "ult://W/w1/public/../private/o.md" });
      expect(at(set.types, "Leaf").$defs).toBeUndefined();
      expect(at(set.types, "Unused").$defs).toBeUndefined();
    });

    it(`typeRefSchema roots carry the same $defs closure as compileSchemas (${mode})`, () => {
      const ast = parseOk(SRC);
      const set = compileSchemas(ast, { mode });
      const iface = (ast.decls as unknown as Json[]).find((d) => d.$type === "Interface");
      const [get, one] = (iface?.methods ?? []) as Json[];
      const list = typeRefSchema(get?.result as never, ast, { mode });
      expectRefsResolve(list);
      expect(Object.keys(list.$defs as Json).sort()).toEqual(["Holder", "Leaf", "Mid"]);
      expectAccepts(list, [holder]);
      expectRejects(list, [{ ...holder, extra: 1 }]);
      const mid = typeRefSchema(one?.result as never, ast, { mode });
      expectRefsResolve(mid);
      const fromSet = at(set.types, "Mid");
      expect(Object.keys((mid.$defs as Json) ?? {}).sort()).toEqual(Object.keys((fromSet.$defs as Json) ?? {}).sort());
      expect(mid).toEqual(fromSet);
    });
  }

  it("a type used only inside a doc is in that doc's $defs", () => {
    const set = compileClean("type OnlyHere {\n  default: text\n}\ndoc D {\n  x?: OnlyHere[]\n}\n");
    const d = at(set.docs, "D");
    expect(Object.keys(d.$defs as Json)).toEqual(["OnlyHere"]);
    expectAccepts(d, { x: [{ default: "y" }] });
  });

  it("compiling twice in one process gives identical output (no leaked state between calls)", () => {
    const ast = parseOk(SRC);
    const a = JSON.stringify(compileSchemas(ast, { mode: "output" }));
    compileSchemas(ast);
    expect(JSON.stringify(compileSchemas(ast, { mode: "output" }))).toBe(a);
  });

  it("a recursive type in the module does not corrupt $defs of later declarations", () => {
    const set = compileSchemas(parseOk("type R {\n  r: R\n}\ntype A {\n  default: B\n}\ntype B {\n  const: text\n}\n"));
    expect(set.diagnostics.length).toBeGreaterThan(0);
    const a = at(set.types, "A");
    expectRefsResolve(a);
    expectAccepts(a, { default: { const: "x" } });
  });
});
