// T16 CLI (spec 5.5): `ultron check | build | run | resume | objects`. `main` returns the exit code; it never
// throws and never calls process.exit (bin.ts does). The project root is the cwd. Output is plain text: `run:`,
// `escalation:` and `result:` lines on stdout, errors on stderr. Design: sdlc/v0/tasks/T16/plan.md.
// T35: help and version, file problems and the first-run checks as two plain lines (sdlc/v0/tasks/T35/plan.md).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { logLine } from "../chars.js";
import { writeBuild } from "../compiler/index.js";
import { type EscalationResult, type Escalator, isResolved } from "../escalation/index.js";
import type { WriteClaims } from "../guard/index.js";
import {
  type NativeRegistry,
  type ObjectRef,
  type RunOutcome,
  type RunResult,
  resumeRun,
  startRun,
  UltronError,
} from "../runtime/index.js";
import type { AgentDriver, FakeStep, SessionRunner } from "../session/index.js";
import { type Command, type CommandName, FileProblem, parseArgv, type RunFlags, UsageError } from "./args.js";
import { checkModule } from "./checker.js";
import { EXIT, errorLine, exitCodeOf, gatePauseOf } from "./exit.js";
import { loadFixtures } from "./fixtures.js";
import { helpFor } from "./help.js";
import { type OutStream, plainWriter, resultLine } from "./output.js";
import { type Built, type CheckFn, CORE_PATH, loadProject, resolveSource } from "./project.js";
import { limitsOf, newRunId, readRunRecord, runDirOf, wire, writeRunRecord } from "./run.js";
import {
  billingProblem,
  billingVars,
  canStartSession,
  checkNodeVersion,
  LOGIN_TIMEOUT_MS,
  type LoginProbeFn,
  loginProblem,
  type Problem,
  probeClaudeLogin,
} from "./setup.js";

const VERSION = readVersion();
const COMMAND_NAMES: readonly CommandName[] = ["check", "build", "run", "resume", "objects"];
/** The one advice line after "the file has no program to run." (the same for every file). */
const NO_PROGRAM_ADVICE = "Add a program block to it (see examples/hello.ult), or run a file that has one.";

function readVersion(): string {
  try {
    // package.json sits next to std/ (CORE_PATH is <package>/std/core.ult), in the repo and in an installed copy.
    const file = join(dirname(CORE_PATH), "..", "package.json");
    const pkg = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export type { OutStream } from "./output.js";
export type { CheckDiagnostic, CheckFn } from "./project.js";

export interface CliIO {
  stdout: OutStream;
  stderr: OutStream;
  /** HumanGate input. */
  stdin: NodeJS.ReadableStream;
  /** The project root: `.agents/`, `.ultron/build/` and `.ultron/runs/` live here. */
  cwd: string;
  /** NO_COLOR and friends (output is always plain), and JIRA_* for a JiraEscalator. */
  env: Record<string, string | undefined>;
}

export interface ResumeRequest {
  runId: string;
  root: string;
  /** `<root>/.ultron/runs/<runId>`. */
  runDir: string;
  /** The SessionManager the CLI built (driver, runCommand, plan check). */
  runner: SessionRunner;
  allowApiKey: boolean;
  binds: Record<string, string>;
  /** Extras for T12 (optional): the run's limits, the rebuilt program and classes, the gates and escalators. */
  limits?: { maxSteps?: number; maxCallDepth?: number };
  build?: Built;
  natives?: NativeRegistry;
  escalators?: Record<string, (target: ObjectRef) => Escalator>;
  /** T13 write claims, the same table as the runner's (T17 round 2). */
  claims?: WriteClaims;
}

export interface ResumeOutcome {
  value: unknown;
  escalations: EscalationResult[];
}

export interface CliDeps {
  /** Builds the real-SDK driver (default: SdkDriver). Never called with `--driver fake`. */
  sdkDriver?: (o: { allowApiKey: boolean }) => AgentDriver;
  /** T12's resume (default: `journalResume`). Rejects like runProgram: a UltronError (kind) or a GatePaused. */
  resume?: (r: ResumeRequest) => Promise<ResumeOutcome | RunResult>;
  /** T03's checker (default: `checkModule`, the real one, T28). Tests may inject their own. */
  check?: CheckFn;
  /**
   * T35: the login probe (`claude` on PATH, then `claude auth status --json`). Default: `probeClaudeLogin`, except
   * when `sdkDriver` is injected: then the `claude` and login checks are skipped unless a probe is given too.
   */
  probeLogin?: LoginProbeFn;
  /** T35: the Node version to check (default: `process.version`). */
  nodeVersion?: string;
}

type Writer = ReturnType<typeof plainWriter>;

interface Ctx {
  io: CliIO;
  out: Writer;
  err: Writer;
  deps: CliDeps;
}

export async function main(argv: string[], io: Partial<CliIO> = {}, deps: CliDeps = {}): Promise<number> {
  const full: CliIO = {
    stdout: io.stdout ?? process.stdout,
    stderr: io.stderr ?? process.stderr,
    stdin: io.stdin ?? process.stdin,
    cwd: io.cwd ?? process.cwd(),
    env: io.env ?? process.env,
  };
  const ctx: Ctx = { io: full, out: plainWriter(full.stdout), err: plainWriter(full.stderr), deps };
  const args = Array.isArray(argv) ? argv.map(String) : [];
  try {
    const command = parseArgv(args);
    if (command.cmd === "help") {
      ctx.out.line(helpFor(command.topic));
      return EXIT.ok;
    }
    if (command.cmd === "version") {
      ctx.out.line(`ultron ${VERSION}`);
      return EXIT.ok;
    }
    const old = checkNodeVersion(deps.nodeVersion ?? process.version);
    if (old !== undefined) {
      const [problem = "", advice = ""] = old.split("\n");
      return report(ctx, [problem, advice], EXIT.runtime);
    }
    return await dispatch(ctx, command);
  } catch (e) {
    if (e instanceof FileProblem) return report(ctx, [e.message, e.advice], EXIT.usage);
    if (e instanceof UsageError) {
      // The offender, then the help of the command it was given to (or the top-level help).
      const topic = COMMAND_NAMES.find((c) => c === args[0]);
      ctx.err.line(`ultron: ${logLine(e.message)}`);
      ctx.err.line(helpFor(topic));
      return EXIT.usage;
    }
    ctx.err.line(`error: ${logLine(errorLine(e))}`);
    return EXIT.runtime;
  }
}

/** A problem as its two lines on stderr. */
function report(ctx: Ctx, p: Problem, code: number): number {
  ctx.err.line(logLine(p[0]));
  ctx.err.line(logLine(p[1]));
  return code;
}

/**
 * T35: the first-run checks of a run or resume, before anything is built or written. Only for a program that can
 * start a session: the billing variables (unless --allow-api-key; on the fake driver only a key or token, as the
 * session guard refuses, since no Claude Code program starts there), then on the real driver the `claude` program
 * and the login. An exit code when refused, else undefined.
 */
async function sessionChecks(ctx: Ctx, built: Built, flags: RunFlags): Promise<number | undefined> {
  if (!built.program || !canStartSession(built.program, built.classes, flags.binds)) return undefined;
  if (!flags.allowApiKey) {
    const found = billingVars(ctx.io.env, process.platform, flags.driver);
    const billing = billingProblem(found.set, found.unclear);
    if (billing) return report(ctx, billing, EXIT.runtime);
  }
  if (flags.driver === "fake") return undefined;
  const probe = ctx.deps.probeLogin ?? (ctx.deps.sdkDriver ? undefined : probeClaudeLogin);
  if (!probe) return undefined;
  let result: Awaited<ReturnType<LoginProbeFn>>;
  try {
    result = await probe({ env: ctx.io.env, cwd: ctx.io.cwd, timeoutMs: LOGIN_TIMEOUT_MS });
  } catch {
    result = { kind: "failed" };
  }
  const login = loginProblem(result, flags.allowApiKey);
  return login ? report(ctx, login, EXIT.runtime) : undefined;
}

async function dispatch(ctx: Ctx, c: Exclude<Command, { cmd: "help" } | { cmd: "version" }>): Promise<number> {
  switch (c.cmd) {
    case "check":
    case "build":
      return checkOrBuild(ctx, c.cmd, c.file);
    case "run":
      return run(ctx, c.file, c.flags);
    case "resume":
      return resume(ctx, c.runId, c.flags);
    case "objects":
      return objects(ctx);
  }
}

/** Loads and checks a file; prints diagnostics. Undefined when there were errors (exit 2). */
async function load(ctx: Ctx, file: string): Promise<{ abs: string; built: Built } | undefined> {
  const abs = resolveSource(ctx.io.cwd, file);
  const loaded = await loadProject(ctx.io.cwd, abs, ctx.deps.check ?? checkModule);
  for (const w of loaded.warnings) ctx.err.line(w);
  for (const e of loaded.errors) ctx.err.line(e);
  if (!loaded.built) {
    ctx.err.line(`${loaded.errors.length} error(s) in ${abs}`);
    return undefined;
  }
  return { abs, built: loaded.built };
}

async function build(ctx: Ctx, built: Built): Promise<boolean> {
  try {
    await writeBuild(ctx.io.cwd, built.result);
    return true;
  } catch (e) {
    ctx.err.line(`error: the build could not be written: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

async function checkOrBuild(ctx: Ctx, cmd: "check" | "build", file: string): Promise<number> {
  const l = await load(ctx, file);
  if (!l) return EXIT.usage;
  if (cmd === "build") {
    if (!(await build(ctx, l.built))) return EXIT.usage;
    ctx.out.line(`built: ${join(ctx.io.cwd, ".ultron", "build")}`);
  } else {
    ctx.out.line(`ok: ${l.abs}`);
  }
  return EXIT.ok;
}

function fixturesOf(ctx: Ctx, flags: RunFlags): Record<string, FakeStep[][]> | undefined {
  return flags.fixtures === undefined ? undefined : loadFixtures(resolve(ctx.io.cwd, flags.fixtures));
}

async function run(ctx: Ctx, file: string, flags: RunFlags): Promise<number> {
  const abs = resolveSource(ctx.io.cwd, file);
  const fixtures = fixturesOf(ctx, flags);
  const l = await load(ctx, abs);
  if (!l) return EXIT.usage;
  const program = l.built.program;
  if (!program) {
    ctx.err.line(`${abs}: error: the file has no program to run.`);
    ctx.err.line(NO_PROGRAM_ADVICE);
    return EXIT.usage;
  }
  const refused = await sessionChecks(ctx, l.built, flags);
  if (refused !== undefined) return refused;
  if (!(await build(ctx, l.built))) return EXIT.usage;
  // T17: the run goes through T12's journal (`.ultron/runs/<runId>/journal.jsonl`), so `ultron resume` can replay
  // it. startRun makes the run dir itself; cli.json (the source, for resume) is written there before anything runs.
  const runId = freeRunId(ctx.io.cwd);
  const runDir = runDirOf(ctx.io.cwd, runId);
  ctx.out.line(`run: ${runId}`);
  try {
    const w = wire({
      root: ctx.io.cwd,
      runDir,
      built: l.built,
      flags,
      ...(fixtures ? { fixtures } : {}),
      ...(ctx.deps.sdkDriver ? { sdkDriver: ctx.deps.sdkDriver } : {}),
      stdin: ctx.io.stdin,
      stdout: ctx.out,
      env: ctx.io.env,
    });
    const outcome = await startRun({
      runId,
      prepare: (dir) => writeRunRecord(dir, abs),
      program,
      classes: l.built.classes,
      enums: l.built.enums,
      args: flags.args,
      root: ctx.io.cwd,
      workspaceRoot: ctx.io.cwd,
      runner: w.runner,
      natives: w.natives,
      binds: flags.binds,
      escalators: w.escalators,
      claims: w.claims,
      allowApiKey: flags.allowApiKey,
      limits: limitsOf(flags),
      log: w.log,
    });
    return ended(ctx, runId, outcome);
  } catch (e) {
    return failed(ctx, runId, e);
  }
}

/** A run id with no run dir yet (startRun refuses an existing one). */
function freeRunId(root: string): string {
  for (;;) {
    const id = newRunId();
    if (!existsSync(runDirOf(root, id))) return id;
  }
}

/** A T12 outcome as the CLI's lines and exit code: finished 0 or 3, paused 75, failed 1. */
function ended(ctx: Ctx, runId: string, o: RunOutcome): number {
  if (o.status === "finished") return finished(ctx, { value: o.value, escalations: o.escalations });
  return failed(ctx, runId, o.error ?? new UltronError("Internal", `run ${runId} ended as ${o.status}`));
}

/** T12's resumeRun behind T16's `deps.resume` (the default): rejects like runProgram unless the run finishes. */
export async function journalResume(r: ResumeRequest): Promise<ResumeOutcome> {
  const b = r.build;
  if (!b?.program) throw new UltronError("ProgramError", `run ${r.runId}: its source has no program to resume.`);
  const o = await resumeRun({
    runId: r.runId,
    program: b.program,
    classes: b.classes,
    enums: b.enums,
    root: r.root,
    workspaceRoot: r.root,
    runner: r.runner,
    ...(r.natives ? { natives: r.natives } : {}),
    binds: r.binds,
    ...(r.escalators ? { escalators: r.escalators } : {}),
    ...(r.claims ? { claims: r.claims } : {}),
    allowApiKey: r.allowApiKey,
    ...(r.limits ? { limits: r.limits } : {}),
  });
  if (o.status !== "finished") throw o.error ?? new UltronError("Internal", `run ${r.runId} ended as ${o.status}`);
  return { value: o.value, escalations: o.escalations };
}

async function resume(ctx: Ctx, runId: string, flags: RunFlags): Promise<number> {
  const fixtures = fixturesOf(ctx, flags);
  const runDir = runDirOf(ctx.io.cwd, runId);
  if (!existsSync(runDir) || !statSync(runDir).isDirectory()) {
    ctx.err.line(`error: there is no run ${runId} in ${join(ctx.io.cwd, ".ultron", "runs")}`);
    return EXIT.runtime;
  }
  const rec = readRunRecord(runDir);
  if (!rec) {
    ctx.err.line(`error: run ${runId} has no readable ${join(runDir, "cli.json")}, so it cannot be resumed.`);
    return EXIT.runtime;
  }
  if (!existsSync(rec.file)) {
    ctx.err.line(`error: run ${runId} ran ${rec.file}, which no longer exists.`);
    return EXIT.runtime;
  }
  const l = await load(ctx, rec.file);
  if (!l) return EXIT.usage;
  // A finished run starts no session (T12's resume says it has finished), so it needs no login.
  if (!runFinished(runDir)) {
    const refused = await sessionChecks(ctx, l.built, flags);
    if (refused !== undefined) return refused;
  }
  ctx.out.line(`run: ${runId}`);
  try {
    const w = wire({
      root: ctx.io.cwd,
      runDir,
      built: l.built,
      flags,
      ...(fixtures ? { fixtures } : {}),
      ...(ctx.deps.sdkDriver ? { sdkDriver: ctx.deps.sdkDriver } : {}),
      stdin: ctx.io.stdin,
      stdout: ctx.out,
      env: ctx.io.env,
    });
    const outcome = await (ctx.deps.resume ?? journalResume)({
      runId,
      root: ctx.io.cwd,
      runDir,
      runner: w.runner,
      allowApiKey: flags.allowApiKey,
      binds: flags.binds,
      limits: limitsOf(flags),
      build: l.built,
      natives: w.natives,
      escalators: w.escalators,
      claims: w.claims,
    });
    return finished(ctx, outcome);
  } catch (e) {
    return failed(ctx, runId, e);
  }
}

/** True when T12's `run.json` in `runDir` says the run finished; anything unreadable is false (checks run). */
function runFinished(runDir: string): boolean {
  try {
    const rec = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as { status?: unknown };
    return rec.status === "finished";
  } catch {
    return false;
  }
}

function finished(ctx: Ctx, r: ResumeOutcome): number {
  const escalations = Array.isArray(r?.escalations) ? r.escalations : [];
  // T27: a resolved escalation (a later try of its task passed) is listed but does not make the run exit 3.
  let open = 0;
  for (const e of escalations) {
    const resolved = isResolved(e);
    if (!resolved) open++;
    ctx.out.line(`escalation: ${e.id} ${e.path}${e.issueKey ? ` ${e.issueKey}` : ""}${resolved ? " (resolved)" : ""}`);
  }
  ctx.out.line(resultLine(r?.value));
  return open > 0 ? EXIT.escalated : EXIT.ok;
}

function failed(ctx: Ctx, runId: string, e: unknown): number {
  const code = exitCodeOf(e);
  if (code === EXIT.paused) {
    const why = gatePauseOf(e)?.message ?? errorLine(e);
    ctx.out.line(`paused: ${logLine(why)}`);
    ctx.out.line(`To continue this run: ultron resume ${runId}`);
    return EXIT.paused;
  }
  // T31 round 2: an error message can quote text the model chose (a key, a ref, a pattern); it is one clean line.
  ctx.err.line(`error: ${logLine(errorLine(e))}`);
  return EXIT.runtime;
}

/** One line per object: `<Class> <id> <sessionId or ->`. Dot dirs (`.failed`) are skipped. */
function objects(ctx: Ctx): number {
  const agents = join(ctx.io.cwd, ".agents");
  const dirs = (dir: string): string[] => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .map((d) => d.name)
        .sort();
    } catch {
      return [];
    }
  };
  let n = 0;
  for (const cls of dirs(agents)) {
    for (const id of dirs(join(agents, cls))) {
      let session = "-";
      try {
        const o = JSON.parse(readFileSync(join(agents, cls, id, "object.json"), "utf8")) as { sessionId?: unknown };
        if (typeof o.sessionId === "string" && o.sessionId !== "") session = o.sessionId;
      } catch {
        session = "(no object.json)";
      }
      ctx.out.line(`${cls} ${id} ${session}`);
      n++;
    }
  }
  if (n === 0) ctx.out.line("no objects");
  return EXIT.ok;
}
