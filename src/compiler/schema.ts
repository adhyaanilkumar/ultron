// Vision datatypes to JSON Schema 2020-12 (spec 3.3). Two modes:
// - "validate" (default): the full schema the runtime checks with Ajv.
// - "output": the conservative subset Claude structured outputs accept (spec 8; docs checked 2026-11-25):
//   no recursion, no oneOf/not, no numeric or string-length bounds, objects closed, no $schema, no
//   annotation keywords outside the documented list. Dropped facts move into `description`.
// Named types are inlined at every use (no $ref), so every schema is standalone and plain JSON.
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import type { DocDecl, Enum, Field, Literal, Module, TypeDecl, TypeRef } from "../language/generated/ast.js";

export type JsonSchema = Record<string, unknown>;
export type SchemaMode = "validate" | "output";
export type SchemaDiagnosticCode =
  | "unknown-type"
  | "recursive-type"
  | "bad-default"
  | "invalid-dependency"
  | "reserved-name";

/**
 * Names a schema may not use for a field or declaration. Ajv 8 cannot validate a `__proto__` property
 * (its `additionalProperties` check rejects it even when declared), and the runtime would risk prototype
 * pollution when it reads such frontmatter, so the name is refused up front.
 */
const RESERVED_NAMES = new Set(["__proto__"]);

export interface SchemaDiagnostic {
  code: SchemaDiagnosticCode;
  message: string;
  /** The declaration the diagnostic is about. */
  name?: string;
}

export interface SchemaSet {
  /** One standalone schema per `enum` and `type` declaration. */
  types: Record<string, JsonSchema>;
  /** One frontmatter schema per `doc` declaration (the body is not a field). */
  docs: Record<string, JsonSchema>;
  /** Problems found; a declaration with a problem is omitted from `types` / `docs`. */
  diagnostics: SchemaDiagnostic[];
}

export interface SchemaOptions {
  mode?: SchemaMode;
}

/** A schema problem. `decl` is the declaration where it was found. */
export class SchemaError extends Error {
  constructor(
    readonly code: SchemaDiagnosticCode,
    message: string,
    readonly decl?: string,
  ) {
    super(message);
    this.name = "SchemaError";
  }
}

export const DIALECT = "https://json-schema.org/draft/2020-12/schema";

/**
 * One path segment of a ref: one or more characters other than `/`, `\`, `%` and whitespace, and never `.` or
 * `..` (so a ref cannot climb out of its access level). Written without lookaround, which structured outputs
 * do not support: a segment starts with a non-dot, or is one dot plus a non-dot, or two dots plus anything.
 */
const SEGMENT = "([^/\\\\%\\s.][^/\\\\%\\s]*|\\.[^/\\\\%\\s.][^/\\\\%\\s]*|\\.\\.[^/\\\\%\\s]+)";

/** `vis://<Class>/<id>/<access>/<path>` (spec 3.3). Class may be package-qualified; id starts with a non-dot. */
export const REF_PATTERN = `^vis://[A-Za-z_][A-Za-z0-9_]*(\\.[A-Za-z_][A-Za-z0-9_]*)*/[A-Za-z0-9_-][A-Za-z0-9_.-]*/(public|protected|private)/${SEGMENT}(/${SEGMENT})*$`;

/** Sets an own, enumerable property even for names like `__proto__` (plain assignment would set the prototype). */
function put<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Builds every `enum`, `type` and `doc` schema in `module`. Never throws for a bad declaration. */
export function compileSchemas(module: Module, options: SchemaOptions = {}): SchemaSet {
  const compiler = new Compiler(module, options.mode ?? "validate");
  const set: SchemaSet = { types: {}, docs: {}, diagnostics: [] };
  for (const decl of module.decls) {
    if (decl.$type !== "Enum" && decl.$type !== "TypeDecl" && decl.$type !== "DocDecl") continue;
    try {
      const schema = decl.$type === "DocDecl" ? compiler.doc(decl) : compiler.body(decl.name);
      put(decl.$type === "DocDecl" ? set.docs : set.types, decl.name, compiler.top(schema));
    } catch (err) {
      if (!(err instanceof SchemaError)) throw err;
      set.diagnostics.push(diagnosticFor(decl.name, err));
    }
  }
  return set;
}

/** A standalone schema for one TypeRef (method params and results, state). Throws `SchemaError` on problems. */
export function typeRefSchema(ref: TypeRef, module: Module, options: SchemaOptions = {}): JsonSchema {
  const compiler = new Compiler(module, options.mode ?? "validate");
  return compiler.top(compiler.typeRef(ref));
}

function diagnosticFor(name: string, err: SchemaError): SchemaDiagnostic {
  if (err.decl === undefined || err.decl === name) return { code: err.code, message: err.message, name };
  return {
    code: "invalid-dependency",
    message: `${name} uses ${err.decl}, which has a problem: ${err.message}`,
    name,
  };
}

type SchemaDecl = Module["decls"][number];

class Compiler {
  private readonly decls = new Map<string, SchemaDecl>();
  private readonly done = new Map<string, JsonSchema>();
  private readonly stack: string[] = [];
  private validateCompiler: Compiler | undefined;

  constructor(
    private readonly module: Module,
    private readonly mode: SchemaMode,
  ) {
    for (const decl of module.decls) {
      if (decl.$type !== "Program" && !this.decls.has(decl.name)) this.decls.set(decl.name, decl);
    }
  }

  /**
   * A standalone copy of `schema`: a bare `{$ref}` root is replaced by its definition, every `type` it uses
   * (transitively) goes under `$defs` (sorted, each once), and validate mode adds `$schema`.
   */
  top(schema: JsonSchema): JsonSchema {
    let root = schema;
    const rootRef = refName(schema);
    if (rootRef !== undefined && Object.keys(schema).length === 1) root = this.cachedBody(rootRef);
    const used = new Set<string>();
    const pending = [...refsIn(root)];
    while (pending.length > 0) {
      const name = pending.pop() as string;
      if (used.has(name)) continue;
      used.add(name);
      pending.push(...refsIn(this.cachedBody(name)));
    }
    const out: JsonSchema = {};
    if (this.mode === "validate") out.$schema = DIALECT;
    for (const [key, value] of Object.entries(structuredClone(root))) put(out, key, value);
    if (used.size > 0) {
      const defs: Record<string, JsonSchema> = {};
      for (const name of [...used].sort()) put(defs, name, structuredClone(this.cachedBody(name)));
      out.$defs = defs;
    }
    return out;
  }

  typeRef(ref: TypeRef): JsonSchema {
    const item = this.single(ref);
    return ref.list ? { type: "array", items: item } : item;
  }

  /** The schema at a use of a named declaration: a `$ref` for a `type`, a fresh inline copy otherwise. */
  named(name: string): JsonSchema {
    const body = this.body(name);
    if (this.decls.get(name)?.$type === "TypeDecl") return { $ref: `#/$defs/${name}` };
    return structuredClone(body);
  }

  private cachedBody(name: string): JsonSchema {
    const body = this.done.get(name);
    if (!body) throw new Error(`internal: no definition built for ${name}`);
    return body;
  }

  /** The definition of a named declaration, built once (named `type` uses inside it are `$ref`s). */
  body(name: string): JsonSchema {
    const cached = this.done.get(name);
    if (cached) return cached;
    const decl = this.decls.get(name);
    if (!decl) throw new SchemaError("unknown-type", `Unknown type name '${name}'.`, this.current());
    checkName("type", name, name);
    let schema: JsonSchema;
    if (decl.$type === "Enum") {
      schema = this.enumSchema(decl);
    } else if (decl.$type === "TypeDecl") {
      const at = this.stack.indexOf(name);
      if (at >= 0) {
        const cycle = [...this.stack.slice(at), name].join(" -> ");
        throw new SchemaError(
          "recursive-type",
          `Recursive type ${name}: ${cycle}. Structured outputs reject recursive schemas; use ref<${name}> instead.`,
          name,
        );
      }
      this.stack.push(name);
      try {
        schema = this.object(decl);
      } finally {
        this.stack.pop();
      }
    } else if (decl.$type === "DocDecl") {
      schema = this.refSchema(name);
    } else {
      schema = this.handle(name);
    }
    this.done.set(name, schema);
    return schema;
  }

  /** The frontmatter schema of a `doc` declaration. */
  doc(decl: DocDecl): JsonSchema {
    this.stack.push(decl.name);
    try {
      return this.object(decl);
    } finally {
      this.stack.pop();
    }
  }

  private current(): string | undefined {
    return this.stack[this.stack.length - 1];
  }

  private single(ref: TypeRef): JsonSchema {
    if (ref.prim !== undefined) return this.primitive(ref.prim);
    if (ref.mime !== undefined) return this.blob(ref.mime);
    if (ref.target !== undefined) {
      const name = ref.target.$refText;
      if (!this.decls.has(name)) {
        throw new SchemaError("unknown-type", `Unknown type name '${name}' in ref<${name}>.`, this.current());
      }
      return this.refSchema(name);
    }
    if (ref.named !== undefined) return this.named(ref.named.$refText);
    throw new SchemaError("unknown-type", "Empty type reference.", this.current());
  }

  private primitive(prim: string): JsonSchema {
    const output = this.mode === "output";
    switch (prim) {
      case "text":
      case "code":
        return { type: "string" };
      case "markdown":
        return output
          ? { type: "string", description: "Markdown text." }
          : { type: "string", contentMediaType: "text/markdown" };
      case "number":
        return { type: "number" };
      case "bool":
        return { type: "boolean" };
      case "signal":
        return {
          type: "object",
          properties: {
            value: { type: "boolean" },
            confidence: output
              ? { type: "number", description: "Confidence from 0 to 1." }
              : { type: "number", minimum: 0, maximum: 1 },
          },
          required: ["value", "confidence"],
          additionalProperties: false,
        };
      case "embedding":
        return output
          ? { type: "string", format: "uri", description: "URI of a vector file or store." }
          : { type: "string", format: "uri" };
      case "uri":
        return { type: "string", format: "uri" };
      default:
        throw new SchemaError("unknown-type", `Unknown primitive type '${prim}'.`, this.current());
    }
  }

  private blob(mime: string): JsonSchema {
    return this.mode === "output"
      ? { type: "string", format: "uri", description: `URI of a ${mime} file.` }
      : { type: "string", format: "uri", contentMediaType: mime };
  }

  private refSchema(target: string): JsonSchema {
    return this.mode === "output"
      ? {
          type: "string",
          pattern: REF_PATTERN,
          description: `ref<${target}>: a vis://<Class>/<id>/<access>/<path> URI.`,
        }
      : { type: "string", pattern: REF_PATTERN, "x-vision-ref": target };
  }

  private handle(name: string): JsonSchema {
    return this.mode === "output"
      ? { type: "string", description: `Handle of a ${name} object.` }
      : { type: "string", "x-vision-handle": name };
  }

  private enumSchema(decl: Enum): JsonSchema {
    const schema: JsonSchema = { type: "string", enum: [...decl.values] };
    if (decl.doc) schema.description = decl.doc;
    return schema;
  }

  private object(decl: TypeDecl | DocDecl): JsonSchema {
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    checkName("declaration", decl.name, decl.name);
    for (const field of decl.fields) {
      checkName("field", field.name, decl.name);
      put(properties, field.name, this.field(field, decl.name));
      if (!field.optional) required.push(field.name);
    }
    const schema: JsonSchema = {};
    if (decl.doc) schema.description = decl.doc;
    schema.type = "object";
    schema.properties = properties;
    schema.required = required;
    schema.additionalProperties = false;
    return schema;
  }

  private field(field: Field, owner: string): JsonSchema {
    const schema = this.typeRef(field.type);
    if (field.doc) {
      const hint = this.mode === "output" && !field.type.list && field.type.prim ? schema.description : undefined;
      schema.description = hint ? `${field.doc} (${String(hint)})` : field.doc;
    }
    if (field.default !== undefined) schema.default = this.defaultValue(field, owner);
    return schema;
  }

  private defaultValue(field: Field, owner: string): unknown {
    const value = literalValue(field.default);
    const bad = (why: string) =>
      new SchemaError("bad-default", `Bad default for field '${field.name}' of ${owner}: ${why}.`, owner);
    if (value === undefined) throw bad("not a literal");
    this.validateCompiler ??= this.mode === "validate" ? this : new Compiler(this.module, "validate");
    const fieldSchema = this.validateCompiler.typeRef(field.type);
    const check = defaultChecker(this.validateCompiler.top(fieldSchema));
    if (!check(value)) throw bad(`${JSON.stringify(value)} does not match the field type`);
    return value;
  }
}

function checkName(kind: string, name: string, decl: string): void {
  if (RESERVED_NAMES.has(name)) {
    throw new SchemaError(
      "reserved-name",
      `The ${kind} name '${name}' is reserved and cannot be used in ${decl}.`,
      decl,
    );
  }
}

/** The type name of a local `#/$defs/<name>` ref, if `node` is one. */
function refName(node: JsonSchema): string | undefined {
  const ref = node.$ref;
  return typeof ref === "string" && ref.startsWith("#/$defs/") ? ref.slice("#/$defs/".length) : undefined;
}

/** Every `$defs` name referenced inside `node` (not following refs). */
function refsIn(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) refsIn(item, out);
  } else if (node && typeof node === "object") {
    const name = refName(node as JsonSchema);
    if (name !== undefined) out.push(name);
    for (const [key, value] of Object.entries(node)) {
      if (key !== "enum" && key !== "const" && key !== "default") refsIn(value, out);
    }
  }
  return out;
}

function literalValue(lit: Literal | undefined): unknown {
  if (!lit) return undefined;
  const node = lit as { $type: string; value?: unknown };
  switch (node.$type) {
    case "StringLit":
    case "PromptLit":
      return typeof node.value === "string" ? node.value : undefined;
    case "NumberLit":
      return typeof node.value === "number" && Number.isFinite(node.value) ? node.value : undefined;
    case "BoolLit":
      return node.value === true;
    default:
      return undefined;
  }
}

type FormatsPlugin = (ajv: Ajv2020) => Ajv2020;
const addFormats: FormatsPlugin =
  (addFormatsModule as unknown as { default?: FormatsPlugin }).default ??
  (addFormatsModule as unknown as FormatsPlugin);

let ajv: Ajv2020 | undefined;

function defaultChecker(schema: JsonSchema): (value: unknown) => boolean {
  if (!ajv) {
    ajv = new Ajv2020({ strict: false, allErrors: false });
    addFormats(ajv);
  }
  const validate = ajv.compile(schema);
  ajv.removeSchema(schema); // compiled schemas are cached by object; drop it so repeated compiles do not grow
  return (value) => validate(value) === true;
}
