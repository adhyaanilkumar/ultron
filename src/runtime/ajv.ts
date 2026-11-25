// One shared Ajv (JSON Schema 2020-12 + formats) for the runtime. Validators are cached by schema text.
// A schema that does not compile gives `undefined`, so callers can fail closed.
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";

type FormatsPlugin = (ajv: Ajv2020) => Ajv2020;
const addFormats: FormatsPlugin =
  (addFormatsModule as unknown as { default?: FormatsPlugin }).default ??
  (addFormatsModule as unknown as FormatsPlugin);

let ajv: Ajv2020 | undefined;
const cache = new Map<string, ValidateFunction | null>();
const MAX_CACHE = 500;

export function validatorFor(schema: unknown): ValidateFunction | undefined {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return undefined;
  let key: string;
  try {
    key = JSON.stringify(schema);
  } catch {
    return undefined;
  }
  const hit = cache.get(key);
  if (hit !== undefined) return hit ?? undefined;
  if (!ajv) {
    ajv = new Ajv2020({ strict: false, allErrors: false });
    addFormats(ajv);
  }
  let fn: ValidateFunction | null = null;
  try {
    const copy = JSON.parse(key) as Record<string, unknown>;
    fn = ajv.compile(copy);
    ajv.removeSchema(copy);
  } catch {
    fn = null;
  }
  if (cache.size >= MAX_CACHE) cache.clear();
  cache.set(key, fn);
  return fn ?? undefined;
}

/** True only when the schema compiles and the value is valid. */
export function isValid(schema: unknown, value: unknown): boolean {
  const v = validatorFor(schema);
  return v !== undefined && v(value) === true;
}

/** Ajv's error text for the last failed check of `schema`, for messages. */
export function errorsText(schema: unknown): string {
  const v = validatorFor(schema);
  if (!v) return "the schema does not compile";
  return (v.errors ?? []).map((e) => `${e.instancePath || "(root)"} ${e.message ?? ""}`.trim()).join("; ");
}
