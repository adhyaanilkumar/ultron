// Contract checks for the session manager (spec section 4 Contract rows): Ajv validation of args and outputs,
// prompt rendering, the state-file map for the doc validator, `ensures exists(x)` / `valid(x)`, doc refs.
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import type { ClassIR, ExprIR, JsonSchema, MethodIR, StateIR } from "../compiler/index.js";
import { parseRef } from "../compiler/schema.js";
import { parseState } from "../guard/docparse.js";
import type { StateFile } from "../guard/index.js";

export interface Schemas {
  docs: Record<string, JsonSchema>;
  types: Record<string, JsonSchema>;
}

type FormatsPlugin = (ajv: Ajv2020) => Ajv2020;
const addFormats: FormatsPlugin =
  (addFormatsModule as unknown as { default?: FormatsPlugin }).default ??
  (addFormatsModule as unknown as FormatsPlugin);

const MAX_ERRORS = 10;

/** One Ajv instance per manager; compiled validators are cached per schema object. */
export class Validator {
  private readonly ajv = new Ajv2020({ strict: false, allErrors: true });
  private readonly cache = new Map<JsonSchema, ValidateFunction>();

  constructor() {
    addFormats(this.ajv);
  }

  /** Returns the Ajv errors as lines; empty when valid. */
  check(schema: JsonSchema, value: unknown, label: string): string[] {
    let v = this.cache.get(schema);
    if (!v) {
      v = this.ajv.compile(structuredClone(schema));
      this.cache.set(schema, v);
    }
    if (v(value)) return [];
    return formatErrors(v.errors, label);
  }
}

function formatErrors(errors: ErrorObject[] | null | undefined, label: string): string[] {
  const list = (errors ?? []).slice(0, MAX_ERRORS).map((e) => {
    let s = `${label}${e.instancePath || ""} ${e.message ?? "is invalid"}`;
    const p = e.params as { additionalProperty?: unknown; allowedValues?: unknown };
    if (e.keyword === "additionalProperties" && typeof p.additionalProperty === "string") {
      s += `: '${p.additionalProperty}'`;
    }
    if (e.keyword === "enum" && Array.isArray(p.allowedValues)) s += `: ${p.allowedValues.join(", ")}`;
    return s;
  });
  const more = (errors?.length ?? 0) - list.length;
  if (more > 0) list.push(`and ${more} more`);
  return list.length > 0 ? list : [`${label} is invalid`];
}

/** Replaces `{{name}}` with the arg value (strings as is, other values as JSON, missing ones empty). */
export function renderPrompt(template: string, args: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_m, name: string) => {
    if (!Object.hasOwn(args, name)) return "";
    const v = args[name];
    if (v === undefined || v === null) return "";
    return typeof v === "string" ? v : JSON.stringify(v);
  });
}

/** At most this many doc refs get a path line in one prompt. */
const MAX_REF_NOTES = 20;

/**
 * A `ult://<Class>/<id>/<access>/<path>` doc ref is not a path a file tool can open (on Windows the `:` even
 * reads as an alternate data stream, which the guard denies). So for every doc ref in the call's args (nested
 * values too) the prompt gets one line naming the file from the session's working directory, the object dir:
 * `../../<Class>/<id>/public/spec.md`. This is text only: the path guard still decides every read and write
 * (another object's private/ stays denied, protected/ keeps its rule). Empty when the args hold no doc ref.
 */
export function refNotes(args: Record<string, unknown>, objectDir: string, projectRoot: string): string {
  const refs = new Map<string, string>();
  const todo: unknown[] = [args];
  for (let n = 0; todo.length > 0 && n < 10_000 && refs.size < MAX_REF_NOTES; n++) {
    const v = todo.pop();
    if (typeof v === "string") {
      const ref = refs.has(v) ? undefined : parseRef(v);
      if (!ref) continue;
      const abs = join(projectRoot, ".agents", ref.className, ref.id, ref.access, ...ref.segments);
      const rel = relative(objectDir, abs);
      refs.set(v, (isAbsolute(rel) ? abs : rel).split("\\").join("/"));
    } else if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) todo.push(v[i]);
    } else if (typeof v === "object" && v !== null) {
      const values = Object.values(v);
      for (let i = values.length - 1; i >= 0; i--) todo.push(values[i]);
    }
  }
  if (refs.size === 0) return "";
  const lines = [...refs].map(([ref, path]) => `- ${ref} is the file ${path}`);
  return ["Documents named above, as file paths from your working directory (use these with Read):", ...lines].join(
    "\n",
  );
}

/**
 * A method whose result is a doc answers with that doc's ref, and nothing else tells the agent its own class
 * dir and object id (a live Planner refused to invent one, then guessed wrong). So such a call's prompt names
 * the object's ref and, for each state file of the result's doc type, the ref of that file. Empty for any
 * other result type.
 */
export function resultNote(output: JsonSchema | undefined, ir: ClassIR, objectDir: string): string {
  const docName = output?.["x-ultron-ref"];
  if (typeof docName !== "string") return "";
  const self = `ult://${basename(dirname(objectDir))}/${basename(objectDir)}`;
  const files = ir.state
    .filter((s) => s.type === docName)
    .map((s) => `${s.access}/${s.path}`)
    .filter((f) => parseRef(`${self}/${f}`) !== undefined);
  const head = `Your answer is the ref of a ${docName} document of this object. This object is ${self}, and the ref of one of its files is ${self}/<access>/<path>.`;
  return [head, ...files.map((f) => `- the file ${f} has the ref ${self}/${f}`)].join("\n");
}

export function statePath(objectDir: string, s: StateIR): string {
  return join(objectDir, s.access, s.path);
}

/** The schema and parse kind of a state field, or undefined for plain types (markdown, text, ...). */
export function stateKind(s: StateIR, schemas: Schemas): StateFile | undefined {
  const doc = schemas.docs[s.type];
  if (doc) return { kind: "doc", schema: doc };
  const t = schemas.types[s.type];
  if (t) return { kind: "json", schema: t };
  return undefined;
}

/** Absolute state-file path -> schema, for the T08 doc validator. */
export function stateFiles(ir: ClassIR, objectDir: string, schemas: Schemas): Record<string, StateFile> {
  const out: Record<string, StateFile> = {};
  for (const s of ir.state) {
    const k = stateKind(s, schemas);
    if (k) out[statePath(objectDir, s)] = k;
  }
  return out;
}

/** Checks one file against a state kind; returns error lines (empty when valid). */
export function checkFile(abs: string, kind: StateFile | undefined, v: Validator, label: string): string[] {
  if (!existsSync(abs)) return [`${label}: ${abs} does not exist`];
  if (!kind) return [];
  let content: string;
  try {
    content = readFileSync(abs, "utf8");
  } catch (e) {
    return [`${label}: cannot read ${abs}: ${(e as Error).message}`];
  }
  const parsed = parseState(kind.kind, content);
  if (!parsed.ok) return [`${label}: ${abs} cannot be parsed: ${parsed.reason}`];
  return v.check(kind.schema, parsed.value, label);
}

/** Checks `ensures exists(x)` / `valid(x)` after a call. Unknown forms fail closed. */
export function checkEnsures(
  method: MethodIR,
  ir: ClassIR,
  objectDir: string,
  schemas: Schemas,
  v: Validator,
): string[] {
  const errors: string[] = [];
  for (const e of method.ensures) {
    const target = ensuresTarget(e);
    if (!target) {
      errors.push(`ensures: unsupported expression ${JSON.stringify(e)}`);
      continue;
    }
    const label = `ensures ${target.fn}(${target.state})`;
    const s = ir.state.find((x) => x.name === target.state);
    if (!s) {
      errors.push(`${label} failed: ${target.state} is not a state field of ${ir.name}`);
      continue;
    }
    const abs = statePath(objectDir, s);
    if (target.fn === "exists") {
      if (!existsSync(abs)) errors.push(`${label} failed: ${s.access}/${s.path} does not exist; write it`);
      continue;
    }
    for (const line of checkFile(abs, stateKind(s, schemas), v, `${label} failed`)) errors.push(line);
  }
  return errors;
}

function ensuresTarget(e: ExprIR): { fn: "exists" | "valid"; state: string } | undefined {
  if (e.kind !== "fn" || (e.name !== "exists" && e.name !== "valid")) return undefined;
  if (e.positional.length !== 1 || e.args.length !== 0) return undefined;
  const arg = e.positional[0];
  if (arg?.kind === "var") return { fn: e.name, state: arg.name };
  if (arg?.kind === "access" && arg.receiver.kind === "var" && arg.receiver.name === "self") {
    return { fn: e.name, state: arg.member };
  }
  return undefined;
}

/**
 * Spec section 4 Contract output row: a doc result is a `ult://` ref that must exist and validate.
 * The ref's dotted name ends in the class name; the file lives under `<projectRoot>/.agents/<Class>/<id>/`.
 */
export function checkDocRef(
  output: JsonSchema,
  value: unknown,
  projectRoot: string,
  schemas: Schemas,
  v: Validator,
): string[] {
  const docName = output["x-ultron-ref"];
  if (typeof docName !== "string") return [];
  const schema = schemas.docs[docName];
  if (typeof value !== "string") return [];
  const ref = parseRef(value);
  if (!ref) return [`output ref ${value} is not a safe ult://<Class>/<id>/<access>/<path> ref`];
  const abs = join(projectRoot, ".agents", ref.className, ref.id, ref.access, ...ref.segments);
  return checkFile(abs, schema ? { kind: "doc", schema } : undefined, v, `output ref ${value}`);
}
