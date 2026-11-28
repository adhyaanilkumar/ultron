// T16 run wiring (spec 5.2, 5.3, 5.5; integration-w6 T16 note): the driver, the SessionManager with T23's
// runCommand (so agent `commands:` work), the gate natives on the CLI's stdin/stdout, the escalators by class name,
// and the run directory. No git here; the network is reached only by the SDK driver and a JiraEscalator.
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logLine } from "../chars.js";
import { type Escalator, FileEscalator, JiraEscalator, resolveEscalationDoc } from "../escalation/index.js";
import { loadFacts } from "../facts.js";
import { WriteClaims } from "../guard/index.js";
import { NativeRegistry, type ObjectRef, runCommand } from "../runtime/index.js";
import { type AgentDriver, FakeDriver, type FakeStep, SdkDriver, SessionManager } from "../session/index.js";
import { registerGates } from "../std/natives.js";
import { registerWaveLog } from "../std/wavelog.js";
import type { RunFlags } from "./args.js";
import type { OutStream } from "./output.js";
import type { Built } from "./project.js";

export type SdkDriverFactory = (o: { allowApiKey: boolean }) => AgentDriver;

/** `r-<yyyymmdd>-<hhmmss>-<hex>`: a plain name (`[A-Za-z0-9_-]+`), sortable by start time. */
export function newRunId(now = new Date()): string {
  const iso = now.toISOString();
  const day = iso.slice(0, 10).replaceAll("-", "");
  const time = iso.slice(11, 19).replaceAll(":", "");
  return `r-${day}-${time}-${randomBytes(3).toString("hex")}`;
}

export function runDirOf(root: string, runId: string): string {
  return join(root, ".ultron", "runs", runId);
}

/** What `resume` needs to rebuild the classes: the source file of the run. */
export interface CliRunRecord {
  file: string;
  started: string;
}

export const RUN_RECORD = "cli.json";

export function writeRunRecord(runDir: string, file: string): void {
  const rec: CliRunRecord = { file, started: new Date().toISOString() };
  writeFileSync(join(runDir, RUN_RECORD), `${JSON.stringify(rec, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
}

export function readRunRecord(runDir: string): CliRunRecord | undefined {
  try {
    const v = JSON.parse(readFileSync(join(runDir, RUN_RECORD), "utf8")) as { file?: unknown; started?: unknown };
    return typeof v.file === "string" ? { file: v.file, started: String(v.started ?? "") } : undefined;
  } catch {
    return undefined;
  }
}

export function createRunDir(root: string): { runId: string; runDir: string } {
  for (;;) {
    const runId = newRunId();
    const runDir = runDirOf(root, runId);
    mkdirSync(join(root, ".ultron", "runs"), { recursive: true });
    try {
      mkdirSync(runDir);
      return { runId, runDir };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}

export interface Wiring {
  runner: SessionManager;
  /** T13 write claims (spec 4.1): the same table goes to the SessionManager and to the run (T17 round 2). */
  claims: WriteClaims;
  natives: NativeRegistry;
  escalators: Record<string, (target: ObjectRef) => Escalator>;
  log: (line: string) => void;
}

export interface WiringOptions {
  root: string;
  runDir: string;
  built: Built;
  flags: RunFlags;
  fixtures?: Record<string, FakeStep[][]>;
  sdkDriver?: SdkDriverFactory;
  stdin: NodeJS.ReadableStream;
  /** Already plain (the gate prompt goes through it). */
  stdout: OutStream;
  env: Record<string, string | undefined>;
}

export function wire(o: WiringOptions): Wiring {
  const logFile = join(o.runDir, "run.log");
  const log = (line: string) => {
    try {
      // T31 round 2: this is the sink. Every line, from every producer, is one clean line of plain text.
      appendFileSync(logFile, `${new Date().toISOString()} ${logLine(line)}\n`, "utf8");
    } catch {
      // the log is best effort; the run's result never depends on it
    }
  };
  const allowApiKey = o.flags.allowApiKey;
  const driver: AgentDriver =
    o.flags.driver === "fake"
      ? new FakeDriver({ fixtures: o.fixtures ?? {} })
      : (o.sdkDriver ?? ((x) => new SdkDriver(x)))({ allowApiKey });
  const claims = new WriteClaims();
  const runner = new SessionManager({
    driver,
    classes: o.built.classes,
    schemas: o.built.schemas,
    projectRoot: o.root,
    workspaceRoot: o.root,
    runCommand,
    log,
    claims,
  });
  const natives = new NativeRegistry();
  registerGates(natives, {
    root: o.root,
    classes: o.built.classes,
    schemas: o.built.schemas,
    input: o.stdin,
    output: o.stdout as unknown as NodeJS.WritableStream,
  });
  registerWaveLog(natives);
  // T27 (decision 51): `resolve(ids, note)` marks this run's escalations resolved in their docs. JiraEscalator
  // leaves the Jira issue open in V0 (the owner closes it).
  for (const cls of ["FileEscalator", "JiraEscalator"]) {
    natives.register(cls, "resolve", (_self, args) => {
      const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
      for (const id of ids) {
        resolveEscalationDoc(o.runDir, id, String(args.note));
        log(`escalation ${id} resolved: ${String(args.note)}`);
      }
      return true;
    });
  }
  const escalators: Record<string, (target: ObjectRef) => Escalator> = {
    FileEscalator: () => new FileEscalator(),
    JiraEscalator: (target) =>
      new JiraEscalator({ fetch: globalThis.fetch, env: o.env, facts: loadFacts(), log, ...escalatorArgs(target) }),
  };
  return { runner, claims, natives, escalators, log };
}

/** `project`/`epic` from the escalator object's constructor args (std/core.ult); facts fill what is missing. */
export function escalatorArgs(target: ObjectRef): { project?: string; epic?: string } {
  try {
    const o = JSON.parse(readFileSync(join(target.dir, "object.json"), "utf8")) as { args?: Record<string, unknown> };
    const a = o.args ?? {};
    return {
      ...(typeof a.project === "string" && a.project !== "" ? { project: a.project } : {}),
      ...(typeof a.epic === "string" && a.epic !== "" ? { epic: a.epic } : {}),
    };
  } catch {
    return {};
  }
}

export function limitsOf(flags: RunFlags): { maxSteps?: number; maxCallDepth?: number } {
  return {
    ...(flags.maxSteps !== undefined ? { maxSteps: flags.maxSteps } : {}),
    ...(flags.maxDepth !== undefined ? { maxCallDepth: flags.maxDepth } : {}),
  };
}
