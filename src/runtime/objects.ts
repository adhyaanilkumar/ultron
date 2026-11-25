// runtime/objects (spec 4 Object / Constructor / Abstract agent / Polymorphism: constructors rows, 5.1):
// `new C(..)` creates `<root>/.agents/<C>/<id>/{public,protected,private}/`, state templates and `object.json`,
// picks the constructor overload by shape then Ajv, and runs a prompted constructor through a SessionRunner.
// The ClassIR is not trusted: names, ids and state paths are re-checked with allowlists before anything is written.
// No git, Bash or network here.
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ClassIR, ConstructorIR, StateIR } from "../compiler/index.js";
import { classNameProblem, idProblem, MAX_ID_LENGTH, statePathProblem } from "../compiler/names.js";
import { canonical, foldKey } from "../guard/paths.js";
import type { SessionCall, SessionResult, SessionRunner } from "../session/index.js";
import { errorsText, isValid } from "./ajv.js";
import { classHash } from "./classhash.js";
import { processStartTime } from "./procs.js";

export { classHash, classNameProblem, idProblem, MAX_ID_LENGTH, processStartTime };

export interface ObjectRef {
  class: string;
  id: string;
  /** Absolute: `<root>/.agents/<Class>/<id>`. */
  dir: string;
  /** null until a prompted constructor (or later a method call) ran. */
  sessionId: string | null;
}

export interface NewObjectOptions {
  root: string;
  classIr: ClassIR;
  args: Record<string, unknown>;
  factory?: string;
  id?: string;
  runner: SessionRunner;
  allowApiKey?: boolean;
  /** Extra object.json fields written with the first record (T12: `createdByRun`); never replace core fields. */
  extra?: Record<string, unknown>;
}

export type ObjectErrorCode =
  | "abstract"
  | "bad-class"
  | "bad-id"
  | "exists"
  | "unknown-factory"
  | "bad-args"
  | "no-constructor-match"
  | "ambiguous-constructor"
  | "bad-state-path"
  | "constructor-failed"
  | "unsafe-dir"
  | "duplicate-native"
  | "not-native"
  | "missing-native"
  | "contract-violation";

export class ObjectError extends Error {
  readonly code: ObjectErrorCode;
  constructor(code: ObjectErrorCode, message: string) {
    super(message);
    this.name = "ObjectError";
    this.code = code;
  }
}

export const ACCESS_DIRS = ["public", "protected", "private"] as const;
const ACCESS = new Set<string>(ACCESS_DIRS);
function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * True when `value` holds NaN or an infinite number anywhere. Ajv's `number` accepts them, but JSON stores
 * them as null, so the saved args would no longer validate. Iterative, so deep nesting cannot overflow.
 */
export function hasNonFinite(value: unknown): boolean {
  const stack: unknown[] = [value];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === "number") {
      if (!Number.isFinite(v)) return true;
    } else if (v !== null && typeof v === "object" && !seen.has(v)) {
      seen.add(v);
      for (const item of Array.isArray(v) ? v : Object.values(v)) stack.push(item);
    }
  }
  return false;
}

const argsOk = (args: unknown): args is Record<string, unknown> => isPlainObject(args) && !hasNonFinite(args);

/** Name-set check (required ⊆ given ⊆ all params), then Ajv against the constructor's `input`. */
function fits(ctor: ConstructorIR, args: Record<string, unknown>): boolean {
  if (!ctor || !Array.isArray(ctor.params)) return false;
  const all = new Set<string>();
  for (const p of ctor.params) {
    if (!p || typeof p.name !== "string") return false;
    all.add(p.name);
    if (p.optional !== true && !Object.hasOwn(args, p.name)) return false;
  }
  for (const name of Object.keys(args)) if (!all.has(name)) return false;
  return isValid(ctor.input, args);
}

function ctorLabel(ir: ClassIR, ctor: ConstructorIR | undefined): string {
  return ctor?.name !== undefined ? `${ir.name}.${ctor.name}` : `${ir.name}(..)`;
}

function chosen(index: number, ctor: ConstructorIR): { index: number; name?: string } {
  return typeof ctor.name === "string" ? { index, name: ctor.name } : { index };
}

/** Pure overload choice (spec 4). Throws ObjectError. `index` = position in `classIr.constructors`. */
export function chooseConstructor(
  classIr: ClassIR,
  args: Record<string, unknown>,
  factory?: string,
): { index: number; name?: string } {
  const ctors: ConstructorIR[] = Array.isArray(classIr.constructors) ? classIr.constructors : [];
  if (factory !== undefined) {
    const named: number[] = [];
    ctors.forEach((c, i) => {
      if (typeof c?.name === "string" && c.name === factory) named.push(i);
    });
    const index = named[0] ?? -1;
    const ctor = ctors[index];
    if (index < 0 || !ctor) {
      throw new ObjectError("unknown-factory", `${classIr.name} has no constructor named ${JSON.stringify(factory)}.`);
    }
    if (named.length > 1) {
      throw new ObjectError(
        "ambiguous-constructor",
        `${classIr.name} has ${named.length} constructors named ${JSON.stringify(factory)}, so new ${classIr.name}.${factory}(..) is ambiguous.`,
      );
    }
    if (!argsOk(args) || !fits(ctor, args)) {
      const why = !isPlainObject(args)
        ? "args are not a plain object"
        : hasNonFinite(args)
          ? "args hold NaN or an infinite number"
          : errorsText(ctor.input);
      throw new ObjectError("bad-args", `The args do not fit ${ctorLabel(classIr, ctor)}: ${why || "wrong names"}.`);
    }
    return chosen(index, ctor);
  }
  if (!argsOk(args)) {
    throw new ObjectError(
      "no-constructor-match",
      `${classIr.name}: the args are not a plain object of finite JSON values (NaN and Infinity are refused).`,
    );
  }
  const hits: number[] = [];
  ctors.forEach((c, i) => {
    if (fits(c, args)) hits.push(i);
  });
  const names = JSON.stringify(Object.keys(args));
  if (hits.length === 0) {
    throw new ObjectError("no-constructor-match", `No constructor of ${classIr.name} accepts the args ${names}.`);
  }
  if (hits.length > 1) {
    const which = hits.map((i) => ctorLabel(classIr, ctors[i])).join(", ");
    throw new ObjectError(
      "ambiguous-constructor",
      `The args ${names} fit more than one constructor of ${classIr.name} (${which}); name one with new ${classIr.name}.<factory>(..).`,
    );
  }
  const index = hits[0] as number;
  return chosen(index, ctors[index] as ConstructorIR);
}

function classProblem(ir: ClassIR): string | undefined {
  const nameProblem = classNameProblem(ir.name);
  if (nameProblem) return `class name ${JSON.stringify(ir.name)} ${nameProblem}`;
  if (typeof ir.package !== "string" || ir.package.length === 0) {
    return `class ${ir.name} has no package (compile it with a package line or a root)`;
  }
  const chain: unknown = ir.chain;
  if (!Array.isArray(chain) || chain.length === 0 || chain[chain.length - 1] !== ir.name) {
    return `class ${ir.name} has a class chain that does not end in ${ir.name}`;
  }
  for (const c of chain) {
    if (classNameProblem(c)) return `class ${ir.name} has a bad class chain entry ${JSON.stringify(c)}`;
  }
  if (ir.methods === null || typeof ir.methods !== "object") return `class ${ir.name} has no method table`;
  return undefined;
}

function isAbstract(ir: ClassIR): boolean {
  if (ir.abstract !== false || ir.instantiable !== true) return true;
  return Object.values(ir.methods).some((m) => m?.abstract !== false);
}

/** Re-checks every state path (spec 4 State row) and returns why the set is unsafe, or undefined. */
function stateProblem(ir: ClassIR): string | undefined {
  if (!Array.isArray(ir.state)) return "the state list is missing";
  const files = new Map<string, string>();
  const dirs = new Map<string, string>();
  for (const s of ir.state) {
    const where = `${ir.name}.${String(s?.name)}`;
    if (!s || typeof s.access !== "string" || !ACCESS.has(s.access)) {
      return `${where} has the access ${JSON.stringify(s?.access)}`;
    }
    if (typeof s.path !== "string") return `${where} has no path`;
    const problem = statePathProblem(s.path);
    if (problem) return `${where}: its path ${JSON.stringify(s.path)} ${problem}`;
    const key = `${s.access}/${s.path.toLowerCase()}`;
    const other = files.get(key);
    if (other !== undefined) return `${where} and ${other} map to one file ${s.access}/${s.path} (ignoring case)`;
    files.set(key, where);
    const segs = key.split("/");
    for (let i = 2; i < segs.length; i++) dirs.set(segs.slice(0, i).join("/"), where);
  }
  for (const [key, where] of files) {
    const other = dirs.get(key);
    if (other !== undefined) return `${where}'s file is a folder of ${other}'s path`;
  }
  return undefined;
}

const isText = (s: StateIR) => s.type === "markdown" || s.type === "text";
const isDoc = (s: StateIR) =>
  (s.schema as Record<string, unknown> | undefined)?.["x-vision-ref"] === s.type ||
  s.path.toLowerCase().endsWith(".md");

/** Template text for a state field, or undefined when the field starts absent (struct with no `init`). */
function template(s: StateIR): string | undefined {
  if (s.init !== undefined) return isText(s) && typeof s.init === "string" ? s.init : `${JSON.stringify(s.init)}\n`;
  if (isText(s)) return "";
  if (isDoc(s)) return "---\n---\n";
  return undefined;
}

function errCode(err: unknown): string | undefined {
  return (err as { code?: unknown })?.code as string | undefined;
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err) {
    if (errCode(err) === "ENOENT") return [];
    throw err;
  }
}

const exists = (id: string, where: string) =>
  new ObjectError("exists", `An object ${JSON.stringify(id)} (ids compare ignoring case) already exists in ${where}.`);

/**
 * Refuses a dir that is a link, a junction, not a folder, or whose real path is not `expected` (the same path
 * under the project's real root). A missing dir passes unless `mustExist`.
 */
async function checkDir(logical: string, expected: string, mustExist = false): Promise<void> {
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(logical);
  } catch (err) {
    if (errCode(err) === "ENOENT" && !mustExist) return;
    throw new ObjectError("unsafe-dir", `Cannot use ${logical}: ${err instanceof Error ? err.message : String(err)}.`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ObjectError("unsafe-dir", `${logical} is a link or not a folder; objects are only made in real folders.`);
  }
  const c = canonical(logical, logical);
  if (!c.ok || c.key !== foldKey(expected)) {
    throw new ObjectError("unsafe-dir", `${logical} resolves outside the project (${c.ok ? c.abs : c.reason}).`);
  }
}

/** True when `dir` is a real folder whose object.json (a real file) records `failed` (spec decision 29). */
async function isFailed(dir: string): Promise<boolean> {
  try {
    const st = await lstat(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const file = join(dir, "object.json");
    const fst = await lstat(file);
    if (fst.isSymbolicLink() || !fst.isFile()) return false;
    const o = JSON.parse(await readFile(file, "utf8")) as { failed?: unknown };
    return typeof o?.failed === "string";
  } catch {
    return false;
  }
}

function stamp(): string {
  const iso = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  return `${iso}-${randomBytes(2).toString("hex")}`;
}

/** A lock with no usable pid is stale only when it and its owner.json are older than this (T23). */
export const LOCK_GRACE_MS = 10 * 60_000;
const RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** True when a process with this pid exists (EPERM: it exists but is not ours). */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errCode(err) === "EPERM";
  }
}

const olderThanGrace = (mtimeMs: number) => Date.now() - mtimeMs > LOCK_GRACE_MS;

/** A live pid whose OS start time differs from the lock's `startedAt` by more than this is a reused pid. */
export const START_TIME_TOLERANCE_MS = 2_000;

export interface LockOwner {
  pid: number;
  createdAt: string;
  /** This process's OS start time (ISO), so a later process with the same pid cannot hold the lock. */
  startedAt: string;
  host: string;
}

/**
 * This process's start time from `process.uptime()` (process-wide, also inside worker threads, unlike
 * `performance.timeOrigin`), so `new` never spawns an OS query for its own lock.
 */
const OWN_START = new Date(Math.round(Date.now() - process.uptime() * 1000)).toISOString();

/** The `owner.json` that `new` writes into its lock (decision 41). */
export async function lockOwner(): Promise<LockOwner> {
  return { pid: process.pid, createdAt: new Date().toISOString(), startedAt: OWN_START, host: hostname() };
}

/**
 * `mkdir` the lock (EEXIST passes through), then write `owner.json` = {pid, createdAt} at once. A folder in
 * the middle of being deleted (Windows EPERM) is retried briefly.
 */
async function makeLock(lock: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(lock);
      break;
    } catch (err) {
      if (!RETRY_CODES.has(errCode(err) ?? "") || attempt >= 5) throw err;
      await pause(20);
    }
  }
  try {
    await writeFile(join(lock, "owner.json"), json(await lockOwner()), {
      encoding: "utf8",
      flag: "wx",
    });
  } catch (err) {
    await rm(lock, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
    throw err;
  }
}

/**
 * True when the lock folder exists and its owner is gone (T23, T25 decision 41). A `host` that is set and not
 * this host: never stale (a pid means nothing here). Otherwise a valid pid that no process has is stale; a live
 * pid whose OS start time differs from `startedAt` by more than START_TIME_TOLERANCE_MS is a reused pid, so
 * stale at once; any other live pid (start time matching, missing or unreadable) holds the lock (fail closed).
 * No usable pid: stale only when the folder and owner.json are older than LOCK_GRACE_MS.
 */
export async function lockIsStale(lock: string): Promise<boolean> {
  let dirTime: number;
  try {
    dirTime = (await lstat(lock)).mtimeMs;
  } catch {
    return false;
  }
  const file = join(lock, "owner.json");
  let pid: unknown;
  let startedAt: unknown;
  let fileTime: number | undefined;
  try {
    fileTime = (await lstat(file)).mtimeMs;
    const o: unknown = JSON.parse(await readFile(file, "utf8"));
    if (isPlainObject(o)) {
      if (Object.hasOwn(o, "host") && o.host !== hostname()) return false;
      pid = o.pid;
      startedAt = o.startedAt;
    }
  } catch {
    // missing or not JSON: no usable pid
  }
  if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0) {
    if (!pidAlive(pid)) return true;
    const claimed = typeof startedAt === "string" ? Date.parse(startedAt) : Number.NaN;
    if (!Number.isFinite(claimed)) return false;
    // This process: its own start time, no OS query (racing `new` calls on one id stay fast).
    const real = pid === process.pid ? Date.parse(OWN_START) : await processStartTime(pid);
    return real !== undefined && Math.abs(real - claimed) > START_TIME_TOLERANCE_MS;
  }
  return olderThanGrace(dirTime) && (fileTime === undefined || olderThanGrace(fileTime));
}

/**
 * Replaces a stale lock with ours. Only the holder of the mutex `.reclaim-<id>` (an atomic mkdir; ids never
 * start with ".") may touch it: it re-checks staleness, renames the stale lock into the mutex folder (never an
 * rmdir others may race on, lesson T23-tester-1), makes a fresh lock, then removes the mutex. False: someone
 * else won (the caller raises exists). A mutex older than the grace period (a crashed reclaimer) is removed
 * and this attempt still returns false.
 */
async function reclaim(classDir: string, folded: string, lock: string): Promise<boolean> {
  const mutex = join(classDir, `.reclaim-${folded}`);
  try {
    await mkdir(mutex);
  } catch (err) {
    if (errCode(err) === "EEXIST") {
      try {
        if (olderThanGrace((await lstat(mutex)).mtimeMs)) {
          await rm(mutex, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
        }
      } catch {
        // another caller is clearing it
      }
    }
    return false;
  }
  try {
    if (!(await lockIsStale(lock))) return false;
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(lock, join(mutex, "old"));
        break;
      } catch (err) {
        if (!RETRY_CODES.has(errCode(err) ?? "") || attempt >= 10) return false;
        await pause(20);
      }
    }
    try {
      await makeLock(lock);
    } catch (err) {
      if (errCode(err) === "EEXIST") return false;
      throw err;
    }
    return true;
  } finally {
    await rm(mutex, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {});
  }
}

/**
 * Creates the instance dir for `id` or throws "exists". Ids compare ignoring case. A folder whose constructor
 * failed is moved to `.failed/<name>-<time>/` first (spec decision 29). The whole step holds a lock dir
 * `.lock-<id lower case>` (ids never start with "."), so concurrent `new` calls on one id cannot both pass.
 */
async function claim(classDir: string, classReal: string, id: string): Promise<string> {
  const folded = id.toLowerCase();
  const lock = join(classDir, `.lock-${folded}`);
  try {
    await makeLock(lock);
  } catch (err) {
    if (errCode(err) !== "EEXIST") throw err;
    if (!(await lockIsStale(lock)) || !(await reclaim(classDir, folded, lock))) {
      throw exists(id, `${classDir} (another new holds ${lock})`);
    }
  }
  try {
    for (const name of await listDir(classDir)) {
      if (name.toLowerCase() !== folded) continue;
      if (!(await isFailed(join(classDir, name)))) throw exists(id, classDir);
      const failedDir = join(classDir, ".failed");
      await mkdir(failedDir, { recursive: true });
      await checkDir(failedDir, join(classReal, ".failed"), true);
      await rename(join(classDir, name), join(failedDir, `${name}-${stamp()}`));
    }
    const dir = join(classDir, id);
    try {
      await mkdir(dir);
    } catch (err) {
      if (errCode(err) === "EEXIST") throw exists(id, classDir);
      throw err;
    }
    await checkDir(dir, join(classReal, id), true);
    return dir;
  } finally {
    await rm(lock, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
}

async function claimGenerated(classDir: string, classReal: string): Promise<{ id: string; dir: string }> {
  for (let attempt = 0; ; attempt++) {
    const id = `o-${randomBytes(8).toString("hex")}`;
    try {
      return { id, dir: await claim(classDir, classReal, id) };
    } catch (err) {
      if (!(err instanceof ObjectError) || err.code !== "exists" || attempt >= 9) throw err;
    }
  }
}

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

/** `sessionCostUsd` from object.json when it is a plain object, else undefined. */
async function savedCosts(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const o: unknown = JSON.parse(await readFile(file, "utf8"));
    const c = isPlainObject(o) ? o.sessionCostUsd : undefined;
    return isPlainObject(c) ? c : undefined;
  } catch {
    return undefined;
  }
}

/** `new C(..)`: checks everything, creates the object, runs a prompted constructor. */
export async function newObject(o: NewObjectOptions): Promise<ObjectRef> {
  const ir = o.classIr;
  const bad = classProblem(ir);
  if (bad) throw new ObjectError("bad-class", `Cannot create an object: ${bad}.`);
  if (isAbstract(ir)) {
    throw new ObjectError(
      "abstract",
      `${ir.name} is abstract (or has abstract methods), so new ${ir.name} is refused.`,
    );
  }
  if (o.id !== undefined) {
    const p = idProblem(o.id);
    if (p) throw new ObjectError("bad-id", `The object id ${JSON.stringify(o.id)} ${p}.`);
  }
  const sp = stateProblem(ir);
  if (sp) throw new ObjectError("bad-state-path", `Unsafe state in ${ir.name}: ${sp}.`);
  const ctor = chooseConstructor(ir, o.args, o.factory);
  const ctorIr = ir.constructors[ctor.index] as ConstructorIR;
  const args = JSON.parse(JSON.stringify(o.args)) as Record<string, unknown>;

  // Every dir is created under the logical root (ObjectRef.dir keeps it) but checked against the real root,
  // so a link or junction at .agents, .agents/<Class> or the instance dir is refused (fail closed).
  const root = resolve(o.root);
  let realRoot: string;
  try {
    realRoot = realpathSync.native(root);
  } catch (err) {
    throw new ObjectError("unsafe-dir", `The project root ${root} cannot be resolved: ${String(err)}.`);
  }
  const agentsDir = join(root, ".agents");
  const classDir = join(agentsDir, ir.name);
  const classReal = join(realRoot, ".agents", ir.name);
  await checkDir(agentsDir, join(realRoot, ".agents"));
  await checkDir(classDir, classReal);
  await mkdir(classDir, { recursive: true });
  await checkDir(agentsDir, join(realRoot, ".agents"), true);
  await checkDir(classDir, classReal, true);
  const { id, dir } =
    o.id !== undefined
      ? { id: o.id, dir: await claim(classDir, classReal, o.id) }
      : await claimGenerated(classDir, classReal);

  for (const a of ACCESS_DIRS) await mkdir(join(dir, a));
  for (const s of ir.state) {
    const text = template(s);
    if (text === undefined) continue;
    const file = join(dir, s.access, ...s.path.split("/"));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text, { encoding: "utf8", flag: "wx" });
  }
  const record: Record<string, unknown> = {
    ...(isPlainObject(o.extra) ? JSON.parse(JSON.stringify(o.extra)) : {}),
    class: ir.name,
    id,
    package: ir.package,
    classChain: [...ir.chain],
    ctor,
    args,
    sessionId: null,
    classHash: classHash(ir),
    createdAt: new Date().toISOString(),
  };
  const objectJson = join(dir, "object.json");
  await writeFile(objectJson, json(record), { encoding: "utf8", flag: "wx" });
  const ref: ObjectRef = { class: ir.name, id, dir, sessionId: null };
  if (typeof ctorIr.prompt !== "string") return ref;

  const call: SessionCall = { objectDir: dir, className: ir.name, method: "init", args: structuredClone(args) };
  if (o.allowApiKey !== undefined) call.allowApiKey = o.allowApiKey;
  let result: SessionResult | undefined;
  let failure: string | undefined;
  try {
    result = await o.runner.call(call);
    if (result?.subtype !== "success") {
      const errors = Array.isArray(result?.errors) ? result.errors.join("; ") : "";
      failure = `the session ended with ${String(result?.subtype)}${errors ? `: ${errors}` : ""}`;
    } else if (typeof result.sessionId !== "string" || result.sessionId.length === 0) {
      failure = "the session returned no session id";
    }
  } catch (err) {
    failure = `the session runner threw: ${err instanceof Error ? err.message : String(err)}`;
  }
  const sessionId = typeof result?.sessionId === "string" && result.sessionId.length > 0 ? result.sessionId : null;
  record.sessionId = sessionId;
  // The session manager saved the constructor session's cost total in object.json (T23); keep it.
  const costs = await savedCosts(objectJson);
  if (costs !== undefined) record.sessionCostUsd = costs;
  if (failure !== undefined) {
    record.failed = failure;
    await writeFile(objectJson, json(record), "utf8");
    throw new ObjectError("constructor-failed", `Constructor ${ctorLabel(ir, ctorIr)} failed: ${failure}.`);
  }
  await writeFile(objectJson, json(record), "utf8");
  ref.sessionId = sessionId;
  return ref;
}
