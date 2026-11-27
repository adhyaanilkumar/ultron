// T30: the CLI view of a compiled method output schema. The compiled schema (JSON Schema 2020-12, `$schema`,
// `x-ultron-*` annotations, any root type) stays the contract the runtime validates against; what goes to the SDK
// as `outputFormat.schema` (the CLI's `--json-schema`) is a fresh copy within the rule measured with live calls
// on 2026-11-27 (tests/acceptance/T30/cli-schema.test.ts): the CLI checks it with Ajv 8 (draft-07, strict mode)
// and the API behind it takes only object roots.
// R1: no `$schema` (absent is accepted; 2020-12 is refused). R2: measured keywords only, at any depth; `format`
// only `uri`. R3: object root; any other root is wrapped in one required, closed property; `$defs` at the root.
import type { JsonSchema } from "../compiler/index.js";

/** Every keyword the live probes showed the CLI and the API accept. Any other keyword is dropped. */
export const CLI_KEYWORDS: ReadonlySet<string> = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "description",
  "items",
  "enum",
  "const",
  "pattern",
  "format",
  "contentMediaType",
  "minimum",
  "maximum",
  "default",
  "$defs",
  "$ref",
]);

/** `format` values measured as accepted; another format is dropped (the runtime still checks it). */
export const CLI_FORMATS: ReadonlySet<string> = new Set(["uri"]);

/** The one property a non-object result is sent in: `{ "value": <result> }`. */
export const CLI_WRAPPER_KEY = "value";

/** Keywords whose value is plain JSON data (copied as is), not a subschema. */
const DATA_KEYWORDS = new Set(["type", "required", "description", "enum", "const", "pattern", "contentMediaType"]);
const DATA_KEYWORDS_ANY = new Set(["minimum", "maximum", "default"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Sets an own, enumerable property even for names like `__proto__` or `constructor`. */
function put(record: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
}

/** The wrapper key when `compiled` must be sent wrapped (its root is not `type: "object"`); else undefined. */
export function cliWrapperKey(compiled: JsonSchema): string | undefined {
  return compiled.type === "object" ? undefined : CLI_WRAPPER_KEY;
}

/**
 * The schema to send the CLI for a method whose compiled output schema is `compiled`. Never writes to
 * `compiled` (it may be frozen) and shares no object with it. Idempotent: a CLI view converts to itself.
 */
export function cliOutputSchema(compiled: JsonSchema): JsonSchema {
  const defs = new Map<string, JsonSchema>();
  const body = convert(compiled, defs);
  let root: JsonSchema;
  if (cliWrapperKey(compiled) === undefined) {
    root = body;
  } else {
    const properties: Record<string, unknown> = {};
    put(properties, CLI_WRAPPER_KEY, body);
    root = { type: "object", properties, required: [CLI_WRAPPER_KEY], additionalProperties: false };
  }
  if (defs.size > 0) {
    const out: Record<string, unknown> = {};
    for (const name of [...defs.keys()].sort()) put(out, name, defs.get(name));
    root.$defs = out;
  }
  return root;
}

/** One schema node: measured keywords kept (copied), subschemas converted, every `$defs` moved to `defs`. */
function convert(node: unknown, defs: Map<string, JsonSchema>): JsonSchema {
  const out: JsonSchema = {};
  if (!isRecord(node)) return out;
  for (const [key, value] of Object.entries(node)) {
    if (key === "$defs") {
      if (!isRecord(value)) continue;
      for (const [name, def] of Object.entries(value)) {
        const converted = convert(def, defs); // nested definitions first, so a clash keeps the first one met
        if (!defs.has(name)) defs.set(name, converted);
      }
      continue;
    }
    if (!CLI_KEYWORDS.has(key)) continue;
    if (key === "properties") {
      if (!isRecord(value)) continue;
      const props: Record<string, unknown> = {};
      for (const [name, sub] of Object.entries(value)) put(props, name, convert(sub, defs));
      put(out, key, props);
    } else if (key === "items") {
      if (isRecord(value)) put(out, key, convert(value, defs)); // tuple items are not measured: dropped
    } else if (key === "additionalProperties") {
      if (typeof value === "boolean") put(out, key, value);
      else if (isRecord(value)) put(out, key, convert(value, defs));
    } else if (key === "format") {
      if (typeof value === "string" && CLI_FORMATS.has(value)) put(out, key, value);
    } else if (key === "$ref") {
      if (typeof value === "string") put(out, key, value);
    } else if (DATA_KEYWORDS.has(key) || DATA_KEYWORDS_ANY.has(key)) {
      put(out, key, structuredClone(value));
    }
  }
  if (out.description === undefined) {
    const ref = node["x-ultron-ref"];
    const handle = node["x-ultron-handle"];
    if (typeof ref === "string") out.description = `ref<${ref}>: a ult://<Class>/<id>/<access>/<path> URI.`;
    else if (typeof handle === "string") out.description = `Handle of a ${handle} object.`;
  }
  return out;
}

/**
 * The method's own value from a structured answer to a wrapped schema: the wrapper property's value when the
 * answer is a plain object whose only own key is `key`; otherwise the answer unchanged (a driver that returns
 * the raw value, or a malformed wrapper, which then fails the compiled schema: an object is never a valid
 * non-object result). No `key`: the answer as is.
 */
export function unwrapOutput(structured: unknown, key: string | undefined): unknown {
  if (key === undefined || !isRecord(structured)) return structured;
  const proto = Object.getPrototypeOf(structured);
  if (proto !== Object.prototype && proto !== null) return structured;
  const keys = Object.keys(structured);
  if (keys.length !== 1 || keys[0] !== key || !Object.hasOwn(structured, key)) return structured;
  return structured[key];
}
