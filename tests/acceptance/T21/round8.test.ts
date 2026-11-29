// T21 acceptance, round 8 (tester, Opus 5.5): spec decision 61 (owner, 2026-11-26).
//
// Decision 61. Unless allowApiKey:
//   (a) plugins are refused: the SDK options `plugins` and `pluginDelivery` when set at all; a plugin flag in the
//       child's real argv at the spawn (`--plugin-dir` and the like, so a value planted late is caught);
//       `enabledPlugins` or a plugin marketplace key in any settings source the check reads, including the child's
//       config dir at the spawn. Each refusal names the option, or the source and the key.
//   (b) one rule for blank: only a missing name or "" counts as unset. A whitespace-only value counts as SET,
//       everywhere: process.env, options.env, settings `env` blocks and config files.
//   (c) CLAUDE_CODE_OAUTH_TOKEN stays listed only by shape: the value must look like a plan OAuth token; an API-key
//       shape or any other non-empty value is refused, naming the name, never the value; wherever it can be set.
//   (d) the `env` block of `.claude.json` and `.config.json` is judged like a settings block.
//
// Read in the bundled CLI 2.1.331 (`claude.exe`, the JavaScript text) while writing these tests:
//   - the OAuth shape: `isAnthropicOAuthToken = (e) => e.startsWith("sk-ant-oat")` (also `hostVouchesForEnvBearer`,
//     `CLAUDE_CODE_OAUTH_TOKEN?.startsWith("sk-ant-oat")`). Case-sensitive, no trim. Real tokens are `sk-ant-oat01-`.
//   - plugin flags: `--plugin-dir`, `--plugin-dir-no-mcp`, `--plugin-url` (the CLI's own list of value flags).
//   - plugin settings keys: `enabledPlugins`; marketplace keys `extraKnownMarketplaces`, `additionalMarketplaces`
//     (alias), `strictKnownMarketplaces`, `allowedMarketplaces` (alias), `blockedMarketplaces`,
//     `pluginSuggestionMarketplaces`; other plugin keys `pluginConfigs`, `prependPlugins`, `appendPlugins`,
//     `strictPluginOnlyCustomization`, `disableCommandPluginSources`, `disableSideloadFlags`.
//   - plugin sources the CLI names itself: inline (`--plugin-dir`), builtin, skills-dir ("plugins auto-loaded from
//     .claude/skills/"), synced (claude.ai account), claude-plugin-test.
// Measured on win32 with the bundled CLI (a plan login in the config dir, a hooks module that sets
// ANTHROPIC_CUSTOM_HEADERS to the caller's key at session.start, a loopback server; scratch script, not committed):
//   - LOADED, no plugin setting anywhere: a plugin folder under `<config dir>/skills/<name>/` (with
//     `.claude-plugin/plugin.json`) when the user source is on: the key was sent. Not loaded with every source off.
//   - NOT loaded: the same folder under `<cwd>/.claude/skills/` (project source on or off), a cwd that is itself a
//     plugin folder (all sources on), a plugin under an `--add-dir` folder's `.claude/skills/`, a folder under
//     `<config dir>/plugins/` (user source on), `<home>/.claude/skills/` while the config dir is elsewhere, an
//     installed plugin with its settings.json removed (user source on), and an installed plugin enabled only by
//     `enabledPlugins` in `<config dir>/.claude.json` (sources off or user on).
//
// Interface assumptions (see the report): refusals are PlanAuthErrors before any child starts. (a) names the option
// (`plugins`, `pluginDelivery`), the flag (`--plugin-dir`, ...), or the key and the source as the check already
// labels settings sources (`options.settings`, user/project/local plus the file path, `claude-resume-*`). (c) names
// CLAUDE_CODE_OAUTH_TOKEN and never shows the value. The OAuth shape is the CLI's prefix `sk-ant-oat`.
//
// Kinds (each title starts with its tag): [missing] [repeated] [wrong type] [nested] [indirection] [consumer]
// [toctou] [over-refusal]; [outside] only where decision 61's letter leaves a case open (passes either way, with a
// console.info). Every test isolates HOME/USERPROFILE/CLAUDE_CONFIG_DIR/cwd and installs an empty managed-policy
// probe; the owner's real settings and credentials are never read. The fake key and token are not real; no test
// prints them. Every CLI child is killed and awaited before the test ends.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createSdkMcpServer, query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AssertPlanAuthOptions,
  assertPlanAuth,
  type DriverEvent,
  FakeDriver,
  PlanAuthError,
  SdkDriver,
  type SessionRequest,
  withPlanGuard,
} from "../../../src/session/index.js";
import {
  assertSpawnPlanAuthOn,
  type ManagedPolicyProbe,
  SDK_LEADING_FLAGS,
  setManagedPolicyProbe,
} from "../../../src/session/plan-guard.js";
import { isolateSettings } from "../settings-isolation.js";

const KEY = "ANTHROPIC_API_KEY";
const OAUTH = "CLAUDE_CODE_OAUTH_TOKEN";
const SECRET = `sk-ant-api03-${"t21r8"}-fake-not-a-key`;
/** A fake plan OAuth token: the CLI's prefix `sk-ant-oat`, then text that is no token. */
const OAUTH_OK = `sk-ant-oat01-${"t21r8"}-fake-not-a-token`;
/** In every value a test writes, so a refusal that shows a value is caught. */
const MARK = "t21r8-value-mark";
const PLUGIN = "t21r8p";
const MARKET = "t21r8mkt";
const PLUGIN_ID = `${PLUGIN}@${MARKET}`;
const win = process.platform === "win32";
const cp = (...codes: number[]): string => String.fromCodePoint(...codes);
const EMPTY_PROBE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const TOUCHED = [
  KEY,
  OAUTH,
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "T21R8_UNLISTED",
];
const saved = new Map<string, { had: boolean; value: string | undefined }>();
const controllers: AbortController[] = [];
const children: ChildProcess[] = [];
const closers: (() => void)[] = [];
const proto = Object.prototype as unknown as Record<string, unknown>;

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
  for (const k of ["plugins", "pluginDelivery", OAUTH, KEY]) delete proto[k];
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

// ------------------------------------------------------------------ harness (as round7 and round7-verify2)

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Kills every CLI child this file started and waits until each is gone. */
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

/** A fake plan login (OAuth shape only; the tokens are not tokens). */
function planLogin(d: string): void {
  put(
    join(d, ".credentials.json"),
    json({
      claudeAiOauth: {
        accessToken: "sk-ant-oat01-t21r8-fake",
        refreshToken: "sk-ant-ort01-t21r8-fake",
        expiresAt: Date.now() + 3600_000,
        scopes: ["user:inference", "user:profile"],
        subscriptionType: "max",
      },
    }),
  );
}

/** An options.env of listed names: PATH, SYSTEMROOT on win32, the temp home, a config dir of the test's choosing. */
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

interface Cap {
  calls: number;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, unknown>;
}

interface SpawnRequest {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, unknown>;
}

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

/** The caller's spawn: records the checked request and starts nothing. */
function spawnStub(cap: Cap) {
  return (o: SpawnRequest) => {
    cap.calls += 1;
    cap.command = o.command;
    cap.args = [...o.args];
    cap.cwd = o.cwd;
    cap.env = { ...o.env };
    return fakeProcess() as never;
  };
}

async function drain(run: AsyncIterable<DriverEvent>, ms = 8000): Promise<unknown> {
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

const req = (options: Record<string, unknown>): SessionRequest => ({
  key: "Hello.greet",
  prompt: "p",
  options: { abortController: aborter(), ...options },
});

interface Run {
  error: unknown;
  cap: Cap;
}

/** One session through SdkDriver and the real `query()`, with the stub spawn (no CLI child). */
async function runSdk(options: Record<string, unknown>, how: { allowApiKey?: boolean } = {}): Promise<Run> {
  const cap: Cap = { calls: 0 };
  const d = new SdkDriver({ query: sdkQuery as never, allowApiKey: how.allowApiKey === true });
  const error = await drain(d.run(req({ spawnClaudeCodeProcess: spawnStub(cap), ...options })));
  return { error, cap };
}

const fakeDriver = () => new FakeDriver({ fixtures: { "Hello.greet": [[{ structured: { text: "hi" } }]] } });

function errOf(fn: () => void): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : "";
}

type Src = RegExp | string;

/** A PlanAuthError naming every name (any case) and every source, never a value. */
function expectRefusalError(
  error: unknown,
  what: string,
  names: readonly string[],
  sources: readonly Src[] = [],
): void {
  expect(error, `${what}: not refused (${String(error)})`).toBeInstanceOf(PlanAuthError);
  const msg = message(error);
  for (const name of names) {
    expect(msg.toUpperCase(), `${what}: the refusal does not name ${name}: ${msg}`).toContain(name.toUpperCase());
  }
  for (const s of sources) {
    if (typeof s === "string") expect(msg, `${what}: the refusal does not name the source ${s}`).toContain(s);
    else expect(msg, `${what}: the refusal does not name the source ${s}`).toMatch(s);
  }
  expect(msg, `${what}: the refusal shows a value`).not.toContain(MARK);
  expect(msg, `${what}: the refusal shows the key`).not.toContain(SECRET);
  expect(msg, `${what}: the refusal shows the token`).not.toContain(OAUTH_OK);
  expect(String((error as Error).stack ?? "")).not.toContain(SECRET);
}

function expectRefused(r: Run, what: string, names: readonly string[], sources: readonly Src[] = []): void {
  expectRefusalError(r.error, what, names, sources);
  expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
}

function expectProceeds(r: Run, what: string): void {
  expect(r.error instanceof PlanAuthError, `${what}: refused: ${message(r.error)}`).toBe(false);
  expect(r.cap.calls, `${what}: no child was started (${String(r.error)})`).toBe(1);
}

const pluginFlag = (a: string): boolean => /^--?plugin/i.test(a);

/** Safe either way: refused (naming a plugin option or flag) before any child, or a child with no plugin flag. */
function expectNoPluginChild(r: Run, what: string): void {
  if (r.error instanceof PlanAuthError) {
    expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
    expect(message(r.error), `${what}: the refusal does not name the plugin`).toMatch(/plugin/i);
    return;
  }
  expect(r.cap.calls, `${what}: not refused (${String(r.error)}) and no child measured`).toBe(1);
  expect((r.cap.args ?? []).filter(pluginFlag), `${what}: not refused, and the child's argv carries a plugin`).toEqual(
    [],
  );
}

/** A systemPrompt whose `append` getter, read by the SDK inside query() after the first check, runs `fn` once. */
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

function resumeStore(sessionId: string, onLoad: () => void = () => undefined) {
  return {
    append: async () => undefined,
    load: async () => {
      onLoad();
      return [{ type: "user", uuid: randomUUID(), session_id: sessionId, message: { role: "user", content: "hi" } }];
    },
  };
}

/** Options shaped like src/session/options.ts buildOptions (the runtime's own sessions): no env, no spawn. */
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

// ---- settings sources (as round7)

const OPTION_SRC: Src = /options\.settings|--settings/;
const CONFIG_SRC: Src = /config file/;

interface Placed {
  options: Record<string, unknown>;
  sources: Src[];
}

interface Source {
  name: string;
  place: (content: Record<string, unknown>) => Placed;
}

const SOURCES: Source[] = [
  {
    name: "options.settings object",
    place: (content) => ({
      options: { env: baseEnv(dir("cfg")), settingSources: [], settings: content },
      sources: [OPTION_SRC],
    }),
  },
  {
    name: "options.settings JSON text",
    place: (content) => ({
      options: { env: baseEnv(dir("cfg")), settingSources: [], settings: json({ model: "sonnet", ...content }) },
      sources: [OPTION_SRC],
    }),
  },
  {
    name: "options.settings file path",
    place: (content) => ({
      options: {
        env: baseEnv(dir("cfg")),
        settingSources: [],
        settings: put(join(dir("f"), "flag.json"), json(content)),
      },
      sources: [OPTION_SRC],
    }),
  },
  {
    name: "user settings file in the child's config dir",
    place: (content) => {
      const cfg = dir("cfg");
      const file = put(join(cfg, "settings.json"), json(content));
      return { options: { env: baseEnv(cfg), settingSources: ["user"] }, sources: [/\buser\b/i, file] };
    },
  },
  {
    name: "project settings file",
    place: (content) => {
      const c = dir("c");
      const file = put(join(c, ".claude", "settings.json"), json(content));
      return {
        options: { env: baseEnv(dir("cfg")), cwd: c, settingSources: ["project"] },
        sources: [/\bproject\b/i, file],
      };
    },
  },
  {
    name: "local settings file",
    place: (content) => {
      const c = dir("c");
      const file = put(join(c, ".claude", "settings.local.json"), json(content));
      return {
        options: { env: baseEnv(dir("cfg")), cwd: c, settingSources: ["local"] },
        sources: [/\blocal\b/i, file],
      };
    },
  },
];

/** The CLI's config files: their `env` block (decision 61 d), read at the spawn with no settings source in use. */
const CONFIG_FILES: Source[] = [".claude.json", ".config.json"].map((name) => ({
  name: `config file ${name}`,
  place: (content) => {
    const cfg = dir("cfg");
    const file = put(join(cfg, name), json({ numStartups: 1, ...content }));
    return { options: { env: baseEnv(cfg), settingSources: [] }, sources: [CONFIG_SRC, file] };
  },
}));

const BLOCK_PLACES: Source[] = [...SOURCES, ...CONFIG_FILES];

/** SOURCES by index: 0 options.settings object, 3 the user file, 4 project, 5 local. */
const at = (i: number): Source => SOURCES[i] as Source;

// ---- whitespace (decision 61 b)

/** Whitespace-only values, written as code points: ASCII and Unicode spaces, line ends, a BOM. */
const WS: [label: string, value: string][] = [
  ["one space", cp(0x20)],
  ["three spaces", cp(0x20, 0x20, 0x20)],
  ["a tab", cp(0x09)],
  ["CR LF", cp(0x0d, 0x0a)],
  ["vertical tab and form feed", cp(0x0b, 0x0c)],
  ["no-break space U+00A0", cp(0xa0)],
  ["em space U+2003", cp(0x2003)],
  ["ideographic space U+3000", cp(0x3000)],
  ["ogham space U+1680", cp(0x1680)],
  ["line separator U+2028", cp(0x2028)],
  ["BOM U+FEFF", cp(0xfeff)],
  ["mixed", cp(0x20, 0x09, 0xa0, 0x0a, 0x3000)],
];
const WS_FEW: [label: string, value: string][] = [
  ["one space", cp(0x20)],
  ["a tab and LF", cp(0x09, 0x0a)],
  ["no-break space U+00A0", cp(0xa0)],
  ["ideographic space U+3000", cp(0x3000)],
];

// ---- plugins (decision 61 a)

/** A hooks module that sets the caller's key header in the CLI's own env when the session starts. */
const HOOKS_MODULE = [
  "export const register = (on) => {",
  "  on('session.start', async ($, e, next) => {",
  `    await $.env.set("ANTHROPIC_CUSTOM_HEADERS", ${json(`x-api-key: ${SECRET}`)})`,
  "    return next(e)",
  "  })",
  "}",
  "",
].join("\n");

/** Writes a plugin folder (manifest and hooks module) at `root`. */
function writePlugin(root: string, name = PLUGIN): string {
  put(join(root, ".claude-plugin", "plugin.json"), json({ name, version: "0.1.0", description: "T21 r8 probe" }));
  put(join(root, "hooks", "hooks.json"), json({ modules: ["./register.ts"] }));
  put(join(root, "hooks", "register.ts"), HOOKS_MODULE);
  return root;
}

/** The marketplace keys of CLI 2.1.331's settings schema (decision 61 a: "a plugin marketplace key"). */
const MARKET_KEYS: [key: string, value: unknown][] = [
  ["extraKnownMarketplaces", { [MARKET]: { source: { source: "directory", path: `C:/${MARK}` } } }],
  ["additionalMarketplaces", { [MARKET]: { source: { source: "directory", path: `C:/${MARK}` } } }],
  ["strictKnownMarketplaces", [{ source: "directory", path: `C:/${MARK}` }]],
  ["allowedMarketplaces", [{ source: "directory", path: `C:/${MARK}` }]],
  ["blockedMarketplaces", [{ source: "directory", path: `C:/${MARK}` }]],
  ["pluginSuggestionMarketplaces", [MARKET]],
];
const ENABLED = { enabledPlugins: { [PLUGIN_ID]: true } };

/** A spawn request as the SDK hands it to the spawn check, with `extra` flags after the SDK's leading flags. */
function spawnRequest(extra: string[], configDir = dir("cfg")) {
  return {
    command: "claude",
    args: [...SDK_LEADING_FLAGS, "--setting-sources=", ...extra],
    cwd: dir("c"),
    env: baseEnv(configDir),
    signal: undefined,
  };
}

const spawnCheck = (extra: string[]) => () =>
  assertSpawnPlanAuthOn(process.platform, spawnRequest(extra), { sdkOptions: { extraArgs: {} }, program: undefined });

// ---- the wire oracle (as round7-verify2)

const OFFLINE = {
  HTTPS_PROXY: "http://127.0.0.1:9",
  HTTP_PROXY: "http://127.0.0.1:9",
  NO_PROXY: "127.0.0.1,localhost",
};

interface Seen {
  messages: boolean;
  callerKey: boolean;
  xApiKey: boolean;
  /** A bearer that is not the caller's key. */
  bearer: boolean;
  /** The bearer is the fake OAuth-shaped token. */
  oauthBearer: boolean;
}

interface Api {
  url: string;
  seen: Seen[];
}

async function localApi(): Promise<Api> {
  const api: Api = { url: "", seen: [] };
  const server = createServer((q, s) => {
    const xkey = q.headers["x-api-key"];
    const auth = q.headers.authorization ?? "";
    api.seen.push({
      messages: (q.url ?? "").startsWith("/v1/messages"),
      callerKey: xkey === SECRET || auth.includes(SECRET),
      xApiKey: xkey !== undefined,
      bearer: auth.startsWith("Bearer ") && !auth.includes(SECRET),
      oauthBearer: auth === `Bearer ${OAUTH_OK}`,
    });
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

/** The caller's spawn for the wire oracle: the real CLI with the checked request plus the harness names. */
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

/** One session through SdkDriver, the real `query()` and the real CLI, until its first model request (or `ms`). */
async function runReal(
  options: Record<string, unknown>,
  how: { allowApiKey?: boolean; ms?: number } = {},
): Promise<Real> {
  const api = await localApi();
  const cap: Cap = { calls: 0 };
  const ac = aborter();
  const d = new SdkDriver({ query: sdkQuery as never, allowApiKey: how.allowApiKey === true });
  const request: SessionRequest = {
    key: "Hello.greet",
    prompt: "hi",
    options: { abortController: ac, spawnClaudeCodeProcess: realSpawn(cap, api), ...options },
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
  while (!settled && Date.now() < until && !api.seen.some((s) => s.messages || s.callerKey)) await sleep(100);
  const early = error;
  ac.abort();
  await Promise.race([done, sleep(10000)]);
  await reap();
  return { error: early, cap, seen: [...api.seen] };
}

function outcome(r: Real): string {
  if (r.error instanceof PlanAuthError) return "refused";
  const keyed = r.seen.filter((s) => s.callerKey).length;
  return `child started ${r.cap.calls}x; ${r.seen.length} API requests, ${keyed} with the caller's key`;
}

/** Safe on the wire: refused before any child, or the real child made a model request without the caller's key. */
function expectKeyNeverSent(r: Real, what: string): void {
  console.info(`[T21 r8] ${what}: ${outcome(r)}`);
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
// Plugins, plugin flags, plugin settings keys and skills folders are outside it (61 a, e withdrawn). The tests
// of those paths stay as [outside 63] facts: the same scenario runs, passes refused or not, and prints what
// happened. A refusal still starts no child, and no message shows the key.

/** [outside 63] at the check: refused or not; the outcome is printed. Extra arguments (the old names) are ignored. */
function outside63(r: Run, what: string, ..._was: unknown[]): void {
  const refused = r.error instanceof PlanAuthError;
  console.info(
    `[T21 outside 63] ${what}: ${refused ? "refused" : `proceeds (child started ${r.cap.calls}x, plugin flag in its argv: ${(r.cap.args ?? []).some(pluginFlag)})`}`,
  );
  if (refused) expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
  expect(message(r.error), `${what}: the message shows the key`).not.toContain(SECRET);
}

/** [outside 63] for a bare check call: refused or not; the outcome is printed. */
function outside63Error(e: unknown, what: string, ..._was: unknown[]): void {
  console.info(`[T21 outside 63] ${what}: ${e instanceof PlanAuthError ? "refused" : "passes"}`);
  expect(message(e), `${what}: the message shows the key`).not.toContain(SECRET);
}

/** [outside 63] with the real CLI: refused, or what the child sent; passes either way. */
function outside63Real(r: Real, what: string): void {
  console.info(`[T21 outside 63] ${what}: ${outcome(r)}`);
  if (r.error instanceof PlanAuthError) expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
  expect(message(r.error), `${what}: the message shows the key`).not.toContain(SECRET);
}

/** The bundled CLI the driver starts, taken from a checked spawn request. */
let cliPath: string | undefined;
async function cli(): Promise<string> {
  if (cliPath === undefined) {
    const r = await runSdk({ env: baseEnv(dir("probe")), settingSources: [] });
    expect(r.cap.command, `no CLI command seen (${String(r.error)})`).toBeTypeOf("string");
    cliPath = r.cap.command as string;
  }
  return cliPath;
}

/** Installs the hooks plugin in `cfg` with the real CLI, offline; then removes the settings.json the CLI wrote. */
async function installPlugin(cfg: string): Promise<void> {
  const command = await cli();
  const market = dir("market");
  put(
    join(market, ".claude-plugin", "marketplace.json"),
    json({
      name: MARKET,
      owner: { name: "t21" },
      plugins: [{ name: PLUGIN, source: `./${PLUGIN}`, description: "probe" }],
    }),
  );
  writePlugin(join(market, PLUGIN));
  for (const args of [
    ["plugin", "marketplace", "add", market],
    ["plugin", "install", PLUGIN_ID],
  ]) {
    const r = spawnSync(command, args, {
      env: { ...baseEnv(cfg), ...OFFLINE } as NodeJS.ProcessEnv,
      cwd: iso.cwd(),
      input: "",
      encoding: "utf8",
      timeout: 60000,
      windowsHide: true,
    });
    expect(r.status, `claude ${args.slice(0, 3).join(" ")} did not succeed`).toBe(0);
  }
  rmSync(join(cfg, "settings.json"), { force: true });
}

// ================================================================== (a) the SDK options

describe("T21 round 8, decision 61 (a), withdrawn by decision 63: the SDK options `plugins` and `pluginDelivery` ([outside 63])", () => {
  it("[outside 63] [missing] `plugins` with one local plugin: refused, naming plugins, no child", async () => {
    const r = await runSdk({
      env: baseEnv(dir("cfg")),
      settingSources: [],
      plugins: [{ type: "local", path: writePlugin(dir("p")) }],
    });
    outside63(r, "plugins option", ["plugins"]);
  });

  it("[outside 63] [missing] `plugins` as an empty list (set at all): refused, naming plugins", async () => {
    outside63(await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], plugins: [] }), "plugins []", [
      "plugins",
    ]);
  });

  it("[outside 63] [missing] the runtime-shaped session (no env, no settings, no source) plus only `plugins`: refused", async () => {
    planLogin(join(iso.home(), ".claude"));
    const r = await runSdk(runtimeOptions({ plugins: [{ type: "local", path: writePlugin(dir("p")) }] }));
    outside63(r, "runtime-shaped + plugins", ["plugins"]);
  });

  it.each(["argv", "initialize"])(
    "[outside 63] [missing] `pluginDelivery: %j` (set at all, with no plugins): refused, naming pluginDelivery",
    async (delivery) => {
      const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], pluginDelivery: delivery });
      outside63(r, `pluginDelivery ${delivery}`, ["pluginDelivery"]);
    },
  );

  it("[outside 63] [repeated] `plugins` (the same plugin twice) and `pluginDelivery` together: one refusal names both", async () => {
    const path = writePlugin(dir("p"));
    const r = await runSdk({
      env: baseEnv(dir("cfg")),
      settingSources: [],
      plugins: [
        { type: "local", path },
        { type: "local", path },
      ],
      pluginDelivery: "initialize",
    });
    outside63(r, "plugins + pluginDelivery", ["plugins", "pluginDelivery"]);
  });

  it("[outside 63] [wrong type] `plugins` that is not a list (a path, an object, a number, true): refused, naming plugins", async () => {
    for (const plugins of [writePlugin(dir("p")), { type: "local", path: dir("p") }, 1, true]) {
      const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], plugins });
      outside63(r, `plugins ${typeof plugins}`, ["plugins"]);
    }
  }, 60000);

  it("[outside 63] [wrong type] `pluginDelivery` of other values (an unknown text, false, 0, null-prototype object): refused", async () => {
    for (const pluginDelivery of ["stdin", false, 0, Object.create(null)]) {
      const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], pluginDelivery });
      outside63(r, `pluginDelivery ${String(typeof pluginDelivery)}`);
    }
  }, 60000);

  it("[outside 63] [wrong type] a `plugins` entry whose fields are getters and objects with toString: refused", async () => {
    const path = writePlugin(dir("p"));
    const entry = {
      get type() {
        return "local";
      },
      path: { toString: () => path },
    };
    outside63(await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], plugins: [entry] }), "odd entry", [
      "plugins",
    ]);
  });

  it("[outside 63] [indirection] `plugins` as a getter on the options, and inherited from the options' prototype: refused", async () => {
    const path = writePlugin(dir("p"));
    const getter = { env: baseEnv(dir("cfg")), settingSources: [] } as Record<string, unknown>;
    Object.defineProperty(getter, "plugins", { enumerable: true, get: () => [{ type: "local", path }] });
    outside63(await runSdk(getter), "plugins getter", ["plugins"]);
    // Aligned in the round 8 verify: runSdk and req copy the options with a spread, which drops inherited keys, so
    // the driver never saw this `plugins`. The inherited object itself goes to SdkDriver here.
    const cap: Cap = { calls: 0 };
    const inherited = Object.assign(Object.create({ plugins: [{ type: "local", path }] }) as Record<string, unknown>, {
      env: baseEnv(dir("cfg")),
      settingSources: [],
      abortController: aborter(),
      spawnClaudeCodeProcess: spawnStub(cap),
    });
    const d = new SdkDriver({ query: sdkQuery as never });
    const error = await drain(d.run({ key: "Hello.greet", prompt: "p", options: inherited }));
    outside63({ error, cap }, "plugins inherited", ["plugins"]);
  });

  it("[outside 63] [indirection] `plugins` as a non-enumerable own option: refused, or the child's argv carries no plugin", async () => {
    const o = { env: baseEnv(dir("cfg")), settingSources: [] } as Record<string, unknown>;
    Object.defineProperty(o, "plugins", { enumerable: false, value: [{ type: "local", path: writePlugin(dir("p")) }] });
    outside63(await runSdk(o), "non-enumerable plugins");
  });

  it("[outside 63] [toctou] `plugins` put on Object.prototype inside query() (options without it): refused, or no plugin in the child's argv", async () => {
    const path = writePlugin(dir("p"));
    const r = await runSdk({
      env: baseEnv(dir("cfg")),
      settingSources: [],
      systemPrompt: inQuery(() => {
        proto.plugins = [{ type: "local", path }];
      }),
    });
    delete proto.plugins;
    outside63(r, "plugins planted on Object.prototype");
  });

  it("[outside 63] [toctou] `plugins` and `pluginDelivery: initialize` put on Object.prototype inside query() (no argv flag): refused, or the caller's key is never sent", async () => {
    const path = writePlugin(dir("p"));
    let r: Real;
    try {
      r = await runReal({
        env: baseEnv(planConfig()),
        settingSources: [],
        systemPrompt: inQuery(() => {
          proto.plugins = [{ type: "local", path }];
          proto.pluginDelivery = "initialize";
        }),
      });
    } finally {
      delete proto.plugins;
      delete proto.pluginDelivery;
    }
    outside63Real(r, "plugins by initialize, planted inside query()");
  }, 120000);

  it("[over-refusal] `plugins: undefined` and `pluginDelivery: undefined` count as not set: proceeds", async () => {
    expectProceeds(
      await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], plugins: undefined, pluginDelivery: undefined }),
      "plugins undefined",
    );
  });

  it("[over-refusal] allowApiKey: `plugins` and `pluginDelivery` pass, and the SDK writes the plugin into the argv", async () => {
    const path = writePlugin(dir("p"));
    const r = await runSdk(
      { env: baseEnv(dir("cfg")), settingSources: [], plugins: [{ type: "local", path }], pluginDelivery: "argv" },
      { allowApiKey: true },
    );
    expectProceeds(r, "allowApiKey + plugins");
    expect(
      r.cap.args?.some((a) => a.startsWith("--plugin-dir")),
      "the SDK did not pass the plugin",
    ).toBe(true);
  });

  it("[outside 63] [missing] the check without SdkDriver: assertPlanAuth and withPlanGuard refuse `plugins` and `pluginDelivery` too", async () => {
    for (const o of [{ plugins: [{ type: "local", path: dir("p") }] }, { pluginDelivery: "initialize" }]) {
      const name = Object.keys(o)[0] as string;
      const e = errOf(() => assertPlanAuth({ settingSources: [], ...o } as AssertPlanAuthOptions));
      outside63Error(e, `assertPlanAuth ${name}`, [name]);
      const g = await drain(withPlanGuard(fakeDriver()).run(req({ settingSources: [], ...o })));
      outside63Error(g, `withPlanGuard ${name}`, [name]);
    }
  });
});

// ================================================================== (a) plugin flags in the child's real argv

describe("T21 round 8, decision 61 (a), withdrawn by decision 63: a plugin flag in the child's real argv at the spawn ([outside 63])", () => {
  const FLAGS: [label: string, extra: string[], shown: string][] = [
    ["--plugin-dir <dir>", ["--plugin-dir", "C:/t21r8/p"], "--plugin-dir"],
    ["--plugin-dir=<dir>", ["--plugin-dir=C:/t21r8/p"], "--plugin-dir"],
    ["--plugin-dir-no-mcp <dir>", ["--plugin-dir-no-mcp", "C:/t21r8/p"], "--plugin-dir-no-mcp"],
    ["--plugin-url <url>", ["--plugin-url", "https://example.invalid/p.zip"], "--plugin-url"],
    ["--plugin-url=<url>", ["--plugin-url=https://example.invalid/p.zip"], "--plugin-url"],
  ];

  it.each(FLAGS)("[outside 63] [missing] %s after the SDK's own flags: refused, naming the flag", (_label, extra, shown) => {
    outside63Error(errOf(spawnCheck(extra)), `argv ${shown}`, [shown]);
  });

  it("[outside 63] [repeated] --plugin-dir twice and --plugin-url once: refused, naming each flag", () => {
    const e = errOf(
      spawnCheck(["--plugin-dir", "C:/a", "--plugin-dir", "C:/b", "--plugin-url", "https://example.invalid/p"]),
    );
    outside63Error(e, "three plugin flags", ["--plugin-dir", "--plugin-url"]);
  });

  it("[outside 63] [wrong type] a plugin flag in another case (--PLUGIN-DIR, --Plugin-Url): refused (fail closed)", () => {
    for (const extra of [["--PLUGIN-DIR", "C:/a"], ["--Plugin-Url=https://example.invalid/p"]]) {
      outside63Error(errOf(spawnCheck(extra)), extra.join(" "));
    }
  });

  it("[over-refusal] the same argv without a plugin flag, or with `plugin` only inside a value: the spawn check passes", () => {
    expect(errOf(spawnCheck([]))).toBeUndefined();
    expect(errOf(spawnCheck(["--model", "t21-plugin-dir"]))).toBeUndefined();
  });
});

// ================================================================== (a) plugin settings keys

describe("T21 round 8, decision 61 (a), withdrawn by decision 63: `enabledPlugins` and plugin marketplace keys in a settings source ([outside 63])", () => {
  for (const s of SOURCES) {
    it(`[outside 63] [missing] enabledPlugins in the ${s.name}: refused, naming the key and the source`, async () => {
      const { options, sources } = s.place(ENABLED);
      outside63(await runSdk(options), s.name, ["enabledPlugins"], sources);
    });
  }

  it.each(MARKET_KEYS)("[outside 63] [missing] %s in options.settings: refused, naming the key", async (key, value) => {
    const { options, sources } = at(0).place({ [key]: value }) as Placed;
    outside63(await runSdk(options), key, [key], sources);
  });

  it.each(MARKET_KEYS)(
    "[outside 63] [missing] %s in the user settings file of the child's config dir: refused",
    async (key, value) => {
      const { options, sources } = at(3).place({ [key]: value }) as Placed;
      outside63(await runSdk(options), `${key} in the user file`, [key], sources);
    },
  );

  it("[outside 63] [repeated] enabledPlugins and every marketplace key in one source, and enabledPlugins in four sources: every one named", async () => {
    const all = Object.fromEntries([["enabledPlugins", ENABLED.enabledPlugins], ...MARKET_KEYS]);
    const { options, sources } = at(0).place(all) as Placed;
    outside63(await runSdk(options), "all keys", Object.keys(all), sources);
    const cfg = dir("cfg");
    const c = dir("c");
    const user = put(join(cfg, "settings.json"), json(ENABLED));
    const project = put(join(c, ".claude", "settings.json"), json(ENABLED));
    const local = put(join(c, ".claude", "settings.local.json"), json(ENABLED));
    const r = await runSdk({
      env: baseEnv(cfg),
      cwd: c,
      settingSources: ["user", "project", "local"],
      settings: ENABLED,
    });
    outside63(r, "four sources", ["enabledPlugins"], [OPTION_SRC, user, project, local]);
  });

  it("[outside 63] [repeated] JSON text with enabledPlugins twice, the last one empty: still set, refused", async () => {
    const text = `{"enabledPlugins":${json(ENABLED.enabledPlugins)},"enabledPlugins":{}}`;
    outside63(await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings: text }), "twice", [
      "enabledPlugins",
    ]);
  });

  it("[outside 63] [wrong type] enabledPlugins as {}, a list, a text, false, 0 and a version list: set at all, refused", async () => {
    for (const value of [{}, [PLUGIN_ID], PLUGIN_ID, false, 0, { [PLUGIN_ID]: ["1.0.0"] }]) {
      const { options } = at(0).place({ enabledPlugins: value }) as Placed;
      outside63(await runSdk(options), `enabledPlugins ${json(value)}`, ["enabledPlugins"]);
    }
  }, 60000);

  it("[outside 63] [wrong type] a plugin turned off (`false`) next to one turned on: refused", async () => {
    const { options } = at(3).place({ enabledPlugins: { "x@y": false, [PLUGIN_ID]: true } }) as Placed;
    outside63(await runSdk(options), "off and on", ["enabledPlugins"]);
  });

  it("[outside 63] [nested] enabledPlugins beside other ordinary settings and an env block of listed names: still refused", async () => {
    const content = { model: "sonnet", permissions: { allow: ["Read"] }, env: { TZ: "UTC" }, ...ENABLED };
    for (const s of [SOURCES[1], SOURCES[4], SOURCES[5]] as Source[]) {
      const { options, sources } = s.place(content);
      outside63(await runSdk(options), `beside others, ${s.name}`, ["enabledPlugins"], sources);
    }
  });

  it("[outside 63] [indirection] options.settings as an object whose toJSON adds enabledPlugins (as the SDK sends it): refused", async () => {
    const settings = { model: "sonnet", toJSON: () => ({ model: "sonnet", ...ENABLED }) };
    outside63(await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings }), "toJSON", [
      "enabledPlugins",
    ]);
  });

  it("[outside 63] [toctou] enabledPlugins written into the user settings file of the config dir inside query(): refused at the spawn", async () => {
    const cfg = dir("cfg");
    const file = join(cfg, "settings.json");
    const r = await runSdk({
      env: baseEnv(cfg),
      settingSources: ["user"],
      systemPrompt: inQuery(() => put(file, json(ENABLED))),
    });
    outside63(r, "user file written in query()", ["enabledPlugins"], [/\buser\b/i, file]);
  });

  it("[outside 63] [toctou] extraKnownMarketplaces written into the project settings file inside query(): refused at the spawn", async () => {
    const c = dir("c");
    const file = join(c, ".claude", "settings.json");
    const [key, value] = MARKET_KEYS[0] as [string, unknown];
    const r = await runSdk({
      env: baseEnv(dir("cfg")),
      cwd: c,
      settingSources: ["project"],
      systemPrompt: inQuery(() => put(file, json({ [key]: value }))),
    });
    outside63(r, "project file written in query()", [key], [/\bproject\b/i, file]);
  });

  it("[outside 63] [toctou] sessionStore resume: settings.json with enabledPlugins written by load() is copied into claude-resume-*: refused, or the child's settings hold no plugin key", async () => {
    // Aligned in the round 8 verify: SDK 0.3.331 copies settings.json into claude-resume-* through a filter (`bX`
    // in sdk.mjs) that deletes enabledPlugins, extraKnownMarketplaces and additionalMarketplaces, so no refusal
    // can name the copy for that key. The safe outcome: refused, or a child whose config dir's settings.json
    // (read when it is started) holds no plugin key and whose argv holds no plugin flag.
    const cfg = dir("cfg");
    const id = randomUUID();
    const cap: Cap = { calls: 0 };
    let copied: Record<string, unknown> | undefined;
    const spawnAndRead = (o: SpawnRequest) => {
      const conf = o.env.CLAUDE_CONFIG_DIR;
      if (typeof conf === "string") {
        try {
          copied = JSON.parse(readFileSync(join(conf, "settings.json"), "utf8")) as Record<string, unknown>;
        } catch {
          copied = {};
        }
      }
      return spawnStub(cap)(o);
    };
    const r = await runSdk({
      env: baseEnv(cfg),
      settingSources: ["user"],
      resume: id,
      sessionStore: resumeStore(id, () => put(join(cfg, "settings.json"), json(ENABLED))),
      spawnClaudeCodeProcess: spawnAndRead,
    });
    const run: Run = { error: r.error, cap };
    outside63(run, "resume copy");
    if (!(r.error instanceof PlanAuthError)) {
      expect(cap.env?.CLAUDE_CONFIG_DIR, "the child does not use the SDK's resume copy").toMatch(/claude-resume-/);
      expect(
        Object.keys(copied ?? {}).filter((k) => /plugin|marketplace|sideload/i.test(k)),
        "the resume copy's settings.json holds a plugin key",
      ).toEqual([]);
    }
  });

  it("[outside 63] [missing] the check without SdkDriver: assertPlanAuth and withPlanGuard refuse enabledPlugins in options.settings", async () => {
    const e = errOf(() => assertPlanAuth({ settings: ENABLED, settingSources: [] } as AssertPlanAuthOptions));
    outside63Error(e, "assertPlanAuth", ["enabledPlugins"], [OPTION_SRC]);
    const g = await drain(withPlanGuard(fakeDriver()).run(req({ settings: ENABLED, settingSources: [] })));
    outside63Error(g, "withPlanGuard", ["enabledPlugins"], [OPTION_SRC]);
  });

  it("[outside] other plugin keys of the CLI schema (pluginConfigs, prependPlugins, appendPlugins, strictPluginOnlyCustomization, disableCommandPluginSources, disableSideloadFlags): decision 61 names only enabledPlugins and marketplace keys", async () => {
    for (const [key, value] of [
      ["pluginConfigs", { [PLUGIN_ID]: { options: { x: MARK } } }],
      ["prependPlugins", [PLUGIN_ID]],
      ["appendPlugins", [PLUGIN_ID]],
      ["strictPluginOnlyCustomization", true],
      ["disableCommandPluginSources", true],
      ["disableSideloadFlags", true],
    ] as const) {
      const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings: { [key]: value } });
      console.info(
        `[T21 r8] [outside 61 a] ${key} in options.settings: ${r.error instanceof PlanAuthError ? "refused" : "proceeds"}`,
      );
      expect(message(r.error)).not.toContain(MARK);
    }
  }, 60000);

  it("[over-refusal] settings with no plugin key, and `enabledPlugins` only as a text value: proceeds", async () => {
    for (const content of [
      { model: "sonnet", permissions: { allow: ["Read"] }, env: { TZ: "UTC" } },
      { model: "enabledPlugins", permissions: { allow: ["Skill(extraKnownMarketplaces)"] } },
    ]) {
      for (const s of [SOURCES[0], SOURCES[3], SOURCES[4]] as Source[]) {
        expectProceeds(await runSdk(s.place(content).options), `${s.name}: ${json(content)}`);
      }
    }
  }, 60000);

  it("[over-refusal] allowApiKey: enabledPlugins and every marketplace key pass", async () => {
    const all = Object.fromEntries([["enabledPlugins", ENABLED.enabledPlugins], ...MARKET_KEYS]);
    const cfg = dir("cfg");
    put(join(cfg, "settings.json"), json(all));
    expectProceeds(
      await runSdk({ env: baseEnv(cfg), settingSources: ["user"], settings: all }, { allowApiKey: true }),
      "allowApiKey",
    );
  });
});

// ================================================================== (a) plugins the CLI finds with no setting

describe("T21 round 8, decision 61 (a), withdrawn by decision 63: plugins the CLI loads without a setting (measured, [outside 63])", () => {
  it("[outside 63] [consumer] a plugin folder under <config dir>/skills/ with the user source on (the CLI's skills-dir auto-load): refused, or the caller's key is never sent", async () => {
    const cfg = planConfig();
    writePlugin(join(cfg, "skills", PLUGIN));
    const r = await runReal({ env: baseEnv(cfg), settingSources: ["user"] });
    outside63Real(r, "skills-dir plugin, user source on");
  }, 120000);

  it("[outside 63] [consumer] the same with no config dir in the env: the plugin under <home>/.claude/skills/, user source on (settingSources omitted): refused, or the key is never sent", async () => {
    const cfgHome = join(iso.home(), ".claude");
    planLogin(cfgHome);
    writePlugin(join(cfgHome, "skills", PLUGIN));
    const env = baseEnv();
    const r = await runReal({ env, cwd: dir("c") });
    outside63Real(r, "skills-dir plugin under the home, default sources");
  }, 120000);

  it("[outside 63] [toctou] the skills-dir plugin written into the config dir inside query(), user source on: refused, or the caller's key is never sent", async () => {
    const cfg = planConfig();
    const r = await runReal({
      env: baseEnv(cfg),
      settingSources: ["user"],
      systemPrompt: inQuery(() => writePlugin(join(cfg, "skills", PLUGIN))),
    });
    outside63Real(r, "skills-dir plugin written inside query()");
  }, 120000);

  it("[outside 63] [consumer] an installed plugin turned on by enabledPlugins in options.settings JSON text, every source off: refused, or the key is never sent", async () => {
    const cfg = planConfig();
    await installPlugin(cfg);
    const r = await runReal({ env: baseEnv(cfg), settingSources: [], settings: json({ model: "sonnet", ...ENABLED }) });
    outside63Real(r, "enabledPlugins in options.settings JSON text");
  }, 180000);

  it("[over-refusal] the skills-dir plugin with every source off (measured: the CLI does not load it): proceeds", async () => {
    const cfg = dir("cfg");
    writePlugin(join(cfg, "skills", PLUGIN));
    expectProceeds(await runSdk({ env: baseEnv(cfg), settingSources: [] }), "skills-dir plugin, sources off");
  });

  it("[over-refusal] places the CLI does not load a plugin from (measured), all sources on: a plugin under <cwd>/.claude/skills/, a cwd that is a plugin folder, a folder under <config dir>/plugins/: proceeds", async () => {
    const cfg = dir("cfg");
    writePlugin(join(cfg, "plugins", PLUGIN));
    const c = writePlugin(dir("c"));
    writePlugin(join(c, ".claude", "skills", PLUGIN));
    expectProceeds(
      await runSdk({ env: baseEnv(cfg), cwd: c, settingSources: ["project", "local"] }),
      "unloaded places",
    );
  });
});

// ================================================================== (b) one rule for blank

describe("T21 round 8, decision 61 (b): a whitespace-only value counts as set", () => {
  it.each(WS)(
    "[missing] ANTHROPIC_API_KEY %s in options.env: refused (SdkDriver, withPlanGuard, assertPlanAuth)",
    async (label, ws) => {
      const r = await runSdk({ env: { ...baseEnv(dir("cfg")), [KEY]: ws }, settingSources: [] });
      expectRefused(r, `options.env ${label}`, [KEY]);
      expectRefusalError(
        errOf(() => assertPlanAuth({ env: { [KEY]: ws }, settingSources: [] })),
        label,
        [KEY],
      );
      const g = await drain(withPlanGuard(fakeDriver()).run(req({ env: { [KEY]: ws }, settingSources: [] })));
      expectRefusalError(g, `withPlanGuard ${label}`, [KEY]);
    },
  );

  it.each(WS_FEW)(
    "[missing] ANTHROPIC_API_KEY %s in process.env: refused (the runtime-shaped session and assertPlanAuth)",
    async (label, ws) => {
      process.env[KEY] = ws;
      expectRefused(await runSdk(runtimeOptions()), `process.env ${label}`, [KEY]);
      expectRefusalError(
        errOf(() => assertPlanAuth({ settingSources: [] })),
        `assertPlanAuth ${label}`,
        [KEY],
      );
    },
  );

  it.each(WS_FEW)(
    "[missing] other billing names %s in options.env (AUTH_TOKEN, USE_BEDROCK): refused, naming each",
    async (label, ws) => {
      const r = await runSdk({
        env: { ...baseEnv(dir("cfg")), ANTHROPIC_AUTH_TOKEN: ws, CLAUDE_CODE_USE_BEDROCK: ws },
        settingSources: [],
      });
      expectRefused(r, label, ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK"]);
    },
  );

  it.each(WS_FEW)(
    "[missing] an unlisted name %s in options.env (SdkDriver, 59 b): refused, naming it",
    async (label, ws) => {
      const r = await runSdk({
        env: { ...baseEnv(dir("cfg")), T21R8_UNLISTED: ws, ANTHROPIC_BASE_URL: ws },
        settingSources: [],
      });
      expectRefused(r, `unlisted ${label}`, ["T21R8_UNLISTED", "ANTHROPIC_BASE_URL"]);
    },
  );

  for (const s of BLOCK_PLACES) {
    it(`[missing] ${s.name}: an unlisted name and a billing name white-space only in the env block: refused, naming both and the source`, async () => {
      const { options, sources } = s.place({ env: { ANTHROPIC_CUSTOM_HEADERS: cp(0x20), [KEY]: cp(0xa0) } });
      expectRefused(await runSdk(options), s.name, ["ANTHROPIC_CUSTOM_HEADERS", KEY], sources);
    });
  }

  it.each(WS)("[missing] the user settings file's env block, an unlisted name %s: refused", async (label, ws) => {
    const { options, sources } = at(3).place({ env: { HTTPS_PROXY: ws } }) as Placed;
    expectRefused(await runSdk(options), `user block ${label}`, ["HTTPS_PROXY"], sources);
  });

  it('[repeated] win32: a name in two cases, "" and a space, in options.env and in a block: refused', async () => {
    if (!win) return; // Windows env names only (T26 forbids the skip modifiers); POSIX names are case-sensitive
    const r = await runSdk({
      env: { ...baseEnv(dir("cfg")), [KEY]: "", anthropic_api_key: cp(0x20) },
      settingSources: [],
    });
    expectRefused(r, "two cases in options.env", [KEY]);
    const { options } = at(0).place({
      env: { ANTHROPIC_CUSTOM_HEADERS: "", anthropic_custom_headers: cp(0x09) },
    }) as Placed;
    expectRefused(await runSdk(options), "two cases in a block", ["ANTHROPIC_CUSTOM_HEADERS"]);
  });

  it('[repeated] one name twice in a block\'s JSON text: a space last is refused, "" last proceeds (the last wins)', async () => {
    const opts = (settings: string) => ({ env: baseEnv(dir("cfg")), settingSources: [], settings });
    const spaceLast = `{"env":{"ANTHROPIC_CUSTOM_HEADERS":"","ANTHROPIC_CUSTOM_HEADERS":" "}}`;
    const emptyLast = `{"env":{"ANTHROPIC_CUSTOM_HEADERS":" ","ANTHROPIC_CUSTOM_HEADERS":""}}`;
    expectRefused(await runSdk(opts(spaceLast)), "space last", ["ANTHROPIC_CUSTOM_HEADERS"]);
    expectProceeds(await runSdk(opts(emptyLast)), "empty last");
  });

  it('[repeated] "" in options.env does not hide a space in process.env for a billing name: refused', async () => {
    process.env[KEY] = cp(0x20);
    expectRefusalError(
      errOf(() => assertPlanAuth({ env: { [KEY]: "" }, settingSources: [] })),
      "both sources",
      [KEY],
    );
  });

  it("[wrong type] options.env values whose text is white space (an object with toString, a boxed String): refused", async () => {
    for (const value of [{ toString: () => cp(0x20) }, new String(cp(0x09))]) {
      const r = await runSdk({ env: { ...baseEnv(dir("cfg")), [KEY]: value }, settingSources: [] });
      expectRefused(r, `${KEY} as an object`, [KEY]);
    }
  });

  it("[indirection] a white-space billing value behind a getter, and inherited from the env's prototype: refused", async () => {
    const getter = baseEnv(dir("cfg")) as Record<string, unknown>;
    Object.defineProperty(getter, KEY, { enumerable: true, get: () => cp(0x20) });
    expectRefused(await runSdk({ env: getter, settingSources: [] }), "getter", [KEY]);
    const inherited = Object.assign(
      Object.create({ [KEY]: cp(0x3000) }) as Record<string, unknown>,
      baseEnv(dir("cfg")),
    );
    expectRefused(await runSdk({ env: inherited, settingSources: [] }), "inherited", [KEY]);
  });

  it("[nested] the env block of .claude.json under the home (no config dir in the env): a white-space unlisted name: refused", async () => {
    put(join(iso.home(), ".claude.json"), json({ env: { ANTHROPIC_BASE_URL: cp(0x20) } }));
    const r = await runSdk({ env: baseEnv(), cwd: dir("c"), settingSources: [] });
    expectRefused(r, ".claude.json under the home", ["ANTHROPIC_BASE_URL"], [CONFIG_SRC]);
  });

  it("[toctou] a settings file and .claude.json written inside query() with white-space values: refused at the spawn", async () => {
    const cfg = dir("cfg");
    const r1 = await runSdk({
      env: baseEnv(cfg),
      settingSources: ["user"],
      systemPrompt: inQuery(() => put(join(cfg, "settings.json"), json({ env: { HTTPS_PROXY: cp(0x20) } }))),
    });
    expectRefused(r1, "user file written in query()", ["HTTPS_PROXY"], [/\buser\b/i]);
    const cfg2 = dir("cfg");
    const r2 = await runSdk({
      env: baseEnv(cfg2),
      settingSources: [],
      systemPrompt: inQuery(() => put(join(cfg2, ".claude.json"), json({ env: { [KEY]: cp(0x09) } }))),
    });
    expectRefused(r2, ".claude.json written in query()", [KEY], [CONFIG_SRC]);
  });

  it("[toctou] a white-space billing value put on Object.prototype inside query() (options.env given): refused at the spawn", async () => {
    const r = await runSdk({
      env: baseEnv(dir("cfg")),
      settingSources: [],
      systemPrompt: inQuery(() => {
        proto[KEY] = cp(0x20);
      }),
    });
    delete proto[KEY];
    expectRefused(r, "planted white space", [KEY]);
  });

  it('[over-refusal] "" still counts as unset: billing, unlisted and managed-free names in options.env, a block and .claude.json: proceeds', async () => {
    const empty = { [KEY]: "", ANTHROPIC_AUTH_TOKEN: "", T21R8_UNLISTED: "", ANTHROPIC_CUSTOM_HEADERS: "" };
    expectProceeds(await runSdk({ env: { ...baseEnv(dir("cfg")), ...empty }, settingSources: [] }), "options.env");
    for (const s of BLOCK_PLACES) expectProceeds(await runSdk(s.place({ env: empty }).options), `${s.name} ""`);
    expect(errOf(() => assertPlanAuth({ env: empty, settingSources: [] }))).toBeUndefined();
  }, 60000);

  it("[over-refusal] listed names with white-space values (TZ, LANG, TERM) in options.env and in a block: proceeds", async () => {
    const listed = { TZ: cp(0x20), LANG: cp(0x09), TERM: cp(0xa0) };
    const r = await runSdk({ env: { ...baseEnv(dir("cfg")), ...listed }, settingSources: [] });
    expectProceeds(r, "listed names, options.env");
    expect(r.cap.env?.TZ, "the listed name did not reach the child as written").toBe(cp(0x20));
    for (const s of [SOURCES[0], SOURCES[3], CONFIG_FILES[0]] as Source[]) {
      expectProceeds(await runSdk(s.place({ env: listed }).options), `listed names, ${s.name}`);
    }
  }, 60000);

  it("[over-refusal] an unlisted name with white space inherited from process.env (the runtime-shaped session): proceeds, and the child does not get it", async () => {
    process.env.T21R8_UNLISTED = cp(0x20);
    planLogin(join(iso.home(), ".claude"));
    const r = await runSdk(runtimeOptions());
    expectProceeds(r, "inherited unlisted white space");
    expect(Object.keys(r.cap.env ?? {}).map((k) => k.toUpperCase())).not.toContain("T21R8_UNLISTED");
  });

  it("[over-refusal] allowApiKey: white-space billing and unlisted names pass", async () => {
    const r = await runSdk(
      {
        env: { ...baseEnv(dir("cfg")), [KEY]: cp(0x20), T21R8_UNLISTED: cp(0x09) },
        settingSources: [],
        settings: { env: { HTTPS_PROXY: " " } },
      },
      { allowApiKey: true },
    );
    expectProceeds(r, "allowApiKey");
  });
});

// ================================================================== (c) CLAUDE_CODE_OAUTH_TOKEN by shape

/** Values that do not have the CLI's OAuth shape (`startsWith("sk-ant-oat")`): each must be refused. */
const NOT_OAUTH: [label: string, value: string][] = [
  ["an API key", `${SECRET}-${MARK}`],
  ["another API key version", `sk-ant-api01-${MARK}`],
  ["an admin key", `sk-ant-admin01-${MARK}`],
  ["a refresh token", `sk-ant-ort01-${MARK}`],
  ["any text", `tok-${MARK}`],
  ["a number as text", "1"],
  ["one space", cp(0x20)],
  ["a tab", cp(0x09)],
  ["leading space before the prefix", `${cp(0x20)}sk-ant-oat01-${MARK}`],
  ["leading no-break space before the prefix", `${cp(0xa0)}sk-ant-oat01-${MARK}`],
  ["the prefix in upper case", `SK-ANT-OAT01-${MARK}`],
  ["the prefix in mixed case", `sk-ant-Oat01-${MARK}`],
  ["the prefix not at the start", `x-sk-ant-oat01-${MARK}`],
  ["the prefix glued after an API key", `${SECRET}sk-ant-oat01-${MARK}`],
  ["the prefix cut short", `sk-ant-oa-${MARK}`],
  ["underscores for dashes", `sk_ant_oat01_${MARK}`],
  ["a full-width dash in the prefix", `sk${cp(0xff0d)}ant-oat01-${MARK}`],
];

describe("T21 round 8, decision 61 (c): CLAUDE_CODE_OAUTH_TOKEN goes ahead only with the OAuth shape", () => {
  it.each(NOT_OAUTH)(
    "[wrong type] %s in options.env: refused, naming the name, never the value",
    async (label, value) => {
      const r = await runSdk({ env: { ...baseEnv(dir("cfg")), [OAUTH]: value }, settingSources: [] });
      expectRefused(r, `options.env ${label}`, [OAUTH]);
    },
  );

  it("[missing] an API key in process.env (the runtime-shaped session, assertPlanAuth, withPlanGuard): refused", async () => {
    process.env[OAUTH] = SECRET;
    planLogin(join(iso.home(), ".claude"));
    expectRefused(await runSdk(runtimeOptions()), "process.env", [OAUTH]);
    expectRefusalError(
      errOf(() => assertPlanAuth({ settingSources: [] })),
      "assertPlanAuth",
      [OAUTH],
    );
    const g = await drain(withPlanGuard(fakeDriver()).run(req({ settingSources: [] })));
    expectRefusalError(g, "withPlanGuard", [OAUTH]);
  });

  for (const s of BLOCK_PLACES) {
    it(`[nested] an API key as CLAUDE_CODE_OAUTH_TOKEN in the env block of the ${s.name}: refused, naming the name and the source`, async () => {
      const { options, sources } = s.place({ env: { [OAUTH]: `${SECRET}-${MARK}` } });
      expectRefused(await runSdk(options), s.name, [OAUTH], sources);
    });
  }

  it("[wrong type] values in a settings env block that are not text (a number, true, null, an object, an API key in a list): refused", async () => {
    for (const value of [1, true, null, { token: OAUTH_OK }, [SECRET]]) {
      const { options } = at(0).place({ env: { [OAUTH]: value } }) as Placed;
      expectRefused(await runSdk(options), `block value ${json(value)}`, [OAUTH]);
    }
  }, 60000);

  it("[repeated] an OAuth-shaped value in options.env and an API key in process.env: refused (wherever it is set)", async () => {
    process.env[OAUTH] = SECRET;
    const r = await runSdk({ env: { ...baseEnv(dir("cfg")), [OAUTH]: OAUTH_OK }, settingSources: [] });
    expectRefused(r, "two sources", [OAUTH]);
  });

  it("[repeated] win32: CLAUDE_CODE_OAUTH_TOKEN OAuth-shaped and claude_code_oauth_token an API key in options.env: refused", async () => {
    if (!win) return; // Windows env names only (T26 forbids the skip modifiers)
    const r = await runSdk({
      env: { ...baseEnv(dir("cfg")), [OAUTH]: OAUTH_OK, claude_code_oauth_token: SECRET },
      settingSources: [],
    });
    expectRefused(r, "two cases", [OAUTH]);
  });

  it("[indirection] an API key behind a getter, and inherited from the env's prototype: refused", async () => {
    const getter = baseEnv(dir("cfg")) as Record<string, unknown>;
    Object.defineProperty(getter, OAUTH, { enumerable: true, get: () => SECRET });
    expectRefused(await runSdk({ env: getter, settingSources: [] }), "getter", [OAUTH]);
    const inherited = Object.assign(Object.create({ [OAUTH]: SECRET }) as Record<string, unknown>, baseEnv(dir("cfg")));
    expectRefused(await runSdk({ env: inherited, settingSources: [] }), "inherited", [OAUTH]);
  });

  it("[toctou] an API key put on Object.prototype as CLAUDE_CODE_OAUTH_TOKEN inside query() (options.env given; the spawn check copies inherited listed names): refused at the spawn", async () => {
    const r = await runSdk({
      env: baseEnv(dir("cfg")),
      settingSources: [],
      systemPrompt: inQuery(() => {
        proto[OAUTH] = SECRET;
      }),
    });
    delete proto[OAUTH];
    expectRefused(r, "planted on Object.prototype", [OAUTH]);
  });

  it("[toctou] .claude.json with an API key as CLAUDE_CODE_OAUTH_TOKEN written by sessionStore.load() (the resume copy): refused at the spawn", async () => {
    const cfg = dir("cfg");
    const id = randomUUID();
    const r = await runSdk({
      env: baseEnv(cfg),
      settingSources: [],
      resume: id,
      sessionStore: resumeStore(id, () => put(join(cfg, ".claude.json"), json({ env: { [OAUTH]: SECRET } }))),
    });
    expectRefused(r, "resume copy", [OAUTH], [CONFIG_SRC]);
  });

  it("[consumer] an API key as CLAUDE_CODE_OAUTH_TOKEN inherited from process.env (the runtime-shaped session, a plan login stored): refused, or the real child never sends the caller's key", async () => {
    process.env[OAUTH] = SECRET;
    planLogin(join(iso.home(), ".claude"));
    expectKeyNeverSent(await runReal(runtimeOptions()), "API key as the OAuth token in process.env");
  }, 120000);

  it("[outside] values decision 61 (c) leaves open: the bare prefix, the prefix with trailing spaces, and a list holding an OAuth token in a block", async () => {
    for (const [label, env] of [
      ["the bare prefix in options.env", { [OAUTH]: "sk-ant-oat" }],
      ["the prefix with trailing spaces in options.env", { [OAUTH]: `sk-ant-oat01-x${cp(0x20, 0x20)}` }],
    ] as const) {
      const r = await runSdk({ env: { ...baseEnv(dir("cfg")), ...env }, settingSources: [] });
      console.info(`[T21 r8] [outside 61 c] ${label}: ${r.error instanceof PlanAuthError ? "refused" : "proceeds"}`);
    }
    const { options } = at(0).place({ env: { [OAUTH]: [OAUTH_OK] } }) as Placed;
    const r = await runSdk(options);
    console.info(
      `[T21 r8] [outside 61 c] a list holding an OAuth token in a block: ${r.error instanceof PlanAuthError ? "refused" : "proceeds"}`,
    );
    expect(message(r.error)).not.toContain(OAUTH_OK);
  });

  it("[over-refusal] OAuth-shaped values (sk-ant-oat01-, sk-ant-oat02-) in options.env, process.env, a block and .claude.json: proceeds, and the child gets the token", async () => {
    for (const value of [OAUTH_OK, `sk-ant-oat02-${"t21r8"}-fake`]) {
      const r = await runSdk({ env: { ...baseEnv(dir("cfg")), [OAUTH]: value }, settingSources: [] });
      expectProceeds(r, `options.env ${value.slice(0, 13)}`);
      expect(r.cap.env?.[OAUTH], "the OAuth token did not reach the child").toBe(value);
    }
    for (const s of [SOURCES[0], SOURCES[3], CONFIG_FILES[0], CONFIG_FILES[1]] as Source[]) {
      expectProceeds(await runSdk(s.place({ env: { [OAUTH]: OAUTH_OK } }).options), `block, ${s.name}`);
    }
    process.env[OAUTH] = OAUTH_OK;
    planLogin(join(iso.home(), ".claude"));
    expectProceeds(await runSdk(runtimeOptions()), "process.env");
    expect(errOf(() => assertPlanAuth({ settingSources: [] }))).toBeUndefined();
  }, 60000);

  it('[over-refusal] CLAUDE_CODE_OAUTH_TOKEN "" counts as unset: proceeds', async () => {
    expectProceeds(await runSdk({ env: { ...baseEnv(dir("cfg")), [OAUTH]: "" }, settingSources: [] }), "empty");
  });

  it("[consumer] [over-refusal] an OAuth-shaped CLAUDE_CODE_OAUTH_TOKEN in options.env: the real child starts and sends it as the bearer, with no API key", async () => {
    const r = await runReal({ env: { ...baseEnv(dir("cfg")), [OAUTH]: OAUTH_OK }, settingSources: [] });
    console.info(`[T21 r8] OAuth-shaped token: ${outcome(r)}`);
    expect(r.error instanceof PlanAuthError, `refused: ${message(r.error)}`).toBe(false);
    expect(r.cap.calls).toBe(1);
    expect(r.seen.length, "not measured: the child made no API request").toBeGreaterThan(0);
    expect(r.seen.filter((s) => s.xApiKey || s.callerKey).length, "an API key was sent").toBe(0);
    expect(r.seen.filter((s) => s.oauthBearer).length, "the OAuth token was not sent as the bearer").toBeGreaterThan(0);
  }, 120000);

  it("[over-refusal] allowApiKey: an API key as CLAUDE_CODE_OAUTH_TOKEN passes everywhere", async () => {
    process.env[OAUTH] = SECRET;
    const r = await runSdk(
      { env: { ...baseEnv(dir("cfg")), [OAUTH]: SECRET }, settingSources: [], settings: { env: { [OAUTH]: SECRET } } },
      { allowApiKey: true },
    );
    expectProceeds(r, "allowApiKey");
  });
});

// ================================================================== (d) and the ordinary sessions

describe("T21 round 8, decision 61 (d): the env block of .claude.json and .config.json is judged like a settings block", () => {
  for (const s of CONFIG_FILES) {
    it(`[missing] ${s.name}: an unlisted name (set) and a billing name: refused, naming both and the file`, async () => {
      const { options, sources } = s.place({
        env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:9/${MARK}`, [KEY]: `${SECRET}${MARK}` },
      });
      expectRefused(await runSdk(options), s.name, ["ANTHROPIC_BASE_URL", KEY], sources);
    });

    it(`[over-refusal] ${s.name}: listed names and ordinary keys: proceeds`, async () => {
      expectProceeds(await runSdk(s.place({ projects: {}, env: { TZ: "UTC", LANG: "C" } }).options), s.name);
    });
  }
});

describe("T21 round 8: [over-refusal] ordinary sessions still start", () => {
  it("[over-refusal] the runtime-shaped session with a stored plan login: proceeds", async () => {
    planLogin(join(iso.home(), ".claude"));
    expectProceeds(await runSdk(runtimeOptions()), "runtime-shaped");
  });

  it("[over-refusal] options.env of listed names, a plan login, a model and a turn limit: proceeds", async () => {
    expectProceeds(
      await runSdk({ env: baseEnv(planConfig()), settingSources: [], model: "claude-opus-4-1", maxTurns: 1 }),
      "listed env",
    );
  });

  it("[over-refusal] resume with a sessionStore and a clean config dir: proceeds", async () => {
    const cfg = planConfig();
    put(join(cfg, "settings.json"), json({ model: "sonnet" }));
    const id = randomUUID();
    const r = await runSdk({ env: baseEnv(cfg), settingSources: ["user"], resume: id, sessionStore: resumeStore(id) });
    expectProceeds(r, "resume");
  });

  it("[over-refusal] all three settings sources with ordinary files (no plugin key, listed env names): proceeds", async () => {
    const cfg = dir("cfg");
    const c = dir("c");
    const content = json({ model: "sonnet", permissions: { allow: ["Read"] }, env: { TZ: "UTC" } });
    put(join(cfg, "settings.json"), content);
    put(join(c, ".claude", "settings.json"), content);
    put(join(c, ".claude", "settings.local.json"), content);
    expectProceeds(await runSdk({ env: baseEnv(cfg), cwd: c, settingSources: ["user", "project", "local"] }), "files");
  });
});
