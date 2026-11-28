// Contract checks for the session manager (spec section 4 Contract rows): Ajv validation of args and outputs,
// prompt rendering, the state-file map for the doc validator, `ensures exists(x)` / `valid(x)`, doc refs,
// and the prompt notes (doc ref paths, the object's own ref, the workspace folders).
import { type Dirent, existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { logLine } from "../chars.js";
import type { ClassIR, ExprIR, JsonSchema, MethodIR, StateIR } from "../compiler/index.js";
import { parseRef } from "../compiler/schema.js";
import { parseState } from "../guard/docparse.js";
import { globToRegExp } from "../guard/glob.js";
import type { StateFile } from "../guard/index.js";
import { normalizeWorkspace, type WorkspaceRule } from "../guard/policy.js";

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
 * Each line is followed by the file's full path (decision 67): a live haiku Tester turned the relative path
 * into a wrong absolute one for its Read, which cost a denied call.
 */
export function refNotes(args: Record<string, unknown>, objectDir: string, projectRoot: string): string {
  const refs = new Map<string, { path: string; abs: string }>();
  const todo: unknown[] = [args];
  for (let n = 0; todo.length > 0 && n < 10_000 && refs.size < MAX_REF_NOTES; n++) {
    const v = todo.pop();
    if (typeof v === "string") {
      const ref = refs.has(v) ? undefined : parseRef(v);
      if (!ref) continue;
      const abs = join(projectRoot, ".agents", ref.className, ref.id, ref.access, ...ref.segments);
      const rel = relative(objectDir, abs);
      refs.set(v, { path: (isAbsolute(rel) ? abs : rel).split("\\").join("/"), abs });
    } else if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) todo.push(v[i]);
    } else if (typeof v === "object" && v !== null) {
      const values = Object.values(v);
      for (let i = values.length - 1; i >= 0; i--) todo.push(values[i]);
    }
  }
  if (refs.size === 0) return "";
  const lines = [...refs].flatMap(([ref, f]) => [`- ${ref} is the file ${f.path}`, `  (full path: ${f.abs})`]);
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

/** At most this many folders per kind get a line in the workspace note. */
const MAX_WORKSPACE_NOTES = 10;

/** Program text that may go into a prompt line or become a path under a root: one plain line, no drive or stream. */
function plainPattern(glob: string): boolean {
  return glob !== "" && logLine(glob) === glob && !glob.includes(":");
}

/**
 * A class's `workspace` globs are relative to the workspace root, but a session works in its object dir
 * (`.agents/<Class>/<id>/`), three folders below it. A live haiku Tester, told `../../../project/test/`, wrote
 * to `<root>/test/`, was denied and gave up (decision 67). So a class with workspace globs gets them in every
 * prompt as full paths, write before read. Text only: the path guard still decides every call. Empty for a
 * class with no workspace grant.
 */
export function workspaceNote(rule: unknown, workspaceRoot: string): string {
  const w = normalizeWorkspace((rule ?? "none") as WorkspaceRule);
  const root = resolve(workspaceRoot);
  const full = (glob: unknown): string | undefined => {
    if (typeof glob !== "string" || !plainPattern(glob)) return undefined;
    const segs = glob.split(/[\\/]+/).filter((x) => x !== "" && x !== ".");
    if (segs.includes("..")) return undefined;
    const dir = segs.at(-1) === "**";
    const path = [root, ...(dir ? segs.slice(0, -1) : segs)].join(sep);
    return dir ? `any file under the folder ${path}${sep}` : path;
  };
  const list = (globs: unknown[], label: string): string[] =>
    globs
      .map(full)
      .filter((x): x is string => x !== undefined)
      .slice(0, MAX_WORKSPACE_NOTES)
      .map((p) => `- ${label}: ${p}`);
  const grants = [...list(w.write, "you may write"), ...list(w.read, "you may read")];
  if (grants.length === 0) return "";
  return [
    "Project files outside your own folder, as full paths (pass a full path to Read, Glob, Write and Edit):",
    ...grants,
    ...list(w.deny, "never"),
    "Any other path outside your own folder is denied.",
  ].join("\n");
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

/** How many directory entries `ensures exists("<glob>")` looks at before it gives up (fail closed). */
const MAX_GLOB_ENTRIES = 20_000;
const BACKSLASH = String.fromCodePoint(0x5c);
/** Runtime folders at the root: never a workspace file. */
const RUNTIME_DIRS = new Set([".agents", ".ultron"]);

/** Windows: a short 8.3 name (`AGENTS~1`), or a name Windows trims (a trailing dot or space), is another spelling. */
const WIN_ALIAS_SEGMENT = /~[0-9]|[. ]$/;

/** The real path of something that is there, or undefined (missing, or it does not resolve). */
function realOf(abs: string): string | undefined {
  try {
    return realpathSync.native(abs);
  } catch {
    return undefined;
  }
}

/**
 * The one rule of `ensures exists("<glob>")`: a real path counts only inside the real workspace root and
 * outside the real runtime folders. Built from the real path of the root, so no spelling of a path (a junction,
 * a link, a short name, another letter case) decides anything: only where it really is.
 */
function workspaceJail(workspaceRoot: string): ((real: string | undefined) => boolean) | undefined {
  const root = realOf(resolve(workspaceRoot));
  if (root === undefined) return undefined;
  const fold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
  const under = (p: string, dir: string): boolean => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);
  const base = fold(root);
  // The runtime folders as named under the real root, and where they really are (one may itself be a link).
  const runtime = [...RUNTIME_DIRS].flatMap((name) => {
    const named = join(root, name);
    return [fold(named), fold(realOf(named) ?? named)];
  });
  return (real) => {
    if (real === undefined) return false;
    const p = fold(real);
    return under(p, base) && !runtime.some((r) => under(p, r));
  };
}

/**
 * `ensures exists("<glob>")` (decision 67): at least one regular file under the workspace root matches the
 * glob (relative, "/" separated, the workspace glob syntax). The runtime looks itself, after the call; nothing
 * the agent reports counts, and the path guard plays no part (the agent's own tools still need a workspace
 * grant to write there). Returns the problem line, or undefined when a file matches.
 *
 * The model (round 4): the check never opens a path built from the pattern's text. It starts at the real root
 * and goes down one folder at a time, each one found by name in its parent's own listing (so a link, a
 * junction, a Windows short name or a trimmed name is never a folder to enter), and each folder entered and
 * each matching file must have its real path inside the real root and outside the real `.agents` and
 * `.ultron` folders (`workspaceJail`). Anything else is no match (fail closed).
 */
export function checkWorkspaceFile(glob: string, workspaceRoot: string | undefined): string | undefined {
  const label = `ensures exists(${JSON.stringify(glob)})`;
  const win = process.platform === "win32";
  const segs = glob.split("/").filter((x) => x !== "" && x !== ".");
  const safe = plainPattern(glob) && !isAbsolute(glob) && !glob.includes(BACKSLASH) && !segs.includes("..");
  const alias = win && segs.some((x) => WIN_ALIAS_SEGMENT.test(x));
  const runtimeDir = RUNTIME_DIRS.has((segs[0] ?? "").toLowerCase());
  if (!safe || alias || runtimeDir || glob.startsWith("/") || workspaceRoot === undefined) {
    return `${label} failed: the pattern must be a relative path under the project folder ("/" separators, no ..)`;
  }
  const root = resolve(workspaceRoot);
  const noMatch = `${label} failed: no file matches ${[root, ...segs].join(sep)}; write that file with the Write tool, at this full path`;
  const inside = workspaceJail(root);
  if (inside === undefined) return noMatch;
  /** The entries of the folder at `rel` (names as listed from the root down), or undefined when it is not ours. */
  const list = (rel: string): Dirent[] | undefined => {
    const real = realOf(join(root, rel));
    if (!inside(real)) return undefined;
    try {
      return readdirSync(real as string, { withFileTypes: true });
    } catch {
      return undefined;
    }
  };
  const down = (rel: string, name: string): string => (rel === "" ? name : `${rel}/${name}`);
  const enterable = (rel: string, d: Dirent): boolean =>
    d.isDirectory() && (rel !== "" || !RUNTIME_DIRS.has(d.name.toLowerCase()));

  // The fixed prefix: every folder named before the first wildcard (all but the file name when there is none).
  const firstWild = segs.findIndex((x) => /[*?]/.test(x));
  const fixed = firstWild === -1 ? segs.slice(0, -1) : segs.slice(0, firstWild);
  let start = "";
  for (const want of fixed) {
    const d = list(start)?.find((e) => (win ? e.name.toLowerCase() === want.toLowerCase() : e.name === want));
    if (d === undefined || !enterable(start, d)) return noMatch;
    start = down(start, d.name);
  }

  const re = globToRegExp(glob, win);
  const todo = [start];
  let seen = 0;
  while (todo.length > 0) {
    const rel = todo.pop() as string;
    for (const d of list(rel) ?? []) {
      if (++seen > MAX_GLOB_ENTRIES) return `${label} failed: more than ${MAX_GLOB_ENTRIES} entries to look at`;
      const child = down(rel, d.name);
      if (enterable(rel, d)) {
        if (firstWild !== -1) todo.push(child);
      } else if (d.isFile() && re.test(child) && inside(realOf(join(root, child)))) return undefined;
    }
  }
  return noMatch;
}

/**
 * Checks `ensures exists(x)` / `valid(x)` (a state field) and `ensures exists("<glob>")` (a workspace file)
 * after a call. Unknown forms fail closed.
 */
export function checkEnsures(
  method: MethodIR,
  ir: ClassIR,
  objectDir: string,
  schemas: Schemas,
  v: Validator,
  workspaceRoot?: string,
): string[] {
  const errors: string[] = [];
  for (const e of method.ensures) {
    const glob = ensuresGlob(e);
    if (glob !== undefined) {
      const problem = checkWorkspaceFile(glob, workspaceRoot);
      if (problem !== undefined) errors.push(problem);
      continue;
    }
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

/** The pattern of `exists("<glob>")`, or undefined for any other form. */
function ensuresGlob(e: ExprIR): string | undefined {
  if (e.kind !== "fn" || e.name !== "exists" || e.positional.length !== 1 || e.args.length !== 0) return undefined;
  const arg = e.positional[0];
  return arg?.kind === "lit" && typeof arg.value === "string" ? arg.value : undefined;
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
