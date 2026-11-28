// runtime/exec (spec 4 Bash row, 5.4, decision 30; T23): the default command runner for agent `commands:`.
// No shell: the command string is split into argv, the executable is resolved by the runtime (PATH, and on
// Windows PATHEXT), and it is spawned in `req.cwd`. Windows .cmd/.bat shims need cmd.exe; they run through
// `cmd.exe /d /s /c` with every argument quoted, and any argument cmd could still interpret is refused first
// (plan.md Decisions). An aborted signal kills the whole process tree. No git or network here.
import { type ChildProcess, spawn } from "node:child_process";
import { statSync } from "node:fs";
import { delimiter, extname, isAbsolute, join, resolve } from "node:path";
import type { CommandResult, RunCommand } from "../session/ultron-mcp.js";
import { acquireSnapshotHelper, descendantsIn, listProcesses, releaseSnapshotHelper } from "./procs.js";

/** Bytes of combined stdout/stderr kept (the tail); older output is dropped with a note. */
export const LOG_TAIL_BYTES = 1024 * 1024;
/** After the process exits, wait this long for leftover holders of its pipes before settling. */
const CLOSE_GRACE_MS = 2_000;
const RUNNABLE_EXTS = [".com", ".exe", ".bat", ".cmd"];
const CR = String.fromCodePoint(0x0d);
const LF = String.fromCodePoint(0x0a);
/** cmd.exe expands or interprets these even inside double quotes (or they would end the quoting). */
const CMD_UNSAFE = ["%", "!", "^", "&", "|", "<", ">", '"', CR, LF];

/** Splits on runs of spaces and tabs; `"` groups and is removed; backslashes are literal. */
export function splitCommand(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inToken = false;
  let quoted = false;
  for (const ch of command) {
    if (ch === '"') {
      quoted = !quoted;
      inToken = true;
    } else if (!quoted && (ch === " " || ch === "\t")) {
      if (inToken) out.push(cur);
      cur = "";
      inToken = false;
    } else {
      cur += ch;
      inToken = true;
    }
  }
  if (inToken) out.push(cur);
  return out;
}

function envGet(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * The file `name` runs, or undefined. A name with a path separator resolves against `cwd`; a bare name is
 * searched on PATH only (never the cwd, so a workspace file cannot shadow a tool). Windows tries PATHEXT,
 * limited to .com/.exe/.bat/.cmd; a name that already ends in one of those is tried as is.
 */
export function resolveExecutable(
  name: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (name === "") return undefined;
  const win = platform === "win32";
  const hasSep = name.includes("/") || (win && name.includes("\\"));
  const dirs = hasSep || isAbsolute(name) ? [""] : (envGet(env, "PATH") ?? "").split(win ? ";" : delimiter);
  const exts = win
    ? (envGet(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .map((e) => e.trim().toLowerCase())
        .filter((e) => RUNNABLE_EXTS.includes(e))
    : [];
  const own = extname(name).toLowerCase();
  for (const d of dirs) {
    if (!hasSep && !isAbsolute(name) && d.trim() === "") continue;
    const base = d === "" ? resolve(cwd, name) : resolve(d.replace(/^"(.*)"$/, "$1"), name);
    if (!win) {
      if (isFile(base)) return base;
      continue;
    }
    if (RUNNABLE_EXTS.includes(own) && isFile(base)) return base;
    for (const e of exts) if (isFile(base + e)) return base + e;
  }
  return undefined;
}

function cmdArg(a: string): string {
  const bad = CMD_UNSAFE.find((c) => a.includes(c));
  if (bad !== undefined) {
    const shown = bad === CR ? "CR" : bad === LF ? "LF" : bad;
    throw new Error(`argument ${JSON.stringify(a)}: "${shown}" cannot be passed safely to a .cmd/.bat file`);
  }
  return `"${a.replace(/(\\+)$/, "$1$1")}"`;
}

/** The verbatim cmd.exe argument string that runs a .cmd/.bat `file` with `args` (throws on unsafe text). */
export function cmdLine(file: string, args: string[]): string {
  return `/d /s /c "${[file, ...args].map(cmdArg).join(" ")}"`;
}

export function systemExe(name: string): string {
  const root = envGet(process.env, "SystemRoot") ?? "C:\\Windows";
  return join(root, "System32", name);
}

/**
 * Every live descendant of `pid` by parent pid, at call time (decision 41). Not `pid` itself; `[]` when it has
 * none or the process list cannot be read.
 */
export async function snapshotTree(pid: number): Promise<number[]> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return [];
  return descendantsIn(await listProcesses(), pid);
}

const okPid = (p: unknown): p is number => typeof p === "number" && Number.isSafeInteger(p) && p > 0;

/**
 * Kills `pid`, its tree, and every pid in `snapshot` (taken first when not given), so a grandchild whose
 * parent exits during the kill still dies. Windows: one `taskkill /T /F` naming every pid. POSIX: SIGKILL to
 * the group and to each pid. A parent that exited before the snapshot leaves an orphan (job objects deferred).
 */
export async function killTree(pid: number, snapshot?: number[]): Promise<void> {
  const snap = Array.isArray(snapshot) ? snapshot : await snapshotTree(pid);
  const victims = [...new Set([pid, ...snap].filter(okPid))];
  if (victims.length === 0) return;
  if (process.platform === "win32") {
    await new Promise<void>((done) => {
      const k = spawn(systemExe("taskkill.exe"), ["/T", "/F", ...victims.flatMap((p) => ["/PID", String(p)])], {
        stdio: "ignore",
        windowsHide: true,
      });
      k.on("error", () => done());
      k.on("close", () => done());
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // not a group leader, or already gone
  }
  for (const p of victims) {
    try {
      process.kill(p, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

/** Keeps the last LOG_TAIL_BYTES of output. */
class Tail {
  private chunks: Buffer[] = [];
  private size = 0;
  private dropped = 0;
  add(b: Buffer): void {
    this.chunks.push(b);
    this.size += b.length;
    while (this.size > LOG_TAIL_BYTES && this.chunks.length > 0) {
      const first = this.chunks[0] as Buffer;
      const over = this.size - LOG_TAIL_BYTES;
      if (first.length <= over) {
        this.chunks.shift();
        this.size -= first.length;
        this.dropped += first.length;
      } else {
        this.chunks[0] = first.subarray(over);
        this.size -= over;
        this.dropped += over;
      }
    }
  }
  text(): string {
    const body = Buffer.concat(this.chunks).toString("utf8");
    return this.dropped > 0 ? `[... ${this.dropped} bytes dropped ...]\n${body}` : body;
  }
}

const NDC = "NoDefaultCurrentDirectoryInExePath";

/**
 * The child's env: the caller's, except that on Windows `NoDefaultCurrentDirectoryInExePath=1` is always set
 * (any spelling the caller had is removed first), so cmd.exe and CreateProcess inside a .cmd shim never run a
 * tool planted in the cwd (an agent can write there). Round 2, tester advisory.
 */
export function childEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (platform === "win32" && k.toUpperCase() === NDC.toUpperCase()) continue;
    out[k] = v;
  }
  if (platform === "win32") out[NDC] = "1";
  return out;
}

const aborted = (name: string) => new Error(`command "${name}" was aborted; its process tree was killed`);

/** The default `RunCommand` (T10 signature): argv spawn in `req.cwd`, no shell, tree kill on abort. */
export const runCommand: RunCommand = (req) =>
  new Promise<CommandResult>((resolvePromise, reject) => {
    const { name, cwd, signal } = req;
    if (signal?.aborted) return reject(aborted(name));
    const argv = splitCommand(typeof req.command === "string" ? req.command : "");
    const exe = argv[0];
    if (exe === undefined || exe.trim() === "") return reject(new Error(`command "${name}" is empty`));
    const file = resolveExecutable(exe, cwd);
    if (file === undefined) return reject(new Error(`command "${name}": executable "${exe}" was not found`));
    const args = argv.slice(1);
    const win = process.platform === "win32";
    const viaCmd = win && [".cmd", ".bat"].includes(extname(file).toLowerCase());
    let child: ChildProcess;
    const started = Date.now();
    try {
      const common = {
        cwd,
        env: childEnv(process.env, process.platform),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
      };
      child = viaCmd
        ? spawn(systemExe("cmd.exe"), [cmdLine(file, args)], { ...common, windowsVerbatimArguments: true })
        : spawn(file, args, { ...common, shell: false, detached: !win });
    } catch (e) {
      return reject(new Error(`command "${name}" (${exe}) could not start: ${(e as Error).message}`));
    }
    const tail = new Tail();
    child.stdout?.on("data", (b: Buffer) => tail.add(b));
    child.stderr?.on("data", (b: Buffer) => tail.add(b));
    let done = false;
    let killing: Promise<void> | undefined;
    let exitCode: number | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    // Windows, abortable commands only: the one shared process-list helper loads while the command runs, so
    // the abort-time snapshot is instant. A command with no signal can never be aborted and takes none.
    const helper = win && signal ? acquireSnapshotHelper() : undefined;
    let released = false;
    const release = () => {
      if (helper && !released) {
        released = true;
        releaseSnapshotHelper();
      }
    };
    const onAbort = () => {
      if (done || typeof child.pid !== "number") return;
      const pid = child.pid;
      // The snapshot is taken now, at abort time, before taskkill (decision 41). POSIX: `ps` is fast. Windows:
      // from the ready helper; if it is still loading (a short timeout, a busy machine), killing at once wins
      // over waiting for a snapshot, so this falls back to `taskkill /T` alone (T23).
      if (!helper) killing = killTree(pid);
      else if (helper.ready) killing = helper.take().then((list) => killTree(pid, descendantsIn(list, pid)));
      else killing = killTree(pid, []);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      signal?.removeEventListener("abort", onAbort);
      if (killing) killing.finally(release);
      else release();
      child.stdout?.destroy();
      child.stderr?.destroy();
      const settle = () => {
        if (err) return reject(err);
        if (signal?.aborted && killing) return reject(aborted(name));
        resolvePromise({ exitCode: exitCode ?? 1, log: tail.text(), durationMs: Date.now() - started });
      };
      if (killing) killing.then(settle, settle);
      else settle();
    };
    child.on("error", (e) => {
      finish(new Error(`command "${name}" (${exe}) could not run: ${e.message}`));
    });
    child.on("exit", (code, sig) => {
      exitCode = typeof code === "number" ? code : sig ? 128 : 1;
      graceTimer = setTimeout(() => finish(), CLOSE_GRACE_MS);
    });
    child.on("close", (code, sig) => {
      if (exitCode === null) exitCode = typeof code === "number" ? code : sig ? 128 : 1;
      finish();
    });
  });
