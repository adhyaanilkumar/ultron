// T16 CLI (spec 5.5): `ultron check | build | run | resume | objects`. `main` returns the exit code; it never
// throws and never calls process.exit (bin.ts does). The project root is the cwd. Output is plain text: `run:`,
// `escalation:` and `result:` lines on stdout, errors on stderr. Design: sdlc/v0/tasks/T16/plan.md.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeBuild } from "../compiler/index.js";
import type { EscalationResult, Escalator } from "../escalation/index.js";
import { type NativeRegistry, type ObjectRef, type RunResult, runProgram, VisionError } from "../runtime/index.js";
import type { AgentDriver, FakeStep, SessionRunner } from "../session/index.js";
import { type Command, parseArgv, type RunFlags, USAGE, UsageError } from "./args.js";
import { EXIT, errorLine, exitCodeOf, gatePauseOf } from "./exit.js";
import { loadFixtures } from "./fixtures.js";
import { type OutStream, plainWriter } from "./output.js";
import { type Built, type CheckFn, loadProject, resolveSource } from "./project.js";
import { createRunDir, limitsOf, readRunRecord, runDirOf, wire, writeRunRecord } from "./run.js";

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
}

export interface ResumeOutcome {
  value: unknown;
  escalations: EscalationResult[];
}

export interface CliDeps {
  /** Builds the real-SDK driver (default: SdkDriver). Never called with `--driver fake`. */
  sdkDriver?: (o: { allowApiKey: boolean }) => AgentDriver;
  /** T12's resume. Rejects like runProgram: a VisionError (kind) or a GatePaused. */
  resume?: (r: ResumeRequest) => Promise<ResumeOutcome | RunResult>;
  /** T03's checker (default: none, so only parse and compile diagnostics). */
  check?: CheckFn;
}

/** Until T12 is merged there is no journal replay. */
async function noResume(r: ResumeRequest): Promise<never> {
  throw new VisionError("Internal", `ultron resume ${r.runId}: resuming needs T12's journal replay, not built yet.`);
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
  try {
    const command = parseArgv(Array.isArray(argv) ? argv.map(String) : []);
    return await dispatch(ctx, command);
  } catch (e) {
    if (e instanceof UsageError) {
      ctx.err.line(`ultron: ${e.message}`);
      ctx.err.line(USAGE);
      return EXIT.usage;
    }
    ctx.err.line(`error: ${errorLine(e)}`);
    return EXIT.runtime;
  }
}

async function dispatch(ctx: Ctx, c: Command): Promise<number> {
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
  const loaded = await loadProject(ctx.io.cwd, abs, ctx.deps.check);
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
    return EXIT.usage;
  }
  if (!(await build(ctx, l.built))) return EXIT.usage;
  const { runId, runDir } = createRunDir(ctx.io.cwd);
  writeRunRecord(runDir, abs);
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
    const result = await runProgram({
      program,
      classes: l.built.classes,
      enums: l.built.enums,
      args: flags.args,
      root: ctx.io.cwd,
      workspaceRoot: ctx.io.cwd,
      runDir,
      runner: w.runner,
      natives: w.natives,
      binds: flags.binds,
      escalators: w.escalators,
      allowApiKey: flags.allowApiKey,
      limits: limitsOf(flags),
      log: w.log,
    });
    return finished(ctx, result);
  } catch (e) {
    return failed(ctx, runId, e);
  }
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
    const outcome = await (ctx.deps.resume ?? noResume)({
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
    });
    return finished(ctx, outcome);
  } catch (e) {
    return failed(ctx, runId, e);
  }
}

function finished(ctx: Ctx, r: ResumeOutcome): number {
  const escalations = Array.isArray(r?.escalations) ? r.escalations : [];
  for (const e of escalations) {
    ctx.out.line(`escalation: ${e.id} ${e.path}${e.issueKey ? ` ${e.issueKey}` : ""}`);
  }
  ctx.out.line(`result: ${JSON.stringify(r?.value === undefined ? null : r.value)}`);
  return escalations.length > 0 ? EXIT.escalated : EXIT.ok;
}

function failed(ctx: Ctx, runId: string, e: unknown): number {
  const code = exitCodeOf(e);
  if (code === EXIT.paused) {
    const why = gatePauseOf(e)?.message ?? errorLine(e);
    ctx.out.line(`paused: ${why}`);
    ctx.out.line(`To continue this run: ultron resume ${runId}`);
    return EXIT.paused;
  }
  ctx.err.line(`error: ${errorLine(e)}`);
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
