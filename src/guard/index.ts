// T07: tool allowlist + path guard as Agent SDK PreToolUse hook callbacks (spec section 4, 4.2).
// Hook shapes per code.claude.com/docs/en/agent-sdk/hooks (checked 2026-11-25). The SDK is not a dependency
// yet (T06), so the shapes are typed here structurally; they stay assignable to the SDK's HookCallbackMatcher.
import path from "node:path";
import { type WriteClaims, WriteConflict } from "./claims.js";
import { filterSearchOutput } from "./filter.js";
import { expandBraces, globMayClimb, staticPrefix } from "./glob.js";
import { type Canon, canonical, IS_WINDOWS, isWithin } from "./paths.js";
import { type Access, decide, normalizeWorkspace, type WorkspaceRule, type Zones } from "./policy.js";

export { type IterationPath, WriteClaims, WriteConflict } from "./claims.js";
export type { DocValidator, DocValidatorContext, StateFile, StateKind } from "./docs.js";
export { createDocValidator, DOC_WRITE_MATCHER } from "./docs.js";
export type { WorkspaceRule } from "./policy.js";

export interface JournalEntry {
  tool: string;
  decision: "allow" | "deny";
  reason?: string;
  path?: string;
  /** The call's `parallel for` iteration path (T13); set whenever the guard has one. */
  iteration?: number[];
}

export interface GuardContext {
  className: string;
  classChain: string[];
  package: string;
  /** <projectRoot>/.agents/<Class>/<id>; also the session cwd. */
  instanceDir: string;
  /** Holds .agents/ and .ultron/. */
  projectRoot: string;
  workspaceRoot: string;
  workspace: WorkspaceRule;
  tools: string[];
  /**
   * T31: the request has an output schema (`outputFormat` is set), so the CLI's built-in return channel
   * `StructuredOutput` is allowed, by exact name only. Constructors leave it unset: no new allowance.
   */
  structuredOutput?: boolean;
  journal?: (e: JournalEntry) => void;
  /** T13: the write-claim table shared by every guard of one run. */
  claims?: WriteClaims;
  /** T13: the iteration path of the call; no path (or []) = outside any parallel for, so no claims. */
  iteration?: readonly number[];
}

export interface PreToolUseDeny {
  hookSpecificOutput: {
    hookEventName: "PreToolUse";
    permissionDecision: "deny";
    permissionDecisionReason: string;
  };
}
export interface PostToolUseReplace {
  hookSpecificOutput: {
    hookEventName: "PostToolUse";
    updatedToolOutput: unknown;
    additionalContext?: string;
  };
}
export type HookOutput = Partial<PreToolUseDeny> | Partial<PostToolUseReplace>;
export type HookCallback = (
  input: unknown,
  toolUseID: string | undefined,
  options: { signal: AbortSignal },
) => Promise<HookOutput>;
export interface HookCallbackMatcher {
  matcher?: string;
  hooks: HookCallback[];
  timeout?: number;
  /** SDK default "continue" lets the action go ahead when a hook throws; the guard always fails closed. */
  onFailure?: "continue" | "block";
}

export interface Guard {
  hooks: { PreToolUse: HookCallbackMatcher[]; PostToolUse: HookCallbackMatcher[] };
  readonly denials: number;
  /** T13: writes denied in this guard because another iteration holds the file's claim. */
  readonly conflicts: number;
  /** Throws WriteConflict when any write was denied for a claim, else GuardViolation past MAX_DENIALS. */
  check(): void;
}

/** More than this many hook denials in one call raise GuardViolation (spec section 4 Errors). */
export const MAX_DENIALS = 5;

export class GuardViolation extends Error {
  readonly kind = "GuardViolation" as const;
  readonly denials: number;
  constructor(denials: number) {
    super(`GuardViolation: ${denials} tool calls denied in one call (limit ${MAX_DENIALS})`);
    this.name = "GuardViolation";
    this.denials = denials;
  }
}

/**
 * T31 (measured 2026-11-27): the tool through which the CLI's model returns its typed answer when `--json-schema`
 * is set. It takes only the answer (no path); the CLI and the manager validate that answer against the schema.
 */
export const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

/** Shell tools are never allowed in V0, even if a class lists them (spec section 4 Bash). */
const SHELL_TOOLS = new Set(["Bash", "BashOutput", "KillShell", "KillBash", "PowerShell", "Monitor"]);
/** Tools that take paths the guard does not check: denied rather than let through unchecked. */
const UNCHECKED_PATH_TOOLS = new Set(["MultiEdit", "LS", "NotebookRead"]);
const FILE_ACCESS: Record<string, { field: string; access: Access }> = {
  Read: { field: "file_path", access: "read" },
  Write: { field: "file_path", access: "write" },
  Edit: { field: "file_path", access: "write" },
  NotebookEdit: { field: "notebook_path", access: "write" },
};

interface Target {
  canon: Canon;
  access: Access;
}

function mustCanon(cwd: string, p: string): Extract<Canon, { ok: true }> {
  const c = canonical(cwd, p);
  if (!c.ok) throw new Error(c.reason);
  return c;
}

/** Leading `X:` followed by a separator: the only place a colon may appear in a Glob pattern (Windows). */
const DRIVE_START = /^[A-Za-z]:[\\/]/;

/**
 * One brace-free Glob pattern (one expansion) as its own pattern: syntax that could reach outside what
 * canonical() sees is denied; otherwise the search root is the pattern's own static prefix. The most
 * permissive matcher is assumed.
 */
function globExpansionTarget(e: string, baseAbs: string): Target | string {
  if (/[()|]/.test(e)) return "Glob pattern uses extglob syntax ( ) | (fail closed)";
  if (/[\\/]{2}/.test(e)) return "Glob pattern has repeated separators (UNC or a jump to an absolute path)";
  const colonAt = e.indexOf(":");
  if (colonAt >= 0) {
    const okDrive = IS_WINDOWS && DRIVE_START.test(e) && e.indexOf(":", 2) < 0;
    if (!okDrive) return "Glob pattern has a drive letter or `:` outside the start";
  }
  if (e.split(/[\\/]/).some((s) => s.startsWith("~"))) return "Glob pattern uses `~` (home dir expansion)";
  const prefix = staticPrefix(e);
  const rest = e.slice(prefix.length);
  // A literal `..` in the static prefix is resolved by canonical(); after it, any form a glob engine could
  // expand to `..` (classes, escapes) is denied. On posix `\` is an escape, so an escaped static prefix is
  // not what canonical() would see: deny that too.
  if (globMayClimb(rest)) return "Glob pattern may climb with `..` (braces, classes, escapes or extglobs)";
  if (!IS_WINDOWS && prefix.includes("\\")) return "Glob pattern uses `\\` escapes in its static prefix";
  // staticPrefix() drops trailing separators: keep a bare root ("/*") or drive ("C:/*") absolute, never
  // let it fall back to the cwd or to Windows' drive-relative "C:".
  let root = prefix.length > 0 ? prefix : ".";
  if (prefix === "" && /^[\\/]/.test(e)) root = e.slice(0, 1);
  if (/^[A-Za-z]:$/.test(root)) root += "/";
  return { canon: canonical(baseAbs, root), access: "search" };
}

/** Works out which paths a file tool touches, or returns a reason to deny. */
function targetsOf(tool: string, input: Record<string, unknown>, cwd: string): Target[] | string {
  const file = FILE_ACCESS[tool];
  if (file) {
    const p = input[file.field];
    if (typeof p !== "string" || p.length === 0) return `${tool} call has no ${file.field} (fail closed)`;
    return [{ canon: canonical(cwd, p), access: file.access }];
  }
  const p = input.path;
  if (p !== undefined && (typeof p !== "string" || p.length === 0)) return `${tool} path must be a non-empty string`;
  const base = typeof p === "string" ? p : ".";
  if (tool === "Grep") return [{ canon: canonical(cwd, base), access: "search" }];
  // Glob: the pattern is a path too. Expand braces over the whole pattern first, then check every
  // expansion as its own pattern with its own static prefix (which may be absolute). Any denial denies.
  const pattern = input.pattern;
  if (typeof pattern !== "string" || pattern.length === 0) return "Glob call has no pattern (fail closed)";
  const expansions = expandBraces(pattern);
  if (expansions === null) return "Glob pattern has too many brace expansions (fail closed)";
  const baseCanon = canonical(cwd, base);
  if (!baseCanon.ok) return [{ canon: baseCanon, access: "search" }];
  const out: Target[] = [];
  for (const e of expansions) {
    const t = globExpansionTarget(e, baseCanon.abs);
    if (typeof t === "string") return `${t}: ${e}`;
    out.push(t);
  }
  return out;
}

export function createGuard(ctx: GuardContext): Guard {
  const own = mustCanon(ctx.projectRoot, ctx.instanceDir);
  const agents = mustCanon(ctx.projectRoot, path.join(ctx.projectRoot, ".agents"));
  const ultron = mustCanon(ctx.projectRoot, path.join(ctx.projectRoot, ".ultron"));
  const ws = mustCanon(ctx.projectRoot, ctx.workspaceRoot);
  // Policy is fixed when the guard is made (L8): copy the inputs.
  const zones: Zones = {
    own: own.key,
    agents: agents.key,
    agentsAbs: agents.abs,
    ultron: ultron.key,
    ws: ws.key,
    className: ctx.className,
    classChain: [...ctx.classChain],
    package: ctx.package,
    workspace: normalizeWorkspace(ctx.workspace),
  };
  const allowed = new Set(ctx.tools);
  const structuredOutput = ctx.structuredOutput === true;
  const cwd = own.abs; // the session cwd is the instance dir; the hook input's cwd is not trusted
  let denials = 0;
  let conflicts = 0;
  const claims = ctx.claims;
  const iteration = Array.isArray(ctx.iteration) && ctx.iteration.length > 0 ? [...ctx.iteration] : undefined;

  /** A workspace file (not the own dir, .agents/ or .ultron/): the only kind of write a claim covers. */
  const isWorkspaceFile = (key: string): boolean =>
    isWithin(key, zones.ws) &&
    !isWithin(key, zones.own) &&
    !isWithin(key, zones.agents) &&
    !isWithin(key, zones.ultron);

  /** T13: an allowed workspace write claims its file; a write held by an unrelated iteration conflicts. */
  function claimWrite(tool: string, input: Record<string, unknown>): string | undefined {
    const file = FILE_ACCESS[tool];
    if (!claims || !iteration || file?.access !== "write") return undefined;
    const p = input[file.field];
    if (typeof p !== "string") return undefined;
    const c = canonical(cwd, p);
    if (!c.ok || !isWorkspaceFile(c.key)) return undefined;
    const holder = claims.claim(c.key, iteration);
    if (holder === null) return undefined;
    conflicts++;
    return `WriteConflict: ${c.abs} is claimed by iteration ${JSON.stringify(holder)} of this parallel for, so iteration ${JSON.stringify(iteration)} may not write it until the loop ends`;
  }

  function decideCall(tool: string, input: Record<string, unknown>): { reason?: string; path?: string } {
    if (SHELL_TOOLS.has(tool)) return { reason: `${tool}: shell tools (Bash) are never allowed in V0; use commands:` };
    // T31: exact name only; no path, so no path rule, no journal path and no write claim.
    if (structuredOutput && tool === STRUCTURED_OUTPUT_TOOL) return {};
    if (!allowed.has(tool)) return { reason: `${tool} is not in this class's tools: allowlist` };
    if (UNCHECKED_PATH_TOOLS.has(tool)) return { reason: `${tool} is not supported by the path guard` };
    if (!(tool in FILE_ACCESS) && tool !== "Glob" && tool !== "Grep") return {};
    const ts = targetsOf(tool, input, cwd);
    if (typeof ts === "string") return { reason: ts };
    let first: string | undefined;
    for (const t of ts) {
      if (!t.canon.ok) return { reason: `bad path: ${t.canon.reason}` };
      first ??= t.canon.abs;
      const reason = decide(zones, t.canon, t.access);
      if (reason !== null) return { reason, path: t.canon.abs };
    }
    return first === undefined ? { reason: "no path to check (fail closed)" } : { path: first };
  }

  const hook: HookCallback = async (input) => {
    const i = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const tool = typeof i.tool_name === "string" ? i.tool_name : "";
    const toolInput = (typeof i.tool_input === "object" && i.tool_input !== null ? i.tool_input : {}) as Record<
      string,
      unknown
    >;
    let d: { reason?: string; path?: string };
    try {
      d = tool ? decideCall(tool, toolInput) : { reason: "hook input has no tool_name" };
      if (d.reason === undefined) {
        const conflict = claimWrite(tool, toolInput);
        if (conflict !== undefined) d = { ...d, reason: conflict };
      }
    } catch (e) {
      d = { reason: `guard error (fail closed): ${(e as Error).message}` };
    }
    const entry: JournalEntry = { tool, decision: d.reason === undefined ? "allow" : "deny" };
    if (d.reason !== undefined) entry.reason = d.reason;
    if (d.path !== undefined) entry.path = d.path;
    if (iteration) entry.iteration = [...iteration];
    ctx.journal?.(entry);
    if (d.reason === undefined) return {};
    denials++;
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: d.reason,
      },
    };
  };

  const allows = (c: Extract<Canon, { ok: true }>): boolean => decide(zones, c, "read") === null;

  // T20 (decisions 25, 26): Glob/Grep hits are realpath-checked; any hit a Read could not see is removed.
  // Any error withholds the output (fail closed); filtering is not a denial.
  const postHook: HookCallback = async (input) => {
    try {
      const i = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
      const tool = typeof i.tool_name === "string" ? i.tool_name : "";
      const toolInput = (typeof i.tool_input === "object" && i.tool_input !== null ? i.tool_input : {}) as Record<
        string,
        unknown
      >;
      const r = filterSearchOutput(tool, toolInput, i.tool_response, { cwd, allows });
      if (r.action === "keep") return {};
      ctx.journal?.({ tool, decision: "allow", reason: r.note, ...(iteration ? { iteration: [...iteration] } : {}) });
      return {
        hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: r.output, additionalContext: r.note },
      };
    } catch (e) {
      const note = `ultron path guard withheld this search output (guard error, fail closed): ${(e as Error).message}`;
      return {
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          updatedToolOutput: "[ultron path guard] output withheld",
          additionalContext: note,
        },
      };
    }
  };

  return {
    hooks: {
      PreToolUse: [{ hooks: [hook], onFailure: "block" }],
      PostToolUse: [{ matcher: "Glob|Grep", hooks: [postHook], onFailure: "block" }],
    },
    get denials() {
      return denials;
    },
    get conflicts() {
      return conflicts;
    },
    check() {
      if (conflicts > 0) {
        throw new WriteConflict(
          `${conflicts} workspace write(s) in this call were denied: another iteration of the parallel for claimed the file`,
        );
      }
      if (denials > MAX_DENIALS) throw new GuardViolation(denials);
    },
  };
}
