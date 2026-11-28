// T30 acceptance helpers (not a test file). Written by the independent tester before the fix; developers never
// edit this file. The measured rule (live calls, 2026-11-27) is pinned in cli-schema.test.ts and encoded here.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv } from "ajv";
import addFormatsModule from "ajv-formats";
import { expect } from "vitest";
import { type Built, loadProject } from "../../../src/cli/project.js";
import type { ClassIR, JsonSchema, MethodIR } from "../../../src/compiler/index.js";
import type { Facts } from "../../../src/facts.js";
import { isValid } from "../../../src/runtime/ajv.js";
import { type QueryFn, SdkDriver, SessionManager } from "../../../src/session/index.js";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const EXAMPLES = ["examples/hello.ult", "examples/reviewers.ult", "examples/sdlc/sdlc.ult"] as const;
export const DIALECT_2020 = "https://json-schema.org/draft/2020-12/schema";

// ------------------------------------------------------------------ the measured rule (see cli-schema.test.ts)

/** `$schema` values the CLI accepted (absent is accepted too). 2020-12 is refused at startup. */
export const CLI_DIALECTS: readonly string[] = ["http://json-schema.org/draft-07/schema#"];

/** Every keyword the live probes showed the CLI and the API accept. Anything else is out of the rule. */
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

/** `format` values measured as accepted. */
export const CLI_FORMATS: ReadonlySet<string> = new Set(["uri"]);

type FormatsPlugin = (ajv: Ajv) => Ajv;
const addFormats: FormatsPlugin =
  (addFormatsModule as unknown as { default?: FormatsPlugin }).default ??
  (addFormatsModule as unknown as FormatsPlugin);

/**
 * A model of the CLI's own check: its error texts ("no schema with key or ref", "strict mode: unknown keyword")
 * are Ajv 8's, default dialect (draft-07), strict schema mode on, with formats (it accepted `format: "uri"`).
 */
function cliAjv(): Ajv {
  const ajv = new Ajv({ logger: false, allErrors: false });
  addFormats(ajv);
  return ajv;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Why the CLI (or the API behind it) would refuse `schema` as `--json-schema`; empty when the rule holds. */
export function cliProblems(schema: unknown): string[] {
  if (!isRecord(schema)) return [`the schema is not a JSON object: ${JSON.stringify(schema)}`];
  const out: string[] = [];
  const dialect = schema.$schema;
  if (dialect !== undefined && !CLI_DIALECTS.includes(String(dialect))) {
    out.push(
      `$schema is ${JSON.stringify(dialect)}; the CLI refuses it ("no schema with key or ref"); accepted: none or ${CLI_DIALECTS.join(", ")}`,
    );
  }
  if (schema.type !== "object") {
    out.push(
      `root type is ${JSON.stringify(schema.type)}; the API refuses it ("input_schema.type: Input should be 'object'")`,
    );
  }
  const defs = isRecord(schema.$defs) ? schema.$defs : {};
  const walk = (node: unknown, at: string): void => {
    if (!isRecord(node)) {
      out.push(`${at}: a subschema is not an object`);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "$schema") {
        if (at !== "#") out.push(`${at}: $schema below the root`);
        continue;
      }
      if (!CLI_KEYWORDS.has(key))
        out.push(`${at}: keyword "${key}" is not one the CLI accepts (strict mode: unknown keyword)`);
      if (key === "format" && !CLI_FORMATS.has(String(value)))
        out.push(`${at}: format ${JSON.stringify(value)} not measured`);
      if (key === "$ref") {
        const ref = String(value);
        const name = ref.startsWith("#/$defs/") ? ref.slice("#/$defs/".length) : undefined;
        if (name === undefined || !Object.hasOwn(defs, name))
          out.push(`${at}: $ref ${ref} does not resolve in the root $defs`);
      }
    }
    if (isRecord(node.properties)) {
      for (const [k, v] of Object.entries(node.properties)) walk(v, `${at}/properties/${k}`);
    }
    if (node.items !== undefined) {
      if (Array.isArray(node.items)) out.push(`${at}: tuple items not measured`);
      else walk(node.items, `${at}/items`);
    }
    if (isRecord(node.additionalProperties)) walk(node.additionalProperties, `${at}/additionalProperties`);
    if (node.$defs !== undefined) {
      if (at !== "#") out.push(`${at}: $defs below the root (refs are resolved from the root)`);
      if (isRecord(node.$defs)) for (const [k, v] of Object.entries(node.$defs)) walk(v, `${at}/$defs/${k}`);
    }
  };
  walk(schema, "#");
  try {
    cliAjv().compile(structuredClone(schema));
  } catch (e) {
    out.push(`the CLI's validator (Ajv draft-07, strict) refuses it: ${(e as Error).message}`);
  }
  return out;
}

/** True when `value` is valid under the CLI's validator model (draft-07, strict). Throws if the schema fails. */
export function cliValid(schema: JsonSchema, value: unknown): boolean {
  return cliAjv().compile(structuredClone(schema))(value) === true;
}

/** The runtime's own validator (src/runtime/ajv.ts, 2020-12). */
export function runtimeValid(schema: JsonSchema, value: unknown): boolean {
  return isValid(schema, value);
}

/**
 * The value an agent would answer for a method whose raw result is `raw`, given the schema ultron sent. A
 * compiled object root is sent as an object; any other root must be wrapped in an object with exactly one
 * property (the API takes only object roots), so the answer is `{<that property>: raw}`.
 */
export function embed(sent: unknown, compiled: JsonSchema, raw: unknown): unknown {
  if (compiled.type === "object") return raw;
  if (isRecord(sent) && sent.type === "object" && isRecord(sent.properties)) {
    const keys = Object.keys(sent.properties);
    if (keys.length === 1) return { [keys[0] as string]: raw };
  }
  return raw;
}

// ------------------------------------------------------------------ sample values

export const SAMPLE_REF = "ult://Probe/p1/public/note.md";
export const SAMPLE_URI = "file:///C:/docs/a%20b.md";

function resolve(schema: JsonSchema, root: JsonSchema): JsonSchema {
  const ref = schema.$ref;
  if (typeof ref !== "string") return schema;
  const defs = (root.$defs ?? {}) as Record<string, JsonSchema>;
  const def = defs[ref.slice("#/$defs/".length)];
  if (!def) throw new Error(`sample: unresolved ${ref}`);
  return def;
}

/** A value valid under `schema` (2020-12 compiled form), every optional property included. */
export function sampleOf(schema: JsonSchema, root: JsonSchema = schema): unknown {
  const s = resolve(schema, root);
  if (Array.isArray(s.enum)) return s.enum[0];
  if (s.const !== undefined) return s.const;
  switch (s.type) {
    case "string":
      if (typeof s.pattern === "string") return SAMPLE_REF;
      if (s.format === "uri") return SAMPLE_URI;
      return "sample text";
    case "number":
    case "integer":
      return 1;
    case "boolean":
      return true;
    case "array":
      return [sampleOf(s.items as JsonSchema, root)];
    case "object": {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries((s.properties ?? {}) as Record<string, JsonSchema>))
        out[k] = sampleOf(v, root);
      return out;
    }
    default:
      throw new Error(`sample: no sample for ${JSON.stringify(s)}`);
  }
}

/** A value of the wrong JSON type for `schema`. */
export function wrongOf(schema: JsonSchema): unknown {
  return schema.type === "number" ? "not a number" : 12345;
}

// ------------------------------------------------------------------ programs

export const FACTS: Facts = {
  date: "2031-01-02",
  models: { opus: "claude-opus-test-1", sonnet: "claude-sonnet-test-1", haiku: "claude-haiku-test-1" },
  inr: { usd_rate: 100, estimate: true, as_of: "2031-01-02" },
  jira: { site: "example.atlassian.net", project: "ESC", epic: "ESC-1" },
};

/** Builds a file the way `ultron run` does (src/cli/project.ts: std/core.ult + imports + the file). */
export async function buildFile(root: string, abs: string): Promise<Built> {
  const loaded = await loadProject(root, abs);
  expect(loaded.errors, `${abs} must build`).toEqual([]);
  if (!loaded.built) throw new Error(`${abs} did not build`);
  return loaded.built;
}

export async function buildExample(file: (typeof EXAMPLES)[number]): Promise<Built> {
  return buildFile(REPO, join(REPO, file));
}

/** Nested types, a type reached through two others, an enum reached through types, optional fields, lists. */
export const PROBE_SOURCE = `package t30
enum Level { low, high }
type Cell {
  v: text
}
type Row {
  cells: Cell[]
  level: Level
  note?: text
}
type Grid {
  rows: Row[]
  pick: Level
  sig: signal
  link: uri
}
doc Note {
  title: text
  level: Level
}
agent Probe {
  model: "haiku"
  tools: ["Read"]
  prompt: """PROBE PROMPT"""
  constructor(level: Level) """Start at {{level}}."""
  grid(level: Level) -> Grid """Make a grid at {{level}}."""
  rows() -> Row[] """List rows."""
  flag() -> bool """Answer yes or no."""
  names() -> text[] """List names."""
  level() -> Level """Pick a level."""
  note() -> ref<Note> """Write a note."""
  helper() -> Probe """Hand back a probe."""
}
`;

export interface PromptMethod {
  file: string;
  cls: ClassIR;
  name: string;
  method: MethodIR;
}

/** Every method a session can be asked to run: concrete classes, prompt methods (not abstract, not native). */
export function promptMethods(file: string, built: Built): PromptMethod[] {
  const out: PromptMethod[] = [];
  for (const cls of Object.values(built.classes)) {
    if (!cls.instantiable || cls.abstract) continue;
    for (const [name, method] of Object.entries(cls.methods)) {
      if (method.abstract || method.native || method.prompt === undefined) continue;
      out.push({ file, cls, name, method });
    }
  }
  return out;
}

// ------------------------------------------------------------------ worlds and the SDK boundary

export interface World {
  root: string;
  workspace: string;
  objectDir(cls: string, id: string): string;
  cleanup(): void;
}

export function makeWorld(): World {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t30 ")));
  const workspace = join(root, "ws");
  mkdirSync(workspace, { recursive: true });
  return {
    root,
    workspace,
    objectDir(cls, id) {
      const dir = join(root, ".agents", cls, id);
      for (const a of ["public", "protected", "private"]) mkdirSync(join(dir, a), { recursive: true });
      return dir;
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function writeProbe(w: World): string {
  const file = join(w.root, "probe.ult");
  writeFileSync(file, PROBE_SOURCE, "utf8");
  return file;
}

/** What the fake `query()` answers: a result message, or nothing (an error result) to only capture options. */
export type Answer = (options: Record<string, unknown>) => { structured?: unknown } | undefined;

export interface Boundary {
  manager: SessionManager;
  /** The options object of every `query()` call, as the SDK received it. */
  sent: Record<string, unknown>[];
}

/**
 * A SessionManager on the real SdkDriver whose `query()` is a fake: the options reaching it are exactly what the
 * SDK would turn into `claude --json-schema ...`. Offline: nothing is spawned.
 */
export function boundary(w: World, built: Built, answer: Answer = () => undefined): Boundary {
  const sent: Record<string, unknown>[] = [];
  const query = ((args: { prompt: unknown; options?: Record<string, unknown> }) => {
    const options = args.options ?? {};
    sent.push(options);
    const a = answer(options);
    return (async function* () {
      yield a === undefined
        ? {
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            errors: ["t30 capture only"],
            session_id: "t30-session",
            total_cost_usd: 0,
            num_turns: 1,
          }
        : {
            type: "result",
            subtype: "success",
            is_error: false,
            result: "",
            structured_output: a.structured,
            session_id: "t30-session",
            total_cost_usd: 0,
            num_turns: 1,
          };
    })();
  }) as unknown as QueryFn;
  const manager = new SessionManager({
    driver: new SdkDriver({ query }),
    classes: built.classes,
    schemas: built.schemas,
    projectRoot: w.root,
    workspaceRoot: w.workspace,
    facts: FACTS,
  });
  return { manager, sent };
}

/** The schema of `outputFormat` in a captured options object (undefined when there is none). */
export function sentSchema(options: Record<string, unknown> | undefined): unknown {
  const of = options?.outputFormat;
  return isRecord(of) ? of.schema : undefined;
}

export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}
