// Native gates (spec 4 Gates and Native methods rows, 5.5 exit 75, 5.6): `HumanGate.approve` asks a person on the
// terminal, `AutoGate.approve` validates the subject as its declared type. Both are registered on a T09
// `NativeRegistry`, which checks the args and the returned `Decision` against the compiled contract.
// No git, Bash, network or session here; stdin and stdout are injectable.
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import type { ClassIR, StateIR } from "../compiler/index.js";
import type { JsonSchema } from "../compiler/schema.js";
import { parseState } from "../guard/docparse.js";
import type { NativeContext, NativeRegistry } from "../runtime/natives.js";
import { classNameProblem, idProblem, type ObjectRef } from "../runtime/objects.js";
import { InputAborted, lineReader } from "./lines.js";
import { QueueDrained, questionQueue } from "./queue.js";
import { cleanText, hasBadChars, yamlString } from "./text.js";

/** `ultron run` exit code for a paused run (spec 5.5). */
export const EXIT_PAUSED = 75;

export const VERDICTS = ["approve", "changes", "reject", "sendBack"] as const;
export type Verdict = (typeof VERDICTS)[number];

export interface Decision {
  verdict: Verdict;
  to?: string;
  comment: string;
}

/** A HumanGate was left without an answer (quit, EOF or abort): the run pauses with exit 75. */
export class GatePaused extends Error {
  readonly exitCode: 75 = EXIT_PAUSED;
  readonly subject: string;
  readonly ask?: string;
  /** The question's stable id (`questionId`), so the journal (T12) can record which question paused. */
  readonly questionId?: string;
  constructor(subject: string, ask: string | undefined, why: string, questionId?: string) {
    super(`Gate paused (${why}) while asking about ${cleanText(subject)}; run \`ultron resume\` to answer it.`);
    this.name = "GatePaused";
    this.subject = subject;
    if (ask !== undefined) this.ask = ask;
    if (questionId !== undefined) this.questionId = questionId;
  }
}

/**
 * A gate question's stable id (decision 37, shared with T12 and T13): `<gate object id>@[i,j,..]`, the loop
 * iteration path outermost first, `@[]` outside loops. Path entries must be whole numbers >= 0.
 */
export function questionId(self: { class: string; id: string }, iteration: number[] = []): string {
  for (const i of iteration) {
    if (!Number.isSafeInteger(i) || i < 0)
      throw new Error(`questionId: iteration index ${String(i)} is not a whole number >= 0`);
  }
  return `${self.id}@[${iteration.join(",")}]`;
}

export interface GateOptions {
  /** Project root; refs resolve to `<root>/.agents/...`. */
  root: string;
  /** Compiled classes by name, to map a ref to its state field. */
  classes: Record<string, ClassIR>;
  /** T04 schemas (validate mode). */
  schemas: { docs: Record<string, JsonSchema>; types: Record<string, JsonSchema> };
  /** HumanGate stdin; default `process.stdin` (only touched when a HumanGate asks). */
  input?: NodeJS.ReadableStream;
  /** HumanGate prompt; default `process.stdout`. */
  output?: NodeJS.WritableStream;
  /** Aborting it while a HumanGate waits pauses the gate. */
  signal?: AbortSignal;
}

/** Registers `HumanGate.approve` and `AutoGate.approve`. Reads nothing at registration time. */
export function registerGates(registry: NativeRegistry, options: GateOptions): void {
  const auto = new AutoChecker(options);
  registry.register("HumanGate", "approve", (self, args, ctx) => humanApprove(options, self, args, ctx));
  registry.register("AutoGate", "approve", (self, args) => auto.approve(self, args));
}

// ------------------------------------------------------------------ shared helpers

const ACCESS = new Set(["public", "protected", "private"]);
const REF = /^ult:\/\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/;

interface ParsedRef {
  cls: string;
  pkg?: string;
  id: string;
  access: string;
  path: string;
}

function parseRef(ref: string): ParsedRef | undefined {
  const m = REF.exec(ref);
  if (!m) return undefined;
  const [, qualified = "", id = "", access = "", path = ""] = m;
  const dot = qualified.lastIndexOf(".");
  const cls = dot < 0 ? qualified : qualified.slice(dot + 1);
  const out: ParsedRef = { cls, id, access, path };
  if (dot >= 0) out.pkg = qualified.slice(0, dot);
  return out;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** `object.json` of a gate object, or {} when it cannot be read. */
function readObjectJson(dir: string): Record<string, unknown> {
  try {
    const o = JSON.parse(readFileSync(join(dir, "object.json"), "utf8")) as unknown;
    return o !== null && typeof o === "object" && !Array.isArray(o) ? (o as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function argsOf(dir: string): Record<string, unknown> {
  const a = readObjectJson(dir).args;
  return a !== null && typeof a === "object" && !Array.isArray(a) ? (a as Record<string, unknown>) : {};
}

// ------------------------------------------------------------------ HumanGate

const QUIT = new Set(["quit", "q"]);

function verdictOf(line: string): Verdict | "quit" | undefined {
  if (hasBadChars(line)) return undefined;
  const w = line.trim().toLowerCase();
  if (QUIT.has(w)) return "quit";
  return VERDICTS.find((v) => v.toLowerCase() === w);
}

function stamp(): string {
  const iso = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.(\d+)Z$/, "$1Z");
  return `${iso}-${randomBytes(4).toString("hex")}`;
}

/**
 * Waits for this stream's turn (one question at a time, FIFO), asks, and gives the turn back. A pause also
 * pauses every call still queued on the stream, so none of them reads an answer meant for a later run.
 */
async function humanApprove(
  o: GateOptions,
  self: ObjectRef,
  args: Record<string, unknown>,
  ctx?: NativeContext,
): Promise<Decision> {
  const subject = str(args.subject) ?? "";
  const ask = str(args.ask);
  const qid = questionId(self, ctx?.iteration ?? []);
  const queue = questionQueue(o.input ?? process.stdin);
  try {
    await queue.acquire(o.signal);
  } catch (e) {
    const why = e instanceof QueueDrained ? "an earlier question paused the run" : "the run was stopped";
    throw new GatePaused(subject, ask, why, qid);
  }
  let paused = false;
  try {
    return await humanAsk(o, self, args, qid);
  } catch (e) {
    paused = e instanceof GatePaused;
    throw e;
  } finally {
    queue.release(paused);
  }
}

async function humanAsk(
  o: GateOptions,
  self: ObjectRef,
  args: Record<string, unknown>,
  qid: string,
): Promise<Decision> {
  const subject = str(args.subject) ?? "";
  const ask = str(args.ask);
  const signal = o.signal;
  const paused = (why: string) => new GatePaused(subject, ask, why, qid);
  if (signal?.aborted) throw paused("the run was stopped");

  const input = o.input ?? process.stdin;
  const output = o.output ?? process.stdout;
  const print = (text: string) => {
    output.write(`${text}\n`);
  };
  const reader = lineReader(input);
  const read = async (): Promise<string | null> => {
    try {
      return await reader.next(signal);
    } catch (e) {
      if (e instanceof InputAborted) throw paused("the run was stopped");
      throw paused(`stdin failed: ${cleanText(e instanceof Error ? e.message : String(e))}`);
    }
  };

  const name = cleanText(str(argsOf(self.dir).name) ?? self.id);
  const ref = parseRef(subject);
  const file = ref ? join(o.root, ".agents", ref.cls, ref.id, ref.access, ...ref.path.split("/")) : undefined;
  // On a terminal, lines typed before this question (or left over from the last one) are not answers to it
  // (decision 37). Piped input keeps its buffer: it was written as answers in order.
  if ((input as { isTTY?: unknown }).isTTY === true) reader.drop();
  print("");
  print(`Gate "${name}" asks for a decision.`);
  print(`  Question id: ${cleanText(qid)}`);
  print(`  Subject: ${cleanText(subject)}`);
  if (file) print(`  File:    ${cleanText(file)}`);
  if (ask !== undefined) print(`  Question: ${cleanText(ask)}`);
  if (file) for (const line of noteLines(o.root, file)) print(line);
  const words = `${VERDICTS.join(" | ")} (or quit to pause the run)`;
  print(`Verdict: ${words}`);

  let verdict: Verdict | undefined;
  while (verdict === undefined) {
    const line = await read();
    if (line === null) throw paused("stdin ended before a verdict");
    const v = verdictOf(line);
    if (v === "quit") throw paused("the owner quit");
    if (v === undefined) {
      print(`Not a verdict. Type one of: ${words}`);
      continue;
    }
    verdict = v;
  }

  let to: string | undefined;
  if (verdict === "sendBack") {
    print("Send back to which stage?");
    while (to === undefined) {
      const line = await read();
      if (line === null) throw paused("stdin ended before the sendBack stage");
      const t = line.trim();
      if (t.length === 0) continue;
      if (hasBadChars(t)) {
        print("Not a stage name. Send back to which stage?");
        continue;
      }
      to = t;
    }
  }

  print("Comment (one line, may be empty):");
  const commentLine = await read();
  const comment = cleanText(commentLine ?? "");
  const decision: Decision = to !== undefined ? { verdict, to, comment } : { verdict, comment };
  writeDecisionDoc(self.dir, decision, subject, ask, qid);
  print(`Recorded: ${verdict}.`);
  return decision;
}

const MAX_NOTES = 50;

/**
 * T27 (decision 51): the subject doc's frontmatter `notes` (a text list, such as a WaveReport's escalations),
 * one cleaned line each under the question, at most MAX_NOTES. Nothing for a doc without notes or one that
 * cannot be read: the gate still asks.
 */
function noteLines(root: string, file: string): string[] {
  let notes: unknown;
  try {
    // Only a real file under <root>/.agents/ (no `..`, link or junction out of it).
    const real = realpathSync.native(file);
    const base = realpathSync.native(join(root, ".agents")) + sep;
    if (!sameKey(real).startsWith(sameKey(base)) || lstatSync(real).size > MAX_FILE_BYTES) return [];
    const p = parseState("doc", readFileSync(real, "utf8"));
    notes =
      p.ok && p.value !== null && typeof p.value === "object" ? (p.value as { notes?: unknown }).notes : undefined;
  } catch {
    return [];
  }
  if (!Array.isArray(notes)) return [];
  const items = notes.filter((n): n is string => typeof n === "string");
  if (items.length === 0) return [];
  const out = ["  Notes:", ...items.slice(0, MAX_NOTES).map((n) => `    - ${cleanText(n)}`)];
  if (items.length > MAX_NOTES) out.push(`    (and ${items.length - MAX_NOTES} more in the subject file)`);
  return out;
}

/** `<gate dir>/public/decisions/decision-<time>-<hex>.md`; frontmatter = the decision; passes lint-chars. */
function writeDecisionDoc(dir: string, d: Decision, subject: string, ask: string | undefined, qid: string): string {
  const folder = join(dir, "public", "decisions");
  mkdirSync(folder, { recursive: true });
  const lines = ["---", `verdict: ${d.verdict}`];
  if (d.to !== undefined) lines.push(`to: ${yamlString(d.to)}`);
  lines.push(`comment: ${yamlString(d.comment)}`, "---", "# Decision", "", `Question id: ${safeBody(qid)}`);
  lines.push("", `Subject: ${safeBody(subject)}`);
  if (ask !== undefined) lines.push("", `Question: ${safeBody(ask)}`);
  lines.push("");
  for (let i = 0; ; i++) {
    const path = join(folder, `decision-${stamp()}.md`);
    try {
      writeFileSync(path, lines.join("\n"), { encoding: "utf8", flag: "wx" });
      return path;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || i >= 9) throw e;
    }
  }
}

/** Body text: clean, and a backslash before `u` becomes a fullwidth reverse solidus (no `\u` text, L15). */
function safeBody(s: string): string {
  return cleanText(s).replace(/\\(?=u)/g, String.fromCodePoint(0xff3c));
}

// ------------------------------------------------------------------ AutoGate

type FormatsPlugin = (ajv: Ajv2020) => Ajv2020;
const addFormats: FormatsPlugin =
  (addFormatsModule as unknown as { default?: FormatsPlugin }).default ??
  (addFormatsModule as unknown as FormatsPlugin);

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_ERRORS = 10;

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

/** The markdown body after the frontmatter's closing `---` line (the frontmatter parsed, so it exists). */
function bodyOf(content: string): string {
  const lines = content.split("\n");
  for (let i = 1; i < lines.length; i++) {
    if ((lines[i] ?? "").replace(/\r$/, "") === "---") return lines.slice(i + 1).join("\n");
  }
  return "";
}

function sameKey(a: string): string {
  return process.platform === "win32" ? a.toLowerCase() : a;
}

class AutoChecker {
  private ajv: Ajv2020 | undefined;
  private readonly compiled = new Map<JsonSchema, ValidateFunction | null>();

  constructor(private readonly o: GateOptions) {}

  approve(self: ObjectRef, args: Record<string, unknown>): Decision {
    const configured = argsOf(self.dir).verdict;
    if (configured !== undefined) {
      if (typeof configured !== "string" || !(VERDICTS as readonly string[]).includes(configured)) {
        throw new Error(
          `AutoGate ${self.id}: the configured verdict ${JSON.stringify(configured)} in object.json is not a Verdict.`,
        );
      }
      return { verdict: configured as Verdict, comment: `AutoGate ${self.id} always answers ${configured}.` };
    }
    const subject = str(args.subject) ?? "";
    const problem = this.check(subject);
    if (problem === undefined) return { verdict: "approve", comment: `${cleanText(subject)} is valid.` };
    return { verdict: "changes", comment: cleanText(`${subject}: ${problem}`) };
  }

  /** Why the subject is not approved, or undefined when it validates. Never throws. */
  private check(subject: string): string | undefined {
    try {
      return this.checkOrThrow(subject);
    } catch (e) {
      return `cannot be checked: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  private checkOrThrow(subject: string): string | undefined {
    const ref = parseRef(subject);
    if (!ref) return "is not a ult://<Class>/<id>/<access>/<path> ref";
    if (classNameProblem(ref.cls) || !Object.hasOwn(this.o.classes, ref.cls)) return `no class ${ref.cls} is known`;
    const ir = this.o.classes[ref.cls] as ClassIR;
    if (ref.pkg !== undefined && ref.pkg !== ir.package) return `class ${ref.cls} is not in package ${ref.pkg}`;
    if (idProblem(ref.id)) return `the object id ${ref.id} is not valid`;
    if (!ACCESS.has(ref.access)) return `${ref.access} is not an access level`;
    const field = ir.state.find((s) => s.access === ref.access && s.path === ref.path);
    if (!field) return `${ref.access}/${ref.path} is not a state field of ${ref.cls}`;

    const root = resolve(this.o.root);
    const objDir = join(root, ".agents", ref.cls, ref.id);
    const meta = readObjectJson(objDir);
    if (meta.class !== ref.cls || meta.id !== ref.id) return `no object ${ref.cls}/${ref.id} exists`;
    const file = join(objDir, ref.access, ...ref.path.split("/"));
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(file);
    } catch {
      return `${ref.access}/${ref.path} does not exist`;
    }
    if (st.isSymbolicLink() || !st.isFile()) return `${ref.access}/${ref.path} is not a regular file`;
    if (st.size > MAX_FILE_BYTES) return `${ref.access}/${ref.path} is larger than ${MAX_FILE_BYTES} bytes`;
    const realRoot = realpathSync.native(root);
    const expected = join(realRoot, ".agents", ref.cls, ref.id, ref.access, ...ref.path.split("/"));
    const real = realpathSync.native(file);
    const rel = relative(sameKey(join(realRoot, ".agents")), sameKey(real));
    if (sameKey(real) !== sameKey(expected) || rel.startsWith("..") || rel.split(sep).includes("..")) {
      return `${ref.access}/${ref.path} resolves outside its object folder`;
    }
    const content = readFileSync(file, "utf8");
    return this.validate(field, content);
  }

  private validate(field: StateIR, content: string): string | undefined {
    const docSchema = Object.hasOwn(this.o.schemas.docs, field.type) ? this.o.schemas.docs[field.type] : undefined;
    const typeSchema = Object.hasOwn(this.o.schemas.types, field.type) ? this.o.schemas.types[field.type] : undefined;
    if (docSchema) {
      const parsed = parseState("doc", content);
      if (!parsed.ok) return `cannot be parsed: ${parsed.reason}`;
      const fm = parsed.value as Record<string, unknown>;
      if (Object.keys(fm).length === 0 && bodyOf(content).trim().length === 0) return "is still the empty template";
      return this.run(docSchema, fm);
    }
    if (typeSchema) {
      const parsed = parseState("json", content);
      if (!parsed.ok) return `cannot be parsed: ${parsed.reason}`;
      return this.run(typeSchema, parsed.value);
    }
    if (field.type === "markdown" || field.type === "text" || field.type === "code") {
      return content.trim().length === 0 ? "is empty" : undefined;
    }
    return `its type ${field.type} has no schema to check it against`;
  }

  private run(schema: JsonSchema, value: unknown): string | undefined {
    const v = this.validator(schema);
    if (!v) return "its schema does not compile";
    if (v(value) === true) return undefined;
    return `does not match its schema: ${formatErrors(v.errors)}`;
  }

  private validator(schema: JsonSchema): ValidateFunction | undefined {
    const hit = this.compiled.get(schema);
    if (hit !== undefined) return hit ?? undefined;
    if (!this.ajv) {
      this.ajv = new Ajv2020({ strict: false, allErrors: true });
      addFormats(this.ajv);
    }
    let fn: ValidateFunction | null = null;
    try {
      fn = this.ajv.compile(structuredClone(schema));
    } catch {
      fn = null;
    }
    this.compiled.set(schema, fn);
    return fn ?? undefined;
  }
}
