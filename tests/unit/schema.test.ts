// Developer unit tests for src/compiler/schema.ts (T04). Acceptance tests live in tests/acceptance/T04.
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { compileSchemas, REF_PATTERN, SchemaError, typeRefSchema } from "../../src/compiler/schema.js";
import { parseString } from "../../src/language/parse.js";

type Json = Record<string, unknown>;

function parsed(source: string) {
  const { ast, diagnostics } = parseString(source);
  expect(diagnostics).toEqual([]);
  return ast;
}

function field(schema: Json | undefined, name: string): Json {
  const props = schema?.properties as Record<string, Json> | undefined;
  const value = props?.[name];
  expect(value).toBeDefined();
  return value as Json;
}

describe("schema compiler unit", () => {
  it("emits each named type once under $defs and refers to it with local $refs (both modes)", () => {
    for (const mode of ["validate", "output"] as const) {
      const set = compileSchemas(parsed("type A {\n  x: text\n}\ntype B {\n  a: A\n  list: A[]\n}\n"), { mode });
      expect(set.diagnostics).toEqual([]);
      const b = set.types.B as Json;
      expect(field(b, "a")).toEqual({ $ref: "#/$defs/A" });
      expect(field(b, "list").items).toEqual({ $ref: "#/$defs/A" });
      expect(Object.keys(b.$defs as Json)).toEqual(["A"]);
      expect(((b.$defs as Record<string, Json>).A as Json).additionalProperties).toBe(false);
    }
  });

  it("a type with no named dependencies has no $defs", () => {
    const set = compileSchemas(parsed("type A {\n  x: text\n}\n"));
    expect(set.types.A?.$defs).toBeUndefined();
  });

  it("$defs hold the transitive closure, sorted, and no unused types", () => {
    const set = compileSchemas(
      parsed("type C {\n  x: text\n}\ntype B {\n  c: C\n}\ntype A {\n  b: B\n}\ntype Unused {\n  y: text\n}\n"),
    );
    expect(Object.keys(set.types.A?.$defs as Json)).toEqual(["B", "C"]);
  });

  it("a diamond chain 40 deep compiles in linear size", () => {
    const lines: string[] = [];
    for (let i = 0; i < 40; i++) lines.push(`type T${i} {\n  a: T${i + 1}\n  b: T${i + 1}\n}`);
    lines.push("type T40 {\n  leaf: text\n}");
    const set = compileSchemas(parsed(`${lines.join("\n")}\n`));
    expect(set.diagnostics).toEqual([]);
    expect(JSON.stringify(set.types.T0).length).toBeLessThan(20000);
  });

  it("a field doc on a named-type field sits beside its $ref", () => {
    const set = compileSchemas(parsed("type A {\n  x: text\n}\ntype B {\n  /// The A.\n  a: A\n}\n"));
    expect(field(set.types.B, "a")).toEqual({ $ref: "#/$defs/A", description: "The A." });
  });

  it("typeRefSchema of a named type inlines the root and keeps deps in $defs", () => {
    const ast = parsed("type A {\n  x: text\n}\ntype B {\n  a: A\n}\ninterface I {\n  get() -> B\n}\n");
    const iface = (ast.decls as unknown as Json[])[2] as Json;
    const sig = (iface.methods as Json[])[0] as Json;
    const s = typeRefSchema(sig.result as never, ast);
    expect(s.type).toBe("object");
    expect(Object.keys(s.$defs as Json)).toEqual(["A"]);
  });

  it("only the top-level schema carries $schema", () => {
    const set = compileSchemas(parsed("type A {\n  x: text\n}\ntype B {\n  a: A\n}\n"));
    expect(field(set.types.B, "a").$schema).toBeUndefined();
  });

  it("output mode has no $schema, no contentMediaType and no x- keywords", () => {
    const set = compileSchemas(
      parsed('doc S {\n  t: text\n}\ntype A {\n  m: markdown\n  p: blob<"image/png">\n  r: ref<S>\n}\n'),
      { mode: "output" },
    );
    const text = JSON.stringify(set.types.A);
    expect(text).not.toContain("$schema");
    expect(text).not.toContain("contentMediaType");
    expect(text).not.toContain('"x-');
    expect(String(field(set.types.A, "p").description)).toContain("image/png");
    expect(String(field(set.types.A, "r").description)).toContain("S");
  });

  it("a field description comes before the type's own description", () => {
    const set = compileSchemas(parsed("/// A tone.\nenum Tone { a, b }\ntype T {\n  /// Field doc\n  t: Tone\n}\n"));
    expect(field(set.types.T, "t").description).toBe("Field doc");
  });

  it("a type that uses a broken type is omitted with a diagnostic", () => {
    const set = compileSchemas(
      parsed("type Bad {\n  x: Missing\n}\ntype Uses {\n  b: Bad\n}\ntype Ok {\n  a: text\n}\n"),
    );
    expect(set.types.Bad).toBeUndefined();
    expect(set.types.Uses).toBeUndefined();
    expect(set.types.Ok).toBeDefined();
    expect(set.diagnostics.map((d) => d.name).sort()).toEqual(["Bad", "Uses"]);
    expect(set.diagnostics.find((d) => d.name === "Bad")?.code).toBe("unknown-type");
  });

  it("recursion diagnostics name the cycle", () => {
    const set = compileSchemas(parsed("type A {\n  b: B\n}\ntype B {\n  a: A\n}\n"));
    const d = set.diagnostics.find((x) => x.name === "A");
    expect(d?.code).toBe("recursive-type");
    expect(d?.message).toContain("A -> B -> A");
  });

  it("a doc used as a field value is a vis:// ref string", () => {
    const set = compileSchemas(parsed("doc S {\n  t: text\n}\ntype T {\n  s: S\n}\n"));
    expect(field(set.types.T, "s").type).toBe("string");
    expect(field(set.types.T, "s").pattern).toBeDefined();
  });

  describe("ref<T> pattern", () => {
    const good = [
      "vis://Planner/p1/public/spec.md",
      "vis://Planner/p-1/protected/notes/v1.2/a.b.md",
      "vis://pkg.Planner/p1/private/.hidden",
      "vis://Planner/p1/public/..x/...",
    ];
    const bad = [
      "vis://Planner/p1/public/../private/secret.md",
      "vis://Planner/p1/public/./a.md",
      "vis://Planner/p1/public/a/.",
      "vis://Planner/./public/a.md",
      "vis://Planner/../public/a.md",
      "vis://Planner/p1/public/a//b.md",
      "vis://Planner/p1/public/a\\..\\b.md",
      "vis://Planner/p1/public/%2e%2e/private/a.md",
      "vis://Planner/p1/public/a b.md",
      "vis://Planner/p1/public/a.md\n",
    ];
    const regex = new RegExp(REF_PATTERN, "u");
    it.each(good)("accepts %s", (uri) => {
      expect(regex.test(uri)).toBe(true);
    });
    it.each(bad)("rejects %j", (uri) => {
      expect(regex.test(uri)).toBe(false);
    });

    it("uses no lookaround, backreferences or word boundaries (structured-output regex subset)", () => {
      expect(REF_PATTERN).not.toMatch(/\(\?[=!<]|\\[1-9bB]/);
    });

    it("output and validate modes share the pattern", () => {
      const src = "doc S {\n  t: text\n}\ntype W {\n  r: ref<S>\n}\n";
      expect(field(compileSchemas(parsed(src)).types.W, "r").pattern).toBe(REF_PATTERN);
      expect(field(compileSchemas(parsed(src), { mode: "output" }).types.W, "r").pattern).toBe(REF_PATTERN);
    });
  });

  it("a field or type named __proto__ is reported as reserved (Ajv 8 cannot validate it), other decls survive", () => {
    // Ajv's additionalProperties check rejects a declared `__proto__` property, so the name is refused.
    const set = compileSchemas(
      parsed(
        "type T {\n  __proto__: text\n}\ntype __proto__ {\n  a: text\n}\ntype U {\n  x: __proto__\n}\ntype Ok {\n  a: text\n}\n",
      ),
    );
    expect(set.diagnostics.map((d) => [d.name, d.code])).toEqual([
      ["T", "reserved-name"],
      ["__proto__", "reserved-name"],
      ["U", "invalid-dependency"],
    ]);
    expect(Object.keys(set.types)).toEqual(["Ok"]);
    expect(Object.getPrototypeOf(set.types)).toBe(Object.prototype);
    const doc = compileSchemas(parsed("doc D {\n  __proto__: text\n}\n"));
    expect(doc.diagnostics[0]?.code).toBe("reserved-name");
  });

  it.each(["prototype", "toString", "hasOwnProperty", "valueOf"])(
    "a field named %s is an own property and validates",
    (name) => {
      const set = compileSchemas(parsed(`type T {\n  ${name}: text\n  n: number\n}\n`));
      expect(set.diagnostics).toEqual([]);
      const t = set.types.T as Json;
      const round = JSON.parse(JSON.stringify(t)) as Json;
      expect(Object.keys(round.properties as Json)).toEqual([name, "n"]);
      expect(round.required).toEqual([name, "n"]);
      expect(Object.hasOwn(t.properties as Json, name)).toBe(true);
      const ajv = new Ajv2020({ strict: true });
      const validate = ajv.compile(t);
      expect(validate(JSON.parse(`{${JSON.stringify(name)}: "x", "n": 1}`))).toBe(true);
      expect(validate(JSON.parse(`{${JSON.stringify(name)}: 7, "n": 1}`))).toBe(false);
      expect(validate({ n: 1 })).toBe(false);
    },
  );

  it("`constructor` is a hard keyword, so it can name neither a field nor a type (parse error, no schema)", () => {
    expect(parseString("type T {\n  constructor: text\n}\n").diagnostics.length).toBeGreaterThan(0);
    expect(parseString("type constructor {\n  a: text\n}\n").diagnostics.length).toBeGreaterThan(0);
  });

  it.each(["prototype", "valueOf", "toString"])("a type named %s lands as an own key of types", (name) => {
    const set = compileSchemas(parsed(`type ${name} {\n  a: text\n}\ntype U {\n  x: ${name}\n}\n`));
    expect(set.diagnostics).toEqual([]);
    expect(Object.hasOwn(set.types, name)).toBe(true);
    expect(Object.keys(set.types)).toEqual([name, "U"]);
    expect(Object.hasOwn(set.types.U?.$defs as Json, name)).toBe(true);
  });

  it("an agent or interface used as a field value is a string handle", () => {
    const set = compileSchemas(parsed("interface I {\n  m() -> text\n}\ntype T {\n  h: I\n}\n"));
    expect(field(set.types.T, "h").type).toBe("string");
  });

  it("a decimal default and an enum default validate", () => {
    const set = compileSchemas(parsed('enum E { a, b }\ntype T {\n  n: number = 2.5\n  e: E = "b"\n}\n'));
    expect(set.diagnostics).toEqual([]);
    expect(field(set.types.T, "n").default).toBe(2.5);
  });

  it("a default on a signal or list field is reported", () => {
    // One diagnostic per declaration: the first problem stops that declaration.
    const set = compileSchemas(parsed('type S {\n  s: signal = true\n}\ntype L {\n  l: text[] = "x"\n}\n'));
    expect(set.diagnostics.map((d) => [d.name, d.code])).toEqual([
      ["S", "bad-default"],
      ["L", "bad-default"],
    ]);
  });

  it("typeRefSchema throws SchemaError naming the unknown type", () => {
    const ast = parsed("interface I {\n  get() -> Nope[]\n}\n");
    const iface = (ast.decls as unknown as Json[])[0] as Json;
    const sig = (iface.methods as Json[])[0] as Json;
    expect(() => typeRefSchema(sig.result as never, ast)).toThrow(SchemaError);
    expect(() => typeRefSchema(sig.result as never, ast)).toThrow(/Nope/);
  });

  it("typeRefSchema for a primitive list carries $schema in validate mode only", () => {
    const ast = parsed("interface I {\n  get() -> text[]\n}\n");
    const iface = (ast.decls as unknown as Json[])[0] as Json;
    const sig = (iface.methods as Json[])[0] as Json;
    const v = typeRefSchema(sig.result as never, ast);
    expect(v.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(v.type).toBe("array");
    expect(typeRefSchema(sig.result as never, ast, { mode: "output" }).$schema).toBeUndefined();
  });
});

/**
 * Field names that are JSON Schema keywords (data keywords, subschema keywords, map keywords) and parse as names.
 * `enum` and `ref` are hard ultron keywords and `$ref`/`$defs` are not identifiers, so none of those can be a field.
 */
const KEYWORD_NAMES = [
  "default",
  "const",
  "examples",
  "type",
  "items",
  "properties",
  "required",
  "additionalProperties",
  "patternProperties",
  "definitions",
  "defs",
  "refs",
  "anyOf",
  "allOf",
  "oneOf",
  "description",
  "title",
  "format",
  "pattern",
  "contentMediaType",
  "dependentSchemas",
  "prefixItems",
];

/** Every `$ref` in `schema` resolves to a local definition. */
function unresolvedRefs(schema: Json): string[] {
  const bad: string[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
    } else if (node && typeof node === "object") {
      const ref = (node as Json).$ref;
      if (typeof ref === "string") {
        let target: unknown = schema;
        for (const part of ref.replace(/^#\//, "").split("/")) target = (target as Json | undefined)?.[part];
        if (!ref.startsWith("#/") || target === undefined) bad.push(ref);
      }
      for (const value of Object.values(node)) visit(value);
    }
  };
  visit(schema);
  return bad;
}

describe("$defs come from the type graph, not from walking emitted JSON", () => {
  const nested = KEYWORD_NAMES.map((n) => `  ${n}: Mid`).join("\n");
  const lists = KEYWORD_NAMES.map((n) => `  ${n}: Leaf[]`).join("\n");
  const source = [
    "enum E { default, const }",
    "type Leaf {\n  x: text\n}",
    `type Mid {\n${lists}\n}`,
    `type Top {\n${nested}\n  e: E = "default"\n}`,
    `doc D {\n${nested}\n  body: markdown\n}`,
    "type Only {\n  default: Leaf\n}",
  ].join("\n");

  for (const mode of ["validate", "output"] as const) {
    it(`${mode}: every type and doc schema has only resolvable $refs and compiles in strict Ajv`, () => {
      const set = compileSchemas(parsed(`${source}\n`), { mode });
      expect(set.diagnostics).toEqual([]);
      const all = { ...set.types, ...set.docs };
      expect(Object.keys(all).sort()).toEqual(["D", "E", "Leaf", "Mid", "Only", "Top"]);
      for (const [name, schema] of Object.entries(all)) {
        expect(unresolvedRefs(schema), name).toEqual([]);
        const ajv = new Ajv2020({ strict: true, allowUnionTypes: true });
        ajv.addKeyword("x-ultron-ref");
        ajv.addKeyword("x-ultron-handle");
        ajv.addFormat("uri", true);
        expect(() => ajv.compile(schema), name).not.toThrow();
      }
      expect(Object.keys(set.types.Top?.$defs as Json)).toEqual(["Leaf", "Mid"]);
      expect(Object.keys(set.docs.D?.$defs as Json)).toEqual(["Leaf", "Mid"]);
      expect(Object.keys(set.types.Only?.$defs as Json)).toEqual(["Leaf"]);
    });
  }

  it("typeRefSchema collects $defs for a list of a keyword-heavy type", () => {
    const ast = parsed(`${source}\ninterface I {\n  get() -> Top[]\n}\n`);
    const iface = (ast.decls as unknown as Json[]).find((d) => d.$type === "Interface") as Json;
    const sig = (iface.methods as Json[])[0] as Json;
    for (const mode of ["validate", "output"] as const) {
      const s = typeRefSchema(sig.result as never, ast, { mode });
      expect(unresolvedRefs(s)).toEqual([]);
      expect(Object.keys(s.$defs as Json)).toEqual(["Leaf", "Mid", "Top"]);
    }
  });
});
