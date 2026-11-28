// T23 acceptance helpers (not a test file). Written by the independent tester before any T23 code exists.
// Developers never edit this file. The expected API is in README.md next to this file.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

// ------------------------------------------------------------------ the API under test (loaded by URL)

export interface CommandRequest {
  name: string;
  command: string;
  cwd: string;
  signal?: AbortSignal;
}
export interface CommandResult {
  exitCode: number;
  log: string;
  durationMs: number;
}
export type RunCommand = (req: CommandRequest) => Promise<CommandResult>;

export interface ExecApi {
  runCommand: RunCommand;
  splitCommand: (command: string) => string[];
}

/**
 * Root the modules under test load from: the repo, or (tester only, for stub and mutation proofs) a copy named
 * by T23_SRC_ROOT. Developers never set it.
 */
export const SRC_ROOT = process.env.T23_SRC_ROOT || REPO;

export async function load(...segments: string[]): Promise<Record<string, unknown>> {
  const url = pathToFileURL(join(SRC_ROOT, ...segments)).href;
  return (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
}

/** Loads src/runtime/exec.ts by URL so this red-first suite type-checks before T23 exists. */
export async function loadExec(): Promise<ExecApi> {
  const mod = await load("src", "runtime", "exec.ts");
  if (typeof mod.runCommand !== "function") {
    throw new Error("src/runtime/exec.ts does not export runCommand (T23 not implemented yet)");
  }
  if (typeof mod.splitCommand !== "function") {
    throw new Error("src/runtime/exec.ts does not export splitCommand (T23 not implemented yet)");
  }
  return mod as unknown as ExecApi;
}

export const loadRuntimeIndex = () => load("src", "runtime", "index.ts");
export const loadObjectsModule = () => load("src", "runtime", "objects.ts");

// ------------------------------------------------------------------ temp dirs (with a space, like the owner's)

const temps: string[] = [];
export function tempDir(label = "ultron T23 "): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), label)));
  temps.push(dir);
  return dir;
}
export function cleanTemps(): void {
  for (const d of temps.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // a process we could not kill may still hold a file; the OS temp cleanup gets it later
    }
  }
}

/** A temp cwd holding copies of the fixture scripts, so commands can name them without paths. */
export function fixtureCwd(label?: string): string {
  const dir = tempDir(label);
  for (const f of readdirSync(FIXTURES)) copyFileSync(join(FIXTURES, f), join(dir, f));
  return dir;
}

// ------------------------------------------------------------------ results

/** The runner's `log` may be the captured text or a path to a log file; returns the text either way. */
export function readLog(log: unknown): string {
  if (typeof log !== "string") throw new Error(`log is not a string: ${String(log)}`);
  if (isAbsolute(log) && !log.includes("\n") && existsSync(log) && statSync(log).isFile()) {
    return readFileSync(log, "utf8");
  }
  return log;
}

export type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown } | { ok: "timeout" };

/** Settles `p`, or reports "timeout" after `ms` (so a hung runner fails the test instead of hanging it). */
export function settleWithin<T>(p: Promise<T>, ms: number): Promise<Settled<T>> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ ok: "timeout" }), ms);
    p.then(
      (value) => {
        clearTimeout(t);
        resolve({ ok: true, value });
      },
      (error: unknown) => {
        clearTimeout(t);
        resolve({ ok: false, error });
      },
    );
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Polls `check` every 50 ms until it returns true or `ms` passes; returns the last answer. */
export async function waitUntil(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (check()) return true;
    if (Date.now() > end) return false;
    await sleep(50);
  }
}

// ------------------------------------------------------------------ processes

/** True when a process with this pid exists (EPERM means it exists but is not ours). */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}

/** Pids written by tree.mjs into `pidDir` (`<depth>.pid` files), keyed by depth. */
export function treePids(pidDir: string): Map<number, number> {
  const out = new Map<number, number>();
  if (!existsSync(pidDir)) return out;
  for (const f of readdirSync(pidDir)) {
    const m = /^(\d+)\.pid$/.exec(f);
    if (!m) continue;
    const pid = Number(readFileSync(join(pidDir, f), "utf8"));
    if (Number.isSafeInteger(pid) && pid > 0) out.set(Number(m[1]), pid);
  }
  return out;
}

/** Best-effort kill of leftovers so a failing test does not leak processes into the machine. */
export function killAll(pids: Iterable<number>): void {
  for (const pid of pids) {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    }
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

/** A pid that existed a moment ago and is gone now (a node process that ran and exited). */
export function deadPid(): number {
  const r = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
  if (typeof r.pid !== "number" || r.pid <= 0) throw new Error("could not get a pid");
  if (isAlive(r.pid)) throw new Error(`pid ${r.pid} was reused at once; rerun`);
  return r.pid;
}

/** A live node process unrelated to ultron (fixtures/sleeper.mjs). Kill it with `stop()`. */
export function liveProcess(): { pid: number; child: ChildProcess; stop: () => void } {
  const child = spawn(process.execPath, [join(FIXTURES, "sleeper.mjs")], { stdio: "ignore", windowsHide: true });
  const pid = child.pid;
  if (typeof pid !== "number") throw new Error("sleeper did not start");
  return {
    pid,
    child,
    stop: () => {
      child.kill("SIGKILL");
    },
  };
}

// ------------------------------------------------------------------ lock dirs (README: lock format)

export const HOUR_AGO = () => new Date(Date.now() - 60 * 60_000);

/**
 * Plants `.agents/<cls>/.lock-<id lower case>/`. `owner` is the owner.json content: an object is written as
 * JSON, a string as is, `null` writes no owner.json. `old` backdates the folder and the file by one hour.
 */
export function plantLock(root: string, cls: string, id: string, owner: unknown, old = false): string {
  const lock = join(root, ".agents", cls, `.lock-${id.toLowerCase()}`);
  mkdirSync(lock, { recursive: true });
  const file = join(lock, "owner.json");
  if (owner !== null) writeFileSync(file, typeof owner === "string" ? owner : JSON.stringify(owner), "utf8");
  if (old) {
    const t = HOUR_AGO();
    if (owner !== null) utimesSync(file, t, t);
    utimesSync(lock, t, t);
  }
  return lock;
}

export const lockNames = (classDir: string): string[] =>
  existsSync(classDir) ? readdirSync(classDir).filter((n) => n.startsWith(".lock-")) : [];

export function codeOf(e: unknown): unknown {
  return typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
}
