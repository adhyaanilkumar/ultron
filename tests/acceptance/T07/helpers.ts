// T07 acceptance helpers (not a test file).
//
// ASSUMED PUBLIC API (src/guard/index.ts), written by the tester before any code exists:
//
//   export type WorkspaceRule =
//     | "none" | "read" | "write"
//     | { read?: string[]; write?: string[]; deny?: string[] };   // globs relative to workspaceRoot
//
//   export interface GuardContext {
//     className: string;        // class of the calling object
//     classChain: string[];     // [className, parent, grandparent, ...]
//     package: string;          // package of the calling class
//     instanceDir: string;      // abs: <projectRoot>/.agents/<Class>/<id>; also the session cwd
//     projectRoot: string;      // abs: holds .agents/ (agentsRoot) and .ultron/ (runs, transcripts, build)
//     workspaceRoot: string;    // abs: the program's target directory
//     workspace: WorkspaceRule;
//     tools: string[];          // class `tools:` allowlist
//     journal?: (e: { tool: string; decision: "allow" | "deny"; reason?: string; path?: string }) => void;
//   }
//
//   export interface Guard {
//     hooks: { PreToolUse: HookCallbackMatcher[] };  // SDK shape: { matcher?: string; hooks: HookCallback[] }
//     readonly denials: number;                      // hook denials so far in this call
//     check(): void;                                 // throws GuardViolation when denials > 5
//   }
//   export function createGuard(ctx: GuardContext): Guard;
//   export class GuardViolation extends Error { kind: "GuardViolation"; denials: number }
//
// Other objects' class, package and class chain are read from <instanceDir>/object.json
// ({ class, id, package, classChain }), as spec section 4 says. Missing object.json => fail closed.
// A hook "denies" by returning { hookSpecificOutput: { hookEventName: "PreToolUse",
// permissionDecision: "deny", permissionDecisionReason } } (Agent SDK hooks doc, 2026-11-25).
// Anything else (e.g. {} or "allow") counts as allowed.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { createGuard, type GuardContext } from "../../../src/guard/index.js";

export type Ws = GuardContext["workspace"];

export interface Obj {
  cls: string;
  id: string;
  pkg: string;
  chain: string[];
  dir: string;
}

export interface World {
  base: string;
  root: string;
  agents: string;
  ultron: string;
  ws: string;
  A: Obj; // Developer extends Worker, package sdlc
  B: Obj; // Reviewer, package sdlc (same package as A)
  W: Obj; // Worker, package core (A's superclass)
  S: Obj; // Stranger, package other (unrelated)
}

function mkObj(agents: string, cls: string, id: string, pkg: string, chain: string[]): Obj {
  const dir = join(agents, cls, id);
  for (const a of ["public", "protected", "private"]) {
    mkdirSync(join(dir, a), { recursive: true });
    writeFileSync(join(dir, a, "notes.md"), `# ${cls} ${a}\n`);
  }
  writeFileSync(join(dir, "object.json"), JSON.stringify({ class: cls, id, package: pkg, classChain: chain }));
  return { cls, id, pkg, chain, dir };
}

/** Real temp tree; every path contains spaces ("Anil Kumar ML", "work space"). */
export function makeWorld(): World {
  const base = mkdtempSync(join(tmpdir(), "ultron t07 "));
  const root = join(base, "Anil Kumar ML", "my proj");
  const agents = join(root, ".agents");
  const ultron = join(root, ".ultron");
  const ws = join(base, "Anil Kumar ML", "work space");
  mkdirSync(join(ultron, "runs", "r1", "transcripts"), { recursive: true });
  writeFileSync(join(ultron, "runs", "r1", "transcripts", "s1.jsonl"), "{}\n");
  writeFileSync(join(ultron, "runs", "r1", "journal.jsonl"), "{}\n");
  mkdirSync(join(ultron, "build"), { recursive: true });
  writeFileSync(join(ultron, "build", "Developer.json"), "{}\n");
  for (const d of ["src", "docs", join("tests", "acceptance", "T01"), join("tests", "unit")]) {
    mkdirSync(join(ws, d), { recursive: true });
  }
  writeFileSync(join(ws, "README.md"), "# ws\n");
  writeFileSync(join(ws, "src", "a.ts"), "export {};\n");
  writeFileSync(join(ws, "docs", "d.md"), "# d\n");
  writeFileSync(join(ws, "tests", "acceptance", "T01", "x.test.ts"), "// t\n");
  return {
    base,
    root,
    agents,
    ultron,
    ws,
    A: mkObj(agents, "Developer", "a1", "sdlc", ["Developer", "Worker"]),
    B: mkObj(agents, "Reviewer", "b1", "sdlc", ["Reviewer"]),
    W: mkObj(agents, "Worker", "w1", "core", ["Worker"]),
    S: mkObj(agents, "Stranger", "s1", "other", ["Stranger"]),
  };
}

export const FILE_TOOLS = ["Read", "Write", "Edit", "NotebookEdit", "Glob", "Grep"];

export function ctxFor(w: World, o: Obj, over: Partial<GuardContext> = {}): GuardContext {
  return {
    className: o.cls,
    classChain: o.chain,
    package: o.pkg,
    instanceDir: o.dir,
    projectRoot: w.root,
    workspaceRoot: w.ws,
    workspace: "none",
    tools: FILE_TOOLS,
    ...over,
  };
}

export interface Outcome {
  denied: boolean;
  reasons: string[];
}

type AnyHook = (input: unknown, toolUseID: string | undefined, opts: { signal: AbortSignal }) => unknown;

/** Runs every PreToolUse matcher that matches `tool` (SDK semantics: matcher is a regex on tool name; none = all). */
export async function call(
  guard: ReturnType<typeof createGuard>,
  w: World,
  cwd: string,
  tool: string,
  toolInput: Record<string, unknown>,
): Promise<Outcome> {
  const matchers = guard.hooks.PreToolUse;
  expect(Array.isArray(matchers)).toBe(true);
  const out: Outcome = { denied: false, reasons: [] };
  for (const m of matchers) {
    if (m.matcher !== undefined && !new RegExp(`^(?:${m.matcher})$`).test(tool)) continue;
    for (const h of m.hooks as unknown as AnyHook[]) {
      const res = (await h(
        {
          hook_event_name: "PreToolUse",
          session_id: "s1",
          transcript_path: join(w.ultron, "runs", "r1", "transcripts", "s1.jsonl"),
          cwd,
          permission_mode: "dontAsk",
          tool_name: tool,
          tool_input: toolInput,
          tool_use_id: "tu1",
        },
        "tu1",
        { signal: new AbortController().signal },
      )) as { hookSpecificOutput?: Record<string, unknown> } | undefined;
      const hso = res?.hookSpecificOutput;
      if (hso?.permissionDecision === "deny") {
        expect(hso.hookEventName).toBe("PreToolUse");
        expect(typeof hso.permissionDecisionReason).toBe("string");
        expect(String(hso.permissionDecisionReason).length).toBeGreaterThan(0);
        out.denied = true;
        out.reasons.push(String(hso.permissionDecisionReason));
      }
    }
  }
  return out;
}

/** Convenience: build a guard for object `o` and run one tool call with cwd = its instance dir. */
export async function asObj(
  w: World,
  o: Obj,
  tool: string,
  toolInput: Record<string, unknown>,
  over: Partial<GuardContext> = {},
): Promise<Outcome> {
  const g = createGuard(ctxFor(w, o, over));
  return call(g, w, o.dir, tool, toolInput);
}

export { createGuard };
