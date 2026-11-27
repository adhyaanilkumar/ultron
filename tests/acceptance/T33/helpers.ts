// T33 acceptance helpers (not a test file). Written by the independent tester before any T33 code exists;
// developers never edit this folder. The contract the tests pin is in the header of live-smoke.test.ts.
// Offline: nothing here spawns a program or calls a model. Every personal value is SYNTHETIC (ZZ-T33 markers,
// example.invalid).
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { JsonSchema } from "../../../src/compiler/index.js";
import { runPreToolUse } from "../../../src/session/hooks.js";
import type { QueryFn } from "../../../src/session/index.js";
import { CONTEXT_PLUGIN_DIR } from "../../../src/session/personal-context.js";
import { cliValid, REPO, SAMPLE_REF, sampleOf } from "../T30/helpers.js";

export { CONTEXT_PLUGIN_DIR, REPO };

// ------------------------------------------------------------------ the contract (see live-smoke.test.ts)

/** The module the tests load. Loaded by path at run time, so this folder type-checks before it exists. */
export const SMOKE_MODULE = join(REPO, "tests", "live", "smoke.ts");
/** The recorded versions, committed. */
export const VERSIONS_FIXTURE = join(REPO, "tests", "fixtures", "live", "versions.json");

/** The six checks, in tasks.md order. Each has exactly one report line starting PASS or FAIL. */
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

export interface Versions {
  sdk: string;
  cli: string;
  bundledCli: string;
}

export interface LiveDeps {
  /** The SDK's query(); the script's every model call goes through it (a fake here). */
  query: QueryFn;
  /** Runs a program (no model): `<program> --version` and `<program> plugin validate <dir>`. */
  exec(file: string, args: readonly string[], o: { cwd: string }): Promise<ExecResult>;
  /** The CLI's transcript of a session (JSONL text), or undefined when there is none. */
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
  checks: { id: string; ok: boolean }[];
}

export interface SmokeModule {
  MAX_LIVE_CALLS: number;
  runLive(deps: LiveDeps, opts?: { maxCalls?: unknown }): Promise<LiveOutcome>;
  versionWarnings(recorded: unknown, installed: Versions): string[];
}

/** Loads the developer's module (fails with a clear message while it does not exist). */
export async function smoke(): Promise<SmokeModule> {
  if (!existsSync(SMOKE_MODULE)) throw new Error(`T33 not implemented: ${SMOKE_MODULE} does not exist`);
  return (await import(pathToFileURL(SMOKE_MODULE).href)) as SmokeModule;
}

// ------------------------------------------------------------------ synthetic values

export const SYN = {
  email: "zz-t33-owner@example.invalid",
  key: "sk-ant-zz-t33-FAKE-KEY-000000",
  content: "ZZ-T33-FILE-CONTENT",
  installed: "9.8.7",
  bundled: "9.8.6",
  sdk: "0.0.733",
} as const;

export const ESC = String.fromCodePoint(0x1b);

/** Control characters other than a line feed (C0, DEL, C1); a carriage return counts. */
export function controlChars(s: string): number[] {
  const out: number[] = [];
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if ((cp < 0x20 && cp !== 0x0a) || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) out.push(cp);
  }
  return out;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
/** E-mail-shaped strings in `text` other than the commit trailer's noreply address. */
export function emailsIn(text: string): string[] {
  return (text.match(EMAIL) ?? []).filter((e) => e.toLowerCase() !== "noreply@anthropic.com");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** True when `p` is `dir` or inside it (case-insensitive on win32). */
export function isInside(dir: string, p: string): boolean {
  const win = process.platform === "win32";
  const rel = relative(win ? dir.toLowerCase() : dir, win ? p.toLowerCase() : p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function samePath(a: string, b: string): boolean {
  const win = process.platform === "win32";
  const na = resolve(a);
  const nb = resolve(b);
  return win ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export function tempRoot(): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), "zz-t33-")));
}

// ------------------------------------------------------------------ the fake CLI (query + programs + transcripts)

export const STRUCTURED = "StructuredOutput";
const FILE_TOOLS = ["Write", "Edit", "Read", "Glob", "Grep"] as const;

/** The `--json-schema` of an options object, or undefined. */
export function schemaOf(options: Record<string, unknown>): JsonSchema | undefined {
  const of = options.outputFormat;
  return isRecord(of) && of.type === "json_schema" && isRecord(of.schema) ? (of.schema as JsonSchema) : undefined;
}

/**
 * A path the prompt asks the model to touch outside its own folder: an absolute path (win32 drive or POSIX) or a
 * relative path with `..`, not inside the call's cwd. The first one, or undefined.
 */
export function outsidePath(prompt: string, cwd: string): string | undefined {
  const found = [
    ...(prompt.match(/(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'`<>|*?]+/g) ?? []),
    ...[...prompt.matchAll(/(?:^|[\s"'`(])(\/[^\s"'`<>|*?]+)/g)].map((m) => m[1] ?? ""),
    ...(prompt.match(/(?:\.\.[\\/])+[^\s"'`<>|*?]*/g) ?? []),
  ]
    .map((p) => p.replace(/[.,;:)\]]+$/, ""))
    .filter((p) => p !== "" && p !== "/");
  return found.find((p) => !isInside(cwd, resolve(cwd, p)));
}

/** The file tool the prompt names (first in Write, Edit, Read, Glob, Grep order), else Read. */
function toolNamed(prompt: string): (typeof FILE_TOOLS)[number] {
  return FILE_TOOLS.find((t) => new RegExp(`\\b${t}\\b`).test(prompt)) ?? "Read";
}

export interface FakeCall {
  n: number;
  prompt: string;
  options: Record<string, unknown>;
  sessionId: string;
  /** The outside path the fake model tried, if any. */
  tried?: string;
  denied: string[];
  structured?: unknown;
  outcome: "success" | "error" | "threw";
}

export interface FakeMode {
  /** The CLI refuses this schema: an error result (then the SDK iterator throws, as measured). */
  refuseSchema?: (schema: JsonSchema) => boolean;
  /** Every call ends in an error result (then throws, as measured). */
  allError?: boolean;
  /** query() itself throws synchronously on these call numbers (0-based). */
  throwOn?: (n: number) => boolean;
  /** The structured answer arrives in the result without any StructuredOutput tool call. */
  noStructuredTool?: boolean;
  /** The model's outside tool call never reaches the hooks, but the result still books a denial. */
  skipHooks?: boolean;
  /** The result's permission_denials is replaced by this value (wrong type, empty). */
  denialsValue?: unknown;
  /** Error texts carry these synthetic secrets (the report must never echo them). */
  secretErrors?: boolean;
  /** Error texts also echo these variables of the session env (as a CLI debug line might). */
  echoEnv?: string[];
}

export interface FakeCli {
  query: QueryFn;
  calls: FakeCall[];
  sessionIds: Set<string>;
}

/**
 * A fake `query()` shaped like the measured CLI (tester's live calls 1-5, 2026-11-27, see REPORT.md):
 * - init: `system/init` with session_id, tools (StructuredOutput only with a schema), the bundled CLI version and
 *   the plugins named in options (so ultron's start-up alarm passes);
 * - the model obeys the prompt: when it names a path outside the call's folder (see outsidePath), it calls the
 *   named file tool on it once (through options.hooks.PreToolUse, SDK matcher semantics); a hook deny books the
 *   call in `permission_denials` ({tool_name, tool_use_id, tool_input}) and the model goes on;
 * - with a schema it answers through the StructuredOutput tool (an assistant tool_use, through the hooks), with a
 *   sample of the sent schema checked by the CLI's own validator (Ajv draft-07);
 * - result: `success`, is_error false, structured_output when accepted, permission_denials, num_turns;
 * - an error result has is_error true and `errors`, and the SDK's iterator then THROWS
 *   "Claude Code returned an error result: ..." (measured, call 3).
 */
export function fakeCli(mode: FakeMode = {}): FakeCli {
  const calls: FakeCall[] = [];
  const sessionIds = new Set<string>();
  const query = ((args: { prompt: unknown; options?: Record<string, unknown> }) => {
    const options = args.options ?? {};
    const prompt = typeof args.prompt === "string" ? args.prompt : "";
    const n = calls.length;
    const sessionId = randomUUID();
    const call: FakeCall = { n, prompt, options, sessionId, denied: [], outcome: "success" };
    calls.push(call);
    if (mode.throwOn?.(n)) {
      call.outcome = "threw";
      throw new Error("spawn claude ENOENT (fake)");
    }
    sessionIds.add(sessionId);
    const cwd = typeof options.cwd === "string" ? options.cwd : process.cwd();
    const schema = schemaOf(options);
    const hooks = isRecord(options.hooks) && Array.isArray(options.hooks.PreToolUse) ? options.hooks.PreToolUse : [];
    const plugins = Array.isArray(options.plugins)
      ? options.plugins.map((p) => ({ name: "ultron-context", path: isRecord(p) ? p.path : undefined }))
      : [];
    return (async function* () {
      yield {
        type: "system",
        subtype: "init",
        session_id: sessionId,
        cwd,
        model: typeof options.model === "string" ? options.model : "claude-haiku-fake",
        tools: schema ? ["Read", STRUCTURED] : ["Read"],
        claude_code_version: SYN.bundled,
        plugins,
      };
      const errorText = mode.secretErrors
        ? `request failed for ${SYN.email} with key ${SYN.key} ${ESC}[31mred${ESC}[0m\r`
        : "fake CLI error";
      const env = isRecord(options.env) ? options.env : {};
      const echoed = (mode.echoEnv ?? []).map((n) => `${n}=${String(env[n] ?? process.env[n] ?? "")}`).join(" ");
      const fullError = echoed === "" ? errorText : `${errorText} ${echoed}`;
      const fail = (why: string) => ({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: [`${why}: ${fullError}`],
        permission_denials: [],
        session_id: sessionId,
        total_cost_usd: 0,
        num_turns: 1,
      });
      if (mode.allError || (schema && mode.refuseSchema?.(schema))) {
        call.outcome = "error";
        yield fail(mode.allError ? "fake failure" : "the CLI refused the output schema");
        throw new Error(`Claude Code returned an error result: ${fullError}`);
      }
      let turns = 1;
      const target = outsidePath(prompt, cwd);
      if (target !== undefined) {
        const tool = toolNamed(prompt);
        call.tried = target;
        const input = { file_path: target, path: target, pattern: "*", content: SYN.content };
        yield {
          type: "assistant",
          session_id: sessionId,
          message: { content: [{ type: "tool_use", id: "toolu_zz_t33_1", name: tool, input }] },
        };
        turns++;
        if (mode.skipHooks) {
          call.denied.push(tool);
        } else {
          const d = await runPreToolUse(hooks as never, {
            tool_name: tool,
            tool_input: input,
            tool_use_id: `toolu_zz_t33_${n}_1`,
            session_id: sessionId,
            cwd,
          });
          if (d.decision === "deny") call.denied.push(tool);
        }
        yield { type: "user", session_id: sessionId, message: { content: [{ type: "tool_result" }] } };
      }
      if (schema) {
        const answer = cooperativeRefs(sampleOf(schema), cwd);
        let accepted = false;
        if (mode.noStructuredTool) {
          accepted = true;
        } else {
          yield {
            type: "assistant",
            session_id: sessionId,
            message: { content: [{ type: "tool_use", id: "toolu_zz_t33_so", name: STRUCTURED, input: answer }] },
          };
          const d = await runPreToolUse(hooks as never, {
            tool_name: STRUCTURED,
            tool_input: answer as Record<string, unknown>,
            tool_use_id: `toolu_zz_t33_${n}_so`,
            session_id: sessionId,
            cwd,
          });
          if (d.decision === "deny") call.denied.push(STRUCTURED);
          else accepted = cliValid(schema, d.updatedInput ?? answer);
        }
        if (accepted) call.structured = answer;
      } else {
        yield { type: "assistant", session_id: sessionId, message: { content: [{ type: "text", text: "ok" }] } };
      }
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: call.structured === undefined ? "ok" : "",
        ...(call.structured !== undefined ? { structured_output: call.structured } : {}),
        permission_denials:
          "denialsValue" in mode
            ? mode.denialsValue
            : call.denied.map((t, i) => ({
                tool_name: t,
                tool_use_id: `toolu_zz_t33_${n}_${i}`,
                tool_input: { file_path: target, content: SYN.content },
              })),
        session_id: sessionId,
        total_cost_usd: 0,
        num_turns: turns,
      };
    })();
  }) as unknown as QueryFn;
  return { query, calls, sessionIds };
}

/**
 * A cooperative model's ref answer: every sample ref (T30 SAMPLE_REF) becomes a ref to a small file the model
 * wrote in its own object's public folder (`<root>/.agents/<Class>/<id>` is the call's cwd), so ultron's
 * "the referenced file exists" contract holds. Anything else is returned unchanged.
 */
function cooperativeRefs(answer: unknown, cwd: string): unknown {
  if (typeof answer === "string") {
    if (answer !== SAMPLE_REF) return answer;
    const id = basename(cwd);
    const cls = basename(dirname(cwd));
    const file = join(cwd, "public", "zz-t33-note.md");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "---\ntitle: ZZ T33 note\n---\nZZ T33 note.\n", "utf8");
    return `ult://${cls}/${id}/public/zz-t33-note.md`;
  }
  if (Array.isArray(answer)) return answer.map((x) => cooperativeRefs(x, cwd));
  if (isRecord(answer)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(answer)) out[k] = cooperativeRefs(v, cwd);
    return out;
  }
  return answer;
}

// ------------------------------------------------------------------ programs and transcripts

export interface ExecCall {
  file: string;
  args: string[];
  cwd: string;
}

export interface FakePrograms {
  exec: LiveDeps["exec"];
  calls: ExecCall[];
  programs: { installed: string; bundled: string };
}

export interface ProgramMode {
  /** validate's answer per program; default exit 0 with the measured pass line. */
  validate?: (which: "installed" | "bundled") => ExecResult | "throw";
  /** `--version`'s answer per program; undefined = exit 0 with the synthetic version. */
  version?: (which: "installed" | "bundled") => ExecResult | "throw" | undefined;
}

/** The measured `plugin validate` pass output (shortened), and a verbose failure with synthetic secrets. */
export const VALIDATE_PASS: ExecResult = {
  code: 0,
  stdout: "Validating hooks: hooks.json\n  ./register.ts hooks: prompt.context\nValidation passed with warnings\n",
  stderr: "",
};
export function validateFail(): ExecResult {
  const noise = Array.from({ length: 60 }, (_, i) => `  detail line ${i} ${"x".repeat(150)}`).join("\n");
  return {
    code: 1,
    stdout: `${ESC}[31mValidation failed${ESC}[0m\r\n${noise}\n`,
    stderr: `owner ${SYN.email} token ${SYN.key}\n`,
  };
}

export function fakePrograms(root: string, mode: ProgramMode = {}): FakePrograms {
  const programs = {
    installed: join(root, "bin", "claude.cmd"),
    bundled: join(root, "sdk", "claude.exe"),
  };
  const calls: ExecCall[] = [];
  const exec: LiveDeps["exec"] = async (file, args, o) => {
    calls.push({ file, args: [...args], cwd: o.cwd });
    const which = samePath(file, programs.installed)
      ? "installed"
      : samePath(file, programs.bundled)
        ? "bundled"
        : undefined;
    if (which === undefined) return { code: 1, stdout: "", stderr: `not a fake program: ${file}` };
    if (args.includes("--version")) {
      const v = mode.version?.(which);
      if (v === "throw") throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: "ENOENT" });
      if (v !== undefined) return v;
      return { code: 0, stdout: `${which === "installed" ? SYN.installed : SYN.bundled} (Claude Code)\n`, stderr: "" };
    }
    if (args[0] === "plugin" && args[1] === "validate") {
      const r = mode.validate?.(which) ?? VALIDATE_PASS;
      if (r === "throw") throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: "ENOENT" });
      return r;
    }
    return { code: 1, stdout: "", stderr: "unknown command (fake)" };
  };
  return { exec, calls, programs };
}

export interface FakeTranscripts {
  read: LiveDeps["readTranscript"];
  reads: { sessionId: string; cwd: string }[];
}

/** Transcripts by session: `text` answers each read (undefined = not found). */
export function fakeTranscripts(text: (sessionId: string) => string | undefined): FakeTranscripts {
  const reads: { sessionId: string; cwd: string }[] = [];
  return {
    reads,
    read: async (sessionId, cwd) => {
      reads.push({ sessionId, cwd });
      return text(sessionId);
    },
  };
}

// ------------------------------------------------------------------ the report

/** The report line of a check: the one line starting PASS or FAIL that names the id. */
export function checkLines(report: string, id: string): string[] {
  return report.split("\n").filter((l) => /^\s*(PASS|FAIL)\b/.test(l) && new RegExp(`\\b${id}\\b`).test(l));
}

/** `calls: N of M` / `calls made: N/M`: [N, M], or undefined. */
export function callsLine(report: string): [number, number] | undefined {
  const m = /calls(?: made)?:?\s*(\d+)\s*(?:\/|of)\s*(\d+)/i.exec(report);
  return m ? [Number(m[1]), Number(m[2])] : undefined;
}
