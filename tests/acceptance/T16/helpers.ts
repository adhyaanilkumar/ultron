// T16 acceptance helpers (not a test file). Written by the independent tester before any T16 code exists.
// Developers never edit this folder. The expected API is in README.md next to this file.
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AgentDriver, DriverEvent, FakeStep, SessionRequest, SessionRunner } from "../../../src/session/index.js";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// ------------------------------------------------------------------ the in-process API under test

export interface OutStream {
  write(text: string): unknown;
  isTTY?: boolean;
}

export interface CliIO {
  stdout: OutStream;
  stderr: OutStream;
  stdin: NodeJS.ReadableStream;
  /** Project root: `.agents/`, `.ultron/build/` and `.ultron/runs/` live here. */
  cwd: string;
  /** For NO_COLOR and friends. The Max-plan check reads process.env itself (T06/T10). */
  env: Record<string, string | undefined>;
}

export interface CheckDiagnostic {
  severity: "error" | "warning";
  code: string;
  message: string;
  line?: number;
  column?: number;
}

/** T03's checker plugs in here: a pure function over the parsed module. */
export type CheckFn = (ast: unknown, file: string) => CheckDiagnostic[];

export interface ResumeRequest {
  runId: string;
  /** The project root (io.cwd). */
  root: string;
  /** `<root>/.ultron/runs/<runId>`. */
  runDir: string;
  /** The SessionManager the CLI built (driver, runCommand, plan check). */
  runner: SessionRunner;
  allowApiKey: boolean;
  binds: Record<string, string>;
}

export interface ResumeOutcome {
  value: unknown;
  escalations: { id: string; path: string; issueKey?: string }[];
}

export interface CliDeps {
  /** Builds the real-SDK driver (default: SdkDriver). Never called with `--driver fake`. */
  sdkDriver?: (o: { allowApiKey: boolean }) => AgentDriver;
  /** T12's resume. Rejects like runProgram: a UltronError (kind) or a GatePaused. */
  resume?: (r: ResumeRequest) => Promise<ResumeOutcome>;
  /** T03's checker (default: none, so only parse and compile diagnostics). */
  check?: CheckFn;
}

export interface CliApi {
  main(argv: string[], io?: Partial<CliIO>, deps?: CliDeps): Promise<number>;
}

/**
 * Loads src/cli/main.ts by URL so this red-first suite type-checks before T16 exists. `T16_CLI_MODULE`
 * (tester-only) points it at a throwaway stub instead.
 */
export async function loadCli(): Promise<CliApi> {
  const override = process.env.T16_CLI_MODULE;
  const url = override ? pathToFileURL(override).href : pathToFileURL(join(REPO, "src", "cli", "main.ts")).href;
  const mod = (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
  if (typeof mod.main !== "function") {
    throw new Error("src/cli/main.ts does not export main (T16 not implemented yet)");
  }
  return mod as unknown as CliApi;
}

// ------------------------------------------------------------------ the real binary

/** The `bin` entry (package.json `bin.ultron`), compiled from src/cli/bin.ts by `npm run build`. */
export const BIN = join(REPO, "dist", "cli", "bin.js");

function binPath(): string {
  return process.env.T16_CLI_BIN ?? BIN;
}

function listTs(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) listTs(p, out);
    else if (e.name.endsWith(".ts") && !e.name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/**
 * Fails clearly when dist/ is missing or older than src/ (run `npm run build` first), so a stale build can
 * never pass or fail these tests for the wrong reason.
 */
export function assertBuilt(): void {
  if (process.env.T16_CLI_BIN) return;
  if (!existsSync(BIN)) {
    throw new Error(`${BIN} does not exist: T16 not implemented yet, or run npm run build first`);
  }
  const src = join(REPO, "src");
  const stale: string[] = [];
  for (const ts of listTs(src)) {
    const js = join(REPO, "dist", relative(src, ts)).replace(/\.ts$/, ".js");
    if (!existsSync(js) || statSync(js).mtimeMs + 1 < statSync(ts).mtimeMs) stale.push(relative(REPO, ts));
  }
  if (stale.length > 0) {
    throw new Error(`dist/ is older than src/ for ${stale.slice(0, 5).join(", ")}: run npm run build first`);
  }
}

export interface ProcResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  ms: number;
}

export interface ProcOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Written to stdin. */
  input?: string;
  /** Leave stdin open after `input` (a terminal that has not ended). Default: end it. */
  keepStdinOpen?: boolean;
  timeoutMs?: number;
}

/** Runs `node <script> ...args` as a real child process (no shell), killing it after `timeoutMs`. */
export function runNode(script: string, args: string[], o: ProcOptions): Promise<ProcResult> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: o.cwd,
      env: o.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.on("data", (d: string) => {
      stderr += d;
    });
    child.stdin.on("error", () => {});
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, o.timeoutMs ?? 30_000);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut, ms: Date.now() - started });
    });
    if (o.input !== undefined) child.stdin.write(o.input);
    if (!o.keepStdinOpen) child.stdin.end();
  });
}

/** Runs the real `ultron` binary in `cwd`. */
export function runCli(args: string[], o: ProcOptions): Promise<ProcResult> {
  assertBuilt();
  return runNode(binPath(), args, o);
}

const KEEP_ENV = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "SystemDrive",
  "windir",
  "ComSpec",
  "TEMP",
  "TMP",
  "OS",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
];

function hostEnv(name: string): string | undefined {
  const key = Object.keys(process.env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : process.env[key];
}

/**
 * A child env built from scratch: only OS basics, a fake empty home and Claude config dir (so a real SDK
 * session, if one were ever started by mistake, finds no login), and no ANTHROPIC_* / CLAUDE* variables.
 * `extra` sets (string) or leaves out (undefined) more variables.
 */
export function cleanEnv(home: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of KEEP_ENV) {
    const v = hostEnv(k);
    if (v !== undefined) env[k] = v;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.APPDATA = join(home, "AppData", "Roaming");
  env.LOCALAPPDATA = join(home, "AppData", "Local");
  env.CLAUDE_CONFIG_DIR = join(home, ".claude");
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

// ------------------------------------------------------------------ projects on disk

export interface Project {
  /** The project root and cwd: `<tmp>/ultron t16 XXXX/my proj` (spaces on purpose). */
  root: string;
  /** An empty fake home outside the project. */
  home: string;
  env(extra?: Record<string, string | undefined>): NodeJS.ProcessEnv;
  /** Writes `rel` (forward slashes) under the root; returns the absolute path. */
  write(rel: string, text: string): string;
  /** Writes a fixtures dir `<rel>/<Class>.<method>.json`; returns its absolute path. */
  fixtures(rel: string, fx: Record<string, FakeStep[][]>): string;
  cleanup(): void;
}

export function makeProject(): Project {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t16 ")));
  const root = join(base, "my proj");
  const home = join(base, "home dir");
  mkdirSync(root, { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });
  const write = (rel: string, text: string) => {
    const abs = join(root, ...rel.split("/"));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text, "utf8");
    return abs;
  };
  return {
    root,
    home,
    env: (extra = {}) => cleanEnv(home, extra),
    write,
    fixtures(rel, fx) {
      const dir = join(root, ...rel.split("/"));
      mkdirSync(dir, { recursive: true });
      for (const [key, calls] of Object.entries(fx)) {
        writeFileSync(join(dir, `${key}.json`), `${JSON.stringify(calls, null, 2)}\n`, "utf8");
      }
      return dir;
    },
    cleanup() {
      rmSync(base, { recursive: true, force: true });
    },
  };
}

/** Writes a doc with an empty frontmatter so `ult://<Class>/<id>/<access>/<path>` names a real file. */
export function writeDoc(root: string, ref: string, body = "# Draft\n"): void {
  const m = /^ult:\/\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/.exec(ref);
  if (!m) throw new Error(`not a vis ref: ${ref}`);
  const [, cls, id, access, path] = m as unknown as [string, string, string, string, string];
  const abs = join(root, ".agents", cls, id, access, ...path.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `---\n---\n${body}`, "utf8");
}

/** Object dirs `.agents/<Class>/<id>` (not `.failed`, not dot names). */
export function objectDirs(root: string, cls: string): string[] {
  const dir = join(root, ".agents", cls);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => join(dir, e.name));
}

export function objectJson(dir: string): { sessionId: string | null; [k: string]: unknown } {
  return JSON.parse(readFileSync(join(dir, "object.json"), "utf8")) as { sessionId: string | null };
}

// ------------------------------------------------------------------ output parsing

/** The run id from the `run: <id>` line; undefined when there is none. Ids are path-safe. */
export function runIdOf(stdout: string): string | undefined {
  const all = [...stdout.matchAll(/^run: (\S+)[ \t]*\r?$/gm)].map((m) => m[1] as string);
  if (all.length > 1) throw new Error(`more than one run: line in:\n${stdout}`);
  return all[0];
}

/** The program result from the single `result: <json>` line; throws when there is none or more than one. */
export function resultOf(stdout: string): unknown {
  const all = [...stdout.matchAll(/^result: (.*?)\r?$/gm)].map((m) => m[1] as string);
  if (all.length !== 1) throw new Error(`expected exactly one result: line, found ${all.length} in:\n${stdout}`);
  return JSON.parse(all[0] as string);
}

export function hasResultLine(stdout: string): boolean {
  return /^result: /m.test(stdout);
}

/**
 * Code points that make output not plain text: ESC (any ANSI sequence), other C0 controls except TAB, LF and
 * CR, DEL, and C1 controls (0x9b is a one-byte CSI).
 */
export function controlChars(s: string): number[] {
  const out: number[] = [];
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if ((cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) {
      out.push(cp);
    }
  }
  return out;
}

export const ESC = String.fromCodePoint(0x1b);

/** One printable summary of a process result for assertion messages. */
export function show(r: ProcResult): string {
  return `exit ${r.code}${r.timedOut ? " (timed out)" : ""}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`;
}

// ------------------------------------------------------------------ in-process sinks and drivers

export interface Sink extends OutStream {
  text(): string;
}

export function sink(isTTY = false): Sink {
  const chunks: string[] = [];
  return {
    isTTY,
    write(text: string) {
      chunks.push(String(text));
      return true;
    },
    text: () => chunks.join(""),
  };
}

type Step = (req: SessionRequest) => AsyncIterable<DriverEvent>;

/**
 * A driver for the in-process tests that stands in for the SDK driver: it records every request and answers
 * from `steps` by key (`<Class>.<method>`), one per call; it never touches the network.
 */
export class RecordingDriver implements AgentDriver {
  readonly requests: SessionRequest[] = [];
  private readonly counts = new Map<string, number>();
  constructor(private readonly steps: Record<string, Step[]>) {}
  async *run(req: SessionRequest): AsyncIterable<DriverEvent> {
    this.requests.push(req);
    const n = this.counts.get(req.key) ?? 0;
    this.counts.set(req.key, n + 1);
    const step = this.steps[req.key]?.[n];
    if (!step) throw new Error(`RecordingDriver: no step for ${req.key} call ${n}`);
    yield* step(req);
  }
  keys(): string[] {
    return this.requests.map((r) => r.key);
  }
}

/** A step that ends the call with `structured` (and a stable session id per key). */
export function finish(structured?: unknown, sessionId = "rec-session"): Step {
  return async function* (req) {
    yield {
      type: "result",
      result: {
        sessionId: typeof req.options.resume === "string" ? req.options.resume : sessionId,
        subtype: "success",
        ...(structured !== undefined ? { structured } : {}),
        errors: [],
        costUsd: 0,
        turns: 1,
      },
    };
  };
}

interface McpClient {
  callTool(req: { name: string; arguments: Record<string, unknown> }): Promise<unknown>;
  close(): Promise<void>;
}

/** Connects an MCP client to an in-process SDK MCP server instance (as the SDK would). */
export async function connectMcp(instance: unknown): Promise<McpClient> {
  const clientSpec = "@modelcontextprotocol/sdk/client/index.js";
  const memSpec = "@modelcontextprotocol/sdk/inMemory.js";
  const { Client } = (await import(/* @vite-ignore */ clientSpec)) as {
    Client: new (info: { name: string; version: string }) => McpClient & { connect(t: unknown): Promise<void> };
  };
  const { InMemoryTransport } = (await import(/* @vite-ignore */ memSpec)) as {
    InMemoryTransport: { createLinkedPair(): [unknown, unknown] };
  };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await (instance as { connect(t: unknown): Promise<void> }).connect(serverSide);
  const client = new Client({ name: "t16-tester", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

/** The text of the `ultron` server's `run` tool result for command `name`; `{}` when there is no server. */
export async function callUltronRun(options: Record<string, unknown>, name: string): Promise<string> {
  const servers = options.mcpServers as Record<string, { instance?: unknown }> | undefined;
  const instance = servers?.ultron?.instance;
  if (instance === undefined) return JSON.stringify({ error: "no ultron MCP server in the session options" });
  const client = await connectMcp(instance);
  try {
    const r = (await client.callTool({ name: "run", arguments: { name } })) as {
      content?: { type: string; text?: string }[];
      isError?: boolean;
    };
    const text = (r.content ?? []).map((c) => c.text ?? "").join("");
    return r.isError ? JSON.stringify({ error: text }) : text;
  } finally {
    await client.close().catch(() => {});
  }
}

/** A step that runs declared command `name` through the session's ultron server and returns `{code}`. */
export function runsCommand(name: string, seen: string[]): Step {
  return async function* (req) {
    const text = await callUltronRun(req.options, name);
    seen.push(text);
    const parsed = JSON.parse(text) as { exitCode?: unknown };
    const code = typeof parsed.exitCode === "number" ? parsed.exitCode : -1;
    yield* finish({ code })(req);
  };
}

/** Path with every separator as `\` (Windows style). */
export function backslashed(p: string): string {
  return p.split(sep).join("\\").replaceAll("/", "\\");
}
