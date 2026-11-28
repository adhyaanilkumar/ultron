// T20 acceptance helpers (not a test file).
//
// ASSUMED NEW API (src/guard/index.ts), written by the tester before any code exists:
//
//   export interface Guard {
//     hooks: {
//       PreToolUse: HookCallbackMatcher[];   // unchanged from T07
//       PostToolUse: HookCallbackMatcher[];  // NEW: result filter for Glob and Grep
//     };
//     ...
//   }
//
// The PostToolUse callback gets the SDK's PostToolUseHookInput
//   { hook_event_name: "PostToolUse", tool_name, tool_input, tool_response, tool_use_id, cwd, ... }
// where tool_response is the SDK's GlobOutput { filenames, numFiles, truncated, durationMs } or
// GrepOutput { mode, filenames, numFiles, content?, numLines?, numMatches? }.
// To filter, it returns
//   { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: <filtered output> } }
// (Agent SDK 0.3.331 sdk.d.ts PostToolUseHookSpecificOutput.updatedToolOutput: "Replaces the tool output
// before it is sent to the model"; hooks doc 2026-11-25: works "for built-in and MCP tools").
// Each hit is realpath-checked (junctions followed) and kept only if a Read of it would be allowed.
// A response shape the guard does not understand must not reach the model unfiltered (fail closed).
// Returning {} means "output unchanged". Alternatively the PreToolUse hook may deny the whole call.
//
// The search engine is simulated here: walk() follows junctions like ripgrep/the Glob tool would, and
// reports paths as seen through the link (not realpaths), absolute, with native separators.
import { readdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { createGuard, type GuardContext } from "../../../src/guard/index.js";
import type { World } from "../T07/helpers.js";

export { asObj, ctxFor, makeWorld, type World } from "../T07/helpers.js";

type AnyHook = (input: unknown, toolUseID: string | undefined, opts: { signal: AbortSignal }) => unknown;
interface Matcher {
  matcher?: string;
  hooks: AnyHook[];
}

/** Creates a real directory junction (Windows) or dir symlink (posix). Returns a skip reason on failure. */
export function link(target: string, at: string): string | null {
  try {
    symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");
    return null;
  } catch (e) {
    return `junction creation failed: ${(e as Error).message}`;
  }
}

/** All files under root, following links, as paths through the link. */
export function walk(root: string, depth = 0): string[] {
  if (depth > 12) return [];
  const out: string[] = [];
  for (const name of readdirSync(root)) {
    const p = join(root, name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(p); // follows junctions and symlinks
    } catch {
      continue;
    }
    if (st.isDirectory()) out.push(...walk(p, depth + 1));
    else out.push(p);
  }
  return out;
}

export function globResponse(files: string[]): Record<string, unknown> {
  return { durationMs: 1, numFiles: files.length, filenames: files, truncated: false };
}

export function grepFilesResponse(files: string[], needle: string): Record<string, unknown> {
  const hits = files.filter((f) => readFileSync(f, "utf8").includes(needle));
  return { mode: "files_with_matches", numFiles: hits.length, filenames: hits };
}

export function grepContentResponse(files: string[], needle: string): Record<string, unknown> {
  const lines: string[] = [];
  const hitFiles: string[] = [];
  for (const f of files) {
    const fl = readFileSync(f, "utf8").split("\n");
    let hit = false;
    fl.forEach((l, i) => {
      if (l.includes(needle)) {
        lines.push(`${f}:${i + 1}:${l}`);
        hit = true;
      }
    });
    if (hit) hitFiles.push(f);
  }
  return {
    mode: "content",
    numFiles: hitFiles.length,
    filenames: [],
    content: lines.join("\n"),
    numLines: lines.length,
  };
}

export interface Seen {
  /** PreToolUse denied the call: nothing reaches the model. */
  denied: boolean;
  reasons: string[];
  /** What the model sees: the last updatedToolOutput, or the original response if no hook replaced it. */
  visible: unknown;
  replaced: boolean;
}

function matches(m: Matcher, tool: string): boolean {
  return m.matcher === undefined || new RegExp(`^(?:${m.matcher})$`).test(tool);
}

/**
 * Runs one Glob/Grep call the way the SDK would: PreToolUse hooks; if allowed, the (simulated) tool
 * response goes through every matching PostToolUse hook, and the last updatedToolOutput wins.
 */
export async function search(
  ctx: GuardContext,
  w: World,
  tool: "Glob" | "Grep",
  toolInput: Record<string, unknown>,
  response: unknown,
): Promise<Seen> {
  const guard = createGuard(ctx);
  const hooks = guard.hooks as unknown as Record<string, Matcher[] | undefined>;
  const base = {
    session_id: "s1",
    transcript_path: join(w.ultron, "runs", "r1", "transcripts", "s1.jsonl"),
    cwd: ctx.instanceDir,
    permission_mode: "dontAsk",
    tool_name: tool,
    tool_input: toolInput,
    tool_use_id: "tu1",
  };
  const opts = { signal: new AbortController().signal };
  const seen: Seen = { denied: false, reasons: [], visible: response, replaced: false };
  for (const m of hooks.PreToolUse ?? []) {
    if (!matches(m, tool)) continue;
    for (const h of m.hooks) {
      const r = (await h({ ...base, hook_event_name: "PreToolUse" }, "tu1", opts)) as
        | { hookSpecificOutput?: Record<string, unknown> }
        | undefined;
      if (r?.hookSpecificOutput?.permissionDecision === "deny") {
        seen.denied = true;
        seen.reasons.push(String(r.hookSpecificOutput.permissionDecisionReason));
      }
    }
  }
  if (seen.denied) {
    seen.visible = undefined;
    return seen;
  }
  const post = hooks.PostToolUse;
  expect(Array.isArray(post), "guard.hooks.PostToolUse must be an array of matchers (T20 result filter)").toBe(true);
  for (const m of post ?? []) {
    if (!matches(m, tool)) continue;
    for (const h of m.hooks) {
      const r = (await h({ ...base, hook_event_name: "PostToolUse", tool_response: response }, "tu1", opts)) as
        | { hookSpecificOutput?: Record<string, unknown> }
        | undefined;
      const hso = r?.hookSpecificOutput;
      if (hso && "updatedToolOutput" in hso) {
        expect(hso.hookEventName).toBe("PostToolUse");
        seen.visible = hso.updatedToolOutput;
        seen.replaced = true;
      }
    }
  }
  return seen;
}

/** The visible output as text, for "never appears" checks on unique file-name markers. */
export function text(s: Seen): string {
  return s.visible === undefined ? "" : JSON.stringify(s.visible);
}

/** Filenames list of a visible Glob/Grep output (fails if the shape is not an object with filenames). */
export function names(s: Seen): string[] {
  const v = s.visible as { filenames?: unknown };
  expect(Array.isArray(v?.filenames)).toBe(true);
  return (v.filenames as string[]).map((f) => f.replace(/\\/g, "/"));
}
