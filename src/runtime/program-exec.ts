// Program-level `exec(cmd, cwd, timeout)` (spec 5.4, 6.2 Exec row). Program code only: agents never reach this
// runner (their `commands:` go through the SessionManager's `runCommand`, T10/T23). It uses T23's
// `splitCommand`/`runCommand` (src/runtime/exec.ts), so program and agent commands split, resolve and spawn
// the same way: never a shell for plain executables, metacharacters reach the process as plain args.
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { canonical, isWithin } from "../guard/paths.js";
import { runCommand, splitCommand } from "./exec.js";
import { isPlainObject, programError } from "./values.js";

export interface ExecResult {
  exitCode: number;
  /** Absolute path of `<runDir>/exec/<n>.log`. */
  log: string;
  durationMs: number;
  /** With `report: "node-test"` (decision 50): the verdict of nodeTestVerdict, and the summary's test count. */
  passed?: boolean;
  tests?: number;
}

export const DEFAULT_EXEC_TIMEOUT_MS = 20 * 60_000;
/** Exit code reported when the timeout killed the command (as GNU `timeout`). */
export const TIMEOUT_EXIT = 124;
/** Exit code reported when the command could not start (missing binary, bad cwd). */
export const SPAWN_FAILED_EXIT = 127;
const MAX_TIMEOUT_MS = 24 * 3_600_000;
const EXEC_ARGS = new Set(["cmd", "cwd", "timeout", "under", "files", "report"]);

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
  /** The command text as written; T23's `runCommand` splits it the same way as `argv`. */
  command: string;
  argv: string[];
  cwd: string;
  timeoutMs: number;
  /** Decision 50: judge the run by node --test's TAP summary too (ExecResult.passed). */
  report?: "node-test";
}

/** Checks `exec`'s named args before anything spawns. A relative `cwd` resolves against `base`. */
export function execRequest(args: Record<string, unknown>, base: string): ExecRequest {
  if (!isPlainObject(args)) throw programError("exec: args must be named.");
  for (const k of Object.keys(args)) {
    if (!EXEC_ARGS.has(k)) {
      throw programError(
        `exec: unknown option ${JSON.stringify(k)}; exec takes only cmd, cwd, timeout, under, files and report.`,
      );
    }
  }
  const { cmd, cwd, timeout } = args;
  if (typeof cmd !== "string") throw programError('exec: cmd must be text, e.g. exec(cmd: "node --test").');
  if (cwd !== undefined && typeof cwd !== "string") throw programError("exec: cwd must be text.");
  if (timeout !== undefined && typeof timeout !== "string") throw programError("exec: timeout must be text.");
  const argv = splitCommand(cmd);
  if (argv.length === 0 || (argv[0] ?? "").trim() === "") throw programError("exec: cmd is empty.");
  const dir = cwd === undefined || cwd === "" ? base : isAbsolute(cwd) ? cwd : resolve(base, cwd);
  const files = narrowFiles(args.under, args.files, dir);
  const report = args.report;
  if (report !== undefined && report !== "node-test") {
    throw programError(`exec: report ${JSON.stringify(report)} is not known; the only report is "node-test".`);
  }
  // Decision 50: with report "node-test" the runner adds the TAP reporter, so the result can count real tests.
  const extra = report === "node-test" ? [TAP_FLAG, ...files] : files;
  const req: ExecRequest = {
    command: extra.length === 0 ? cmd : [cmd, ...extra].join(" "),
    argv: [...argv, ...extra],
    cwd: dir,
    timeoutMs: timeout === undefined ? DEFAULT_EXEC_TIMEOUT_MS : parseTimeout(timeout),
  };
  if (report === "node-test") req.report = "node-test";
  return req;
}

const TAP_FLAG = "--test-reporter=tap";

export interface NodeTestVerdict {
  /** Exit 0, a TAP summary with at least one test, no failure, and no test file that ended without its tests. */
  passed: boolean;
  /** `# tests N` of the summary (0 when there is none). */
  tests: number;
  /** Why it did not pass ("" when it did). */
  why: string;
}

function lastCount(log: string, name: string): number | undefined {
  const all = [...log.matchAll(new RegExp(`^# ${name} (\\d+)\\s*$`, "gm"))];
  const m = all[all.length - 1];
  return m ? Number(m[1]) : undefined;
}

/**
 * Decision 50: a node --test run passes only when it exits 0 and its TAP summary reports at least one test and no
 * failure. A test file that ended before reporting its tests (for example `process.exit(0)` in the code it loads)
 * shows up as one top-level test named after the file: that is not a pass either.
 */
export function nodeTestVerdict(exitCode: number, log: string, cwd: string): NodeTestVerdict {
  const tests = lastCount(log, "tests");
  const pass = lastCount(log, "pass");
  const fail = lastCount(log, "fail");
  const no = (why: string): NodeTestVerdict => ({ passed: false, tests: tests ?? 0, why });
  if (exitCode !== 0) return no(`node --test exited ${exitCode}`);
  if (tests === undefined || pass === undefined || fail === undefined) return no("no node --test TAP summary");
  if (tests === 0 || pass === 0) return no("node --test ran no tests");
  if (fail > 0) return no(`${fail} test(s) failed`);
  for (const m of log.matchAll(/^ok \d+ - (.+?)\s*$/gm)) {
    const name = (m[1] as string).replace(/\\\\/g, "\\");
    if (/\.[cm]?[jt]s$/.test(name) && existsSync(resolve(cwd, name))) {
      return no(`test file ${name} ended without reporting its tests`);
    }
  }
  return { passed: true, tests, why: "" };
}

/**
 * T17 round 2 (decision 49, L10): `files` narrows an owner-written command to some files, which may come from an
 * agent (a TaskList). Each must be a plain relative path (no leading `-`, no spaces) that resolves inside
 * `<cwd>/<under>`, where `under` is a relative folder inside cwd chosen by the program. The command itself never
 * comes from an agent.
 */
function narrowFiles(under: unknown, files: unknown, cwd: string): string[] {
  if (under === undefined && files === undefined) return [];
  if (typeof under !== "string" || under === "" || isAbsolute(under)) {
    throw programError('exec: files needs under, a folder relative to cwd (e.g. under: "tests").');
  }
  const root = canonical(cwd, ".");
  const folder = canonical(cwd, under);
  if (!root.ok || !folder.ok || !isWithin(folder.key, root.key)) {
    throw programError(`exec: under ${JSON.stringify(under)} is not a folder inside cwd.`);
  }
  if (files === undefined) return [];
  if (!Array.isArray(files)) throw programError("exec: files must be a list of paths.");
  return files.map((f) => {
    if (typeof f !== "string" || f === "" || f.startsWith("-") || /\s/.test(f) || isAbsolute(f)) {
      throw programError(`exec: file ${JSON.stringify(f)} must be a plain relative path.`);
    }
    const c = canonical(cwd, f);
    if (!c.ok || !isWithin(c.key, folder.key) || c.key === folder.key) {
      throw programError(`exec: file ${JSON.stringify(f)} is not inside ${under}.`);
    }
    return f;
  });
}

/** Writes a new `<runDir>/exec/<n>.log` exclusively (never overwrites another exec's log). */
function writeLog(runDir: string, text: string): string {
  const dir = join(runDir, "exec");
  mkdirSync(dir, { recursive: true });
  let n = readdirSync(dir).filter((f) => f.endsWith(".log")).length + 1;
  for (;;) {
    const path = join(dir, `${n}.log`);
    try {
      writeFileSync(path, text, { encoding: "utf8", flag: "wx" });
      return path;
    } catch (e) {
      if ((e as { code?: unknown }).code !== "EEXIST") throw e;
      n++;
    }
  }
}

/** How long to wait for T23's runner to settle after the timeout aborted it (its tree kill). */
const ABORT_GRACE_MS = 10_000;

/**
 * Runs the command through T23's `runCommand` (executable resolution on PATH only, `.cmd` shims through
 * `cmd.exe` with metacharacter refusal, tree kill on abort; never a shell for plain executables), enforces the
 * timeout by aborting it, and writes its output to the log file. A command that cannot start (missing binary,
 * refused argument) gives exit 127 with the reason in the log; a timeout gives 124.
 */
export async function spawnExec(req: ExecRequest, runDir: string): Promise<ExecResult> {
  const started = Date.now();
  const stop = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const run = runCommand({ name: "exec", command: req.command, cwd: req.cwd, signal: stop.signal });
  run.catch(() => {});
  const wedged = new Promise<"wedged">((done) => {
    timer = setTimeout(() => {
      timedOut = true;
      stop.abort();
      grace = setTimeout(() => done("wedged"), ABORT_GRACE_MS);
    }, req.timeoutMs);
  });
  let exitCode: number;
  let body: string;
  let note: string | undefined;
  try {
    const r = await Promise.race([run, wedged]);
    if (r === "wedged") {
      exitCode = TIMEOUT_EXIT;
      body = "";
      note = `killed after the ${req.timeoutMs} ms timeout (no exit seen)`;
    } else {
      exitCode = r.exitCode;
      body = r.log;
    }
  } catch (e) {
    body = "";
    if (timedOut) {
      exitCode = TIMEOUT_EXIT;
      note = `killed after the ${req.timeoutMs} ms timeout`;
    } else {
      exitCode = SPAWN_FAILED_EXIT;
      note = `could not start: ${e instanceof Error ? e.message : String(e)}`;
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (grace !== undefined) clearTimeout(grace);
  }
  const header = `# exec ${req.argv.join(" ")}
# cwd ${req.cwd}
`;
  const log = writeLog(
    runDir,
    `${header}${body}${
      note
        ? `
# ${note}
`
        : ""
    }`,
  );
  const out: ExecResult = { exitCode, log, durationMs: Date.now() - started };
  if (req.report === "node-test") {
    const v = nodeTestVerdict(exitCode, body, req.cwd);
    out.passed = v.passed;
    out.tests = v.tests;
    if (!v.passed) appendFileSync(log, `# not passed: ${v.why}\n`, "utf8");
  }
  return out;
}
