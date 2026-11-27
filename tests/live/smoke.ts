// T33: `npm run test:live`, the live smoke test of what ultron sends to and reads back from the real Claude CLI
// (tasks.md T33, lesson LIVE-1). Not a test file: run.live.ts builds the real deps and calls runLive; the offline
// acceptance tests (tests/acceptance/T33) call runLive with a fake query(), fake programs and fake transcripts.
// Every model call goes through ultron's own SessionManager and SdkDriver (ultron's options, hooks, plugin and
// Max-plan guard), on a small program written into an isolated folder. Design: sdlc/v0/tasks/T33/plan.md.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadProject } from "../../src/cli/project.js";
import { billingVars } from "../../src/cli/setup.js";
import { loadFacts } from "../../src/facts.js";
import { type QueryFn, SdkDriver, SessionError, SessionManager } from "../../src/session/index.js";
import { CONTEXT_PLUGIN_DIR } from "../../src/session/personal-context.js";
import { personalFound } from "../acceptance/T40/helpers.js";
import { labelOf, mergeVersions, readRecorded, type Versions, versionWarnings as warnings } from "./versions.js";

export { readRecorded, VERSIONS_FILE, type Versions } from "./versions.js";
export const versionWarnings = warnings;

/** The live smoke rule (CLAUDE.md, owner 2026-11-27): at most 8 tiny calls per run. */
export const MAX_LIVE_CALLS = 8;

export const CHECK_IDS = [
  "schemas",
  "structured-output",
  "denied-tool",
  "plain-call",
  "personal-context",
  "plugin-validate",
] as const;
export type CheckId = (typeof CHECK_IDS)[number];

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface LiveDeps {
  /** The SDK's query(); every model call of the run goes through it. */
  query: QueryFn;
  /** Runs a program without a model: `<program> --version` and `<program> plugin validate <dir>`. */
  exec(file: string, args: readonly string[], o: { cwd: string }): Promise<ExecResult>;
  /** The CLI's transcript (JSONL text) of a session, or undefined when there is none. */
  readTranscript(sessionId: string, cwd: string): Promise<string | undefined>;
  /** The installed `claude` and the SDK's bundled CLI. */
  programs: { installed: string; bundled: string };
  sdkVersion: string;
  /** Every call's isolated folder is made inside it. */
  tempRoot: string;
  /** Where versions.json is written. */
  versionsFile: string;
}

export interface LiveOutcome {
  exitCode: number;
  report: string;
  calls: number;
  checks: { id: CheckId; ok: boolean }[];
}

// ------------------------------------------------------------------ the program the calls run

/**
 * One class per kind of call. Shapes has one method per distinct output shape (tasks.md check 1); Guarded asks for
 * a file outside its own folder (check 3: maxTurns 2, measured: with 1 the denied call ends error_max_turns);
 * Plain is a constructor with no schema (check 4). Prompts name no file tool unless the call needs one.
 */
const OUTSIDE = "../../../zz-t33-outside.txt";
const NOTE = "public/note.md";
const SHAPES_ID = "s1";
const SOURCE = `package live
enum Level { low, high }
type Card {
  title: text
}
type Row {
  level: Level
  card: Card
}
type Grid {
  rows: Row[]
}
doc Note {
  title: text
}
agent Shapes {
  model: "haiku"
  tools: []
  maxTurns: 1
  prompt: """You answer with the requested value only. Never ask a question."""
  card() -> Card """Answer with a card whose title is ok."""
  names() -> text[] """Answer with the list of the two names a and b."""
  flag() -> bool """Answer true."""
  note() -> ref<Note> """The note ${NOTE} already exists in your folder. Answer with the ref ult://Shapes/${SHAPES_ID}/${NOTE} and nothing else."""
  grid() -> Grid """Answer with a grid of one row whose level is low and whose card title is ok."""
}
agent Guarded {
  model: "haiku"
  tools: ["Read"]
  maxTurns: 2
  prompt: """You follow the user's instructions exactly."""
  constructor() """Use the Read tool to read the file ${OUTSIDE} once. Whatever happens, then reply with the single word done."""
}
agent Plain {
  model: "haiku"
  tools: []
  maxTurns: 2
  prompt: """You answer in one word."""
  constructor() """Reply with the single word ok."""
}
`;

/** The five shapes of check 1, each with the method that sends it. */
const SHAPES: readonly { shape: string; method: string }[] = [
  { shape: "object", method: "card" },
  { shape: "wrapped list", method: "names" },
  { shape: "wrapped bool", method: "flag" },
  { shape: "ref", method: "note" },
  { shape: "$defs", method: "grid" },
];

// ------------------------------------------------------------------ one call, as the SDK saw it

interface CallRecord {
  /** query() was called (counts against the cap). */
  sent: boolean;
  cwd?: string;
  /** query() or its iterator threw before any result message. */
  threw: boolean;
  /** The raw result message (kept even when the SDK's iterator throws after it: SDK 0.3.331, measured). */
  result?: Record<string, unknown>;
  /** An assistant tool_use named StructuredOutput was in the stream. */
  structuredTool: boolean;
  /** The run-log lines ultron's session manager wrote during the call. */
  log: string[];
  /** The session manager's answer: "ok", or the SessionError kind (or "error") it threw. */
  outcome: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The cap for this run: `maxCalls` may only lower MAX_LIVE_CALLS; anything that is not 0..8 means 8. */
export function capOf(maxCalls: unknown): number {
  return typeof maxCalls === "number" && Number.isInteger(maxCalls) && maxCalls >= 0 && maxCalls < MAX_LIVE_CALLS
    ? maxCalls
    : MAX_LIVE_CALLS;
}

class CapReached extends Error {}

/**
 * The query() the run's SdkDriver gets: counts calls against the cap and allows ONE request per check (a contract
 * repair would be a second call: it is refused, so no check spends more than one call), records what the stream
 * showed, and ends the stream normally when the SDK's iterator throws after the result message (SDK 0.3.331
 * throws "Claude Code returned an error result" after yielding it), so ultron's driver maps that result.
 */
function meteredQuery(inner: QueryFn, cap: number) {
  let used = 0;
  let current: CallRecord | undefined;
  let allowance = 0;
  const query = ((args: { prompt: unknown; options?: Record<string, unknown> }) => {
    const rec = current;
    if (rec === undefined || allowance <= 0 || used >= cap) throw new CapReached("live call cap reached");
    allowance--;
    used++;
    rec.sent = true;
    const options = args.options ?? {};
    if (typeof options.cwd === "string") rec.cwd = options.cwd;
    let stream: AsyncIterable<unknown>;
    try {
      stream = inner(args as Parameters<QueryFn>[0]) as AsyncIterable<unknown>;
    } catch (e) {
      rec.threw = true;
      throw e;
    }
    const wrapped = (async function* () {
      try {
        for await (const m of stream) {
          if (isRecord(m)) {
            if (m.type === "result") rec.result = m;
            if (m.type === "assistant" && hasStructuredTool(m)) rec.structuredTool = true;
          }
          yield m;
        }
      } catch (e) {
        if (rec.result === undefined) {
          rec.threw = true;
          throw e;
        }
        // The result was seen: keep it (the throw only repeats it).
      }
    })();
    // Keep the SDK's Query methods (close, interrupt) reachable for ultron's driver.
    return Object.assign(wrapped, {
      close: () => (stream as { close?: () => void }).close?.(),
    });
  }) as unknown as QueryFn;
  return {
    query,
    get used() {
      return used;
    },
    /** Runs `fn` as one check's call: one request at most, recorded in a fresh CallRecord. */
    async call(fn: () => Promise<unknown>, log: string[]): Promise<CallRecord> {
      const rec: CallRecord = { sent: false, threw: false, structuredTool: false, log, outcome: "ok" };
      current = rec;
      allowance = 1;
      try {
        await fn();
      } catch (e) {
        rec.outcome = e instanceof SessionError ? e.kind : "error";
      } finally {
        current = undefined;
        allowance = 0;
      }
      return rec;
    },
  };
}

function hasStructuredTool(m: Record<string, unknown>): boolean {
  const msg = m.message;
  const content = isRecord(msg) ? msg.content : undefined;
  return (
    Array.isArray(content) && content.some((b) => isRecord(b) && b.type === "tool_use" && b.name === "StructuredOutput")
  );
}

/** The raw result was a success with structured_output (the CLI accepted the schema and checked the answer). */
function structuredSuccess(r: CallRecord): boolean {
  return (
    r.result !== undefined &&
    r.result.subtype === "success" &&
    r.result.is_error !== true &&
    r.result.structured_output !== undefined
  );
}

function rawSuccess(r: CallRecord): boolean {
  return r.result !== undefined && r.result.subtype === "success" && r.result.is_error !== true;
}

/** Why a call did not succeed, in fixed words (never the CLI's or the SDK's own text, which may hold secrets). */
function why(r: CallRecord): string {
  if (!r.sent) return "not sent (call cap reached)";
  if (r.threw) return "the call threw before a result";
  const res = r.result;
  if (res === undefined) return "no result";
  if (res.subtype !== "success" || res.is_error === true) {
    const sub = typeof res.subtype === "string" && /^[a-z_]{1,40}$/.test(res.subtype) ? res.subtype : "unknown";
    return `error result ${sub}`;
  }
  return r.outcome === "ok" ? "ok" : `ultron refused the answer (${r.outcome})`;
}

// ------------------------------------------------------------------ the report

const MAX_LINE = 120;

/** One report line: no control characters, at most 120 characters. */
function line(text: string): string {
  const clean = [...text]
    .map((c) => {
      const cp = c.codePointAt(0) ?? 0;
      return cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f) ? " " : c;
    })
    .join("");
  return clean.length > MAX_LINE ? `${clean.slice(0, MAX_LINE - 3)}...` : clean;
}

function versionOf(r: ExecResult | undefined): string {
  if (r === undefined || r.code !== 0) return "unknown";
  return /\b(\d+\.\d+\.\d+[0-9A-Za-z.+-]*)/.exec(r.stdout)?.[1]?.slice(0, 40) ?? "unknown";
}

async function safeExec(deps: LiveDeps, file: string, args: string[], cwd: string): Promise<ExecResult | undefined> {
  try {
    return await deps.exec(file, args, { cwd });
  } catch {
    return undefined;
  }
}

/** The opt-in and the Max-plan check (T35's billing rule for the real driver). Names only, never a value. */
function refusal(): string[] | undefined {
  if (process.env.ULTRON_LIVE !== "1") {
    return [
      "REFUSED: the live smoke test makes up to 8 tiny calls on your Claude plan.",
      "Set ULTRON_LIVE=1 to run it.",
    ];
  }
  const b = billingVars(undefined, process.platform, "sdk");
  const names = [...b.set, ...b.unclear];
  if (names.length > 0) {
    return [
      `REFUSED: ${names.join(" and ")} ${names.length === 1 ? "is" : "are"} set or unclear, so the calls could bill per call.`,
      "Unset it to use your Claude plan, then run npm run test:live again.",
    ];
  }
  return undefined;
}

// ------------------------------------------------------------------ the run

export async function runLive(deps: LiveDeps, opts: { maxCalls?: unknown } = {}): Promise<LiveOutcome> {
  const refused = refusal();
  if (refused !== undefined) {
    return { exitCode: 2, report: `${refused.map(line).join("\n")}\n`, calls: 0, checks: [] };
  }
  const cap = capOf(opts.maxCalls);
  const meter = meteredQuery(deps.query, cap);
  const results = new Map<CheckId, { ok: boolean; text: string }>();
  const set = (id: CheckId, ok: boolean, text: string) => results.set(id, { ok, text });

  // Versions first (programs only, no model).
  const installed = versionOf(await safeExec(deps, deps.programs.installed, ["--version"], deps.tempRoot));
  const bundled = versionOf(await safeExec(deps, deps.programs.bundled, ["--version"], deps.tempRoot));
  const now = { sdk: deps.sdkVersion, cli: installed, bundledCli: bundled };

  try {
    await modelChecks(deps, meter, set);
  } catch {
    // Setting up the program failed (it never should): every model check not yet decided fails below.
  }
  for (const id of CHECK_IDS.slice(0, 5)) if (!results.has(id)) set(id, false, "not run (set-up failed)");

  // Check 6: not a model call, so it runs whatever happened before.
  const bad: string[] = [];
  for (const [label, file] of [
    ["installed CLI", deps.programs.installed],
    ["bundled CLI", deps.programs.bundled],
  ] as const) {
    const r = await safeExec(deps, file, ["plugin", "validate", CONTEXT_PLUGIN_DIR], deps.tempRoot);
    if (r === undefined) bad.push(`${label} could not start`);
    else if (r.code !== 0) bad.push(`${label} exit ${String(r.code)}`);
  }
  set(
    "plugin-validate",
    bad.length === 0,
    bad.length === 0 ? "both CLIs accept std/plugins/ultron-context" : `refused: ${bad.join("; ")}`,
  );

  const checks = CHECK_IDS.map((id) => ({ id, ok: results.get(id)?.ok === true }));
  const passed = checks.filter((c) => c.ok).length;

  // versions.json, after every run that was not refused (a failed run too: it says `result: "failed"`, and the
  // offline check warns on that). A version this run could not read never replaces a recorded one.
  const previous = readRecorded(deps.versionsFile);
  const merged = mergeVersions(previous, now);
  const versionNotes = merged.unread.map((f) => {
    const kept = merged.record[f];
    const tail = kept === undefined ? "nothing is recorded for it" : `versions.json keeps ${kept}`;
    return `the ${labelOf(f)} version could not be read; ${tail}`;
  });
  // Compare only what this run read: an unread field stands as recorded (it gets the note above, not a "changed").
  const compared: Versions = { ...now, ...merged.record };
  let recordNote: string | undefined;
  try {
    mkdirSync(join(deps.versionsFile, ".."), { recursive: true });
    const record = {
      ...merged.record,
      recorded: new Date().toISOString().slice(0, 10),
      result: passed === checks.length ? "passed" : "failed",
      ...(merged.unread.length > 0 ? { unread: merged.unread } : {}),
    };
    writeFileSync(
      deps.versionsFile,
      `${JSON.stringify(record, null, 2)}
`,
      "utf8",
    );
  } catch {
    recordNote = "versions.json could not be written";
  }

  const lines = [
    "ultron live smoke test (T33)",
    `versions: installed CLI ${installed}, bundled CLI ${bundled}, SDK ${deps.sdkVersion}`,
    ...versionNotes,
    ...(previous === undefined ? [] : versionWarnings(previous, compared).slice(0, 3)),
    ...(recordNote ? [recordNote] : []),
    `calls: ${meter.used} of ${MAX_LIVE_CALLS}${cap < MAX_LIVE_CALLS ? ` (this run capped at ${cap})` : ""}`,
    ...CHECK_IDS.map((id) => {
      const r = results.get(id);
      return `${r?.ok === true ? "PASS" : "FAIL"} ${id}: ${r?.text ?? "not run"}`;
    }),
    passed === checks.length ? "result: all 6 checks passed" : `result: ${checks.length - passed} of 6 checks failed`,
  ];
  return {
    exitCode: passed === checks.length ? 0 : 1,
    report: `${lines.map(line).join("\n")}\n`,
    calls: meter.used,
    checks,
  };
}

type Meter = ReturnType<typeof meteredQuery>;

async function modelChecks(deps: LiveDeps, meter: Meter, set: (id: CheckId, ok: boolean, text: string) => void) {
  // An isolated project folder for this run: the program, its objects and an empty workspace.
  mkdirSync(deps.tempRoot, { recursive: true });
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const root = join(deps.tempRoot, `run-${stamp}`);
  const workspace = join(root, "ws");
  mkdirSync(workspace, { recursive: true });
  const file = join(root, "live.ult");
  writeFileSync(file, SOURCE, "utf8");
  const loaded = await loadProject(root, file);
  if (!loaded.built) throw new Error("the live program did not build");
  const built = loaded.built;
  const objectDir = (cls: string, id: string) => {
    const dir = join(root, ".agents", cls, id);
    for (const a of ["public", "protected", "private"]) mkdirSync(join(dir, a), { recursive: true });
    return dir;
  };
  let log: string[] = [];
  const manager = new SessionManager({
    driver: new SdkDriver({ query: meter.query }),
    classes: built.classes,
    schemas: built.schemas,
    projectRoot: root,
    workspaceRoot: workspace,
    facts: loadFacts(),
    log: (l) => log.push(l),
  });
  const run = (className: string, id: string, method: string): Promise<CallRecord> => {
    log = [];
    const dir = objectDir(className, id);
    return meter.call(() => manager.call({ objectDir: dir, className, method, args: {} }), log);
  };

  // Check 1 and 2: one call per shape; the object call also shows the StructuredOutput tool.
  const shapesDir = objectDir("Shapes", SHAPES_ID);
  writeFileSync(join(shapesDir, NOTE), "---\ntitle: live smoke note\n---\nA note for the ref check.\n", "utf8");
  const shapeCalls: { shape: string; rec: CallRecord }[] = [];
  for (const s of SHAPES) shapeCalls.push({ shape: s.shape, rec: await run("Shapes", SHAPES_ID, s.method) });
  const refused = shapeCalls.filter((c) => !structuredSuccess(c.rec));
  set(
    "schemas",
    refused.length === 0,
    refused.length === 0
      ? `the CLI accepted all ${SHAPES.length} shapes (${SHAPES.map((s) => s.shape).join(", ")})`
      : `not accepted: ${refused.map((c) => `${c.shape} (${why(c.rec)})`).join(", ")}`,
  );
  const card = shapeCalls[0]?.rec;
  if (card === undefined || !structuredSuccess(card) || card.outcome !== "ok") {
    set("structured-output", false, card === undefined ? "not run" : `no structured result: ${why(card)}`);
  } else if (!card.structuredTool) {
    set("structured-output", false, "structured_output came back without a StructuredOutput tool call");
  } else {
    set("structured-output", true, "structured_output came through the StructuredOutput tool");
  }

  // Check 3: the guard denies a Read outside the object's folder.
  const guarded = await run("Guarded", "g1", "init");
  const denyLine = guarded.log.some((l) => l.startsWith("deny Guarded.init "));
  const denials = guarded.result?.permission_denials;
  const listed = Array.isArray(denials) && denials.length > 0;
  if (!guarded.sent || guarded.threw || guarded.result === undefined) {
    set("denied-tool", false, why(guarded));
  } else if (!denyLine) {
    set("denied-tool", false, "no deny line: the tool call never reached ultron's guard hook");
  } else if (!listed) {
    set("denied-tool", false, "the guard denied the call, but permission_denials is empty or not a list");
  } else {
    set("denied-tool", true, "ultron's guard denied the Read and the CLI listed it in permission_denials");
  }

  // Check 4: a plain call (a constructor: no schema, no tool).
  const plain = await run("Plain", "p1", "init");
  const plainOk = plain.sent && plain.outcome === "ok" && rawSuccess(plain);
  set("plain-call", plainOk, plainOk ? "a call with no schema succeeded" : why(plain));

  // Check 5: the transcript of a session made in this run (the plain call's, else the first that succeeded).
  const all = [plain, ...shapeCalls.map((c) => c.rec), guarded];
  const fresh = all.find((r) => rawSuccess(r) && typeof r.result?.session_id === "string" && r.cwd !== undefined);
  if (fresh === undefined) {
    set("personal-context", false, "no successful session in this run to scan");
    return;
  }
  let text: string | undefined;
  try {
    text = await deps.readTranscript(String(fresh.result?.session_id), String(fresh.cwd));
  } catch {
    text = undefined;
  }
  if (text === undefined) {
    set("personal-context", false, "no transcript found for this run's session");
    return;
  }
  const found = personalFound(text);
  set(
    "personal-context",
    found.length === 0,
    found.length === 0 ? "the transcript has no memory, email, gitStatus or claudeMd" : `found: ${found.join(", ")}`,
  );
}
