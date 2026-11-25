// Program-level `exec(cmd, cwd, timeout)` (spec 5.4, 6.2 Exec row). Program code only: agents never reach this
// runner (their `commands:` go through the SessionManager's `runCommand`, T10/T23). Never a shell: the command
// is split into argv and spawned directly, so metacharacters reach the process as plain args.
// `execArgv` and `spawnExec` are the one place to switch to T23's `splitCommand`/`runCommand` after the merge.
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, openSync, readdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isPlainObject, programError } from "./values.js";

export interface ExecResult {
  exitCode: number;
  /** Absolute path of `<runDir>/exec/<n>.log`. */
  log: string;
  durationMs: number;
}

export const DEFAULT_EXEC_TIMEOUT_MS = 20 * 60_000;
/** Exit code reported when the timeout killed the command (as GNU `timeout`). */
export const TIMEOUT_EXIT = 124;
/** Exit code reported when the command could not start (missing binary, bad cwd). */
export const SPAWN_FAILED_EXIT = 127;
const MAX_TIMEOUT_MS = 24 * 3_600_000;
const EXEC_ARGS = new Set(["cmd", "cwd", "timeout"]);

/** Whitespace split, no quoting (T23's `splitCommand` replaces this). */
export function execArgv(cmd: string): string[] {
  const argv = cmd.split(/\s+/).filter((s) => s.length > 0);
  if (argv.length === 0) throw programError("exec: cmd is empty.");
  return argv;
}

/** `500ms`, `30s`, `20m`, `1h`: a positive whole number and a unit. */
export function parseTimeout(t: string): number {
  const m = /^([0-9]{1,9})(ms|s|m|h)$/.exec(t);
  const n = Number(m?.[1]);
  if (!m || !Number.isSafeInteger(n) || n <= 0) {
    throw programError(`exec: timeout ${JSON.stringify(t)} is not like "30s", "20m", "500ms" or "1h".`);
  }
  const ms = n * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as const)[m[2] as "ms" | "s" | "m" | "h"];
  if (ms > MAX_TIMEOUT_MS) throw programError(`exec: timeout ${t} is longer than 24h.`);
  return ms;
}

export interface ExecRequest {
  argv: string[];
  cwd: string;
  timeoutMs: number;
}

/** Checks `exec`'s named args before anything spawns. A relative `cwd` resolves against `base`. */
export function execRequest(args: Record<string, unknown>, base: string): ExecRequest {
  if (!isPlainObject(args)) throw programError("exec: args must be named.");
  for (const k of Object.keys(args)) {
    if (!EXEC_ARGS.has(k)) {
      throw programError(`exec: unknown option ${JSON.stringify(k)}; exec takes only cmd, cwd and timeout.`);
    }
  }
  const { cmd, cwd, timeout } = args;
  if (typeof cmd !== "string") throw programError('exec: cmd must be text, e.g. exec(cmd: "node --test").');
  if (cwd !== undefined && typeof cwd !== "string") throw programError("exec: cwd must be text.");
  if (timeout !== undefined && typeof timeout !== "string") throw programError("exec: timeout must be text.");
  const argv = execArgv(cmd);
  const dir = cwd === undefined || cwd === "" ? base : isAbsolute(cwd) ? cwd : resolve(base, cwd);
  return { argv, cwd: dir, timeoutMs: timeout === undefined ? DEFAULT_EXEC_TIMEOUT_MS : parseTimeout(timeout) };
}

/** Opens a new `<runDir>/exec/<n>.log` exclusively (never overwrites another exec's log). */
function openLog(runDir: string): { path: string; fd: number } {
  const dir = join(runDir, "exec");
  mkdirSync(dir, { recursive: true });
  let n = readdirSync(dir).filter((f) => f.endsWith(".log")).length + 1;
  for (;;) {
    const path = join(dir, `${n}.log`);
    try {
      return { path, fd: openSync(path, "wx") };
    } catch (e) {
      if ((e as { code?: unknown }).code !== "EEXIST") throw e;
      n++;
    }
  }
}

/** Kills the process and its children: `taskkill /T /F` on Windows, the process group elsewhere. */
function killTree(pid: number | undefined, fallback: () => void): void {
  if (pid === undefined) {
    fallback();
    return;
  }
  try {
    if (process.platform === "win32") {
      const k = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
      k.on("error", fallback);
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    fallback();
  }
}

/** Spawns argv with no shell, streams stdout and stderr to the log, enforces the timeout. */
export function spawnExec(req: ExecRequest, runDir: string): Promise<ExecResult> {
  const { path, fd } = openLog(runDir);
  const out = createWriteStream("", { fd, autoClose: true });
  out.write(`# exec ${req.argv.join(" ")}\n# cwd ${req.cwd}\n`);
  const started = Date.now();
  return new Promise<ExecResult>((done) => {
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number, note?: string) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (note) out.write(`\n# ${note}\n`);
      const durationMs = Date.now() - started;
      out.end(() => done({ exitCode: code, log: path, durationMs }));
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(req.argv[0] as string, req.argv.slice(1), {
        cwd: req.cwd,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      finish(SPAWN_FAILED_EXIT, `could not start: ${(e as Error).message}`);
      return;
    }
    child.stdout?.on("data", (d: Buffer) => out.write(d));
    child.stderr?.on("data", (d: Buffer) => out.write(d));
    child.on("error", (e) => finish(SPAWN_FAILED_EXIT, `could not start: ${e.message}`));
    child.on("close", (code, signal) => {
      if (timedOut) finish(TIMEOUT_EXIT, `killed after the ${req.timeoutMs} ms timeout`);
      else finish(code ?? 1, signal ? `ended by signal ${signal}` : undefined);
    });
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid, () => child.kill("SIGKILL"));
      // If the kill never produces a `close` (a wedged process), stop waiting anyway.
      setTimeout(
        () => finish(TIMEOUT_EXIT, `killed after the ${req.timeoutMs} ms timeout (no exit seen)`),
        5000,
      ).unref();
    }, req.timeoutMs);
  });
}
