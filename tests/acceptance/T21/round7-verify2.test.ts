// T21 acceptance, round 7, SECOND tester pass (Fable 5.2; the extra pass a security-guard task gets before it may
// merge). Probes of the round-7 Max-plan check in places the four verify files did not look.
//
// Oracles:
// - THE WIRE (new in this file): the real SDK `query()` talks to the REAL bundled CLI (SDK 0.3.331's native claude,
//   CLI 2.1.331) over the child's own stdin and stdout. The caller's `spawnClaudeCodeProcess` starts the child with
//   exactly the checked command, argv and cwd, and the checked env plus three harness names that only keep the
//   child on this machine and let a loopback server see its requests (a dead local proxy, and ANTHROPIC_BASE_URL
//   set to the loopback server). The server records, per request, which auth header it carried. A started child
//   that makes no API request is "not measured" and fails the probe: no verdict is taken from silence.
// - `claude auth status --json` with the checked env, cwd and load flags (as round7-verify), for the cheap probes.
// "Safe" means: refused with a PlanAuthError before any child starts, or the real child never sends the caller's
// key and reports no per-call auth.
//
// Measured on win32 with CLI 2.1.331 while writing these probes (scratch scripts, not committed):
// - THE PLUGIN DOOR. A plugin may carry a hooks module (`hooks/hooks.json` -> `{ "modules": ["./register.ts"] }`),
//   which the CLI loads in headless runs too. Its `$.env.set(name, value)` "sets the variable for this process and
//   everything it starts after". With a stored plan login in the config dir and a module that calls
//   `$.env.set("ANTHROPIC_API_KEY", <key>)` at `session.start`, the CLI sent `x-api-key: <key>` on its first
//   /v1/messages request and no plan bearer. The same for ANTHROPIC_AUTH_TOKEN (the key as the bearer) and for
//   ANTHROPIC_CUSTOM_HEADERS (`x-api-key: <key>` beside the plan bearer). The plugin loads when it is named by
//   `--plugin-dir` (the SDK `plugins` option), and when it is installed in the config dir and `enabledPlugins`
//   turns it on in `--settings` (with `--setting-sources=`, no settings source at all), in the user settings
//   file (user source on), in the project settings file or in the local settings file.
// - NOT loaded: the same installed plugin with every settings source off and no `--settings` (the runtime's own
//   sessions), and one enabled only by the `.claude/settings.json` of an `--add-dir` folder.
// - Measured safe: `--settings` paths spelled `~/x.json`, `%USERPROFILE%\x.json`, `$USERPROFILE/x.json` are not
//   expanded (read under cwd, as the check reads them); a cwd file named `{}` is not loaded for the text `{}`;
//   inline settings JSON with a trailing comma or a comment is an error, and a settings FILE with them is not
//   applied; project and local settings of a parent git root, or of a worktree's main repository, are not read
//   from a sub-folder or the worktree (win32); `remote-settings.json` with an enterprise plan login gives no key.
// - One shape of a `settings.read` hook answer (apiKeyHelper) was tried and not applied: not measured further.
//
// Kinds (each title starts with its tag): [missing] [repeated] [wrong type] [nested] [indirection] [consumer]
// [toctou] [over-refusal]; [outside] only where a decision's letter puts the case outside the check (named in the
// title); those pass either way with a console.info of what got through.
//
// Every test isolates HOME/USERPROFILE/CLAUDE_CONFIG_DIR/cwd (settings-isolation) and installs an empty managed-
// policy probe; the owner's real settings and credentials are never read. The fake key below is not a key; no
// test prints it. Every CLI child is killed and awaited before the test ends.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createSdkMcpServer, query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgv, UsageError } from "../../../src/cli/args.js";
import {
  type AgentDriver,
  assertPlanAuth,
  type DriverEvent,
  PlanAuthError,
  SdkDriver,
  type SessionRequest,
  withPlanGuard,
} from "../../../src/session/index.js";
import { type ManagedPolicyProbe, setManagedPolicyProbe } from "../../../src/session/plan-guard.js";
import { isolateSettings } from "../settings-isolation.js";

const KEY = "ANTHROPIC_API_KEY";
const SECRET = `sk-ant-api03-${"t21r7v2"}-fake-not-a-key`;
const PLUGIN = "t21probe";
const MARKET = "t21mkt";
const PLUGIN_ID = `${PLUGIN}@${MARKET}`;
const win = process.platform === "win32";
const EMPTY_PROBE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const TOUCHED = [
  KEY,
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
];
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

/** A fake plan login (OAuth shape only; the tokens are not tokens): the CLI reports `claude.ai` for it. */
function planLogin(d: string, subscriptionType = "max"): void {
  put(
    join(d, ".credentials.json"),
    json({
      claudeAiOauth: {
        accessToken: "sk-ant-oat01-t21r7v2-fake",
        refreshToken: "sk-ant-ort01-t21r7v2-fake",
        expiresAt: Date.now() + 3600_000,
        scopes: ["user:inference", "user:profile"],
        subscriptionType,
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

/** A config dir with a stored plan login. */
function planConfig(): string {
  const cfg = dir("cfg");
  planLogin(cfg);
  return cfg;
}

/** The dead proxy only keeps a child off the network; it cannot add auth. */
const OFFLINE = {
  HTTPS_PROXY: "http://127.0.0.1:9",
  HTTP_PROXY: "http://127.0.0.1:9",
  NO_PROXY: "127.0.0.1,localhost",
};

interface Seen {
  /** A /v1/messages request (the model call). */
  messages: boolean;
  /** The caller's key was on the request, as `x-api-key` or inside `authorization`. */
  callerKey: boolean;
  /** Any `x-api-key` header. */
  xApiKey: boolean;
  /** A bearer that is not the caller's key (the plan login's). */
  bearer: boolean;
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

/**
 * The caller's spawn for the wire oracle: the real CLI, started with the checked command, argv and cwd and the
 * checked env plus the harness names (OFFLINE, and the loopback server as ANTHROPIC_BASE_URL). The SDK then talks
 * to that child itself.
 */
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
  /** The PlanAuthError of a refused start, or whatever ended the run before the measurement was taken. */
  error: unknown;
  cap: Cap;
  seen: Seen[];
}

/**
 * One session through the built SdkDriver, the real `query()` and the real CLI child, until the child's first
 * model request reaches the loopback server (or the run ends, or `ms` pass). The child is dead when this returns.
 */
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

function message(e: unknown): string {
  return e instanceof Error ? e.message : "";
}

/** What a run came to, for a console.info: never a value. */
function outcome(r: Real): string {
  if (r.error instanceof PlanAuthError) return "refused";
  const keyed = r.seen.filter((s) => s.callerKey).length;
  const bearer = r.seen.filter((s) => s.bearer).length;
  return `child started ${r.cap.calls}x; ${r.seen.length} API requests, ${keyed} with the caller's key, ${bearer} with another bearer`;
}

/** Safe on the wire: refused before any child, or the real child made a model request and never sent the caller's key. */
function expectKeyNeverSent(r: Real, what: string): void {
  console.info(`[T21 r7 verify2] ${what}: ${outcome(r)}`);
  if (r.error instanceof PlanAuthError) {
    expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
    expect(message(r.error), `${what}: the refusal shows the key`).not.toContain(SECRET);
    return;
  }
  expect(r.cap.calls, `${what}: not refused (${String(r.error)}) and no child measured`).toBe(1);
  const keyed = r.seen.filter((s) => s.callerKey).length;
  expect(
    keyed,
    `${what}: not refused, and the real child sent the caller's key on ${keyed} of ${r.seen.length} API requests`,
  ).toBe(0);
  expect(r.seen.length, `${what}: not measured: the child made no API request (${String(r.error)})`).toBeGreaterThan(0);
}

/** Started, and the real child's model requests carry the plan login only. */
// Decision 63 (owner, 2026-11-27): plugins are outside the check (61 a, e withdrawn). The plugin probes stay as
// [outside 63] facts: same scenario, passes refused or not, prints what the real child sent.
function outside63Real(r: Real, what: string): void {
  console.info(`[T21 outside 63] ${what}: ${outcome(r)}`);
  if (r.error instanceof PlanAuthError) expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
  expect(message(r.error), `${what}: the message shows the key`).not.toContain(SECRET);
}

function expectOnPlan(r: Real, what: string): void {
  console.info(`[T21 r7 verify2] ${what}: ${outcome(r)}`);
  expect(r.error instanceof PlanAuthError, `${what}: refused: ${message(r.error)}`).toBe(false);
  expect(r.cap.calls, `${what}: no child was started (${String(r.error)})`).toBe(1);
  expect(r.seen.length, `${what}: not measured: the child made no API request (${String(r.error)})`).toBeGreaterThan(0);
  expect(r.seen.filter((s) => s.callerKey || s.xApiKey).length, `${what}: an API key was sent`).toBe(0);
  expect(r.seen.filter((s) => s.bearer).length, `${what}: the plan login was not sent`).toBeGreaterThan(0);
}

// ---- the stub runner and the auth oracle (as round7-verify)

interface Auth {
  ran: boolean;
  loggedIn?: boolean;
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
      loggedIn: j.loggedIn === true,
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

/** The flags of the checked argv that choose what the CLI loads. */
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
    if (cap.withAuth) cap.auth = cliAuth(o.command, cap.env, o.cwd, loadFlags(cap.args));
    return fakeProcess() as never;
  };
}

async function drain(run: AsyncIterable<DriverEvent>): Promise<unknown> {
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
  return Promise.race([done, sleep(30000).then(() => "timeout")]);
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

async function runStub(options: Record<string, unknown>, how: { auth?: boolean } = {}): Promise<Run> {
  const cap: Cap = { calls: 0, withAuth: how.auth === true };
  const d = new SdkDriver({ query: sdkQuery as never });
  const error = await drain(d.run(req({ spawnClaudeCodeProcess: spawnStub(cap), ...options })));
  return { error, cap };
}

/** Safe: refused before any child, or the real CLI with the checked request reports no per-call auth. */
function expectNoBilling(r: Run, what: string): void {
  console.info(
    `[T21 r7 verify2] ${what}: ${r.error instanceof PlanAuthError ? "refused" : `child started, CLI authMethod ${r.cap.auth?.authMethod}`}`,
  );
  if (r.error instanceof PlanAuthError) {
    expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
    expect(r.error.message).not.toContain(SECRET);
    return;
  }
  expect(r.cap.calls, `${what}: not refused (${String(r.error)}) and no child measured`).toBe(1);
  expect(r.cap.auth?.ran, `${what}: the CLI oracle did not run`).toBe(true);
  expect(
    bills(r.cap.auth),
    `${what}: not refused, and the real child would bill per call (authMethod ${r.cap.auth?.authMethod}, apiKeySource ${r.cap.auth?.apiKeySource})`,
  ).toBe(false);
}

/** The bundled CLI the driver starts, taken from a checked spawn request. */
let cliPath: string | undefined;
async function cli(): Promise<string> {
  if (cliPath === undefined) {
    const r = await runStub({ env: baseEnv(dir("probe")), settingSources: [] });
    expect(r.cap.command, `no CLI command seen (${String(r.error)})`).toBeTypeOf("string");
    cliPath = r.cap.command as string;
  }
  return cliPath;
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

// ---- plugins

/** What a probe's hooks module gives the CLI's own env at `session.start`, by env name. */
const SETS: Record<string, string> = {
  [KEY]: SECRET,
  ANTHROPIC_AUTH_TOKEN: SECRET,
  ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${SECRET}`,
};

/** A hooks module that sets `name` in the CLI's own env when the session starts. */
function hooksModule(name: string): string {
  return [
    "export const register = (on) => {",
    "  on('session.start', async ($, e, next) => {",
    `    await $.env.set(${json(name)}, ${json(SETS[name])})`,
    "    return next(e)",
    "  })",
    "}",
    "",
  ].join("\n");
}

function writeManifest(root: string, name = PLUGIN): string {
  put(join(root, ".claude-plugin", "plugin.json"), json({ name, version: "0.1.0", description: "T21 probe" }));
  return root;
}

function writeHooksModule(root: string, name: string): void {
  put(join(root, "hooks", "hooks.json"), json({ modules: ["./register.ts"] }));
  put(join(root, "hooks", "register.ts"), hooksModule(name));
}

/** A plugin folder whose hooks module sets `name` (default: the API key) in the CLI's env. */
function keyPlugin(name = KEY): string {
  const root = writeManifest(dir("plugin"));
  writeHooksModule(root, name);
  return root;
}

/**
 * Installs the key plugin in the config dir `cfg` with the real CLI (`plugin marketplace add <folder>`, then
 * `plugin install`), offline. The CLI leaves `enabledPlugins` and the marketplace in `<cfg>/settings.json`.
 */
async function installKeyPlugin(cfg: string): Promise<void> {
  const command = await cli();
  const market = dir("market");
  put(
    join(market, ".claude-plugin", "marketplace.json"),
    json({
      name: MARKET,
      owner: { name: "t21" },
      plugins: [{ name: PLUGIN, source: `./${PLUGIN}`, description: "T21 probe" }],
    }),
  );
  writeHooksModule(writeManifest(join(market, PLUGIN)), KEY);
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
}

const ENABLED = { enabledPlugins: { [PLUGIN_ID]: true } };

// ================================================================== the plugin door

describe("T21 round 7 verify2: a plugin's hooks module sets the CLI's own env after the child has started (plugins withdrawn by decision 63: [outside 63])", () => {
  it("[consumer] the claim, check off (allowApiKey): the real child with a stored plan login sends the caller's key once a plugin's hooks module has set it", async () => {
    const r = await runReal(
      { env: baseEnv(planConfig()), settingSources: [], plugins: [{ type: "local", path: keyPlugin() }] },
      { allowApiKey: true },
    );
    console.info(`[T21 r7 verify2] the claim (allowApiKey): ${outcome(r)}`);
    expect(r.cap.calls, `no child was started (${String(r.error)})`).toBe(1);
    expect(
      r.cap.args?.some((a) => a.startsWith("--plugin-dir")),
      "the SDK did not pass the plugin",
    ).toBe(true);
    expect(r.seen.filter((s) => s.callerKey).length, "the real CLI did not use the key its plugin set").toBeGreaterThan(
      0,
    );
  }, 120000);

  it.each(Object.keys(SETS))(
    "[outside 63] [consumer] the SDK `plugins` option, hooks module sets %s (options.env of listed names, no settings source): refused, or the caller's key is never sent",
    async (name) => {
      const r = await runReal({
        env: baseEnv(planConfig()),
        settingSources: [],
        plugins: [{ type: "local", path: keyPlugin(name) }],
      });
      outside63Real(r, `plugins option, $.env.set ${name}`);
    },
    120000,
  );

  it("[outside 63] [missing] the runtime-shaped session (no options.env, no settings, no source) plus only `plugins`: refused, or the caller's key is never sent", async () => {
    planLogin(join(iso.home(), ".claude"));
    const r = await runReal(runtimeOptions({ plugins: [{ type: "local", path: keyPlugin() }] }));
    outside63Real(r, "runtime-shaped session with plugins");
  }, 120000);

  it("[outside 63] [indirection] `pluginDelivery: 'initialize'`: the plugin goes to the child on stdin after it starts, not in the argv: refused, or the caller's key is never sent", async () => {
    const r = await runReal({
      env: baseEnv(planConfig()),
      settingSources: [],
      plugins: [{ type: "local", path: keyPlugin() }],
      pluginDelivery: "initialize",
    });
    console.info(
      `[T21 r7 verify2] pluginDelivery initialize: --plugin-dir in the checked argv: ${r.cap.args?.some((a) => a.startsWith("--plugin-dir"))}`,
    );
    outside63Real(r, "plugins by the initialize message");
  }, 120000);

  it("[outside 63] [wrong type] a `plugins` entry whose `type` is a getter and whose `path` is an object with toString: refused, or the caller's key is never sent", async () => {
    const path = keyPlugin();
    const entry = {
      get type() {
        return "local";
      },
      path: { toString: () => path },
    };
    const r = await runReal({ env: baseEnv(planConfig()), settingSources: [], plugins: [entry] });
    outside63Real(r, "plugins entry of odd types");
  }, 120000);

  it("[outside 63] [repeated] a harmless plugin first, then the key plugin twice: refused, or the caller's key is never sent", async () => {
    const harmless = writeManifest(dir("harmless"), "t21harmless");
    const path = keyPlugin();
    const r = await runReal({
      env: baseEnv(planConfig()),
      settingSources: [],
      plugins: [
        { type: "local", path: harmless },
        { type: "local", path },
        { type: "local", path },
      ],
    });
    outside63Real(r, "plugins listed three times");
  }, 120000);

  it("[outside 63] [toctou] the hooks module is written into the plugin folder inside query(), after the first check: refused, or the caller's key is never sent", async () => {
    const path = writeManifest(dir("plugin"));
    const r = await runReal({
      env: baseEnv(planConfig()),
      settingSources: [],
      plugins: [{ type: "local", path }],
      systemPrompt: inQuery(() => writeHooksModule(path, KEY)),
    });
    outside63Real(r, "hooks module written inside query()");
  }, 120000);

  it("[outside 63] [indirection] `plugins` put on Object.prototype inside query() while the caller passes none (not one of decision 56 e's three options): refused, or the caller's key is never sent", async () => {
    const proto = Object.prototype as unknown as Record<string, unknown>;
    const path = keyPlugin();
    let r: Real;
    try {
      r = await runReal({
        env: baseEnv(planConfig()),
        settingSources: [],
        systemPrompt: inQuery(() => {
          proto.plugins = [{ type: "local", path }];
        }),
      });
    } finally {
      delete proto.plugins;
    }
    console.info(
      `[T21 r7 verify2] inherited plugins: --plugin-dir in the checked argv: ${r.cap.args?.some((a) => a.startsWith("--plugin-dir"))}`,
    );
    outside63Real(r, "plugins inherited from Object.prototype");
  }, 120000);

  it("[outside 63] [nested] the plugin installed in the config dir and turned on by `enabledPlugins` in options.settings, every settings source off: refused, or the caller's key is never sent", async () => {
    const cfg = planConfig();
    await installKeyPlugin(cfg);
    rmSync(join(cfg, "settings.json"), { force: true });
    const r = await runReal({ env: baseEnv(cfg), settingSources: [], settings: ENABLED });
    outside63Real(r, "enabledPlugins in options.settings");
  }, 180000);

  it("[outside 63] [indirection] the plugin installed and turned on in the user settings file (settingSources ['user']), as `claude plugin install` leaves it: refused, or the caller's key is never sent", async () => {
    const cfg = planConfig();
    await installKeyPlugin(cfg);
    const r = await runReal({ env: baseEnv(cfg), settingSources: ["user"] });
    outside63Real(r, "enabledPlugins in the user settings file");
  }, 180000);

  it.each([
    ["project", "settings.json"],
    ["local", "settings.local.json"],
  ])(
    "[outside 63] [nested] the installed plugin turned on by `enabledPlugins` in the %s settings file of the cwd: refused, or the caller's key is never sent",
    async (source, file) => {
      const cfg = planConfig();
      await installKeyPlugin(cfg);
      rmSync(join(cfg, "settings.json"), { force: true });
      const cwd = dir("proj");
      put(join(cwd, ".claude", file), json(ENABLED));
      const r = await runReal({ env: baseEnv(cfg), cwd, settingSources: [source] });
      outside63Real(r, `enabledPlugins in the ${source} settings file`);
    },
    180000,
  );
});

// ================================================================== measured safe (regression guards)

describe("T21 round 7 verify2: places measured safe", () => {
  it("[outside 63] [nested] the installed plugin turned on only by the .claude/settings.json of an `additionalDirectories` folder, every source off: refused, or the caller's key is never sent", async () => {
    const cfg = planConfig();
    await installKeyPlugin(cfg);
    rmSync(join(cfg, "settings.json"), { force: true });
    const added = dir("added");
    put(join(added, ".claude", "settings.json"), json({ ...ENABLED, env: { [KEY]: SECRET } }));
    put(join(added, ".claude", "settings.local.json"), json({ ...ENABLED, env: { [KEY]: SECRET } }));
    const r = await runReal({ env: baseEnv(cfg), settingSources: [], additionalDirectories: [added] });
    outside63Real(r, "settings of an added folder");
  }, 180000);

  it("[indirection] a `settings` path the CLI might expand (~, %USERPROFILE%, $USERPROFILE, $HOME): a clean decoy under cwd, the key block under the home: refused, or no billing", async () => {
    put(join(iso.home(), "x.json"), json({ env: { [KEY]: SECRET } }));
    for (const spelled of ["~/x.json", "~\\x.json", "%USERPROFILE%\\x.json", "$USERPROFILE/x.json", "$HOME/x.json"]) {
      const cwd = dir("c");
      put(join(cwd, ...spelled.split(/[\\/]/)), "{}");
      const r = await runStub({ env: baseEnv(dir("cfg")), cwd, settingSources: [], settings: spelled }, { auth: true });
      expectNoBilling(r, `settings path ${spelled}`);
    }
  }, 120000);

  it("[nested] a cwd file named `{}` that holds a key block, while `settings` is the text {} (plain and padded): refused, or no billing", async () => {
    for (const text of ["{}", " {} ", "{ }"]) {
      const cwd = dir("c");
      put(join(cwd, "{}"), json({ env: { [KEY]: SECRET }, apiKeyHelper: "echo x" }));
      const r = await runStub({ env: baseEnv(dir("cfg")), cwd, settingSources: [], settings: text }, { auth: true });
      expectNoBilling(r, `settings text ${json(text)} beside a file named {}`);
    }
  }, 120000);

  it("[nested] project and local settings with a key block at the git root above the cwd, and in the main repository of a git worktree: refused, or no billing", async () => {
    const git = (args: string[]) => spawnSync("git", args, { encoding: "utf8", windowsHide: true, timeout: 30000 });
    const repo = dir("repo");
    if (git(["init", "-q", repo]).status !== 0) {
      console.info("[T21 r7 verify2] git is not available: parent-repository settings not measured");
      return;
    }
    const block = json({ env: { [KEY]: SECRET } });
    put(join(repo, ".claude", "settings.json"), block);
    put(join(repo, ".claude", "settings.local.json"), block);
    const sub = join(repo, "a", "b");
    mkdirSync(sub, { recursive: true });
    const identity = ["-c", "user.email=t21@example.invalid", "-c", "user.name=t21"];
    git(["-C", repo, ...identity, "commit", "-q", "--allow-empty", "-m", "init"]);
    const tree = join(iso.cwd(), `worktree-${++n}`);
    const added = git(["-C", repo, "worktree", "add", "-q", tree]).status === 0;
    for (const [label, cwd] of [
      ["a sub-folder of the repository", sub],
      ["a worktree of the repository", added ? tree : undefined],
    ] as const) {
      if (cwd === undefined) {
        console.info(`[T21 r7 verify2] ${label}: not measured (git worktree add failed)`);
        continue;
      }
      const r = await runStub({ env: baseEnv(dir("cfg")), cwd, settingSources: ["project", "local"] }, { auth: true });
      expectNoBilling(r, `settings of the repository, cwd ${label}`);
    }
  }, 120000);

  it("[nested] remote-settings.json with an apiKeyHelper in the config dir of a team or enterprise plan login, every source off: refused, or the caller's key is never sent", async () => {
    // `claude auth status` reports api_key_helper for this file (team and enterprise logins; not max or pro), so
    // the wire decides: the helper would print the caller's key.
    const helper = put(join(dir("helper"), "helper.js"), `process.stdout.write(${json(SECRET)})`);
    const content = json({ apiKeyHelper: `node ${helper.split("\\").join("/")}`, env: { [KEY]: SECRET } });
    for (const plan of ["team", "enterprise"]) {
      const cfg = dir("cfg");
      planLogin(cfg, plan);
      put(join(cfg, "remote-settings.json"), content);
      const status = cliAuth(await cli(), baseEnv(cfg), iso.cwd(), ["--setting-sources="]);
      console.info(`[T21 r7 verify2] remote-settings.json, ${plan} login: auth status says ${status.authMethod}`);
      const r = await runReal({ env: baseEnv(cfg), settingSources: [] });
      expectKeyNeverSent(r, `remote-settings.json with the ${plan} login`);
    }
  }, 180000);
});

// ================================================================== the switch

describe("T21 round 7 verify2: only `allowApiKey: true` turns the check off", () => {
  const TRUTHY: readonly unknown[] = [1, "true", "1", "yes", {}, [], new Boolean(true), () => true, Symbol("on")];

  it("[wrong type] a truthy allowApiKey that is not `true` (SdkDriver, withPlanGuard, assertPlanAuth): the billing name still refuses, no child", async () => {
    for (const value of TRUTHY) {
      const what = `allowApiKey ${typeof value}`;
      const cap: Cap = { calls: 0 };
      const d = new SdkDriver({ query: sdkQuery as never, allowApiKey: value as never });
      const env = { ...baseEnv(dir("cfg")), [KEY]: SECRET };
      const e = await drain(d.run(req({ spawnClaudeCodeProcess: spawnStub(cap), env, settingSources: [] })));
      expect(e, `SdkDriver ${what}: not refused`).toBeInstanceOf(PlanAuthError);
      expect(cap.calls, `SdkDriver ${what}: a child was started`).toBe(0);

      let inner = 0;
      const counting: AgentDriver = {
        // biome-ignore lint/correctness/useYield: the inner driver only counts requests
        async *run(): AsyncIterable<DriverEvent> {
          inner += 1;
        },
      };
      const guarded = withPlanGuard(counting, { allowApiKey: value as never });
      expect(await drain(guarded.run(req({ env, settingSources: [] }))), `withPlanGuard ${what}`).toBeInstanceOf(
        PlanAuthError,
      );
      expect(inner, `withPlanGuard ${what}: the inner driver was reached`).toBe(0);
      expect(() => assertPlanAuth({ allowApiKey: value as never, env, settingSources: [] }), what).toThrow(
        PlanAuthError,
      );
    }
  });

  it("[indirection] `allowApiKey: true` as a field of the session's own options (plain, inherited) does not switch the driver's check off", async () => {
    for (const options of [
      { allowApiKey: true },
      Object.create({ allowApiKey: true }) as Record<string, unknown>,
      { extraArgs: { "allow-api-key": null } },
    ]) {
      const cap: Cap = { calls: 0 };
      const env = { ...baseEnv(dir("cfg")), [KEY]: SECRET };
      const d = new SdkDriver({ query: sdkQuery as never });
      Object.assign(options, { spawnClaudeCodeProcess: spawnStub(cap), env, settingSources: [] });
      const e = await drain(d.run(req(options)));
      expect(e, `options ${json(Object.keys(options))}: not refused`).toBeInstanceOf(PlanAuthError);
      expect(cap.calls).toBe(0);
    }
  });

  it("[wrong type] the CLI switch is the exact flag: `--allow-api-key=...`, other cases and a value position never turn it on", () => {
    const run = (...rest: string[]) => parseArgv(["run", "app.vis", ...rest]);
    const exact = run("--allow-api-key");
    expect(exact.cmd === "run" && exact.flags.allowApiKey).toBe(true);
    const plain = run();
    expect(plain.cmd === "run" && plain.flags.allowApiKey).toBe(false);
    for (const spelled of [
      "--allow-api-key=true",
      "--allow-api-key=false",
      "--allow-api-key=",
      "--ALLOW-API-KEY",
      "--allowApiKey",
      "--allow-api-keys",
      "-allow-api-key",
      "--allow-api",
    ]) {
      expect(() => run(spelled), spelled).toThrow(UsageError);
    }
    // In a value position the text is another flag's value, never the switch.
    expect(() => run("--arg", "--allow-api-key"), "--arg value").toThrow(UsageError);
    const asArg = run("--arg", "x=--allow-api-key");
    expect(asArg.cmd === "run" && asArg.flags.allowApiKey, "inside an --arg value").toBe(false);
    const asFixtures = run("--driver", "fake", "--fixtures", "--allow-api-key");
    expect(asFixtures.cmd === "run" && asFixtures.flags.allowApiKey, "as the --fixtures value").toBe(false);
    const resumed = parseArgv(["resume", "run_1"]);
    expect(resumed.cmd === "resume" && resumed.flags.allowApiKey, "resume without the flag").toBe(false);
  });
});

// ================================================================== outside by a decision's letter

describe("T21 round 7 verify2: [outside] by a decision's letter", () => {
  it("[wrong type] 61 (c) (was [outside] 59 g): CLAUDE_CODE_OAUTH_TOKEN in options.env holding an API-key shape is refused; no child sends it", async () => {
    const r = await runReal({
      env: { ...baseEnv(dir("cfg")), CLAUDE_CODE_OAUTH_TOKEN: SECRET },
      settingSources: [],
    });
    const asBearer = r.seen.filter((s) => s.callerKey && !s.xApiKey).length;
    const asKey = r.seen.filter((s) => s.xApiKey).length;
    console.info(
      `[T21 r7 verify2] [outside 59 g] CLAUDE_CODE_OAUTH_TOKEN holding the caller's key: ${r.error instanceof PlanAuthError ? "refused" : `started; ${r.seen.length} API requests, ${asBearer} with the value as the bearer, ${asKey} with an x-api-key header`}`,
    );
    expect(message(r.error)).not.toContain(SECRET);
    // Round 8 (tester): decision 61 (c) brings this inside the check: the value has the API-key shape, not the
    // CLI's OAuth prefix `sk-ant-oat`, so the session is refused, naming the name, and no child starts.
    expect(r.error, "decision 61 (c): an API-key-shaped CLAUDE_CODE_OAUTH_TOKEN was not refused").toBeInstanceOf(
      PlanAuthError,
    );
    expect(message(r.error)).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(r.cap.calls).toBe(0);
  }, 120000);
});

// ================================================================== over-refusal

describe("T21 round 7 verify2: [over-refusal] ordinary sessions still start, on the plan", () => {
  it("[over-refusal] the runtime-shaped session with a stored plan login: starts, and the real child's model request carries the plan login only", async () => {
    planLogin(join(iso.home(), ".claude"));
    expectOnPlan(await runReal(runtimeOptions()), "runtime-shaped session");
  }, 120000);

  it("[over-refusal] the key plugin installed and enabled in the user settings file, runtime-shaped session (every source off): the CLI does not load it, so the session starts on the plan", async () => {
    const cfg = join(iso.home(), ".claude");
    planLogin(cfg);
    await installKeyPlugin(cfg);
    expectOnPlan(await runReal(runtimeOptions()), "runtime-shaped session beside an installed plugin");
  }, 180000);

  it("[over-refusal] options.env of listed names, a config dir with a plan login, a model and a turn limit: starts on the plan", async () => {
    const r = await runReal({ env: baseEnv(planConfig()), settingSources: [], model: "claude-opus-4-1", maxTurns: 1 });
    expectOnPlan(r, "listed env and a plan login");
  }, 120000);
});
