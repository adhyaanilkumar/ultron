// T08: doc validator as an Agent SDK PreToolUse hook (spec section 4 State row, 6.2 Datatypes row).
// A Write/Edit whose target is a state file is checked on the would-be content (Edit applied in memory) against
// the T04 schema; invalid or unparseable content is denied with the Ajv errors. The file is never touched here.
import { readFileSync } from "node:fs";
import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import type { JsonSchema } from "../compiler/schema.js";
import { applyEdit, type Parsed, parseState, type StateKind } from "./docparse.js";
import type { HookCallback, HookCallbackMatcher, JournalEntry } from "./index.js";
import { canonical } from "./paths.js";

export type { StateKind } from "./docparse.js";

export interface StateFile {
  /** "doc": YAML frontmatter + markdown body (T04 `docs[Name]`); "json": whole file is JSON (T04 `types[Name]`). */
  kind: StateKind;
  schema: JsonSchema;
}

export interface DocValidatorContext {
  /** Session cwd (the instance dir); relative file paths resolve here. */
  cwd: string;
  /** Absolute state-file path -> schema. Copied at creation. */
  stateFiles: Record<string, StateFile>;
  journal?: (e: JournalEntry) => void;
}

export interface DocValidator {
  hooks: { PreToolUse: HookCallbackMatcher[] };
}

/** Tools that write files. Write and Edit are validated; the others are denied on a state file. */
export const DOC_WRITE_MATCHER = "Write|Edit|MultiEdit|NotebookEdit";
const PATH_FIELD: Record<string, string> = {
  Write: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
};
const MAX_ERRORS = 10;

type FormatsPlugin = (ajv: Ajv2020) => Ajv2020;
const addFormats: FormatsPlugin =
  (addFormatsModule as unknown as { default?: FormatsPlugin }).default ??
  (addFormatsModule as unknown as FormatsPlugin);

interface Entry {
  abs: string;
  kind: StateKind;
  validate: ValidateFunction;
}

function formatErrors(errors: ErrorObject[] | null | undefined): string {
  const list = (errors ?? []).slice(0, MAX_ERRORS).map((e) => {
    let s = `${e.instancePath || "/"} ${e.message ?? "is invalid"}`;
    const extra = (e.params as { additionalProperty?: unknown }).additionalProperty;
    if (e.keyword === "additionalProperties" && typeof extra === "string") s += `: '${extra}'`;
    return s;
  });
  const more = (errors?.length ?? 0) - list.length;
  return list.join("; ") + (more > 0 ? `; and ${more} more` : "");
}

function mustCanon(cwd: string, p: string): { abs: string; key: string } {
  const c = canonical(cwd, p);
  if (!c.ok) throw new Error(`doc validator: bad state path ${p}: ${c.reason}`);
  return c;
}

export function createDocValidator(ctx: DocValidatorContext): DocValidator {
  const cwd = mustCanon(process.cwd(), ctx.cwd).abs;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  const compiled = new Map<JsonSchema, ValidateFunction>();
  // Policy is fixed when the validator is made (L8): keys canonicalised, schemas cloned and compiled now.
  const files = new Map<string, Entry>();
  for (const [p, sf] of Object.entries(ctx.stateFiles)) {
    if (sf.kind !== "doc" && sf.kind !== "json") throw new Error(`doc validator: unknown state kind for ${p}`);
    let validate = compiled.get(sf.schema);
    if (!validate) {
      const v = ajv.compile(structuredClone(sf.schema));
      compiled.set(sf.schema, v);
      validate = v;
    }
    const c = mustCanon(cwd, p);
    files.set(c.key, { abs: c.abs, kind: sf.kind, validate });
  }

  function check(entry: Entry, content: string): string | undefined {
    const parsed: Parsed<unknown> = parseState(entry.kind, content);
    if (!parsed.ok) return `state file ${entry.abs} cannot be validated: ${parsed.reason}`;
    if (entry.validate(parsed.value)) return undefined;
    return `state file ${entry.abs} does not match its schema: ${formatErrors(entry.validate.errors)}`;
  }

  /** Returns undefined (not ours or valid), or a deny reason; `path` is set for state-file decisions. */
  function decideCall(tool: string, input: unknown): { reason?: string; path?: string; ours: boolean } {
    const field = PATH_FIELD[tool];
    if (!field) return { ours: false };
    if (typeof input !== "object" || input === null) return { ours: true, reason: `${tool} call has no tool_input` };
    const i = input as Record<string, unknown>;
    const p = i[field];
    if (typeof p !== "string" || p.length === 0) return { ours: true, reason: `${tool} call has no ${field}` };
    const c = canonical(cwd, p);
    if (!c.ok) return { ours: true, reason: `bad path: ${c.reason}` };
    const entry = files.get(c.key);
    if (!entry) return { ours: false };
    const path = entry.abs;
    if (tool === "Write") {
      if (typeof i.content !== "string") return { ours: true, path, reason: "Write content must be a string" };
      return { ours: true, path, reason: check(entry, i.content) };
    }
    if (tool === "Edit") {
      const { old_string: o, new_string: n, replace_all: all } = i;
      if (typeof o !== "string" || typeof n !== "string")
        return { ours: true, path, reason: "Edit old_string and new_string must be strings" };
      if (all !== undefined && typeof all !== "boolean")
        return { ours: true, path, reason: "Edit replace_all must be a boolean" };
      let current: string;
      try {
        current = readFileSync(entry.abs, "utf8");
      } catch (e) {
        return { ours: true, path, reason: `cannot read state file for Edit: ${(e as Error).message}` };
      }
      const next = applyEdit(current, o, n, all === true);
      if (!next.ok) return { ours: true, path, reason: `state file ${path} cannot be validated: ${next.reason}` };
      return { ours: true, path, reason: check(entry, next.value) };
    }
    return { ours: true, path, reason: `${tool} cannot write a state file; use Write or Edit so it can be validated` };
  }

  const hook: HookCallback = async (input) => {
    let d: { reason?: string; path?: string; ours: boolean };
    let tool = "";
    try {
      const i = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
      tool = typeof i.tool_name === "string" ? i.tool_name : "";
      d = tool ? decideCall(tool, i.tool_input) : { ours: true, reason: "hook input has no tool_name" };
    } catch (e) {
      d = { ours: true, reason: `doc validator error (fail closed): ${(e as Error).message}` };
    }
    if (!d.ours) return {};
    const entry: JournalEntry = { tool, decision: d.reason === undefined ? "allow" : "deny" };
    if (d.reason !== undefined) entry.reason = d.reason;
    if (d.path !== undefined) entry.path = d.path;
    ctx.journal?.(entry); // a throwing journal throws out of the hook; onFailure "block" denies
    if (d.reason === undefined) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: d.reason,
      },
    };
  };

  return { hooks: { PreToolUse: [{ matcher: DOC_WRITE_MATCHER, hooks: [hook], onFailure: "block" }] } };
}
