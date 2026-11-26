// T08 acceptance helpers (not a test file). Written by the independent tester before any code exists.
// Developers never edit this file.
//
// ---------------------------------------------------------------------------------------------
// ASSUMED PUBLIC API (exported from src/guard/index.ts; the code may live in e.g. src/guard/docs.ts):
//
//   import type { JsonSchema } from "../compiler/schema.js";
//   export type StateKind = "doc" | "json";
//   export interface StateFile {
//     kind: StateKind;      // "doc": YAML frontmatter + markdown body, schema = T04 `docs[Name]`
//                           // "json": whole file is JSON, schema = T04 `types[Name]` (struct state)
//     schema: JsonSchema;   // standalone 2020-12 schema (may carry $defs), as T04 emits it
//   }
//   export interface DocValidatorContext {
//     cwd: string;                            // session cwd (instance dir); relative file_path resolves here
//     stateFiles: Record<string, StateFile>;  // absolute state-file path -> schema
//     journal?: (e: JournalEntry) => void;    // same JournalEntry as T07
//   }
//   export interface DocValidator { hooks: { PreToolUse: HookCallbackMatcher[] } }
//   export function createDocValidator(ctx: DocValidatorContext): DocValidator;
//
// Behaviour (spec 4 "State" row, 6.2 "Datatypes" row, tasks.md T08):
// - Write/Edit whose target is a state file (matched after path canonicalisation: `..`, relative paths,
//   Windows case folding) is checked on the WOULD-BE content: Write = `content`; Edit = the current file
//   with `old_string` -> `new_string` applied in memory (once, or every match with `replace_all: true`,
//   literally: no `$&` style replacement patterns). The file on disk is never changed by the hook.
// - Invalid -> deny with the Ajv error text (message + instance path; the extra property's name for
//   additionalProperties). Can't validate (missing frontmatter, YAML/JSON syntax error, duplicate keys,
//   anchors/aliases, old_string not found or not unique, file missing, any internal error) -> deny.
// - Any other tool that would write a state file (MultiEdit, NotebookEdit) -> deny. Reads and writes
//   of non-state files are not this hook's business -> allowed ({}).
// - Every matcher sets onFailure: "block" (a throwing hook must block, not continue).
//
// SDK shapes (Agent SDK 0.3.331, installed sdk-tools.d.ts, checked 2026-11-25):
//   FileWriteInput { file_path: string; content: string }
//   FileEditInput  { file_path: string; old_string: string; new_string: string; replace_all?: boolean }
//   There is no MultiEdit tool in this SDK version's tool types (T07 denies it anyway).
//   PreToolUseHookInput { hook_event_name: "PreToolUse"; tool_name; tool_input; tool_use_id; cwd; ... }
//   HookCallbackMatcher { matcher?: string; hooks: HookCallback[]; timeout?: number;
//                         onFailure?: "continue" | "block" }
// A hook denies with { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
// permissionDecisionReason } }; anything else counts as allowed.
// ---------------------------------------------------------------------------------------------
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { compileSchemas, type JsonSchema } from "../../../src/compiler/schema.js";
import * as guard from "../../../src/guard/index.js";
import { parseString } from "../../../src/language/parse.js";

export type StateFiles = Record<string, { kind: "doc" | "json"; schema: JsonSchema }>;

type AnyHook = (input: unknown, toolUseID: string | undefined, opts: { signal: AbortSignal }) => unknown;
export interface Matcher {
  matcher?: string;
  hooks: AnyHook[];
  onFailure?: "continue" | "block";
}

const ULTRON = `enum Status { draft, approved }
doc Spec {
  title: text
  status: Status
  version?: number
  owners: text[]
}
type Counter {
  n: number
  label: text
}
`;

let cached: { spec: JsonSchema; counter: JsonSchema } | undefined;
/** T04 schemas for the test datatypes: doc Spec (frontmatter) and type Counter (JSON state). */
export function schemas(): { spec: JsonSchema; counter: JsonSchema } {
  if (cached) return cached;
  const { ast, diagnostics } = parseString(ULTRON);
  expect(diagnostics).toEqual([]);
  const set = compileSchemas(ast);
  expect(set.diagnostics).toEqual([]);
  const spec = set.docs.Spec;
  const counter = set.types.Counter;
  if (!spec || !counter) throw new Error("T04 did not emit Spec/Counter");
  cached = { spec, counter };
  return cached;
}

export const VALID_SPEC = "---\ntitle: Doc validator\nstatus: draft\nowners:\n  - alice\n---\n# Body\n\nText.\n";

export interface World {
  dir: string;
  spec: string; // <dir>/public/spec.md  (doc Spec)
  counter: string; // <dir>/private/counter.json (type Counter)
  other: string; // <dir>/public/notes.md (not a state file)
  stateFiles: StateFiles;
}

export function makeWorld(): World {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ultron-t08-")));
  for (const d of ["public", "private"]) mkdirSync(join(dir, d), { recursive: true });
  const spec = join(dir, "public", "spec.md");
  const counter = join(dir, "private", "counter.json");
  const other = join(dir, "public", "notes.md");
  writeFileSync(spec, VALID_SPEC);
  writeFileSync(counter, '{"n": 1, "label": "x"}\n');
  const s = schemas();
  return {
    dir,
    spec,
    counter,
    other,
    stateFiles: { [spec]: { kind: "doc", schema: s.spec }, [counter]: { kind: "json", schema: s.counter } },
  };
}

type Factory = (ctx: { cwd: string; stateFiles: StateFiles; journal?: (e: unknown) => void }) => {
  hooks: { PreToolUse: Matcher[] };
};

/** The factory under test. Throws a clear error while it does not exist yet. */
export function factory(): Factory {
  const f = (guard as Record<string, unknown>).createDocValidator;
  if (typeof f !== "function") throw new Error("src/guard/index.ts does not export createDocValidator (T08)");
  return f as Factory;
}

export function validator(w: World, stateFiles: StateFiles = w.stateFiles): Matcher[] {
  const v = factory()({ cwd: w.dir, stateFiles });
  expect(Array.isArray(v.hooks.PreToolUse)).toBe(true);
  expect(v.hooks.PreToolUse.length).toBeGreaterThan(0);
  return v.hooks.PreToolUse;
}

function matches(m: Matcher, tool: string): boolean {
  if (m.matcher === undefined || m.matcher === "" || m.matcher === "*") return true;
  return new RegExp(`^(?:${m.matcher})$`).test(tool);
}

export interface Decision {
  denied: boolean;
  reason: string;
}

/**
 * Runs every matching PreToolUse hook the way the SDK does. A hook that throws counts as a deny only if its
 * matcher has onFailure: "block" (SDK default "continue" lets the action go ahead).
 */
export async function run(ms: Matcher[], tool: string, toolInput: unknown, cwd: string): Promise<Decision> {
  const input = {
    hook_event_name: "PreToolUse",
    tool_name: tool,
    tool_input: toolInput,
    tool_use_id: "toolu_t08",
    session_id: "s",
    transcript_path: join(cwd, "t.jsonl"),
    cwd,
  };
  const reasons: string[] = [];
  let denied = false;
  for (const m of ms) {
    if (!matches(m, tool)) continue;
    for (const h of m.hooks) {
      let out: unknown;
      try {
        out = await h(input, "toolu_t08", { signal: new AbortController().signal });
      } catch (e) {
        if (m.onFailure === "block") {
          denied = true;
          reasons.push(`hook threw (blocked): ${(e as Error).message}`);
          continue;
        }
        continue; // SDK "continue": the action goes ahead
      }
      const hso = (out as { hookSpecificOutput?: Record<string, unknown> } | undefined)?.hookSpecificOutput;
      if (hso && hso.hookEventName === "PreToolUse" && hso.permissionDecision === "deny") {
        denied = true;
        reasons.push(String(hso.permissionDecisionReason ?? ""));
      }
    }
  }
  return { denied, reason: reasons.join(" | ") };
}

export function expectDenied(d: Decision, ...mustContain: string[]): void {
  expect(d.denied, `expected deny, got allow (${d.reason})`).toBe(true);
  for (const s of mustContain) expect(d.reason).toContain(s);
}

export function expectAllowed(d: Decision): void {
  expect(d.denied, `expected allow, got deny: ${d.reason}`).toBe(false);
}

export const write = (file_path: string, content: string) => ({ file_path, content });
export const edit = (file_path: string, old_string: string, new_string: string, replace_all?: boolean) =>
  replace_all === undefined
    ? { file_path, old_string, new_string }
    : { file_path, old_string, new_string, replace_all };
