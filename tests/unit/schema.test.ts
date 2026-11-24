// Developer unit tests for src/compiler/schema.ts (T04). Acceptance tests live in tests/acceptance/T04.
import { describe, expect, it } from "vitest";
import { compileSchemas, SchemaError, typeRefSchema } from "../../src/compiler/schema.js";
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
  it("inlines named types without $ref and closes every object", () => {
    const set = compileSchemas(parsed("type A {\n  x: text\n}\ntype B {\n  a: A\n  list: A[]\n}\n"));
    expect(set.diagnostics).toEqual([]);
    const b = set.types.B;
    expect(JSON.stringify(b)).not.toContain("$ref");
    expect(field(b, "a").additionalProperties).toBe(false);
    expect((field(b, "list").items as Json).type).toBe("object");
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
