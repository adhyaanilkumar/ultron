// T04 acceptance helpers: parse Vision source, compile schemas, check them with Ajv (2020-12 mode).
// Written by the independent tester before any implementation exists. Developers never edit this file.
//
// ---------------------------------------------------------------------------------------------
// Expected public API (implement to this contract), module `src/compiler/schema.ts`:
//
//   export type JsonSchema = Record<string, unknown>;
//   export type SchemaMode = "validate" | "output";
//     // "validate" (default): the full schema the runtime checks with Ajv (signal confidence has
//     //   minimum 0 / maximum 1, blob mime recorded as `contentMediaType`, etc.).
//     // "output": the conservative subset sent to Claude structured outputs (`outputFormat`), per
//     //   spec 8 and the Claude structured-outputs docs (checked 2026-11-25): no recursion, no `oneOf`,
//     //   no `not`, no numeric / string-length constraints (`minimum`, `maximum`, `exclusiveMinimum`,
//     //   `exclusiveMaximum`, `multipleOf`, `minLength`, `maxLength`), `minItems` only 0 or 1, no
//     //   `maxItems`, objects always `additionalProperties: false`, `format` only from the supported list,
//     //   no external `$ref`. Constraints dropped here may move into `description`.
//   export interface SchemaDiagnostic { code: string; message: string; name?: string }
//     // codes used by these tests only need to be non-empty; suggested: "unknown-type",
//     // "recursive-type", "bad-default".
//   export interface SchemaSet {
//     types: Record<string, JsonSchema>;  // one standalone schema per `enum` and `type` declaration
//     docs: Record<string, JsonSchema>;   // one frontmatter schema per `doc` declaration (body excluded)
//     diagnostics: SchemaDiagnostic[];    // problems found; a declaration with a problem may be omitted
//   }
//   export function compileSchemas(module: Module, options?: { mode?: SchemaMode }): SchemaSet;
//   export function typeRefSchema(ref: TypeRef, module: Module, options?: { mode?: SchemaMode }): JsonSchema;
//     // a standalone schema for one TypeRef (method params / results, state types), named types
//     // resolved within `module`; throws on an unknown name or a recursive type.
//
// Every emitted schema is standalone: Ajv can compile it on its own (named types are inlined or kept
// under its own `$defs` with local `#/$defs/...` refs). In "validate" mode the top-level schema carries
// `"$schema": "https://json-schema.org/draft/2020-12/schema"`. `///` doc comments become `description`
// (the `///` and one following space stripped; multi-line comments keep every line's text).
// Problems (unknown type names, recursive types, defaults of the wrong type) are reported either as a
// thrown Error or as a `diagnostics` entry naming the declaration; both are accepted.
// Ajv (`ajv`, `ajv-formats`) is currently only a transitive dependency; the implementer should add both
// to package.json (T08 needs Ajv too).
// ---------------------------------------------------------------------------------------------
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { expect } from "vitest";
import { compileSchemas, type SchemaMode, type SchemaSet } from "../../../src/compiler/schema.js";
import { parseString, type VisionAst } from "../../../src/language/parse.js";

export type Json = Record<string, unknown>;

type FormatsPlugin = (ajv: Ajv2020) => Ajv2020;
const addFormats: FormatsPlugin =
  (addFormatsModule as unknown as { default?: FormatsPlugin }).default ??
  (addFormatsModule as unknown as FormatsPlugin);

export const DIALECT = "https://json-schema.org/draft/2020-12/schema";

export function parseOk(source: string): VisionAst {
  const { ast, diagnostics } = parseString(source);
  expect(diagnostics, `test source must parse: ${JSON.stringify(diagnostics)}`).toEqual([]);
  return ast;
}

export function compile(source: string, mode?: SchemaMode): SchemaSet {
  const ast = parseOk(source);
  return mode ? compileSchemas(ast, { mode }) : compileSchemas(ast);
}

/** Compiles clean source and asserts no diagnostics. */
export function compileClean(source: string, mode?: SchemaMode): SchemaSet {
  const set = compile(source, mode);
  expect(set.diagnostics, JSON.stringify(set.diagnostics)).toEqual([]);
  return set;
}

/** Collects every vendor keyword (`x-...`) so strict Ajv accepts annotations the compiler chooses to add. */
function vendorKeywords(node: unknown, out: Set<string>): Set<string> {
  if (Array.isArray(node)) {
    for (const item of node) vendorKeywords(item, out);
  } else if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key.startsWith("x-")) out.add(key);
      vendorKeywords(value, out);
    }
  }
  return out;
}

/** A strict Ajv 2020-12 validator for `schema`. Fails the test if the schema does not compile. */
export function validator(schema: Json): (data: unknown) => boolean {
  const ajv = new Ajv2020({ strict: true, allErrors: true, allowUnionTypes: true });
  addFormats(ajv);
  for (const keyword of vendorKeywords(schema, new Set())) ajv.addKeyword(keyword);
  let validate: ((data: unknown) => boolean) | undefined;
  expect(
    () => {
      validate = ajv.compile(schema);
    },
    `schema must compile in Ajv 2020: ${JSON.stringify(schema)}`,
  ).not.toThrow();
  if (!validate) throw new Error("unreachable");
  return validate;
}

export function expectAccepts(schema: Json, sample: unknown): void {
  expect(validator(schema)(sample), `should accept ${JSON.stringify(sample)} with ${JSON.stringify(schema)}`).toBe(
    true,
  );
}

export function expectRejects(schema: Json, sample: unknown): void {
  expect(validator(schema)(sample), `should reject ${JSON.stringify(sample)} with ${JSON.stringify(schema)}`).toBe(
    false,
  );
}

export function at<T>(record: Record<string, T> | undefined, key: string): T {
  expect(record, `missing record for ${key}`).toBeDefined();
  const value = record?.[key];
  expect(value, `missing key ${key}`).toBeDefined();
  return value as T;
}

/** Resolves a local `#/$defs/...` (or `#/definitions/...`) ref chain against `root`. */
export function deref(root: Json, node: Json): Json {
  let current = node;
  for (let i = 0; i < 20 && typeof current.$ref === "string"; i++) {
    const ref = current.$ref as string;
    expect(ref.startsWith("#/"), `only local refs allowed: ${ref}`).toBe(true);
    let target: unknown = root;
    for (const part of ref.slice(2).split("/")) target = (target as Json)[part];
    expect(target, `dangling ref ${ref}`).toBeDefined();
    current = target as Json;
  }
  return current;
}

/** The schema of property `name` of the object schema `typeName` in `set.types`, refs resolved. */
export function prop(set: SchemaSet, typeName: string, name: string): Json {
  const root = at(set.types, typeName);
  const obj = deref(root, root);
  const props = obj.properties as Record<string, Json> | undefined;
  return deref(root, at(props, name));
}

/** A one-field object type around `typeSource`, wrapped so a value can be validated standalone. */
export function wrap(typeSource: string, extra = ""): { set: SchemaSet; root: Json } {
  const set = compileClean(`${extra}\ntype W {\n  v: ${typeSource}\n}\n`);
  return { set, root: at(set.types, "W") };
}

/**
 * The compile of `source` must report a problem: either compileSchemas throws, or it returns a
 * diagnostic whose message or name mentions `mention`.
 */
export function expectProblem(source: string, mention: string, mode?: SchemaMode): void {
  const ast = parseOk(source);
  let set: SchemaSet | undefined;
  try {
    set = mode ? compileSchemas(ast, { mode }) : compileSchemas(ast);
  } catch (err) {
    expect(err).toBeInstanceOf(Error);
    return;
  }
  const hit = set.diagnostics.some((d) => d.message.includes(mention) || d.name === mention);
  expect(hit, `expected a diagnostic mentioning ${mention}, got ${JSON.stringify(set.diagnostics)}`).toBe(true);
}

/** Walks every node of a schema and calls `visit(node, path)`. */
export function walk(node: unknown, visit: (node: Json, path: string) => void, path = "#"): void {
  if (Array.isArray(node)) {
    node.forEach((item, i) => {
      walk(item, visit, `${path}/${i}`);
    });
  } else if (node && typeof node === "object") {
    visit(node as Json, path);
    for (const [key, value] of Object.entries(node)) {
      // `enum`, `const`, `default`, `examples` hold data, not subschemas.
      if (["enum", "const", "default", "examples"].includes(key)) continue;
      walk(value, visit, `${path}/${key}`);
    }
  }
}
