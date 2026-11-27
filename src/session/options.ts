// SDK options per call (spec section 5.3, section 4 Tools and Bash rows). Names checked against the installed
// @anthropic-ai/claude-agent-sdk 0.3.331 `Options` type: cwd, systemPrompt, settingSources, permissionMode,
// model, maxTurns, maxBudgetUsd, allowedTools, disallowedTools, outputFormat, hooks, mcpServers, resume,
// abortController, env (replaces the child env when given), plugins (T40).
import type { ClassIR, JsonSchema } from "../compiler/index.js";
import type { Facts } from "../facts.js";
import {
  createDocValidator,
  createGuard,
  type Guard,
  type HookCallback,
  type JournalEntry,
  type WriteClaims,
} from "../guard/index.js";
import { cliOutputSchema } from "./cli-schema.js";
import { type Schemas, stateFiles } from "./contracts.js";
import { contextPlugins, sessionEnv } from "./personal-context.js";
import { ULTRON_RUN_TOOL } from "./ultron-mcp.js";

/** Shell tools: never allowed in V0, whatever a class lists (spec section 4 Bash row). */
export const SHELL_TOOLS = ["Bash", "BashOutput", "KillShell", "KillBash", "PowerShell", "Monitor"] as const;

/**
 * Built-in tools the runtime knows (sdk-tools.d.ts of SDK 0.3.331 plus older names). Every one not in a
 * class's `tools:` goes to `disallowedTools`; tools not listed here are caught by the no-matcher hook.
 */
export const KNOWN_TOOLS = [
  ...SHELL_TOOLS,
  "Agent",
  "Task",
  "Read",
  "Write",
  "Edit",
  "MultiEdit",
  "Glob",
  "Grep",
  "LS",
  "NotebookEdit",
  "NotebookRead",
  "WebFetch",
  "WebSearch",
  "TodoWrite",
  "ExitPlanMode",
  "EnterPlanMode",
  "AskUserQuestion",
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
  "TaskStop",
  "TaskCreate",
  "TaskGet",
  "TaskUpdate",
  "TaskList",
  "TaskOutput",
  "CronCreate",
  "CronDelete",
  "CronList",
  "ScheduleWakeup",
  "RemoteTrigger",
  "Workflow",
  "Skill",
  "SlashCommand",
] as const;

const SHELL = new Set<string>(SHELL_TOOLS.map((t) => t.toLowerCase()));
/** Case-insensitive, trimmed, name before any `(` (round 3): `BASH(*)` and `bash` are shell tools too. */
export function isShellTool(t: string): boolean {
  return SHELL.has(toolBaseName(t).toLowerCase());
}

/** Receives what every hook call sees: activity, the session id, and denials. */
export interface HookRecorder {
  onHook(input: unknown): void;
  /** T31: also gets the hook input's tool name and the denying hook's own reason (never the tool input). */
  onDeny(toolUseId: string, tool: string, reason: string): void;
}

export interface BuildOptionsInput {
  ir: ClassIR;
  objectDir: string;
  projectRoot: string;
  workspaceRoot: string;
  facts: Facts;
  schemas: Schemas;
  /** Compiled method output schema (sent as its CLI view); undefined for constructors (no outputFormat). */
  output?: JsonSchema;
  resume?: string;
  abortController: AbortController;
  journal?: (e: JournalEntry) => void;
  recorder: HookRecorder;
  /** The in-process `ultron` server config, for classes with `commands:`. */
  ultronServer?: Record<string, unknown>;
  /** T13: the run's write-claim table and the call's iteration path, for the path guard. */
  claims?: WriteClaims;
  iteration?: readonly number[];
  /** Receives the path guard made for this request (T13: the manager reads its write conflicts). */
  onGuard?: (g: Guard) => void;
}

export function hasCommands(ir: ClassIR): boolean {
  return ir.commands !== undefined && Object.keys(ir.commands).length > 0;
}

/** Tool name of a tool entry or permission rule: `Bash(rm:*)` -> `Bash`. */
export function toolBaseName(t: string): string {
  const i = t.indexOf("(");
  return (i >= 0 ? t.slice(0, i) : t).trim();
}

/**
 * The tools the session may use without asking: class tools minus shell tools (by name before any rule
 * parentheses, so `Bash(*)` is dropped too), plus `mcp__ultron__run`.
 */
export function allowedToolsOf(ir: ClassIR): string[] {
  const out = ir.tools.filter((t) => !isShellTool(t));
  if (hasCommands(ir)) out.push(ULTRON_RUN_TOOL);
  return [...new Set(out)];
}

export function disallowedToolsOf(allowed: string[]): string[] {
  const ok = new Set(allowed);
  return KNOWN_TOOLS.filter((t) => isShellTool(t) || !ok.has(t));
}

export function modelOf(ir: ClassIR, facts: Facts): string | undefined {
  if (ir.model === undefined) return undefined;
  const models = facts.models as Record<string, string>;
  return Object.hasOwn(models, ir.model) ? models[ir.model] : ir.model;
}

/** Class prompt chain (parent first), then the dated facts block (design rule: inject facts). */
export function appendPrompt(ir: ClassIR, facts: Facts): string {
  const chain = ir.promptChain.length > 0 ? ir.promptChain.map((p) => p.text) : [ir.prompt];
  const factsBlock = [
    "## Facts (from ultron's dated reference file; trust these over your own memory)",
    `- Today's date: ${facts.date}`,
    `- Model ids: opus ${facts.models.opus}, sonnet ${facts.models.sonnet}, haiku ${facts.models.haiku}`,
    `- INR per USD (estimate, as of ${facts.inr.as_of}): ${facts.inr.usd_rate}`,
  ].join("\n");
  return [...chain.filter((t) => t.trim() !== ""), factsBlock].join("\n\n");
}

function wrap(cb: HookCallback, rec: HookRecorder): HookCallback {
  return async (input, toolUseID, opts) => {
    rec.onHook(input);
    const out = await cb(input, toolUseID, opts);
    const specific = (
      out as { hookSpecificOutput?: { permissionDecision?: unknown; permissionDecisionReason?: unknown } }
    ).hookSpecificOutput;
    if (specific?.permissionDecision === "deny") {
      const i = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
      const id = typeof i.tool_use_id === "string" ? i.tool_use_id : (toolUseID ?? `anon-${Math.random()}`);
      const tool = typeof i.tool_name === "string" ? i.tool_name : "";
      const reason = typeof specific.permissionDecisionReason === "string" ? specific.permissionDecisionReason : "";
      rec.onDeny(id, tool, reason);
    }
    return out;
  };
}

export function buildOptions(x: BuildOptionsInput): Record<string, unknown> {
  const { ir } = x;
  const allowed = allowedToolsOf(ir);
  const guard = createGuard({
    className: ir.name,
    classChain: [...ir.chain],
    package: ir.package,
    instanceDir: x.objectDir,
    projectRoot: x.projectRoot,
    workspaceRoot: x.workspaceRoot,
    workspace: (ir.workspace ?? "none") as Parameters<typeof createGuard>[0]["workspace"],
    tools: allowed,
    // T31: the same condition that sets outputFormat below; allowedTools/disallowedTools stay as they are.
    structuredOutput: Boolean(x.output),
    ...(x.journal ? { journal: x.journal } : {}),
    ...(x.claims ? { claims: x.claims } : {}),
    ...(x.iteration ? { iteration: [...x.iteration] } : {}),
  });
  x.onGuard?.(guard);
  const docs = createDocValidator({
    cwd: x.objectDir,
    stateFiles: stateFiles(ir, x.objectDir, x.schemas),
    ...(x.journal ? { journal: x.journal } : {}),
  });
  const pre = [...guard.hooks.PreToolUse, ...docs.hooks.PreToolUse].map((m) => ({
    ...m,
    hooks: m.hooks.map((h) => wrap(h, x.recorder)),
    onFailure: "block" as const,
  }));
  const post = guard.hooks.PostToolUse.map((m) => ({
    ...m,
    hooks: m.hooks.map((h) => wrap(h, x.recorder)),
    onFailure: "block" as const,
  }));

  const options: Record<string, unknown> = {
    cwd: x.objectDir,
    systemPrompt: { type: "preset", preset: "claude_code", append: appendPrompt(ir, x.facts) },
    settingSources: [],
    permissionMode: "dontAsk",
    allowedTools: allowed,
    disallowedTools: disallowedToolsOf(allowed),
    hooks: { PreToolUse: pre, PostToolUse: post },
    abortController: x.abortController,
    // T40: no personal context. The parent env with the auto-memory and git-status switches forced on (written
    // last, so no inherited value or casing wins), and ultron's plugin that drops the account e-mail block.
    env: sessionEnv(),
    plugins: contextPlugins(),
  };
  const model = modelOf(ir, x.facts);
  if (model !== undefined) options.model = model;
  if (ir.maxTurns !== undefined) options.maxTurns = ir.maxTurns;
  if (ir.budget !== undefined) options.maxBudgetUsd = ir.budget;
  // T30: the CLI gets a fresh CLI view of the compiled schema (draft-07 strict, object root); the compiled one
  // stays the contract the manager validates against.
  if (x.output) options.outputFormat = { type: "json_schema", schema: cliOutputSchema(x.output) };
  if (x.ultronServer) options.mcpServers = { ultron: x.ultronServer };
  if (x.resume !== undefined) options.resume = x.resume;
  return options;
}
