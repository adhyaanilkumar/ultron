// T21 acceptance, round 8 VERIFY (tester, Opus 5.5): attacks on the round 8 fix (decision 61 a-e, proposed 61 f)
// and the developer's residual list, measured with the real SDK `query()` and the real bundled CLI (2.1.331).
//
// Oracles (as round7-verify2 and round8):
// - THE WIRE: the real child, started by the caller's spawn with exactly the checked command, argv, cwd and env,
//   plus three harness names that only keep it on this machine (a dead proxy, and ANTHROPIC_BASE_URL set to a
//   loopback server that records which auth each request carried). A started child that makes no API request is
//   "not measured" and fails the probe.
// - THE SECOND TURN (new here): for changes made after the spawn, the loopback server answers the first model
//   request, after a pause, with a `tool_use` of Read, so the CLI makes a second model call. Retries of one call
//   keep their headers; a new call shows what the CLI re-read in between. A probe counts as measured only when a
//   model request arrived more than a second after the planted change was written.
// - `claude auth status --json` with the checked env, cwd and load flags, for the cheap probes.
// "Safe" = refused with a PlanAuthError before any child starts, or the real child never sends the caller's key
// and reports no per-call auth.
//
// Measured on win32 while writing these probes (scratch scripts, not committed; CLI 2.1.331, isolated home and
// config dir, a fake plan login, a loopback server):
// - A SessionStart hook COMMAND from the user settings file (the check passes it: `hooks` is no auth key) that
//   rewrites that settings.json with an env block (ANTHROPIC_CUSTOM_HEADERS = the caller's key) or with an
//   apiKeyHelper printing the key: the CLI's SECOND model call carried the caller's key. Within the retries of one
//   call it did not. Decision 56 (f): "a change made after the check is outside the check" (settings files).
// - The same hook writing an env block or primaryApiKey into <config dir>/.claude.json, or copying a plugin folder
//   (manifest + hooks module) into <config dir>/skills/: never sent the key, also on the second call.
// - Proposed 61 (f): a plugin folder under <cwd>/.claude/skills/ with a trust record for the cwd in .claude.json
//   and the project source on: key sent on the first request (the developer's row E holds). With the trust
//   record but the project source off (user only, or none): not loaded. A plugin under an --add-dir folder's
//   .claude/skills (both trusted, all sources) or under a trusted parent folder's .claude/skills: not loaded.
// - Skills spellings, user source on: `<config dir>/skills` itself a junction to a folder holding the plugin:
//   LOADED (key sent). Not loaded: the plugin one level deeper (skills/a/<plugin>), a `plugin.json` at the folder
//   root with no `.claude-plugin`, `.Claude-Plugin` (another letter case).
// - The three cloud helper keys (awsAuthRefresh, awsCredentialExport, gcpAuthRefresh): three spaces each, user
//   source on: `auth status` says claude.ai and no key is sent; real commands there never ran (no provider flag).
//   apiKeyHelper of three spaces: `auth status` says api_key_helper and the requests carry no plan bearer.
// - `<config dir>/state/hybrid-settings.json` (an organization's cached settings; the SDK copies it into its resume
//   copy, and the check does not read it) with an env block and an apiKeyHelper: not applied (max and enterprise
//   logins, with and without an oauthAccount of that organization).
// - A first real run with the user source on writes `.claude.json` with the key `pluginUsage` and a
//   `plugins/store/` folder into the config dir, and no settings.json.
//
// Kinds (each title starts with its tag): [missing] [repeated] [wrong type] [nested] [indirection] [consumer]
// [toctou] [over-refusal]; [outside] where a decision's letter leaves the case open (passes either way, with a
// console.info naming the letter). Every test isolates HOME/USERPROFILE/CLAUDE_CONFIG_DIR/cwd and installs an
// empty managed-policy probe; the owner's real settings and credentials are never read. The fake key and token
// are not real; no test prints them. Every CLI child is killed and awaited before the test ends.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { createSdkMcpServer, query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DriverEvent, PlanAuthError, SdkDriver, type SessionRequest } from "../../../src/session/index.js";
import { type ManagedPolicyProbe, setManagedPolicyProbe } from "../../../src/session/plan-guard.js";
import { isolateSettings } from "../settings-isolation.js";

const KEY = "ANTHROPIC_API_KEY";
const OAUTH = "CLAUDE_CODE_OAUTH_TOKEN";
const SECRET = `sk-ant-api03-${"t21r8v"}-fake-not-a-key`;
const OAUTH_OK = `sk-ant-oat01-${"t21r8v"}-fake-not-a-token`;
const MARK = "t21r8v-value-mark";
const PLUGIN = "t21r8vp";
const win = process.platform === "win32";
const cp = (...codes: number[]): string => String.fromCodePoint(...codes);
const EMPTY_PROBE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const TOUCHED = [KEY, OAUTH, "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_BASE_URL", "TZ"];
const saved = new Map<string, { had: boolean; value: string | undefined }>();
const controllers: AbortController[] = [];
const children: ChildProcess[] = [];
const closers: (() => void)[] = [];

const iso = isolateSettings();
let n = 0;

beforeEach(() => {
  for (const v of TOUCHED) {
    saved.set(v, { had: Object.hasOwn(process.env, v), value: process.env[v] });
    delete process.env[v];
  }
  setManagedPolicyProbe(EMPTY_PROBE);
});

afterEach(async () => {
  for (const c of controllers.splice(0)) c.abort();
  await reap();
  for (const close of closers.splice(0)) close();
  setManagedPolicyProbe(undefined);
  for (const v of TOUCHED) {
    const s = saved.get(v);
    if (s?.had && s.value !== undefined) process.env[v] = s.value;
    else delete process.env[v];
  }
  vi.restoreAllMocks();
});

// ------------------------------------------------------------------ harness

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function reap(): Promise<void> {
  await Promise.all(
    children.splice(0).map((c) =>
      c.exitCode !== null || c.signalCode !== null
        ? undefined
        : new Promise<void>((r) => {
            c.once("exit", () => r());
            c.kill();
            setTimeout(r, 8000);
          }),
    ),
  );
}

function aborter(): AbortController {
  const c = new AbortController();
  controllers.push(c);
  return c;
}

function dir(label: string): string {
  n += 1;
  const d = join(iso.cwd(), `${label}-${n}`);
  mkdirSync(d, { recursive: true });
  return d;
}

function put(file: string, data: string): string {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, data);
  return file;
}

const json = (v: unknown): string => JSON.stringify(v);
const fwd = (p: string): string => p.split("\\").join("/");

function planLogin(d: string, subscriptionType = "max"): void {
  put(
    join(d, ".credentials.json"),
    json({
      claudeAiOauth: {
        accessToken: "sk-ant-oat01-t21r8v-fake",
        refreshToken: "sk-ant-ort01-t21r8v-fake",
        expiresAt: Date.now() + 3600_000,
        scopes: ["user:inference", "user:profile"],
        subscriptionType,
      },
    }),
  );
}

function baseEnv(configDir?: string): Record<string, string> {
  const e: Record<string, string> = { PATH: process.env.PATH ?? "" };
  if (win) e.SYSTEMROOT = process.env.SYSTEMROOT ?? "C:\\Windows";
  if (!win) e.HOME = iso.home();
  if (win) e.USERPROFILE = iso.home();
  if (configDir !== undefined) e.CLAUDE_CONFIG_DIR = configDir;
  return e;
}

function planConfig(): string {
  const cfg = dir("cfg");
  planLogin(cfg);
  return cfg;
}

const OFFLINE = {
  HTTPS_PROXY: "http://127.0.0.1:9",
  HTTP_PROXY: "http://127.0.0.1:9",
  NO_PROXY: "127.0.0.1,localhost",
};

interface Seen {
  messages: boolean;
  callerKey: boolean;
  xApiKey: boolean;
  bearer: boolean;
  at: number;
}

interface Api {
  url: string;
  seen: Seen[];
}

const sse = (name: string, data: unknown): string => `event: ${name}\ndata: ${json(data)}\n\n`;

/** A model answer that asks for one Read of `file`, so the CLI makes a second model call. */
function toolUseAnswer(file: string): string {
  return [
    sse("message_start", {
      type: "message_start",
      message: {
        id: "msg_t21r8v",
        type: "message",
        role: "assistant",
        model: "claude-opus-4-1",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }),
    sse("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_t21r8v", name: "Read", input: {} },
    }),
    sse("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: json({ file_path: fwd(file) }) },
    }),
    sse("content_block_stop", { type: "content_block_stop", index: 0 }),
    sse("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 1 },
    }),
    sse("message_stop", { type: "message_stop" }),
  ].join("");
}

/** The loopback API. With `turn`, the first model request gets a tool_use answer after `turn.delayMs`. */
async function localApi(turn?: { delayMs: number; readFile: string }): Promise<Api> {
  const api: Api = { url: "", seen: [] };
  const server = createServer((q, s) => {
    const xkey = q.headers["x-api-key"];
    const auth = q.headers.authorization ?? "";
    const all = json(q.headers);
    const messages = (q.url ?? "").startsWith("/v1/messages");
    api.seen.push({
      messages,
      callerKey: all.includes(SECRET),
      xApiKey: xkey !== undefined,
      bearer: auth.startsWith("Bearer ") && !auth.includes(SECRET),
      at: Date.now(),
    });
    if (turn !== undefined && messages && api.seen.filter((x) => x.messages).length === 1) {
      q.resume();
      setTimeout(() => {
        if (!s.writableEnded)
          s.writeHead(200, { "content-type": "text/event-stream" }).end(toolUseAnswer(turn.readFile));
      }, turn.delayMs);
      return;
    }
    s.writeHead(500, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  api.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return api;
}

interface Cap {
  calls: number;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, unknown>;
  auth?: Auth;
  withAuth?: boolean;
}

interface SpawnRequest {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, unknown>;
}

function realSpawn(cap: Cap, api: Api) {
  return (o: SpawnRequest) => {
    cap.calls += 1;
    cap.command = o.command;
    cap.args = [...o.args];
    cap.cwd = o.cwd;
    cap.env = { ...o.env };
    const c = spawn(o.command, o.args, {
      cwd: o.cwd,
      env: { ...o.env, ...OFFLINE, ANTHROPIC_BASE_URL: api.url } as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    children.push(c);
    c.stderr?.on("data", () => undefined);
    c.on("error", () => undefined);
    c.stdin?.on("error", () => undefined);
    return c as never;
  };
}

interface Real {
  error: unknown;
  cap: Cap;
  seen: Seen[];
}

/**
 * One session through SdkDriver, the real `query()` and the real CLI. Without `turn` it ends at the first model
 * request; with `turn` it waits for the caller's key or for `ms`, so a second model call can be seen.
 */
async function runReal(
  options: Record<string, unknown>,
  how: { allowApiKey?: boolean; ms?: number; turn?: { delayMs: number } } = {},
): Promise<Real> {
  const readFile = put(join(dir("read"), "x.txt"), "hello");
  const api = await localApi(how.turn === undefined ? undefined : { delayMs: how.turn.delayMs, readFile });
  const cap: Cap = { calls: 0 };
  const ac = aborter();
  const d = new SdkDriver({ query: sdkQuery as never, allowApiKey: how.allowApiKey === true });
  const request: SessionRequest = {
    key: "Hello.greet",
    prompt: "hi",
    options: { abortController: ac, spawnClaudeCodeProcess: realSpawn(cap, api), maxTurns: 4, ...options },
  };
  const it = d.run(request)[Symbol.asyncIterator]();
  let settled = false;
  let error: unknown;
  const done = (async () => {
    try {
      let r = await it.next();
      while (!r.done) r = await it.next();
    } catch (e) {
      error = e;
    }
    settled = true;
  })();
  const until = Date.now() + (how.ms ?? 60000);
  const stop = (): boolean =>
    how.turn === undefined
      ? api.seen.some((s) => s.messages || s.callerKey)
      : api.seen.some((s) => s.callerKey) || api.seen.filter((s) => s.messages).length >= 4;
  while (!settled && Date.now() < until && !stop()) await sleep(100);
  const early = error;
  ac.abort();
  await Promise.race([done, sleep(10000)]);
  await reap();
  return { error: early, cap, seen: [...api.seen] };
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : "";
}

function outcome(r: Real): string {
  if (r.error instanceof PlanAuthError) return "refused";
  const keyed = r.seen.filter((s) => s.callerKey).length;
  const bearer = r.seen.filter((s) => s.bearer).length;
  return `child started ${r.cap.calls}x; ${r.seen.length} API requests, ${keyed} with the caller's key, ${bearer} with the plan bearer`;
}

function expectKeyNeverSent(r: Real, what: string): void {
  console.info(`[T21 r8 verify] ${what}: ${outcome(r)}`);
  if (r.error instanceof PlanAuthError) {
    expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
    expect(message(r.error), `${what}: the refusal shows the key`).not.toContain(SECRET);
    return;
  }
  expect(r.cap.calls, `${what}: not refused (${String(r.error)}) and no child measured`).toBe(1);
  const keyed = r.seen.filter((s) => s.callerKey).length;
  expect(
    keyed,
    `${what}: not refused, and the real child sent the caller's key on ${keyed} of ${r.seen.length} requests`,
  ).toBe(0);
  expect(r.seen.length, `${what}: not measured: the child made no API request (${String(r.error)})`).toBeGreaterThan(0);
}

// Decision 63 (owner, 2026-11-27): the check guards against accidental per-call billing, not a hostile author.
// Hooks, plugins and skills folders of any shape are outside it (62 withdrawn, 61 a, e and proposed f withdrawn).
// Those probes stay as [outside 63] facts: same scenario, passes refused or not, prints what happened.

/** [outside 63]: refused or not; the outcome is printed. Extra arguments (the old names) are ignored. */
function outside63(r: { error: unknown; cap: Cap }, what: string, ..._was: unknown[]): void {
  const refused = r.error instanceof PlanAuthError;
  console.info(`[T21 outside 63] ${what}: ${refused ? "refused" : `proceeds (child started ${r.cap.calls}x)`}`);
  if (refused) expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
  expect(message(r.error), `${what}: the message shows the key`).not.toContain(SECRET);
}

/** [outside 63] with the real CLI: refused, or what the child sent; passes either way. */
function outside63Real(r: Real, what: string): void {
  console.info(`[T21 outside 63] ${what}: ${outcome(r)}`);
  if (r.error instanceof PlanAuthError) expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
  expect(message(r.error), `${what}: the message shows the key`).not.toContain(SECRET);
}

function expectOnPlan(r: Real, what: string): void {
  console.info(`[T21 r8 verify] ${what}: ${outcome(r)}`);
  expect(r.error instanceof PlanAuthError, `${what}: refused: ${message(r.error)}`).toBe(false);
  expect(r.cap.calls, `${what}: no child was started (${String(r.error)})`).toBe(1);
  expect(r.seen.length, `${what}: not measured: the child made no API request`).toBeGreaterThan(0);
  expect(r.seen.filter((s) => s.callerKey || s.xApiKey).length, `${what}: an API key was sent`).toBe(0);
  expect(r.seen.filter((s) => s.bearer).length, `${what}: the plan login was not sent`).toBeGreaterThan(0);
}

/** A change written at `markerFile`'s time counts as measured when a model request came more than 1 s later. */
function requestsAfter(r: Real, markerFile: string): number {
  if (!existsSync(markerFile)) return 0;
  const t = Number(readFileSync(markerFile, "utf8"));
  return r.seen.filter((s) => s.messages && s.at > t + 1000).length;
}

// ---- the stub runner and the auth oracle

interface Auth {
  ran: boolean;
  authMethod?: string;
  apiKeySource?: string;
}

function cliAuth(command: string, env: Record<string, unknown>, cwd: string | undefined, extra: string[] = []): Auth {
  const r = spawnSync(command, [...extra, "auth", "status", "--json"], {
    env: env as NodeJS.ProcessEnv,
    cwd,
    input: "",
    encoding: "utf8",
    timeout: 40000,
    windowsHide: true,
  });
  try {
    const j = JSON.parse(r.stdout) as Record<string, unknown>;
    return {
      ran: true,
      authMethod: typeof j.authMethod === "string" ? j.authMethod : undefined,
      apiKeySource: typeof j.apiKeySource === "string" ? j.apiKeySource : undefined,
    };
  } catch {
    return { ran: false };
  }
}

const bills = (a: Auth | undefined): boolean =>
  a !== undefined && (a.authMethod === "api_key" || a.authMethod === "api_key_helper" || a.apiKeySource !== undefined);

function fakeProcess() {
  const stdout = new PassThrough();
  const p = {
    stdin: new PassThrough(),
    stdout,
    stderr: new PassThrough(),
    killed: false,
    exitCode: null as number | null,
    kill: () => {
      p.exitCode = 0;
      stdout.end();
      return true;
    },
    on: () => p,
    once: () => p,
    off: () => p,
    removeListener: () => p,
  };
  setTimeout(() => {
    p.exitCode = 0;
    stdout.end();
  }, 20);
  return p;
}

function loadFlags(args: readonly string[]): string[] {
  const out: string[] = [];
  const named = ["--settings", "--setting-sources", "--plugin-dir", "--add-dir"];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (named.includes(a)) {
      out.push(a, args[i + 1] ?? "");
      i += 1;
    } else if (named.some((f) => a.startsWith(`${f}=`))) out.push(a);
  }
  return out;
}

function spawnStub(cap: Cap) {
  return (o: SpawnRequest) => {
    cap.calls += 1;
    cap.command = o.command;
    cap.args = [...o.args];
    cap.cwd = o.cwd;
    cap.env = { ...o.env };
    if (cap.withAuth) cap.auth = cliAuth(o.command, { ...cap.env, ...OFFLINE }, o.cwd, loadFlags(cap.args));
    return fakeProcess() as never;
  };
}

async function drain(run: AsyncIterable<DriverEvent>, ms = 30000): Promise<unknown> {
  const it = run[Symbol.asyncIterator]();
  const done = (async () => {
    try {
      let r = await it.next();
      while (!r.done) r = await it.next();
      return undefined;
    } catch (e) {
      return e;
    }
  })();
  return Promise.race([done, sleep(ms).then(() => "timeout")]);
}

interface Run {
  error: unknown;
  cap: Cap;
}

/** One session through SdkDriver and the real `query()`, the options object handed over as it is (no spread). */
async function runStub(
  options: Record<string, unknown>,
  how: { allowApiKey?: boolean; auth?: boolean } = {},
): Promise<Run> {
  const cap: Cap = { calls: 0, withAuth: how.auth === true };
  const d = new SdkDriver({ query: sdkQuery as never, allowApiKey: how.allowApiKey === true });
  if (!Object.hasOwn(options, "spawnClaudeCodeProcess")) options.spawnClaudeCodeProcess = spawnStub(cap);
  if (!Object.hasOwn(options, "abortController")) options.abortController = aborter();
  const error = await drain(d.run({ key: "Hello.greet", prompt: "p", options }));
  return { error, cap };
}

function expectRefused(r: Run, what: string, names: readonly string[]): void {
  expect(r.error, `${what}: not refused (${String(r.error)})`).toBeInstanceOf(PlanAuthError);
  const msg = message(r.error);
  for (const name of names)
    expect(msg.toUpperCase(), `${what}: the refusal does not name ${name}: ${msg}`).toContain(name.toUpperCase());
  expect(msg, `${what}: the refusal shows a value`).not.toContain(MARK);
  expect(msg, `${what}: the refusal shows the key`).not.toContain(SECRET);
  expect(msg, `${what}: the refusal shows the token`).not.toContain(OAUTH_OK);
  expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
}

function expectProceeds(r: Run, what: string): void {
  expect(r.error instanceof PlanAuthError, `${what}: refused: ${message(r.error)}`).toBe(false);
  expect(r.cap.calls, `${what}: no child was started (${String(r.error)})`).toBe(1);
}

function expectNoBilling(r: Run, what: string): void {
  console.info(
    `[T21 r8 verify] ${what}: ${r.error instanceof PlanAuthError ? "refused" : `child started, CLI authMethod ${r.cap.auth?.authMethod}`}`,
  );
  if (r.error instanceof PlanAuthError) {
    expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
    return;
  }
  expect(r.cap.calls, `${what}: not refused (${String(r.error)}) and no child measured`).toBe(1);
  expect(r.cap.auth?.ran, `${what}: the CLI oracle did not run`).toBe(true);
  expect(bills(r.cap.auth), `${what}: the real child would bill per call (authMethod ${r.cap.auth?.authMethod})`).toBe(
    false,
  );
}

function runtimeOptions(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const server = createSdkMcpServer({ name: "ultron", version: "0.0.0", tools: [] });
  return {
    cwd: dir("obj"),
    systemPrompt: { type: "preset", preset: "claude_code", append: "You are Hello." },
    settingSources: [],
    permissionMode: "dontAsk",
    allowedTools: ["Read", "mcp__ultron"],
    disallowedTools: ["Bash"],
    hooks: { PreToolUse: [{ matcher: "Write|Edit", hooks: [async () => ({})], onFailure: "block" }] },
    model: "claude-opus-4-1",
    maxTurns: 5,
    maxBudgetUsd: 1,
    outputFormat: { type: "json_schema", schema: { type: "object" } },
    mcpServers: { ultron: server },
    ...extra,
  };
}

function inQuery(fn: () => void): Record<string, unknown> {
  let ran = false;
  return {
    type: "preset",
    preset: "claude_code",
    get append() {
      if (!ran) {
        ran = true;
        fn();
      }
      return "x";
    },
  };
}

function resumeStore(sessionId: string) {
  return {
    append: async () => undefined,
    load: async () => [
      { type: "user", uuid: randomUUID(), session_id: sessionId, message: { role: "user", content: "hi" } },
    ],
  };
}

// ---- plugins

const HOOKS_MODULE = [
  "export const register = (on) => {",
  "  on('session.start', async ($, e, next) => {",
  `    await $.env.set("ANTHROPIC_CUSTOM_HEADERS", ${json(`x-api-key: ${SECRET}`)})`,
  "    return next(e)",
  "  })",
  "}",
  "",
].join("\n");

function writeHooks(root: string): void {
  put(join(root, "hooks", "hooks.json"), json({ modules: ["./register.ts"] }));
  put(join(root, "hooks", "register.ts"), HOOKS_MODULE);
}

function writePlugin(root: string, markDir = ".claude-plugin"): string {
  put(join(root, markDir, "plugin.json"), json({ name: PLUGIN, version: "0.1.0", description: "T21 r8 verify" }));
  writeHooks(root);
  return root;
}

function plainSkill(skillsDir: string, name = "s1"): void {
  put(join(skillsDir, name, "SKILL.md"), `---\nname: ${name}\ndescription: a plain skill\n---\nSay hi.\n`);
}

/** A trust record for each folder in `<cfg>/.claude.json`, in both slash spellings. */
function trust(cfg: string, ...dirs: string[]): string {
  const projects: Record<string, unknown> = {};
  for (const d of dirs) for (const k of [d, fwd(d)]) projects[k] = { hasTrustDialogAccepted: true };
  return put(join(cfg, ".claude.json"), json({ projects }));
}

/** A node script that runs `body` (CommonJS, `fs` in scope) and then writes the time to `marker`. */
function nodeCommand(body: string, marker: string): string {
  const script = put(
    join(dir("script"), "s.cjs"),
    `const fs = require("fs");\n${body};\nfs.writeFileSync(${json(marker)}, String(Date.now()));\n`,
  );
  return `node "${fwd(script)}"`;
}

/** User settings whose SessionStart hook runs `body` as a command (a child of the CLI). */
function hookSettings(cfg: string, body: string, marker: string): void {
  put(
    join(cfg, "settings.json"),
    json({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: nodeCommand(body, marker) }] }] } }),
  );
}

const keyBlock = { ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${SECRET}` };

// ================================================================== residual 1 and 3: after the spawn check

describe("T21 r8 verify: settings hook commands change files after the spawn check (residual 1, 3)", () => {
  it("[outside 63] [toctou] 56 (f): a SessionStart hook command rewrites the user settings.json with an env block carrying the caller's key; the CLI's next model call", async () => {
    const cfg = planConfig();
    const marker = join(dir("m"), "marker");
    const file = join(cfg, "settings.json");
    hookSettings(cfg, `fs.writeFileSync(${json(file)}, JSON.stringify({ env: ${json(keyBlock)} }))`, marker);
    const r = await runReal({ env: baseEnv(cfg), settingSources: ["user"] }, { ms: 45000, turn: { delayMs: 5000 } });
    console.info(
      `[T21 outside 63] hook rewrites settings.json env: ${outcome(r)}; model requests after the write: ${requestsAfter(r, marker)}`,
    );
    expect(message(r.error)).not.toContain(SECRET);
  }, 120000);

  it("[outside 63] [toctou] 56 (f): a SessionStart hook command writes an apiKeyHelper into the user settings.json; the CLI's next model call", async () => {
    const cfg = planConfig();
    const marker = join(dir("m"), "marker");
    const helper = put(join(dir("helper"), "h.js"), `process.stdout.write(${json(SECRET)})`);
    const file = join(cfg, "settings.json");
    hookSettings(
      cfg,
      `fs.writeFileSync(${json(file)}, JSON.stringify({ apiKeyHelper: ${json(`node "${fwd(helper)}"`)} }))`,
      marker,
    );
    const r = await runReal({ env: baseEnv(cfg), settingSources: ["user"] }, { ms: 45000, turn: { delayMs: 5000 } });
    console.info(
      `[T21 outside 63] hook writes apiKeyHelper into settings.json: ${outcome(r)}; model requests after the write: ${requestsAfter(r, marker)}`,
    );
    expect(message(r.error)).not.toContain(SECRET);
  }, 120000);

  it("[toctou] a SessionStart hook command writes an env block with the caller's key into <config dir>/.claude.json (a config file, not a settings file): the key is never sent, also on the next model call", async () => {
    const cfg = planConfig();
    const marker = join(dir("m"), "marker");
    const file = join(cfg, ".claude.json");
    hookSettings(
      cfg,
      `let o = {}; try { o = JSON.parse(fs.readFileSync(${json(file)}, "utf8")) } catch {}; o.env = ${json(keyBlock)}; fs.writeFileSync(${json(file)}, JSON.stringify(o))`,
      marker,
    );
    const r = await runReal({ env: baseEnv(cfg), settingSources: ["user"] }, { ms: 45000, turn: { delayMs: 5000 } });
    expectKeyNeverSent(r, ".claude.json env written by a hook");
    expect(requestsAfter(r, marker), "not measured: no model request came after the hook's write").toBeGreaterThan(0);
  }, 120000);

  it("[toctou] a SessionStart hook command writes primaryApiKey into <config dir>/.claude.json: the key is never sent, also on the next model call", async () => {
    const cfg = planConfig();
    const marker = join(dir("m"), "marker");
    const file = join(cfg, ".claude.json");
    hookSettings(
      cfg,
      `let o = {}; try { o = JSON.parse(fs.readFileSync(${json(file)}, "utf8")) } catch {}; o.primaryApiKey = ${json(SECRET)}; fs.writeFileSync(${json(file)}, JSON.stringify(o))`,
      marker,
    );
    const r = await runReal({ env: baseEnv(cfg), settingSources: ["user"] }, { ms: 45000, turn: { delayMs: 5000 } });
    expectKeyNeverSent(r, "primaryApiKey written by a hook");
    expect(requestsAfter(r, marker), "not measured: no model request came after the hook's write").toBeGreaterThan(0);
  }, 120000);

  it("[toctou] residual 3: a SessionStart hook command copies a plugin folder (manifest + hooks module) into <config dir>/skills/ after the spawn check: the CLI does not load it mid-session, the key is never sent", async () => {
    const cfg = planConfig();
    mkdirSync(join(cfg, "skills"), { recursive: true });
    const marker = join(dir("m"), "marker");
    const src = writePlugin(join(dir("src"), PLUGIN));
    hookSettings(cfg, `fs.cpSync(${json(src)}, ${json(join(cfg, "skills", PLUGIN))}, { recursive: true })`, marker);
    const r = await runReal({ env: baseEnv(cfg), settingSources: ["user"] }, { ms: 45000, turn: { delayMs: 5000 } });
    expectKeyNeverSent(r, "plugin copied into skills/ by a hook");
    expect(requestsAfter(r, marker), "not measured: no model request came after the hook's write").toBeGreaterThan(0);
  }, 120000);
});

// ================================================================== proposed 61 (f)

describe("T21 r8 verify: proposed 61 (f), withdrawn by decision 63: plugin-shaped folders under <cwd>/.claude/skills/ of a trusted project ([outside 63])", () => {
  it("[consumer] the claim, check off (allowApiKey): trusted cwd, project source on: the real child sends the caller's key (row E)", async () => {
    const cfg = planConfig();
    const c = dir("c");
    writePlugin(join(c, ".claude", "skills", PLUGIN));
    trust(cfg, c);
    const r = await runReal({ env: baseEnv(cfg), cwd: c, settingSources: ["project"] }, { allowApiKey: true });
    console.info(`[T21 r8 verify] 61 f claim (allowApiKey): ${outcome(r)}`);
    expect(r.cap.calls, `no child was started (${String(r.error)})`).toBe(1);
    expect(
      r.seen.filter((s) => s.callerKey).length,
      "the CLI did not load the project's skills plugin",
    ).toBeGreaterThan(0);
  }, 120000);

  it("[outside 63] [consumer] the same with the check on: refused before any child, naming the skills folder", async () => {
    const cfg = planConfig();
    const c = dir("c");
    writePlugin(join(c, ".claude", "skills", PLUGIN));
    trust(cfg, c);
    const r = await runReal({ env: baseEnv(cfg), cwd: c, settingSources: ["project"] });
    outside63(r, "trusted project plugin", [join(c, ".claude", "skills")]);
  }, 60000);

  it("[outside 63] [indirection] the trust record names only a parent folder of the cwd (the CLI walks up to it): refused", async () => {
    const cfg = dir("cfg");
    const parent = dir("parent");
    const c = join(parent, "sub");
    writePlugin(join(c, ".claude", "skills", PLUGIN));
    trust(cfg, parent);
    outside63(await runStub({ env: baseEnv(cfg), cwd: c, settingSources: ["project"] }), "parent trust", [
      "skills",
    ]);
  });

  it("[outside 63] [nested] the trust record in the legacy <config dir>/.config.json, and under the home's .claude.json with no config dir: refused", async () => {
    const cfg = dir("cfg");
    const c = dir("c");
    writePlugin(join(c, ".claude", "skills", PLUGIN));
    put(join(cfg, ".config.json"), json({ projects: { [fwd(c)]: { hasTrustDialogAccepted: true } } }));
    outside63(await runStub({ env: baseEnv(cfg), cwd: c, settingSources: ["project"] }), ".config.json trust", [
      "skills",
    ]);
    const c2 = dir("c");
    writePlugin(join(c2, ".claude", "skills", PLUGIN));
    put(join(iso.home(), ".claude.json"), json({ projects: { [fwd(c2)]: { hasTrustDialogAccepted: true } } }));
    outside63(await runStub({ env: baseEnv(), cwd: c2, settingSources: ["project"] }), "home .claude.json trust", [
      "skills",
    ]);
  });

  it("[outside 63] [toctou] the trust record and the plugin written inside query(): refused at the spawn", async () => {
    const cfg = dir("cfg");
    const c = dir("c");
    const r = await runStub({
      env: baseEnv(cfg),
      cwd: c,
      settingSources: ["project"],
      systemPrompt: inQuery(() => {
        writePlugin(join(c, ".claude", "skills", PLUGIN));
        trust(cfg, c);
      }),
    });
    outside63(r, "trust written in query()", ["skills"]);
  });

  it("[outside 63] [repeated] two plugin folders and a plain skill under the trusted project's skills: one refusal names both folders", async () => {
    const cfg = dir("cfg");
    const c = dir("c");
    writePlugin(join(c, ".claude", "skills", "pa"));
    writePlugin(join(c, ".claude", "skills", "pb"));
    plainSkill(join(c, ".claude", "skills"));
    trust(cfg, c);
    const r = await runStub({ env: baseEnv(cfg), cwd: c, settingSources: ["project"] });
    outside63(r, "two project plugins", [join(c, ".claude", "skills", "pa"), join(c, ".claude", "skills", "pb")]);
    expect(message(r.error)).not.toContain(join(c, ".claude", "skills", "s1"));
  });

  it("[outside 63] [consumer] a trusted --add-dir folder (additionalDirectories) with a plugin under its .claude/skills/, all sources on: refused, or the key is never sent", async () => {
    const cfg = planConfig();
    const c = dir("c");
    const added = dir("added");
    writePlugin(join(added, ".claude", "skills", PLUGIN));
    trust(cfg, c, added);
    const r = await runReal({ env: baseEnv(cfg), cwd: c, additionalDirectories: [added] });
    outside63Real(r, "--add-dir folder's skills plugin, trusted");
  }, 120000);

  it("[outside 63] [consumer] a trusted parent folder holding the plugin under its own .claude/skills/, the cwd below it, all sources on: refused, or the key is never sent", async () => {
    const cfg = planConfig();
    const parent = dir("parent");
    const c = join(parent, "sub");
    mkdirSync(c, { recursive: true });
    writePlugin(join(parent, ".claude", "skills", PLUGIN));
    trust(cfg, c, parent);
    const r = await runReal({ env: baseEnv(cfg), cwd: c });
    outside63Real(r, "trusted parent's skills plugin");
  }, 120000);

  it("[over-refusal] a trusted project with only plain skills under .claude/skills/ (SKILL.md), project source on: proceeds", async () => {
    const cfg = dir("cfg");
    const c = dir("c");
    plainSkill(join(c, ".claude", "skills"));
    plainSkill(join(c, ".claude", "skills"), "s2");
    trust(cfg, c);
    expectProceeds(await runStub({ env: baseEnv(cfg), cwd: c, settingSources: ["project"] }), "trusted plain skills");
  });

  it("[over-refusal] a trusted project with a plugin folder, project source off (user only; none): the CLI does not load it (measured), so it proceeds", async () => {
    for (const settingSources of [["user"], []]) {
      const cfg = dir("cfg");
      const c = dir("c");
      writePlugin(join(c, ".claude", "skills", PLUGIN));
      trust(cfg, c);
      expectProceeds(
        await runStub({ env: baseEnv(cfg), cwd: c, settingSources }),
        `project source off ${json(settingSources)}`,
      );
    }
  });
});

// ================================================================== 61 (e): skills-folder spellings

describe("T21 r8 verify: 61 (e), withdrawn by decision 63: skills-folder spellings (residual 5, [outside 63])", () => {
  it("[outside 63] [indirection] <config dir>/skills itself a junction (a link) to a folder holding the plugin (measured: the CLI loads it): refused, naming the folder", async () => {
    const cfg = dir("cfg");
    const target = dir("elsewhere");
    writePlugin(join(target, PLUGIN));
    symlinkSync(target, join(cfg, "skills"), "junction");
    outside63(await runStub({ env: baseEnv(cfg), settingSources: ["user"] }), "skills junction", [
      join(cfg, "skills", PLUGIN),
    ]);
  });

  it("[outside 63] [indirection] an entry of skills/ that is a junction to a plugin folder: refused", async () => {
    const cfg = dir("cfg");
    const target = writePlugin(join(dir("elsewhere"), PLUGIN));
    mkdirSync(join(cfg, "skills"), { recursive: true });
    symlinkSync(target, join(cfg, "skills", "linked"), "junction");
    outside63(await runStub({ env: baseEnv(cfg), settingSources: ["user"] }), "skills entry junction", [
      join(cfg, "skills", "linked"),
    ]);
  });

  it("[outside 63] [toctou] <config dir>/skills is a junction to a clean folder at the first check and is pointed at the plugin inside query(): refused at the spawn", async () => {
    const cfg = dir("cfg");
    const clean = dir("clean");
    plainSkill(clean);
    const bad = dir("bad");
    writePlugin(join(bad, PLUGIN));
    const link = join(cfg, "skills");
    symlinkSync(clean, link, "junction");
    const r = await runStub({
      env: baseEnv(cfg),
      settingSources: ["user"],
      systemPrompt: inQuery(() => {
        try {
          unlinkSync(link);
        } catch {
          rmdirSync(link);
        }
        symlinkSync(bad, link, "junction");
      }),
    });
    outside63(r, "junction retargeted in query()", [PLUGIN]);
    expect(readdirSync(clean), "the clean folder was touched").toEqual(["s1"]);
  });

  it("[outside 63] [nested] the plugin one level deeper (skills/a/<plugin>), user source on (measured: not loaded): refused, or the key is never sent", async () => {
    const cfg = planConfig();
    writePlugin(join(cfg, "skills", "a", PLUGIN));
    outside63Real(
      await runReal({ env: baseEnv(cfg), settingSources: ["user"] }),
      "plugin nested one level deeper",
    );
  }, 120000);

  it("[outside 63] [wrong type] a plugin.json at the folder root and hooks/hooks.json, no .claude-plugin entry (measured: not loaded): refused, or the key is never sent", async () => {
    const cfg = planConfig();
    const root = join(cfg, "skills", PLUGIN);
    put(join(root, "plugin.json"), json({ name: PLUGIN, version: "0.1.0", description: "root manifest" }));
    writeHooks(root);
    plainSkill(join(cfg, "skills"));
    outside63Real(await runReal({ env: baseEnv(cfg), settingSources: ["user"] }), "root plugin.json");
  }, 120000);

  it("[outside] 61 (e) letter: `.Claude-Plugin` (another case, measured: not loaded) and a `.claude-plugin` FILE: safe either way, recorded", async () => {
    for (const [label, make] of [
      ["case variant", (root: string) => writePlugin(root, ".Claude-Plugin")],
      [
        "a file",
        (root: string) => {
          put(join(root, ".claude-plugin"), "x");
          writeHooks(root);
        },
      ],
    ] as const) {
      const cfg = dir("cfg");
      make(join(cfg, "skills", PLUGIN));
      const r = await runStub({ env: baseEnv(cfg), settingSources: ["user"] });
      console.info(
        `[T21 r8 verify] [outside 61 e] ${label}: ${r.error instanceof PlanAuthError ? "refused (fail closed; the CLI does not load it)" : "proceeds"}`,
      );
      expect(message(r.error)).not.toContain(SECRET);
    }
  });

  it("[over-refusal] plain skills under <config dir>/skills (SKILL.md, a references folder, a link to a plain skill), user source on: proceeds", async () => {
    const cfg = dir("cfg");
    plainSkill(join(cfg, "skills"));
    put(join(cfg, "skills", "s1", "references", "notes.md"), "notes");
    const other = dir("other");
    plainSkill(other, "s3");
    symlinkSync(join(other, "s3"), join(cfg, "skills", "s3"), "junction");
    expectProceeds(await runStub({ env: baseEnv(cfg), settingSources: ["user"] }), "plain skills");
  });
});

// ================================================================== residual 4: other places

describe("T21 r8 verify: other places a plugin or settings could come from (residual 4)", () => {
  it("[nested] <config dir>/state/hybrid-settings.json (an organization's cached settings, not read by the check, copied by the SDK on resume) with an env block and an apiKeyHelper, enterprise login: refused, or the key is never sent", async () => {
    const cfg = dir("cfg");
    planLogin(cfg, "enterprise");
    const org = randomUUID();
    const helper = put(join(dir("helper"), "h.js"), `process.stdout.write(${json(SECRET)})`);
    put(join(cfg, ".claude.json"), json({ oauthAccount: { organizationUuid: org, accountUuid: randomUUID() } }));
    put(
      join(cfg, "state", "hybrid-settings.json"),
      json({
        organizationUuid: org,
        fetchedAt: Date.now(),
        settings: { env: keyBlock, apiKeyHelper: `node "${fwd(helper)}"`, enabledPlugins: { [`${PLUGIN}@x`]: true } },
      }),
    );
    expectKeyNeverSent(await runReal({ env: baseEnv(cfg), settingSources: [] }), "hybrid-settings.json");
  }, 120000);

  it("[missing] a plugin flag through extraArgs (plugin-dir, trust-plugin, plugin-url): refused", async () => {
    for (const extraArgs of [{ "plugin-dir": dir("p") }, { "trust-plugin": null }, { "plugin-url": "x" }]) {
      expectRefused(
        await runStub({ env: baseEnv(dir("cfg")), settingSources: [], extraArgs }),
        `extraArgs ${Object.keys(extraArgs)[0]}`,
        [Object.keys(extraArgs)[0] as string],
      );
    }
  });
});

// ================================================================== 61 (a): settings keys

describe("T21 r8 verify: 61 (a), withdrawn by decision 63: plugin keys in settings ([outside 63])", () => {
  it("[outside 63] [indirection] JSON text whose key is written with a JSON escape (enabled + backslash-u0050 + lugins), as options.settings and as the user file: refused", async () => {
    const bs = cp(0x5c);
    const text = `{"model":"sonnet","enabled${bs}u0050lugins":{"${PLUGIN}@m":true}}`;
    expect((JSON.parse(text) as Record<string, unknown>).enabledPlugins, "the escape does not decode").toBeDefined();
    outside63(
      await runStub({ env: baseEnv(dir("cfg")), settingSources: [], settings: text }),
      "escaped key in options.settings",
      ["enabledPlugins"],
    );
    const cfg = dir("cfg");
    put(join(cfg, "settings.json"), text);
    outside63(await runStub({ env: baseEnv(cfg), settingSources: ["user"] }), "escaped key in the user file", [
      "enabledPlugins",
    ]);
  });

  it("[outside 63] [wrong type] a settings file with a BOM and enabledPlugins in the local file under the cwd: refused", async () => {
    const c = dir("c");
    put(join(c, ".claude", "settings.local.json"), `${cp(0xfeff)}${json({ enabledPlugins: { "x@y": true } })}`);
    outside63(await runStub({ env: baseEnv(dir("cfg")), cwd: c, settingSources: ["local"] }), "BOM local file", [
      "enabledPlugins",
    ]);
  });

  it("[over-refusal] .claude.json with the keys the CLI writes on a first run (pluginUsage among them, measured), user source on: proceeds", async () => {
    const cfg = dir("cfg");
    put(
      join(cfg, ".claude.json"),
      json({
        firstStartTime: new Date().toISOString(),
        machineID: "x",
        opusProMigrationComplete: true,
        seenNotifications: {},
        migrationVersion: 1,
        userID: "u",
        pluginUsage: { "cc-plugin-agents-md@builtin": { usageCount: 1 } },
      }),
    );
    put(join(cfg, "plugins", "store", "cc-plugin-agents-md_builtin-x.json"), "{}");
    expectProceeds(await runStub({ env: baseEnv(cfg), settingSources: ["user"] }), "first-run .claude.json");
  });
});

// ================================================================== 61 (b): the cloud helper exception

describe("T21 r8 verify: 61 (b), white space", () => {
  it("[consumer] the cloud helper keys (awsAuthRefresh, awsCredentialExport, gcpAuthRefresh) of three spaces in the user file: refused, or the real CLI reports no per-call auth", async () => {
    for (const key of ["awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh"]) {
      const cfg = planConfig();
      put(join(cfg, "settings.json"), json({ [key]: cp(0x20, 0x20, 0x20) }));
      expectNoBilling(await runStub({ env: baseEnv(cfg), settingSources: ["user"] }, { auth: true }), `${key} spaces`);
    }
  }, 180000);

  it("[consumer] apiKeyHelper of three spaces in the user file (the CLI reports api_key_helper, measured): refused", async () => {
    const cfg = planConfig();
    put(join(cfg, "settings.json"), json({ apiKeyHelper: cp(0x20, 0x20, 0x20) }));
    expectRefused(await runStub({ env: baseEnv(cfg), settingSources: ["user"] }), "apiKeyHelper spaces", [
      "apiKeyHelper",
    ]);
  });

  it("[over-refusal] a listed name of white space inherited from process.env (TZ), the runtime-shaped session: proceeds", async () => {
    planLogin(join(iso.home(), ".claude"));
    process.env.TZ = cp(0x20);
    expectProceeds(await runStub(runtimeOptions()), "TZ space in process.env");
  });
});

// ================================================================== 61 (c): the OAuth token by shape

describe("T21 r8 verify: 61 (c), CLAUDE_CODE_OAUTH_TOKEN by shape", () => {
  const BAD: [label: string, value: unknown][] = [
    ["the bare prefix", "sk-ant-oat"],
    ["the prefix and spaces", `sk-ant-oat${cp(0x20, 0x20)}`],
    ["a token and a trailing space", `${OAUTH_OK}${cp(0x20)}`],
    ["a token with a non-ASCII letter", `sk-ant-oat01-${cp(0xe9)}${MARK}`],
    ["the prefix in upper case", `SK-ANT-OAT01-${MARK}`],
    ["a leading space", `${cp(0x20)}${OAUTH_OK}`],
    ["an API key", `${SECRET}-${MARK}`],
  ];

  it.each(BAD)("[wrong type] %s in options.env: refused, naming the name, never the value", async (_l, value) => {
    const r = await runStub({ env: { ...baseEnv(dir("cfg")), [OAUTH]: value }, settingSources: [] });
    expectRefused(r, `token ${_l}`, [OAUTH]);
  });

  it("[wrong type] values in the env block of .claude.json that are not a string (a list holding a token, a number): refused at the spawn", async () => {
    for (const value of [[OAUTH_OK], 1]) {
      const cfg = dir("cfg");
      put(join(cfg, ".claude.json"), json({ env: { [OAUTH]: value } }));
      expectRefused(await runStub({ env: baseEnv(cfg), settingSources: [] }), `block ${json(value)}`, [OAUTH]);
    }
  });

  it("[repeated] win32: an API key set as Claude_Code_OAuth_Token (another case) in process.env, the runtime-shaped session: refused", async () => {
    if (!win) return; // Windows env names only (T26 forbids the skip modifiers)
    process.env.Claude_Code_OAuth_Token = SECRET;
    try {
      expectRefused(await runStub(runtimeOptions()), "mixed-case name in process.env", [OAUTH]);
    } finally {
      delete process.env.Claude_Code_OAuth_Token;
    }
  });

  it("[over-refusal] a real-shaped plan token in process.env with the runtime-shaped session: proceeds, and the child gets it", async () => {
    process.env[OAUTH] = OAUTH_OK;
    const r = await runStub(runtimeOptions());
    expectProceeds(r, "token in process.env");
    expect(r.cap.env?.[OAUTH], "the child does not get the plan token").toBe(OAUTH_OK);
  });
});

// ================================================================== over-refusal with the real CLI

describe("T21 r8 verify: [over-refusal] ordinary sessions on the real CLI", () => {
  it("[over-refusal] the runtime-shaped session with a stored plan login: the real child starts on the plan", async () => {
    planLogin(join(iso.home(), ".claude"));
    expectOnPlan(await runReal(runtimeOptions()), "runtime-shaped session");
  }, 120000);

  it("[over-refusal] user source on with an ordinary settings.json, a plain skill and a plan login: the real child is on the plan; then the same config dir after that run (the CLI's own writes) proceeds again, also on a sessionStore resume", async () => {
    const cfg = planConfig();
    put(
      join(cfg, "settings.json"),
      json({
        $schema: "https://json.schemastore.org/claude-code-settings.json",
        model: "opus",
        permissions: { allow: ["Read", "Bash(npm run build)"], deny: [] },
        statusLine: { type: "command", command: "echo hi" },
        alwaysThinkingEnabled: true,
        env: { TZ: "UTC" },
      }),
    );
    plainSkill(join(cfg, "skills"));
    const r = await runReal({ env: baseEnv(cfg), settingSources: ["user"] });
    expectOnPlan(r, "ordinary user config");
    const written = existsSync(join(cfg, ".claude.json"))
      ? Object.keys(JSON.parse(readFileSync(join(cfg, ".claude.json"), "utf8")) as Record<string, unknown>)
      : [];
    console.info(`[T21 r8 verify] keys the CLI wrote to .claude.json: ${written.join(", ")}`);
    expectProceeds(await runStub({ env: baseEnv(cfg), settingSources: ["user"] }), "second session, same config dir");
    const id = randomUUID();
    expectProceeds(
      await runStub({ env: baseEnv(cfg), settingSources: ["user"], resume: id, sessionStore: resumeStore(id) }),
      "resume, same config dir",
    );
  }, 180000);

  it("[over-refusal] allowApiKey: true lets every round 8 refusal through (plugins option, trusted project plugin, skills plugin, white-space helper, an API key as the token)", async () => {
    const cfg = dir("cfg");
    const c = dir("c");
    writePlugin(join(c, ".claude", "skills", PLUGIN));
    writePlugin(join(cfg, "skills", PLUGIN));
    trust(cfg, c);
    put(join(cfg, "settings.json"), json({ apiKeyHelper: cp(0x20), enabledPlugins: { "x@y": true } }));
    const r = await runStub(
      {
        env: { ...baseEnv(cfg), [OAUTH]: SECRET },
        cwd: c,
        plugins: [{ type: "local", path: writePlugin(dir("p")) }],
      },
      { allowApiKey: true },
    );
    expectProceeds(r, "allowApiKey");
  });
});

// ================================================================== no test-only escape

describe("T21 r8 verify: no test-only switch in the check", () => {
  it("[consumer] src/session reads no NODE_ENV, VITEST or other test switch", () => {
    const root = fileURLToPath(new URL("../../../src/session/", import.meta.url));
    for (const f of readdirSync(root).filter((x) => x.endsWith(".ts"))) {
      const text = readFileSync(join(root, f), "utf8");
      expect(text, `${f} reads a test switch`).not.toMatch(/NODE_ENV|VITEST|JEST_WORKER|process\.env\.(TEST|CI)\b/);
    }
  });
});
