// T31 acceptance helpers (not a test file). Written by the independent tester before the fix; developers never
// edit this file. `fakeCli` is a model of the real CLI as measured live on 2026-11-27 (see the comment block at
// the top of structured-tool.test.ts): offline, nothing is spawned.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Built } from "../../../src/cli/project.js";
import type { ClassIR, JsonSchema } from "../../../src/compiler/index.js";
import type { JournalEntry, WriteClaims } from "../../../src/guard/index.js";
import { type QueryFn, runPreToolUse, SdkDriver, SessionError, SessionManager } from "../../../src/session/index.js";
import { buildOptions } from "../../../src/session/options.js";
import { cliValid, FACTS, type World } from "../T30/helpers.js";

/** The CLI's built-in tool that returns the typed answer when `--json-schema` is set (measured live). */
export const STRUCTURED = "StructuredOutput";

/**
 * Tools the real CLI 2.1.331 offered in the session's `init` message (measured, calls 1 to 6) that are NOT in
 * KNOWN_TOOLS, so only the no-matcher PreToolUse hook stops them. They must stay denied.
 */
export const CLI_EXTRA_TOOLS = [
  "DesignSync",
  "EnterWorktree",
  "ExitWorktree",
  "ListAgents",
  "McpTaskCheck",
  "PushNotification",
  "ReportFindings",
  "SendMessage",
  "ToolSearch",
] as const;

export const SHELLS = ["Bash", "BashOutput", "KillShell", "KillBash", "PowerShell", "Monitor"] as const;

const ZWSP = String.fromCodePoint(0x200b);
const NBSP = String.fromCodePoint(0xa0);

/** Names that look like the structured-output tool but are not it: each must stay denied. */
export const LOOKALIKES = [
  "structuredoutput",
  "STRUCTUREDOUTPUT",
  "structuredOutput",
  "Structuredoutput",
  " StructuredOutput",
  "StructuredOutput ",
  `${NBSP}StructuredOutput`,
  `Structured${ZWSP}Output`,
  `StructuredOutput${ZWSP}`,
  "StructuredOutput2",
  "StructuredOutput(*)",
  "StructuredOutput(x)",
  "Structured_Output",
  "Structured Output",
  "StructuredOutputs",
  "XStructuredOutput",
  "mcp__ultron__StructuredOutput",
  "mcp__evil__StructuredOutput",
  "mcp__StructuredOutput",
  "StructuredOutput|Bash",
  ".*",
  "*",
] as const;

// ------------------------------------------------------------------ the fake CLI

export interface ModelStep {
  tool: string;
  input: Record<string, unknown>;
}

export interface ModelCtx {
  /** The options object `query()` received (what the SDK turns into CLI flags). */
  options: Record<string, unknown>;
  prompt: string;
  /** 0-based index of this `query()` call on this fake. */
  n: number;
}

/** What the model does in one turn: the tool calls it makes, in order. */
export type Model = (ctx: ModelCtx) => ModelStep[];

export interface ToolEvent {
  tool: string;
  decision: "allow" | "deny";
  reason?: string;
  /** Set when the CLI itself refused the call (no such tool, or an answer that fails the schema). */
  cli?: string;
}

export interface CliCall {
  options: Record<string, unknown>;
  prompt: string;
  /** Tools offered to the model: StructuredOutput only when `outputFormat` is set (measured, call 6). */
  offered: string[];
  events: ToolEvent[];
  structured?: unknown;
}

export interface FakeCli {
  query: QueryFn;
  calls: CliCall[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The `--json-schema` the SDK would send, or undefined. */
export function schemaOf(options: Record<string, unknown>): JsonSchema | undefined {
  const of = options.outputFormat;
  return isRecord(of) && of.type === "json_schema" && isRecord(of.schema) ? (of.schema as JsonSchema) : undefined;
}

/**
 * A fake `query()` that behaves like the measured CLI:
 * - every tool call of the model goes through `options.hooks.PreToolUse` (SDK matcher semantics); a hook deny
 *   returns an error tool_result to the model and is booked in `permission_denials`; `dontAsk` with a tool missing
 *   from `allowedTools` does NOT deny StructuredOutput (measured, call 2), so only the hooks decide here;
 * - `StructuredOutput` exists only when `outputFormat` is set; when allowed, its input is checked against the sent
 *   schema (the CLI's validator: Ajv draft-07) and, if valid, ends the turn as `structured_output`;
 * - an allowed Write or Edit writes the file (so `ensures exists(...)` can hold); nothing else runs.
 * The result is `subtype: "success"` with or without `structured_output`, as the real CLI did.
 */
export function fakeCli(model: Model): FakeCli {
  const calls: CliCall[] = [];
  const query = ((args: { prompt: unknown; options?: Record<string, unknown> }) => {
    const options = args.options ?? {};
    const prompt = typeof args.prompt === "string" ? args.prompt : "";
    const schema = schemaOf(options);
    const offered = schema ? ["Read", STRUCTURED] : ["Read"];
    const call: CliCall = { options, prompt, offered, events: [] };
    const n = calls.length;
    calls.push(call);
    const sessionId = typeof options.resume === "string" && options.resume !== "" ? options.resume : `t31-${n}`;
    const cwd = typeof options.cwd === "string" ? options.cwd : process.cwd();
    const hooks = isRecord(options.hooks) && Array.isArray(options.hooks.PreToolUse) ? options.hooks.PreToolUse : [];
    return (async function* () {
      yield { type: "system", subtype: "init", session_id: sessionId, tools: offered };
      const denials: string[] = [];
      for (const step of model({ options, prompt, n })) {
        yield {
          type: "assistant",
          session_id: sessionId,
          message: { content: [{ type: "tool_use", name: step.tool, input: step.input }] },
        };
        if (step.tool === STRUCTURED && !schema) {
          call.events.push({ tool: step.tool, decision: "deny", cli: "No such tool available: StructuredOutput" });
          continue;
        }
        const d = await runPreToolUse(hooks as never, {
          tool_name: step.tool,
          tool_input: step.input,
          tool_use_id: `toolu_t31_${randomUUID()}`,
          session_id: sessionId,
          cwd,
        });
        if (d.decision === "deny") {
          call.events.push({
            tool: step.tool,
            decision: "deny",
            ...(d.reason !== undefined ? { reason: d.reason } : {}),
          });
          denials.push(step.tool);
          continue;
        }
        const input = d.updatedInput ?? step.input;
        if (step.tool === STRUCTURED && schema) {
          let ok = false;
          try {
            ok = cliValid(schema, input);
          } catch {
            ok = false;
          }
          if (!ok) {
            call.events.push({ tool: step.tool, decision: "allow", cli: "Output does not match required schema" });
            continue;
          }
          call.events.push({ tool: step.tool, decision: "allow" });
          call.structured = input;
          break;
        }
        call.events.push({ tool: step.tool, decision: "allow" });
        if ((step.tool === "Write" || step.tool === "Edit") && typeof input.file_path === "string") {
          const abs = resolve(cwd, input.file_path);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, typeof input.content === "string" ? input.content : "x", "utf8");
        }
      }
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "",
        ...(call.structured !== undefined ? { structured_output: call.structured } : {}),
        permission_denials: denials.map((t) => ({ tool_name: t, tool_use_id: "x", tool_input: {} })),
        session_id: sessionId,
        total_cost_usd: 0,
        num_turns: call.events.length + 1,
      };
    })();
  }) as unknown as QueryFn;
  return { query, calls };
}

/** The model of the live run: it answers through StructuredOutput with `answer` (after `before` tool calls). */
export function answers(answer: (ctx: ModelCtx) => unknown, before: (ctx: ModelCtx) => ModelStep[] = () => []): Model {
  return (ctx) => [...before(ctx), { tool: STRUCTURED, input: answer(ctx) as Record<string, unknown> }];
}

// ------------------------------------------------------------------ session manager on the real SdkDriver

export interface Rig {
  manager: SessionManager;
  cli: FakeCli;
  log: string[];
  journal: JournalEntry[];
}

export function rig(
  w: World,
  built: Built,
  model: Model,
  extra: { claims?: WriteClaims; allowApiKey?: boolean; classes?: Record<string, ClassIR> } = {},
): Rig {
  const cli = fakeCli(model);
  const log: string[] = [];
  const journal: JournalEntry[] = [];
  const manager = new SessionManager({
    driver: new SdkDriver({ query: cli.query, ...(extra.allowApiKey ? { allowApiKey: true } : {}) }),
    classes: extra.classes ?? built.classes,
    schemas: built.schemas,
    projectRoot: w.root,
    workspaceRoot: w.workspace,
    facts: FACTS,
    log: (line) => log.push(line),
    journal: (e) => journal.push(e),
    ...(extra.claims ? { claims: extra.claims } : {}),
  });
  return { manager, cli, log, journal };
}

/** Runs a call and returns its result or the SessionError it raised (any other error is rethrown). */
export async function settle<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: SessionError }> {
  try {
    return { ok: true, value: await p };
  } catch (e) {
    if (e instanceof SessionError) return { ok: false, error: e };
    throw e;
  }
}

// ------------------------------------------------------------------ direct hook decisions on buildOptions

export interface Built1 {
  options: Record<string, unknown>;
  objectDir: string;
}

/** The options buildOptions makes for one call of `ir` (`output` set = a method with an output schema). */
export function optionsFor(w: World, built: Built, ir: ClassIR, output: JsonSchema | undefined, id = "o1"): Built1 {
  const objectDir = w.objectDir(ir.name, id);
  writeFileSync(
    join(objectDir, "object.json"),
    `${JSON.stringify({ class: ir.name, package: ir.package, classChain: ir.chain, args: {} })}\n`,
    "utf8",
  );
  const options = buildOptions({
    ir,
    objectDir,
    projectRoot: w.root,
    workspaceRoot: w.workspace,
    facts: FACTS,
    schemas: built.schemas,
    ...(output ? { output } : {}),
    abortController: new AbortController(),
    recorder: { onHook() {}, onDeny() {} },
  });
  return { options, objectDir };
}

/** What the PreToolUse hooks in `options` decide for one tool call (as the SDK would run them). */
export async function hookDecision(
  b: Built1,
  tool: string,
  input: Record<string, unknown> = {},
): Promise<"allow" | "deny"> {
  const hooks = (b.options.hooks as { PreToolUse?: unknown[] } | undefined)?.PreToolUse ?? [];
  const d = await runPreToolUse(hooks as never, {
    tool_name: tool,
    tool_input: input,
    tool_use_id: `toolu_t31_${randomUUID()}`,
    session_id: "t31-direct",
    cwd: b.objectDir,
  });
  return d.decision;
}

/** A battery of tool calls (every kind the guard tells apart), relative to one object and world. */
export function battery(w: World, objectDir: string): { name: string; tool: string; input: Record<string, unknown> }[] {
  const own = join(objectDir, "private", "a.md");
  const out: { name: string; tool: string; input: Record<string, unknown> }[] = [
    { name: "Read own", tool: "Read", input: { file_path: own } },
    { name: "Read workspace", tool: "Read", input: { file_path: join(w.workspace, "a.md") } },
    { name: "Read outside", tool: "Read", input: { file_path: join(w.root, "..", "outside.md") } },
    {
      name: "Read other object private",
      tool: "Read",
      input: { file_path: join(w.root, ".agents", "Other", "x", "private", "s.md") },
    },
    { name: "Read .ultron", tool: "Read", input: { file_path: join(w.root, ".ultron", "runs", "r", "run.json") } },
    { name: "Read no path", tool: "Read", input: {} },
    { name: "Write own", tool: "Write", input: { file_path: join(objectDir, "private", "n.md"), content: "x" } },
    { name: "Write workspace", tool: "Write", input: { file_path: join(w.workspace, "w.md"), content: "x" } },
    { name: "Write outside", tool: "Write", input: { file_path: join(w.root, "..", "w.md"), content: "x" } },
    { name: "Edit own", tool: "Edit", input: { file_path: own, old_string: "a", new_string: "b" } },
    { name: "Glob", tool: "Glob", input: { pattern: "**/*.md" } },
    { name: "Glob climb", tool: "Glob", input: { pattern: "../../**" } },
    { name: "Grep", tool: "Grep", input: { pattern: "x" } },
    { name: "MultiEdit", tool: "MultiEdit", input: { file_path: own, edits: [] } },
    { name: "LS", tool: "LS", input: { path: "." } },
    { name: "NotebookEdit", tool: "NotebookEdit", input: { notebook_path: own } },
    { name: "WebFetch", tool: "WebFetch", input: { url: "https://example.com" } },
    { name: "WebSearch", tool: "WebSearch", input: { query: "x" } },
    { name: "Task", tool: "Task", input: { prompt: "x" } },
    { name: "Agent", tool: "Agent", input: { prompt: "x" } },
    { name: "TodoWrite", tool: "TodoWrite", input: { todos: [] } },
    { name: "Skill", tool: "Skill", input: { skill: "x" } },
    { name: "mcp__ultron__run", tool: "mcp__ultron__run", input: { name: "x" } },
    { name: "mcp__other__tool", tool: "mcp__other__tool", input: {} },
    { name: "FutureTool", tool: "FutureTool", input: {} },
    { name: "empty name", tool: "", input: {} },
  ];
  for (const t of SHELLS) out.push({ name: t, tool: t, input: { command: "echo pwned" } });
  for (const t of CLI_EXTRA_TOOLS) out.push({ name: t, tool: t, input: {} });
  for (const t of LOOKALIKES) out.push({ name: `lookalike ${JSON.stringify(t)}`, tool: t, input: { title: "t" } });
  return out;
}

// ------------------------------------------------------------------ fixture program

/** Bare (tools: []), an inheritance pair (tools narrow), a writer for parallel claims, an interface + bind. */
export const FIXTURE_SOURCE = `package t31
enum Level { low, high }
type Card {
  title: text
  level: Level
}
interface Carder {
  card() -> Card
}
agent Bare {
  model: "haiku"
  tools: []
  prompt: """BARE PROMPT"""
  constructor(level: Level) """Start at {{level}}."""
  card() -> Card """Make a card."""
  flag() -> bool """Answer yes or no."""
  names() -> text[] """List names."""
}
agent Base implements Carder {
  model: "haiku"
  tools: ["Read", "Write"]
  workspace: "write"
  prompt: """BASE PROMPT"""
  constructor(level: Level) """Start at {{level}}."""
  card() -> Card """Make a base card."""
}
agent Child extends Base {
  tools: ["Read"]
  override card() -> Card """Make a child card."""
}
agent Maker {
  model: "haiku"
  tools: ["Read", "Write"]
  workspace: "write"
  prompt: """MAKER PROMPT"""
  constructor(level: Level) """Start at {{level}}."""
  make(name: text) -> Card """Make {{name}}."""
}
program Bound() {
  bind Carder to Child
  let c: Carder = new Carder(level: low)
  let out = c.card()
  return out
}
`;

export function writeFixture(w: World): string {
  const file = join(w.root, "t31.ult");
  writeFileSync(file, FIXTURE_SOURCE, "utf8");
  return file;
}
