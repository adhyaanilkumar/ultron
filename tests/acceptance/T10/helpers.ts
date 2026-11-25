// T10 acceptance helpers (not a test file). Written by the independent tester before any T10 code exists.
// Developers never edit this file. The expected API is in README.md next to this file.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect } from "vitest";
import { type ClassIR, compile } from "../../../src/compiler/index.js";
import { compileSchemas, type JsonSchema } from "../../../src/compiler/schema.js";
import { ERROR_KINDS } from "../../../src/escalation/index.js";
import type { Facts } from "../../../src/facts.js";
import type { JournalEntry } from "../../../src/guard/index.js";
import { parseString } from "../../../src/language/parse.js";
import type {
  AgentDriver,
  DriverEvent,
  SessionCall,
  SessionRequest,
  SessionResult,
} from "../../../src/session/index.js";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// ------------------------------------------------------------------ the API under test (loaded by URL)

export interface Schemas {
  docs: Record<string, JsonSchema>;
  types: Record<string, JsonSchema>;
}

export interface ManagerOptions {
  driver: AgentDriver;
  classes: Record<string, ClassIR>;
  schemas: Schemas;
  projectRoot: string;
  workspaceRoot: string;
  facts?: Facts;
  log?: (line: string) => void;
  journal?: (e: JournalEntry) => void;
  runCommand?: (req: {
    name: string;
    command: string;
    cwd: string;
  }) => Promise<{ exitCode: number; log: string; durationMs: number }>;
  rebind?: boolean;
}

export interface Manager {
  call(c: SessionCall): Promise<SessionResult>;
  readonly costUsd: number;
  costInr(): number;
}

export interface SessionApi {
  SessionManager: new (opts: ManagerOptions) => Manager;
  classHash: (ir: ClassIR) => string;
}

/** Loads src/session/index.ts by URL so this red-first suite type-checks before T10 exists. */
export async function loadSession(): Promise<SessionApi> {
  const url = pathToFileURL(join(REPO, "src", "session", "index.ts")).href;
  const mod = (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
  if (typeof mod.SessionManager !== "function") {
    throw new Error("src/session/index.ts does not export SessionManager (T10 not implemented yet)");
  }
  if (typeof mod.classHash !== "function") {
    throw new Error("src/session/index.ts does not export classHash (T10 not implemented yet)");
  }
  return mod as unknown as SessionApi;
}

// ------------------------------------------------------------------ sample program

export const SOURCE = `package team
enum Tone { plain, formal }
type Summary {
  title: text
  bullets: text[]
  tone: Tone
}
doc Spec {
  title: text
  status: Tone
}
abstract agent Base {
  model: "sonnet"
  tools: ["Read", "Write", "Glob"]
  prompt: """BASE PROMPT TEXT"""
  maxTurns: 7
  budget: 2
  private state notes: markdown
}
agent Writer extends Base {
  tools: ["Read", "Write"]
  workspace: "read"
  commands: { test: "node --test" }
  prompt: """CHILD PROMPT TEXT"""
  public state spec: Spec at "spec.md"
  protected state data: Summary
  constructor(tone: Tone) """Remember the tone {{tone}} always."""
  summarize(path: uri) -> Summary """Summarise {{path}} now."""
  draft() -> Summary ensures exists(notes) """Write your notes."""
  check() -> Summary ensures valid(spec) """Check the spec."""
}
agent Plain {
  model: "haiku"
  tools: ["Read"]
  prompt: """PLAIN PROMPT"""
  private state secret: markdown
  ask(q: text) -> Summary """Answer {{q}}."""
}
`;

export interface Program {
  classes: Record<string, ClassIR>;
  schemas: Schemas;
}

/** Compiles SOURCE with the real T02/T04/T05 code. Adds `Basher`: Writer with `Bash` forced into its tools. */
export function program(): Program {
  const { ast, diagnostics } = parseString(SOURCE, "t10.vis");
  expect(diagnostics, "T10 sample must parse").toEqual([]);
  const result = compile(ast);
  expect(
    result.diagnostics.filter((d) => d.severity === "error"),
    "T10 sample must compile",
  ).toEqual([]);
  const set = compileSchemas(ast);
  const classes: Record<string, ClassIR> = {};
  for (const c of result.classes) classes[c.name] = c;
  const writer = classes.Writer;
  if (!writer) throw new Error("no Writer class");
  const basher: ClassIR = { ...structuredClone(writer), name: "Basher", tools: ["Read", "Write", "Bash"] };
  basher.chain = ["Base", "Basher"];
  classes.Basher = basher;
  return { classes, schemas: { docs: set.docs, types: set.types } };
}

export const TEST_FACTS: Facts = {
  date: "2031-01-02",
  models: { opus: "claude-opus-test-1", sonnet: "claude-sonnet-test-1", haiku: "claude-haiku-test-1" },
  inr: { usd_rate: 100, estimate: true, as_of: "2031-01-02" },
  jira: { site: "example.atlassian.net", project: "ESC", epic: "ESC-1" },
};

// ------------------------------------------------------------------ worlds (temp project dirs)

export interface World {
  root: string;
  workspace: string;
  dirs: string[];
  objectDir(cls: string, id: string): string;
  writeObjectJson(dir: string, fields: Record<string, unknown>): void;
  cleanup(): void;
}

/** A project root (with a space in its name) holding `.agents/` and a workspace folder `ws/`. */
export function makeWorld(): World {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t10 ")));
  const workspace = join(root, "ws");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "readme.md"), "# workspace\n", "utf8");
  const dirs: string[] = [];
  return {
    root,
    workspace,
    dirs,
    objectDir(cls, id) {
      const dir = join(root, ".agents", cls, id);
      for (const a of ["public", "protected", "private"]) mkdirSync(join(dir, a), { recursive: true });
      dirs.push(dir);
      return dir;
    },
    writeObjectJson(dir, fields) {
      writeFileSync(join(dir, "object.json"), `${JSON.stringify(fields, null, 2)}\n`, "utf8");
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

// ------------------------------------------------------------------ drivers

export type Script = (req: SessionRequest) => AsyncIterable<DriverEvent>;

/** A driver whose n-th request runs scripts[n]; records every request. For timing and cost cases. */
export class ScriptedDriver implements AgentDriver {
  readonly requests: SessionRequest[] = [];
  constructor(private readonly scripts: Script[]) {}
  run(req: SessionRequest): AsyncIterable<DriverEvent> {
    this.requests.push(req);
    const s = this.scripts[this.requests.length - 1];
    if (!s) throw new Error(`ScriptedDriver: no script for request ${this.requests.length}`);
    return s(req);
  }
}

export function resultEvent(r: Partial<SessionResult> & { sessionId: string }): DriverEvent {
  return {
    type: "result",
    result: { subtype: "success", errors: [], costUsd: 0, turns: 1, ...r },
  };
}

/** Ends at once with one result. */
export function finish(r: Partial<SessionResult> & { sessionId: string }): Script {
  return async function* () {
    yield resultEvent(r);
  };
}

/** Never yields; ends (with an AbortError) only when `options.abortController` aborts. */
export const hangUntilAborted: Script = async function* (req) {
  const ac = req.options.abortController as AbortController | undefined;
  await new Promise<void>((resolve) => {
    if (!ac) return; // no controller: hangs forever (the manager must still time out)
    if (ac.signal.aborted) resolve();
    ac.signal.addEventListener("abort", () => resolve(), { once: true });
  });
  const e = new Error("aborted");
  e.name = "AbortError";
  throw e;
};

/** Never yields and ignores aborts (a wedged SDK process). */
export const hangForever: Script = async function* () {
  await new Promise<never>(() => {});
};

/** Waits for `gate` and then yields a result. */
export function waitFor(gate: Promise<void>, r: Partial<SessionResult> & { sessionId: string }): Script {
  return async function* () {
    await gate;
    yield resultEvent(r);
  };
}

export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// ------------------------------------------------------------------ outcomes

export const VALID_SUMMARY = { title: "T", bullets: ["a", "b"], tone: "plain" };
export const VALID_SPEC_DOC = "---\ntitle: The spec\nstatus: plain\n---\n# Body\n";
export const BAD_SPEC_DOC = "---\ntitle: The spec\n---\n# Body\n"; // missing `status`

export type Outcome = { ok: true; value: SessionResult } | { ok: false; error: unknown };

/** Never lets a rejection go unhandled (fake-timer tests settle later). */
export function settle(p: Promise<SessionResult>): Promise<Outcome> {
  return p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
}

export function errorKind(e: unknown): unknown {
  return typeof e === "object" && e !== null ? (e as { kind?: unknown }).kind : undefined;
}

export async function expectKind(p: Promise<SessionResult>, kind: string): Promise<unknown> {
  const o = await settle(p);
  expect(o.ok, `expected a ${kind} rejection, got a result: ${o.ok ? JSON.stringify(o.value) : ""}`).toBe(false);
  if (o.ok) return undefined;
  expect(o.error).toBeInstanceOf(Error);
  expect(errorKind(o.error), `error: ${String((o.error as Error).message)}`).toBe(kind);
  return o.error;
}

export async function expectSomeKind(p: Promise<SessionResult>): Promise<unknown> {
  const o = await settle(p);
  expect(o.ok, "expected a rejection").toBe(false);
  if (o.ok) return undefined;
  expect(ERROR_KINDS as readonly unknown[]).toContain(errorKind(o.error));
  return o.error;
}

export function opt(req: SessionRequest | undefined): Record<string, unknown> {
  expect(req, "the driver got no such request").toBeDefined();
  return (req as SessionRequest).options;
}

/** Describes a value for a failure message without throwing on cycles (e.g. a live McpServer). */
function describeValue(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return Object.prototype.toString.call(v);
  }
}

export function asRecord(v: unknown): Record<string, unknown> {
  const ok = typeof v === "object" && v !== null && !Array.isArray(v);
  if (!ok) expect.fail(`expected an object, got ${describeValue(v)}`);
  return v as Record<string, unknown>;
}

export function asArray(v: unknown): unknown[] {
  if (!Array.isArray(v)) expect.fail(`expected an array, got ${describeValue(v)}`);
  return v as unknown[];
}

// ------------------------------------------------------------------ MCP client (for the in-process `ultron` server)

export interface McpClient {
  listTools(): Promise<{ tools: { name: string }[] }>;
  callTool(req: { name: string; arguments: Record<string, unknown> }): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

/**
 * Connects an MCP client to an in-process SDK server's `instance` (an McpServer) through the MCP SDK's
 * in-memory transport. The MCP SDK is a dependency of the Agent SDK; loaded by name so tsc does not need it.
 */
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
  const client = new Client({ name: "t10-tester", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}
