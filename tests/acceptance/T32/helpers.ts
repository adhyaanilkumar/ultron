// T32 acceptance helpers (not a test file). Written by the independent tester before the implementation; developers
// never edit this file.
//
// THE CONTRACT THESE TESTS PIN (names chosen by the tester; tasks.md T32 leaves them open):
//
// 1. `scripts/record-live.mjs` (opt-in, never run by `npm test`) exports
//      scrub(messages: unknown[], ctx: { home: string; user: string; paths?: string[] }): unknown[]
//    a pure function (no input mutation) that removes from every string AND every object key, at any depth:
//    session ids (each distinct id -> one stable placeholder, also where the id is embedded in a longer string such
//    as a transcript path), the home folder (Windows backslash, forward slash, doubled backslashes as in JSON text
//    inside a string, the 8.3 short form `<DRIVE>:\Users\ABCDEF~1`, a `file:///` URL with %20, any letter case;
//    POSIX `/home/<user>` and `/Users/<user>`), every extra absolute path in `ctx.paths` and the `cwd` of the
//    system init message, the user name (also the dashed form the CLI uses for its projects folder, e.g.
//    `Jane-Q-Doe`), e-mail addresses and `sk-ant-` keys; and sets cost and timing numbers (`total_cost_usd`,
//    `costUSD`, `duration_ms`, `duration_api_ms`) to 0 and changes every `timestamp`. Everything else (types,
//    subtypes, structured_output, permission_denials tool names, token counts, num_turns) is kept as is.
//    It also exports `CASES`: the list of recorded cases ({ name: string, ... }), at most 8, whose names include
//    the four fixture names below. Run without `ULTRON_LIVE=1` it exits non-zero, names ULTRON_LIVE, and makes no
//    call and writes no fixture.
//
// 2. `src/session/index.ts` exports
//      readRecording(file: string): Record<string, unknown>[]       (JSONL; blank lines skipped; a bad line throws
//                                                                     an error naming its line number)
//      class ReplayDriver implements AgentDriver                     (new ReplayDriver({ fixtures: { "<Class>.<method>":
//                                                                     [recording for call 0, call 1, ...] } }))
//    ReplayDriver replays a recorded message list THROUGH SdkDriver (so its result mapping, `mapResult` in
//    src/session/sdk-driver.ts, the task text's "resultOf", sees exactly what the real CLI sent), runs every recorded
//    `tool_use` block of an assistant message through the request's PreToolUse hooks (as the CLI does, so the guard
//    decides and the T31 `deny` line is logged), and re-throws a recorded `{"type":"thrown","message":...}` line
//    the way the real SDK query() threw it after yielding the result (measured: SDK 0.3.331 throws "Claude Code
//    returned an error result: ..." after an error result). Placeholders in the fixtures: `<CWD>` the object dir
//    of the recorded call, `<ROOT>` its project root, `<REPO>` the ultron package root (where std/plugins lives),
//    `session-1` the session id.
//
// 3. Fixtures in tests/fixtures/live/ (recorded live by the tester on 2026-11-27, see REPORT.md):
//      hello-summary.jsonl    Summarizer.summarize -> Summary (structured success)
//      wrapped-list.jsonl     Lister.names -> text[] (structured_output {"value": [...]}, T30 wrapper)
//      hook-denied.jsonl      Prober.flag -> bool, ToolSearch denied by ultron's hook (permission_denials)
//      error-max-turns.jsonl  Short.summarize with maxTurns 1 -> result subtype error_max_turns, then a throw
//    and t32live.ult, the program the four were recorded with.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO } from "../T30/helpers.js";

export { REPO };
export const LIVE_DIR = join(REPO, "tests", "fixtures", "live");
export const RECORDER = join(REPO, "scripts", "record-live.mjs");
export const LIVE_PROGRAM = join(LIVE_DIR, "t32live.ult");

export const FIXTURES = {
  hello: "hello-summary.jsonl",
  wrapped: "wrapped-list.jsonl",
  denied: "hook-denied.jsonl",
  maxTurns: "error-max-turns.jsonl",
} as const;

export const DENY_LINE = "deny Prober.flag ToolSearch: ToolSearch is not in this class's tools: allowlist";

// ------------------------------------------------------------------ the developer's modules, loaded lazily

export interface ScrubContext {
  home: string;
  user: string;
  paths?: string[];
}
export interface RecorderModule {
  scrub(messages: unknown[], ctx: ScrubContext): unknown[];
  CASES: { name: string }[];
}

/** `scripts/record-live.mjs`, or a clear failure when it does not exist yet. */
export async function loadRecorder(): Promise<RecorderModule> {
  if (!existsSync(RECORDER)) throw new Error(`T32: ${RECORDER} does not exist yet (the opt-in recorder script)`);
  const mod = (await import(pathToFileURL(RECORDER).href)) as Partial<RecorderModule>;
  if (typeof mod.scrub !== "function") throw new Error("T32: scripts/record-live.mjs does not export scrub()");
  return mod as RecorderModule;
}

export interface ReplayModule {
  readRecording(file: string): Record<string, unknown>[];
  ReplayDriver: new (opts: {
    fixtures: Record<string, unknown[][]>;
  }) => import("../../../src/session/types.js").AgentDriver;
}

/** `ReplayDriver` and `readRecording` from the session barrel, or a clear failure. */
export async function loadReplay(): Promise<ReplayModule> {
  const mod = (await import("../../../src/session/index.js")) as Record<string, unknown>;
  if (typeof mod.ReplayDriver !== "function") throw new Error("T32: src/session/index.ts does not export ReplayDriver");
  if (typeof mod.readRecording !== "function")
    throw new Error("T32: src/session/index.ts does not export readRecording");
  return mod as unknown as ReplayModule;
}

// ------------------------------------------------------------------ fixtures, read by the tester's own parser

export function readJsonl(file: string): Record<string, unknown>[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

export function fixture(name: keyof typeof FIXTURES): Record<string, unknown>[] {
  return readJsonl(join(LIVE_DIR, FIXTURES[name]));
}

export function resultOf(msgs: Record<string, unknown>[]): Record<string, unknown> {
  const r = msgs.filter((m) => m.type === "result");
  if (r.length !== 1) throw new Error(`expected exactly one result message, got ${r.length}`);
  return r[0] as Record<string, unknown>;
}

// ------------------------------------------------------------------ the scan (the build fails on any finding)

export interface Finding {
  file: string;
  kind: "api-key" | "e-mail" | "home-path" | "user-name" | "session-id";
  text: string;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const HOME_PATTERNS: RegExp[] = [
  /[A-Za-z]:(\\{1,2}|\/)Users(\\{1,2}|\/)[^\\/"<>\s][^\\/"<>]*/gi, // C:\Users\x, C:/Users/x, C:\\Users\\x
  /(^|[^A-Za-z0-9])\/home\/[^/"<>\s]+/g,
  /(^|[^A-Za-z0-9.])\/Users\/[^/"<>\s]+/g,
  /[A-Za-z0-9]{1,6}~[0-9][\\/]/g, // 8.3 short names such as ANILKU~1\
  /[A-Za-z]--Users-[^"\\/<>\s][^"\\/]*/g, // the CLI's projects folder name for a home path (not a placeholder)
];
const SESSION_UUID =
  /"session_id"\s*:\s*"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"/g;

/** What `text` leaks. `me` adds this machine's own home folder and user name (case-insensitive). */
export function scanText(file: string, text: string, me = { home: homedir(), user: userInfo().username }): Finding[] {
  const out: Finding[] = [];
  for (const m of text.matchAll(/sk-ant-[A-Za-z0-9_-]*/g)) out.push({ file, kind: "api-key", text: m[0] });
  for (const m of text.matchAll(EMAIL)) out.push({ file, kind: "e-mail", text: m[0] });
  for (const re of HOME_PATTERNS) for (const m of text.matchAll(re)) out.push({ file, kind: "home-path", text: m[0] });
  for (const m of text.matchAll(SESSION_UUID)) out.push({ file, kind: "session-id", text: m[0] });
  const lower = text.toLowerCase();
  const homes = [me.home, me.home.replace(/\\/g, "/"), me.home.replace(/\\/g, "\\\\")].filter((h) => h.length > 3);
  for (const h of homes) if (lower.includes(h.toLowerCase())) out.push({ file, kind: "home-path", text: h });
  const names = [me.user, me.user.replace(/\s+/g, "-")].filter((u) => u.length >= 3);
  // T39: the scrubber's own placeholders (<ROOT>, <USER>, ...) are not a name: in a Linux container the user is
  // `root`, which every <ROOT> would match. scrub() keeps them as they are for the same reason.
  const unplaced = lower.replace(/<[a-z][a-z0-9_-]*>/g, "<>");
  for (const u of names) if (unplaced.includes(u.toLowerCase())) out.push({ file, kind: "user-name", text: u });
  return out;
}

/** Scans every file under `dir` (recursively). */
export function scanDir(dir: string, me?: { home: string; user: string }): Finding[] {
  const out: Finding[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...scanDir(p, me));
    else out.push(...scanText(p, readFileSync(p, "utf8"), me));
  }
  return out;
}

export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

/** Every string and every object key in `v`, at any depth. */
export function allStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) allStrings(x, out);
  else if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      allStrings(x, out);
    }
  }
  return out;
}

/** Every value stored under `key`, at any depth. */
export function valuesAt(v: unknown, key: string, out: unknown[] = []): unknown[] {
  if (Array.isArray(v)) for (const x of v) valuesAt(x, key, out);
  else if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      if (k === key) out.push(x);
      valuesAt(x, key, out);
    }
  }
  return out;
}
