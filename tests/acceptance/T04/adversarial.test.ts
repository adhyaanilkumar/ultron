// T04 acceptance, adversarial: recursion, unknown names, nested lists, bad defaults, and the conservative
// structured-output subset (spec 8; Claude structured-outputs docs, checked 2026-11-25). See helpers.ts.
// Written by the independent tester before any implementation exists. Developers never edit this file.
import { describe, expect, it } from "vitest";
import { compileSchemas, typeRefSchema } from "../../../src/compiler/schema.js";
import {
  at,
  compile,
  compileClean,
  expectAccepts,
  expectProblem,
  expectRejects,
  type Json,
  parseOk,
  prop,
  validator,
  walk,
} from "./helpers.js";

/** A module exercising every datatype, used for the output-subset checks. */
const EVERYTHING = `
/// Tone of voice.
enum Tone { plain, formal }
doc Spec {
  /// Title
  title: text
  tone: Tone
  body: markdown
}
type Item {
  n: number
  ok: bool
}
type All {
  /// Headline
  t: text
  m: markdown
  c: code
  n: number = 1
  b: bool
  s: signal
  e: embedding
  p: blob<"image/png">
  u: uri
  r: ref<Spec>
  tone: Tone
  item: Item
  items: Item[]
  sigs: signal[]
  maybe?: text
}
`;

const OUTPUT_FORMATS = new Set([
  "date-time",
  "time",
  "date",
  "duration",
  "email",
  "hostname",
  "uri",
  "ipv4",
  "ipv6",
  "uuid",
]);
const OUTPUT_FORBIDDEN = [
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "maxItems",
  "uniqueItems",
  "patternProperties",
  "dependentSchemas",
  "unevaluatedProperties",
  "$dynamicRef",
];

/** Asserts `schema` stays inside the Claude structured-output subset. */
function expectOutputSubset(schema: Json): void {
  walk(schema, (node, path) => {
    for (const key of OUTPUT_FORBIDDEN) {
      expect(Object.hasOwn(node, key), `${path} uses ${key}, unsupported in structured outputs`).toBe(false);
    }
    if (node.type === "object" || node.properties !== undefined) {
      expect(node.additionalProperties, `${path}: objects must set additionalProperties:false`).toBe(false);
    }
    if (Object.hasOwn(node, "additionalProperties")) expect(node.additionalProperties, path).toBe(false);
    if (Object.hasOwn(node, "minItems")) expect([0, 1], `${path}: minItems`).toContain(node.minItems);
    if (typeof node.format === "string")
      expect(OUTPUT_FORMATS.has(node.format), `${path}: format ${node.format}`).toBe(true);
    if (typeof node.$ref === "string")
      expect(node.$ref.startsWith("#/"), `${path}: external $ref ${node.$ref}`).toBe(true);
    if (Object.hasOwn(node, "anyOf")) {
      // anyOf may not sit next to type/properties in the same schema object.
      expect(Object.hasOwn(node, "type") || Object.hasOwn(node, "properties"), `${path}: anyOf beside type`).toBe(
        false,
      );
    }
    if (Array.isArray(node.enum)) {
      for (const v of node.enum)
        expect(v === null || ["string", "number", "boolean"].includes(typeof v), path).toBe(true);
    }
  });
}

/** Asserts no `$ref` cycle exists among the schema's local definitions. */
function expectNoRefCycle(schema: Json): void {
  const edges = new Map<string, Set<string>>();
  const defsOf = (key: string) => (schema[key] as Record<string, Json> | undefined) ?? {};
  for (const key of ["$defs", "definitions"]) {
    for (const [name, def] of Object.entries(defsOf(key))) {
      const out = new Set<string>();
      walk(def, (node) => {
        if (typeof node.$ref === "string") out.add(node.$ref);
      });
      edges.set(`#/${key}/${name}`, out);
    }
  }
  const state = new Map<string, "open" | "done">();
  const visit = (id: string): void => {
    if (state.get(id) === "done") return;
    expect(state.get(id), `recursive $ref cycle through ${id}`).not.toBe("open");
    state.set(id, "open");
    for (const next of edges.get(id) ?? []) visit(next);
    state.set(id, "done");
  };
  for (const id of edges.keys()) visit(id);
  walk(schema, (node, path) => {
    if (node.$ref === "#") expect.fail(`${path}: self-reference to the root`);
  });
}

describe("T04 recursion is rejected or flagged (structured outputs forbid recursive schemas)", () => {
  it("direct self-reference: type Node { children: Node[] }", () => {
    expectProblem("type Node {\n  name: text\n  children: Node[]\n}\n", "Node");
  });

  it("optional self-reference: type L { next?: L }", () => {
    expectProblem("type L {\n  v: number\n  next?: L\n}\n", "L");
  });

  it("mutual recursion: A -> B -> A", () => {
    expectProblem("type A {\n  b: B\n}\ntype B {\n  a: A\n}\n", "A");
  });

  it("recursion through a doc frontmatter field", () => {
    expectProblem("type Box {\n  d: Inner\n}\ntype Inner {\n  box: Box\n}\ndoc D {\n  b: Box\n}\n", "Box");
  });

  it("recursion is flagged in output mode too", () => {
    expectProblem("type Node {\n  children: Node[]\n}\n", "Node", "output");
  });

  it("ref<Self> is NOT recursion (a ref is a string), so it compiles clean", () => {
    const set = compileClean("type Node {\n  name: text\n  parent?: ref<Node>\n  kids: ref<Node>[]\n}\n");
    const n = at(set.types, "Node");
    expectAccepts(n, { name: "a", kids: ["vis://Tree/t1/public/b.md"] });
    expectNoRefCycle(n);
  });

  it("a recursive type does not poison unrelated declarations", () => {
    const ast = parseOk("type Ok {\n  a: text\n}\ntype Bad {\n  b: Bad\n}\n");
    let set: ReturnType<typeof compileSchemas> | undefined;
    try {
      set = compileSchemas(ast);
    } catch {
      return; // throwing for the whole module is an accepted way to reject recursion
    }
    expect(set.diagnostics.length).toBeGreaterThan(0);
    expectAccepts(at(set.types, "Ok"), { a: "x" });
  });

  it("typeRefSchema throws for a recursive type", () => {
    const ast = parseOk("type Node {\n  children: Node[]\n}\ninterface I {\n  get() -> Node\n}\n");
    const iface = (ast.decls as unknown as Json[]).find((d) => d.$type === "Interface");
    const sig = ((iface?.methods ?? []) as Json[])[0];
    expect(() => typeRefSchema(sig?.result as never, ast)).toThrow();
  });
});

describe("T04 unknown type names", () => {
  it("a field of an undeclared type is reported", () => {
    expectProblem("type A {\n  b: Missing\n}\n", "Missing");
  });

  it("ref<Undeclared> is reported", () => {
    expectProblem("type A {\n  r: ref<Nowhere>\n}\n", "Nowhere");
  });

  it("an undeclared item type in a list is reported", () => {
    expectProblem("type A {\n  xs: Ghost[]\n}\n", "Ghost");
  });

  it("an undeclared type in a doc frontmatter is reported", () => {
    expectProblem("doc D {\n  x: Phantom\n}\n", "Phantom");
  });

  it("typeRefSchema throws on an unknown name", () => {
    const ast = parseOk("interface I {\n  get() -> Unknown\n}\n");
    const iface = (ast.decls as unknown as Json[]).find((d) => d.$type === "Interface");
    const sig = ((iface?.methods ?? []) as Json[])[0];
    expect(() => typeRefSchema(sig?.result as never, ast)).toThrow(/Unknown/);
  });
});

describe("T04 nested lists", () => {
  it("text[][] is not valid Vision syntax (the grammar allows one [] per TypeRef)", async () => {
    const { parseString } = await import("../../../src/language/parse.js");
    expect(parseString("type G {\n  cells: text[][]\n}\n").diagnostics.length).toBeGreaterThan(0);
  });

  it("a list of a type holding a list works as a nested list", () => {
    const set = compileClean("type Row {\n  cells: number[]\n}\ntype Grid {\n  rows: Row[]\n}\n");
    const g = at(set.types, "Grid");
    expectAccepts(g, { rows: [{ cells: [1, 2] }, { cells: [] }] });
    expectRejects(g, { rows: [{ cells: [1, "x"] }] });
    expectRejects(g, { rows: [[1, 2]] });
  });
});

describe("T04 defaults (adversarial)", () => {
  it("a default of the wrong type is reported", () => {
    expectProblem('type T {\n  n: number = "three"\n}\n', "n");
  });

  it("a bool default on a text field is reported", () => {
    expectProblem("type T {\n  s: text = true\n}\n", "s");
  });

  it("a default that is not an enum literal is reported", () => {
    expectProblem('enum Tone { plain, formal }\ntype T {\n  tone: Tone = "loud"\n}\n', "tone");
  });

  it("a valid enum default is kept", () => {
    const set = compileClean('enum Tone { plain, formal }\ntype T {\n  tone: Tone = "formal"\n}\n');
    expect(JSON.stringify(at(set.types, "T"))).toContain('"default":"formal"');
  });
});

describe("T04 output mode: conservative structured-output subset (no oneOf, no recursion)", () => {
  it("every emitted schema for every datatype stays inside the subset", () => {
    const set = compileClean(EVERYTHING, "output");
    const all = [...Object.values(set.types), ...Object.values(set.docs)];
    expect(all.length).toBe(4);
    for (const schema of all) {
      validator(schema);
      expectOutputSubset(schema);
      expectNoRefCycle(schema);
    }
  });

  it("output schemas still accept valid samples and reject closed-object violations", () => {
    const set = compileClean(EVERYTHING, "output");
    const all = at(set.types, "All");
    const ok = {
      t: "t",
      m: "# m",
      c: "x = 1",
      n: 2,
      b: true,
      s: { value: true, confidence: 0.7 },
      e: "file:///v.npy",
      p: "file:///p.png",
      u: "https://x.y/z",
      r: "vis://SpecWriter/s1/public/spec.md",
      tone: "plain",
      item: { n: 1, ok: false },
      items: [{ n: 2, ok: true }],
      sigs: [],
    };
    expectAccepts(all, ok);
    expectRejects(all, { ...ok, extra: 1 });
    expectRejects(all, { ...ok, item: { n: 1, ok: false, z: 0 } });
    expectRejects(all, { ...ok, tone: "loud" });
    expectRejects(all, { ...ok, r: "file:///spec.md" });
  });

  it("output mode drops signal's numeric bounds but keeps the closed {value, confidence} shape", () => {
    const set = compileClean("type W {\n  v: signal\n}\n", "output");
    const s = prop(set, "W", "v");
    expect(s.additionalProperties).toBe(false);
    expect([...((s.required as string[]) ?? [])].sort()).toEqual(["confidence", "value"]);
    expectOutputSubset(at(set.types, "W"));
  });

  it("validate mode is the default and keeps the bounds", () => {
    const set = compileClean("type W {\n  v: signal\n}\n");
    expect(JSON.stringify(at(set.types, "W"))).toContain('"maximum":1');
  });

  it("no oneOf anywhere, in either mode", () => {
    for (const mode of ["validate", "output"] as const) {
      const set = compile(EVERYTHING, mode);
      for (const schema of [...Object.values(set.types), ...Object.values(set.docs)]) {
        walk(schema, (node, path) => {
          expect(Object.hasOwn(node, "oneOf"), `${mode} ${path}`).toBe(false);
        });
      }
    }
  });

  it("emitted schemas are plain JSON (round-trip through JSON.stringify unchanged)", () => {
    for (const mode of ["validate", "output"] as const) {
      const set = compileClean(EVERYTHING, mode);
      for (const schema of [...Object.values(set.types), ...Object.values(set.docs)]) {
        expect(JSON.parse(JSON.stringify(schema))).toEqual(schema);
      }
    }
  });

  it("compiling is deterministic", () => {
    const a = JSON.stringify(compileClean(EVERYTHING));
    const b = JSON.stringify(compileClean(EVERYTHING));
    expect(a).toBe(b);
  });
});
