// T25 acceptance helpers (not a test file). Written by the independent tester (round 0, red first) before any
// T25 code exists. Developers never edit this folder. The expected API is in README.md next to this file.
// Modules or exports that do not exist yet are loaded by file URL, so this folder type-checks today.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ClassIR } from "../../../src/compiler/index.js";
import type { ObjectRef } from "../../../src/runtime/objects.js";
import { type Built, build, DECLS } from "../T11/helpers.js";
import { isAlive } from "../T23/helpers.js";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const T23_FIXTURES = join(REPO, "tests", "acceptance", "T23", "fixtures");

/** Imports `<repo>/<segments>` by file URL (a missing module or export fails the test, not tsc). */
export async function load(...segments: string[]): Promise<Record<string, unknown>> {
  const url = pathToFileURL(join(REPO, ...segments)).href;
  return (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
}

/** The named export of a module, or a test failure that says which export is missing. */
export async function exported<T>(name: string, ...segments: string[]): Promise<T> {
  const mod = await load(...segments);
  if (!(name in mod) || mod[name] === undefined) {
    throw new Error(`${segments.join("/")} does not export ${name} (T25 not implemented yet)`);
  }
  return mod[name] as T;
}

// ------------------------------------------------------------------ item 1: Vision sources for enums

/** A second enum that shares the value `approve` with Verdict (from T11's DECLS). */
export const CHOICE = `enum Choice { approve, skip }
agent VRec {
  native take(v: Verdict) -> Verdict
}
`;

/** T11 DECLS + `extra` + one program, compiled with the real T02-T05 code. */
export function buildWith(program: string, extra = CHOICE): Built {
  return build(`${DECLS}\n${extra}\n${program}`);
}

// ------------------------------------------------------------------ item 3: TTY streams and question ids

/** A readable stream that says it is a terminal (`isTTY: true`) and stays open. */
export function ttyStream(): PassThrough & { isTTY: true } {
  const s = new PassThrough() as PassThrough & { isTTY: true };
  Object.defineProperty(s, "isTTY", { value: true, enumerable: true });
  return s;
}

/** Native call context: the 5th arg of `NativeRegistry.invoke`, the impl's 3rd arg (README item 3, shared with T13). */
export interface NativeContext {
  iteration?: number[];
}

/** `registry.invoke` with the new context argument (typed loosely so this file compiles before T25). */
export function invokeWith(
  registry: { invoke: (...a: never[]) => Promise<unknown> },
  classIr: ClassIR,
  self: ObjectRef,
  method: string,
  args: Record<string, unknown>,
  ctx: NativeContext,
): Promise<unknown> {
  const fn = registry.invoke as unknown as (
    c: ClassIR,
    s: ObjectRef,
    m: string,
    a: Record<string, unknown>,
    x: NativeContext,
  ) => Promise<unknown>;
  return fn.call(registry, classIr, self, method, args, ctx);
}

/** The README's question id format (shared with T13/T12): `<gateObjectId>@[i,j,...]`, 0-based, outermost first. */
export function expectedQuestionId(id: string, iteration: number[] = []): string {
  return `${id}@[${iteration.join(",")}]`;
}

/** Resolves once `read()` contains `needle`, or rejects after `ms`. */
export async function waitForText(read: () => string, needle: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!read().includes(needle)) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${JSON.stringify(needle)} in: ${read()}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const tick = () => new Promise<void>((r) => setImmediate(r));

// ------------------------------------------------------------------ item 5: process start times

/**
 * The OS start time (ms since epoch) of a live process, read independently of the code under test:
 * Windows: PowerShell CIM `Win32_Process.CreationDate`; elsewhere: `ps -o lstart=`. Undefined if not found.
 */
export function osStartTime(pid: number): number | undefined {
  if (process.platform === "win32") {
    const ps = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const cmd = `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if ($p) { [DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds() }`;
    const r = spawnSync(ps, ["-NoProfile", "-NonInteractive", "-Command", cmd], {
      encoding: "utf8",
      windowsHide: true,
    });
    const n = Number(String(r.stdout ?? "").trim());
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }
  const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  const t = Date.parse(String(r.stdout ?? "").trim());
  return Number.isFinite(t) ? t : undefined;
}

// ------------------------------------------------------------------ item 6: process trees

export interface Tree {
  /** depth 2 = the top process the test started, 1 = its child, 0 = the grandchild. */
  top: number;
  mid: number;
  leaf: number;
  pidDir: string;
}

/** Starts T23's `tree.mjs` with depth 2 (children `detached`, out of Node's job object); waits for 3 pids. */
export async function startTree(cwd: string): Promise<Tree> {
  const pidDir = join(cwd, "pids");
  const child = spawn(process.execPath, [join(T23_FIXTURES, "tree.mjs"), pidDir, "2"], {
    cwd,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  const pidOf = (d: number) => {
    const f = join(pidDir, `${d}.pid`);
    return existsSync(f) ? Number(readFileSync(f, "utf8")) : 0;
  };
  const end = Date.now() + 20_000;
  while (!(pidOf(0) > 0 && pidOf(1) > 0 && pidOf(2) > 0)) {
    if (Date.now() > end) throw new Error("tree.mjs did not start 3 processes in 20 s");
    await new Promise((r) => setTimeout(r, 50));
  }
  return { top: pidOf(2), mid: pidOf(1), leaf: pidOf(0), pidDir };
}

/** Kills one process only (no tree) and waits until it is gone. */
export async function killOne(pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
  const end = Date.now() + 10_000;
  while (isAlive(pid)) {
    if (Date.now() > end) throw new Error(`pid ${pid} did not exit`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** The system `taskkill /PID <pid> /T /F` the T23 runner uses today (Windows only). */
export function taskkillTree(pid: number): void {
  const exe = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  spawnSync(exe, ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
}
