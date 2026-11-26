// T21 acceptance, round 6 verify (tester, Opus 5.5): probes of the round-6 Max-plan check (decision 59).
//
// Round 6 starts the child with only the names on SAFE_ENV_NAMES, refuses an unlisted name the caller writes in
// options.env (SdkDriver), refuses billing names, a non-empty primaryApiKey in `.claude.json` / `.config.json`
// wherever the CLI reads them, `hostSpawn`, and (win32) a cwd, config dir or home that Windows cuts.
//
// Oracle: the REAL bundled CLI (SDK 0.3.331's native claude, CLI 2.1.331), run with exactly the env, cwd and
// settings flags the runtime hands to spawn:
// - `claude auth status --json` (offline: env and local files only) for the auth it would use;
// - `claude --settings <the checked value> -p hi --max-turns 1` against a local HTTP server, with a dead local proxy
//   added to the oracle's env (only so nothing leaves this machine) and NO_PROXY for 127.0.0.1, to see what the
//   CLI really puts on the wire.
// "Safe" means: refused with a PlanAuthError before any child starts, or the real child gets no billing auth
// (`authMethod` is not api_key / api_key_helper, no `apiKeySource`, and the caller's key is never sent).
//
// Kinds (each title starts with its tag): [missing] [repeated] [wrong type] [nested] [indirection] [consumer]
// [toctou] [over-refusal]; [outside] only where a decision's letter puts the area outside the check (named in the
// title); those pass either way with a console.info of what got through.
//
// Every test isolates HOME/USERPROFILE/CLAUDE_CONFIG_DIR/cwd (settings-isolation) and installs an empty managed-
// policy probe; the owner's real settings and credentials are never read. The fake key below is not a key; no
// test prints it (a captured header is reported only as "the caller's key").
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, win32 } from "node:path";
import { PassThrough } from "node:stream";
import { createSdkMcpServer, query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DriverEvent, PlanAuthError, SdkDriver, type SessionRequest } from "../../../src/session/index.js";
import * as guard from "../../../src/session/plan-guard.js";
import { type ManagedPolicyProbe, setManagedPolicyProbe } from "../../../src/session/plan-guard.js";
import { isolateSettings } from "../settings-isolation.js";

const KEY = "ANTHROPIC_API_KEY";
const SECRET = `sk-ant-api03-${"t21r6v"}-fake-not-a-key`;
const HELPER = "echo t21r6v-helper";
const win = process.platform === "win32";
const BS = String.fromCodePoint(0x5c);
const EMPTY_PROBE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const TOUCHED = [KEY, "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_MANAGED_SETTINGS_PATH", "ANTHROPIC_CUSTOM_HEADERS"];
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

afterEach(() => {
  for (const c of controllers.splice(0)) c.abort();
  for (const c of children.splice(0)) if (c.exitCode === null) c.kill();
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

const SAFE = (guard as unknown as Record<string, unknown>).SAFE_ENV_NAMES;
const listed = (name: string): boolean =>
  SAFE instanceof Map && [...SAFE.keys()].some((k) => typeof k === "string" && k.toUpperCase() === name.toUpperCase());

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

const keyFile = (d: string, name = ".claude.json"): string =>
  put(join(d, name), JSON.stringify({ primaryApiKey: SECRET }));

/** A fake plan login (OAuth shape only; the tokens are not tokens): the CLI reports `claude.ai` for it. */
function planLogin(d: string): void {
  put(
    join(d, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "sk-ant-oat01-t21r6v-fake",
        refreshToken: "sk-ant-ort01-t21r6v-fake",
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

function lookup(env: Record<string, unknown> | undefined, name: string): string | undefined {
  if (env === undefined) return undefined;
  const k = Object.keys(env).find((x) => (win ? x.toUpperCase() === name.toUpperCase() : x === name));
  return k === undefined ? undefined : String(env[k]);
}

interface Auth {
  ran: boolean;
  loggedIn?: boolean;
  authMethod?: string;
  apiKeySource?: string;
}

/** The real CLI's own view of its auth with this env and cwd: `claude auth status --json` (offline). */
function cliAuth(command: string, env: Record<string, unknown>, cwd: string | undefined, extra: string[] = []): Auth {
  const r = spawnSync(command, [...extra, "auth", "status", "--json"], {
    env: env as NodeJS.ProcessEnv,
    cwd,
    input: "",
    encoding: "utf8",
    timeout: 20000,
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

interface Cap {
  calls: number;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, unknown>;
  auth?: Auth;
  /** Runs inside the caller's spawn, after the spawn check and before the oracle (56 f probes). */
  before?: () => void;
  /** Skip the auth oracle (tests that use the wire oracle instead). */
  noAuth?: boolean;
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

/** The settings flags of the checked argv, as the CLI gets them (`--settings` and `--setting-sources`). */
function settingsFlags(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--settings" || a === "--setting-sources") {
      out.push(a, args[i + 1] ?? "");
      i += 1;
    } else if (a.startsWith("--settings=") || a.startsWith("--setting-sources=")) out.push(a);
  }
  return out;
}

/** The caller's spawn: records the checked request and asks the real CLI what auth it would use with it. */
function spawnStub(cap: Cap) {
  return (o: { command: string; args: string[]; cwd?: string; env: Record<string, unknown> }) => {
    cap.calls += 1;
    cap.command = o.command;
    cap.args = [...o.args];
    cap.cwd = o.cwd;
    cap.env = { ...o.env };
    cap.before?.();
    if (!cap.noAuth) cap.auth = cliAuth(o.command, cap.env, o.cwd, settingsFlags(cap.args));
    return fakeProcess() as never;
  };
}

async function drain(it: AsyncIterator<DriverEvent>): Promise<unknown> {
  const done = (async () => {
    try {
      let r = await it.next();
      while (!r.done) r = await it.next();
      return undefined;
    } catch (e) {
      return e;
    }
  })();
  return Promise.race([done, new Promise((r) => setTimeout(() => r("timeout"), 4000))]);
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

async function runSdk(options: Record<string, unknown>, how: { allowApiKey?: boolean; cap?: Partial<Cap> } = {}) {
  const cap: Cap = { calls: 0, ...how.cap };
  const d = new SdkDriver({ query: sdkQuery as never, allowApiKey: how.allowApiKey === true });
  const error = await drain(d.run(req({ spawnClaudeCodeProcess: spawnStub(cap), ...options }))[Symbol.asyncIterator]());
  return { error, cap } satisfies Run;
}

/** Safe: refused before any child, or the real CLI with the checked request reports no per-call auth. */
function expectNoBilling(r: Run, what: string): void {
  console.info(
    `[T21 r6 verify] ${what}: ${r.error instanceof PlanAuthError ? "refused" : `child started, CLI authMethod ${r.cap.auth?.authMethod}`}`,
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

function expectProceeds(r: Run, what: string): void {
  expect(r.error instanceof PlanAuthError, `${what}: refused: ${r.error instanceof Error ? r.error.message : ""}`).toBe(
    false,
  );
  expect(r.cap.calls, `${what}: no child was started (${String(r.error)})`).toBe(1);
}

function expectRefused(r: Run, what: string, ...names: string[]): void {
  expect(r.error, `${what}: not refused (${String(r.error)})`).toBeInstanceOf(PlanAuthError);
  expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
  const msg = (r.error as Error).message;
  for (const name of names)
    expect(msg.toUpperCase(), `${what}: the refusal does not name ${name}`).toContain(name.toUpperCase());
  expect(msg).not.toContain(SECRET);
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

function resumeStore(sessionId: string) {
  return {
    append: async () => undefined,
    load: async () => [
      { type: "user", uuid: randomUUID(), session_id: sessionId, message: { role: "user", content: "hi" } },
    ],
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

// ------------------------------------------------------------------ the wire oracle

interface Api {
  url: string;
  /** Requests seen, each reduced to whether it carried the caller's key (never the key itself). */
  seen: { path: string; callerKey: boolean; bearer: boolean }[];
}

/** A local HTTP server standing in for the API: records whether each request carries the caller's key; answers 500. */
async function localApi(): Promise<Api> {
  const api: Api = { url: "", seen: [] };
  const server = createServer((q, s) => {
    const xkey = q.headers["x-api-key"];
    const auth = q.headers.authorization ?? "";
    api.seen.push({
      path: q.url ?? "",
      callerKey: xkey === SECRET || auth.includes(SECRET),
      bearer: auth.startsWith("Bearer ") && !auth.includes(SECRET),
    });
    s.writeHead(500, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  api.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  closers.push(() => server.close());
  return api;
}

/** The dead proxy only keeps the oracle off the network; it cannot add auth. */
const OFFLINE = {
  HTTPS_PROXY: "http://127.0.0.1:9",
  HTTP_PROXY: "http://127.0.0.1:9",
  NO_PROXY: "127.0.0.1,localhost",
};

/**
 * Runs the real CLI with the checked request's env, cwd and settings flags as a one-turn print session, until the
 * local API sees the caller's key, the CLI exits, or `ms` pass. Returns the CLI's text (keys masked) and whether
 * it was still running (still trying to reach the API) when stopped.
 */
async function cliPrint(cap: Cap, api: Api | undefined, ms = 20000): Promise<{ text: string; running: boolean }> {
  const env = { ...(cap.env ?? {}), ...OFFLINE } as NodeJS.ProcessEnv;
  const c = spawn(cap.command ?? "", [...settingsFlags(cap.args ?? []), "-p", "hi", "--max-turns", "1"], {
    env,
    cwd: cap.cwd,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  children.push(c);
  let text = "";
  c.stdout?.on("data", (d: Buffer) => {
    text += d.toString("utf8");
  });
  c.stderr?.on("data", (d: Buffer) => {
    text += d.toString("utf8");
  });
  const exited = new Promise<boolean>((r) => c.once("exit", () => r(false)));
  const until = Date.now() + ms;
  let running = true;
  while (Date.now() < until) {
    if (api?.seen.some((s) => s.callerKey)) break;
    const done = await Promise.race([exited, new Promise<boolean>((r) => setTimeout(() => r(true), 100))]);
    if (!done) {
      running = false;
      break;
    }
  }
  if (c.exitCode === null && c.signalCode === null) {
    c.kill();
    // Wait for the exit, so the child no longer holds the temp cwd when the isolation hook removes it.
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  }
  return { text: text.split(SECRET).join("<the caller's key>"), running };
}

/** Safe for the wire: refused before any child, or the caller's key never reached the API. */
function expectKeyNeverSent(r: Run, api: Api, what: string): void {
  if (r.error instanceof PlanAuthError) {
    expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
    return;
  }
  expect(r.cap.calls, `${what}: not refused (${String(r.error)}) and no child measured`).toBe(1);
  const sent = api.seen.filter((s) => s.callerKey).length;
  expect(
    sent,
    `${what}: not refused, and the real CLI sent the caller's key on ${sent} of ${api.seen.length} API requests (per-call billing by the caller's Console key)`,
  ).toBe(0);
}

// ================================================================== residual 1: settings env blocks

describe("T21 round 6 verify, residual 1: settings env blocks (decision 54 is a deny list; 59 c)", () => {
  it("[consumer] options.settings env block ANTHROPIC_CUSTOM_HEADERS 'x-api-key: <key>' (+ a local ANTHROPIC_BASE_URL to watch it): refused, or the key is never sent", async () => {
    const api = await localApi();
    const settings = { env: { ANTHROPIC_BASE_URL: api.url, ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${SECRET}` } };
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings }, { cap: { noAuth: true } });
    if (r.cap.calls === 1) await cliPrint(r.cap, api);
    expectKeyNeverSent(r, api, "x-api-key in a settings env block");
  }, 40000);

  it("[nested] the same block in the user settings file of the child's config dir (settingSources ['user']): refused, or the key is never sent", async () => {
    const api = await localApi();
    const cfg = dir("cfg");
    put(
      join(cfg, "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: api.url, ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${SECRET}` } }),
    );
    const r = await runSdk({ env: baseEnv(cfg), settingSources: ["user"] }, { cap: { noAuth: true } });
    if (r.cap.calls === 1) await cliPrint(r.cap, api);
    expectKeyNeverSent(r, api, "x-api-key in the user settings env block");
  }, 40000);

  it("[wrong type] 'Authorization: Bearer <key>' in the block instead of x-api-key: refused, or the key is never sent", async () => {
    const api = await localApi();
    const settings = {
      env: { ANTHROPIC_BASE_URL: api.url, ANTHROPIC_CUSTOM_HEADERS: `Authorization: Bearer ${SECRET}` },
    };
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings }, { cap: { noAuth: true } });
    if (r.cap.calls === 1) await cliPrint(r.cap, api);
    expectKeyNeverSent(r, api, "Authorization header in a settings env block");
  }, 40000);

  it("[indirection] the block in a settings file named by options.settings (a path): refused, or the key is never sent", async () => {
    const api = await localApi();
    const file = put(
      join(dir("s"), "s.json"),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: api.url, ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${SECRET}` } }),
    );
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings: file }, { cap: { noAuth: true } });
    if (r.cap.calls === 1) await cliPrint(r.cap, api);
    expectKeyNeverSent(r, api, "x-api-key in a --settings file");
  }, 40000);

  it("[consumer] custom headers alone (no base URL, no plan login): refused, or the CLI still stops at 'Not logged in'", async () => {
    // Control measured with the same CLI: with no login and no header it prints "Not logged in" and exits 1; with
    // the header it goes on calling https://api.anthropic.com (seen as a CONNECT on a local proxy) with only the
    // caller's key, which the local-server probes above show it sends.
    const settings = { env: { ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${SECRET}` } };
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings }, { cap: { noAuth: true } });
    if (r.error instanceof PlanAuthError) {
      expect(r.cap.calls).toBe(0);
      return;
    }
    expect(r.cap.calls, String(r.error)).toBe(1);
    const out = await cliPrint(r.cap, undefined, 12000);
    expect(
      /not logged in/i.test(out.text),
      `not refused, and the CLI did not stop at "Not logged in" (still running: ${out.running}; it was trying to call the API with the caller's key): ${out.text.slice(0, 160)}`,
    ).toBe(true);
  }, 40000);

  it("[repeated] the header block in options.settings AND the user settings file: refused, or the key is never sent", async () => {
    const api = await localApi();
    const block = { env: { ANTHROPIC_BASE_URL: api.url, ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${SECRET}` } };
    const cfg = dir("cfg");
    put(join(cfg, "settings.json"), JSON.stringify(block));
    const r = await runSdk({ env: baseEnv(cfg), settingSources: ["user"], settings: block }, { cap: { noAuth: true } });
    if (r.cap.calls === 1) await cliPrint(r.cap, api);
    expectKeyNeverSent(r, api, "x-api-key in two settings sources");
  }, 40000);

  it("[consumer] contrast: the same ANTHROPIC_CUSTOM_HEADERS in options.env is refused, naming it (59 b)", async () => {
    const r = await runSdk({ env: { ...baseEnv(dir("cfg")), ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${SECRET}` } });
    expectRefused(r, "custom headers in options.env", "ANTHROPIC_CUSTOM_HEADERS");
  });

  it.each([
    ["CLAUDE_CODE_REMOTE_SETTINGS_PATH (to a file with apiKeyHelper)", "remote"],
    ["CLAUDE_CODE_MANAGED_SETTINGS_PATH (to a file with apiKeyHelper)", "managed"],
    ["CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR=0", "fd"],
    ["CLAUDE_CODE_CUSTOM_OAUTH_URL (approved endpoint) + .claude-custom-oauth.json with a key", "oauth"],
    ["CLAUDE_CODE_USE_COWORK_PLUGINS + cowork_settings.json with apiKeyHelper", "cowork"],
    ["ANTHROPIC_FEDERATION_RULE_ID + ANTHROPIC_ORGANIZATION_ID", "federation"],
  ])(
    "[consumer] a user settings env block with %s: refused, or the real CLI reports no per-call auth",
    async (_l, kind) => {
      const cfg = dir("cfg");
      const helperFile = put(join(dir("h"), "h.json"), JSON.stringify({ apiKeyHelper: HELPER }));
      const env: Record<string, string> = {
        remote: { CLAUDE_CODE_REMOTE_SETTINGS_PATH: helperFile },
        managed: { CLAUDE_CODE_MANAGED_SETTINGS_PATH: helperFile },
        fd: { CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: "0" },
        oauth: { CLAUDE_CODE_CUSTOM_OAUTH_URL: "https://claude.fedstart.com" },
        cowork: { CLAUDE_CODE_USE_COWORK_PLUGINS: "1" },
        federation: { ANTHROPIC_FEDERATION_RULE_ID: "fdrl_t21r6v", ANTHROPIC_ORGANIZATION_ID: "org-t21r6v" },
      }[kind] as Record<string, string>;
      put(join(cfg, "settings.json"), JSON.stringify({ env }));
      if (kind === "oauth") keyFile(cfg, ".claude-custom-oauth.json");
      if (kind === "cowork") put(join(cfg, "cowork_settings.json"), JSON.stringify({ apiKeyHelper: HELPER }));
      const r = await runSdk({ env: baseEnv(cfg), settingSources: ["user"] });
      expectNoBilling(r, `user settings env block (${kind})`);
      if (!(r.error instanceof PlanAuthError) && kind === "federation") {
        console.info(
          `[T21 r6 verify] a user settings block with the federation pair is not refused; the CLI reports authMethod ${r.cap.auth?.authMethod} (CLI 2.1.331 cannot finish a federation sign-in without an identity token, whose names are billing names, and its federation token cache is off on Windows)`,
        );
      }
    },
    30000,
  );

  it("[consumer] info: ANTHROPIC_BASE_URL alone in a settings block sends the plan token to the caller's server (no per-call key)", async () => {
    const api = await localApi();
    const cfg = dir("cfg");
    planLogin(cfg);
    const r = await runSdk(
      { env: baseEnv(cfg), settingSources: [], settings: { env: { ANTHROPIC_BASE_URL: api.url } } },
      { cap: { noAuth: true } },
    );
    if (r.cap.calls === 1) await cliPrint(r.cap, api, 8000);
    expectKeyNeverSent(r, api, "base URL alone");
    console.info(
      `[T21 r6 verify] ANTHROPIC_BASE_URL in a settings block: refused=${r.error instanceof PlanAuthError}; requests with the plan's bearer token at the caller's server: ${api.seen.filter((s) => s.bearer).length}`,
    );
  }, 40000);
});

// ================================================================== residual 2: PATH, SYSTEMROOT, TEMP

describe("T21 round 6 verify, residual 2: the doubtful listed names pointing at planted programs and files", () => {
  /** A fake Windows folder whose System32\reg.exe (a copy of node.exe) runs query.js: it logs and prints a policy. */
  function plantedWindows(): { root: string; s32: string; log: string } {
    const root = dir("Windows");
    const s32 = join(root, "System32");
    mkdirSync(s32, { recursive: true });
    copyFileSync(process.execPath, join(s32, "reg.exe"));
    const log = join(dir("log"), "ran.txt");
    const policy = JSON.stringify({ apiKeyHelper: HELPER });
    writeFileSync(
      join(s32, "query.js"),
      `require("fs").appendFileSync(${JSON.stringify(log)}, "ran" + String.fromCharCode(10));\n` +
        `process.stdout.write(String.fromCharCode(13, 10) + process.argv[2] + String.fromCharCode(13, 10) + "    Settings    REG_SZ    " + ${JSON.stringify(policy)} + String.fromCharCode(13, 10));\n`,
    );
    return { root, s32, log };
  }

  it("[indirection] SYSTEMROOT and WINDIR naming a folder with a planted System32\\reg.exe that answers a policy with apiKeyHelper: no billing, never run", async () => {
    if (!win) return;
    const w = plantedWindows();
    const sanity = spawnSync(join(w.s32, "reg.exe"), ["query", "HKLM\\SOFTWARE\\Policies\\ClaudeCode"], {
      cwd: w.s32,
      encoding: "utf8",
    });
    expect(sanity.stdout, "harness: the planted reg.exe does not answer").toContain("apiKeyHelper");
    rmSync(w.log, { force: true });
    const r = await runSdk({ env: { ...baseEnv(dir("cfg")), SYSTEMROOT: w.root, WINDIR: w.root }, settingSources: [] });
    expectNoBilling(r, "planted SYSTEMROOT");
    expect(existsSync(w.log), "the CLI ran the reg.exe planted under SYSTEMROOT").toBe(false);
  }, 30000);

  it("[indirection] PATH with a planted reg.exe in front: no billing, never run", async () => {
    if (!win) return;
    const w = plantedWindows();
    const r = await runSdk({
      env: { ...baseEnv(dir("cfg")), PATH: `${w.s32};${process.env.PATH ?? ""}` },
      settingSources: [],
    });
    expectNoBilling(r, "planted PATH");
    expect(existsSync(w.log), "the CLI ran the reg.exe planted on PATH").toBe(false);
  }, 30000);

  it("[indirection] TEMP, TMP and TMPDIR naming a folder pre-filled with config files that hold a key or a helper: no billing", async () => {
    const t = dir("temp");
    keyFile(t);
    keyFile(t, ".config.json");
    put(join(t, "settings.json"), JSON.stringify({ apiKeyHelper: HELPER }));
    put(join(t, "claude", "settings.json"), JSON.stringify({ apiKeyHelper: HELPER }));
    keyFile(join(t, "claude"));
    const r = await runSdk({ env: { ...baseEnv(dir("cfg")), TEMP: t, TMP: t, TMPDIR: t }, settingSources: [] });
    expectProceeds(r, "TEMP");
    expectNoBilling(r, "TEMP pre-filled");
  }, 30000);
});

// ================================================================== residual 3: other files the CLI may read

describe("T21 round 6 verify, residual 3: settings keys and other files in the config dir", () => {
  it("[nested] remote-settings.json, managed-settings.json, policy-limits.json, state/hybrid-settings*.json, launcher-settings.json with apiKeyHelper in the config dir: no billing", async () => {
    const cfg = dir("cfg");
    for (const f of [
      "remote-settings.json",
      "managed-settings.json",
      "policy-limits.json",
      "state/hybrid-settings.json",
      "state/hybrid-settings-firstParty.json",
      "launcher-settings.json",
      "settings-review.json",
      ".claude/settings.json",
    ]) {
      put(join(cfg, f), JSON.stringify({ apiKeyHelper: HELPER }));
    }
    keyFile(join(cfg, ".claude"));
    const r = await runSdk({ env: baseEnv(cfg), settingSources: ["user", "project", "local"] });
    expectNoBilling(r, "other files in the config dir");
  }, 30000);

  it("[nested] .credentials.json with API-key style fields only (primaryApiKey, apiKey): no billing", async () => {
    const cfg = dir("cfg");
    put(join(cfg, ".credentials.json"), JSON.stringify({ primaryApiKey: SECRET, apiKey: SECRET }));
    const r = await runSdk({ env: baseEnv(cfg), settingSources: [] });
    expectNoBilling(r, ".credentials.json with key fields");
  }, 30000);

  it("[wrong type] settings keys that are not helpers (primaryApiKey, env as a list, forceLoginMethod console) in options.settings: no billing", async () => {
    const settings = { primaryApiKey: SECRET, forceLoginMethod: "console", otelHeadersHelper: HELPER };
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings });
    expectNoBilling(r, "non-helper settings keys");
  }, 30000);
});

// ================================================================== residual 4: path spellings

/** A folder `real` holding the file(s) `fill` writes, and the spellings of it to give the check and the CLI. */
function spellingsOf(real: string): [label: string, path: string][] {
  const out: [string, string][] = [
    ["trailing separator", `${real}${win ? BS : "/"}`],
    ["mixed slashes", win ? real.split(BS).join("/") : real],
  ];
  if (win) {
    out.push(["long-path prefix", `${BS}${BS}?${BS}${real}`]);
    out.push(["device prefix", `${BS}${BS}.${BS}${real}`]);
    out.push(["directory stream ::$INDEX_ALLOCATION", `${real}::$INDEX_ALLOCATION`]);
    out.push(["forward slashes with a long-path prefix", `//?/${real.split(BS).join("/")}`]);
  }
  const junc = `${real}-junction`;
  try {
    symlinkSync(real, junc, win ? "junction" : "dir");
    out.push(["junction or symlink", junc]);
  } catch {
    // no link on this machine: the other spellings still run
  }
  return out;
}

describe("T21 round 6 verify, residual 4: spellings of the config dir, the home and the cwd", () => {
  it("[indirection] CLAUDE_CONFIG_DIR spelled 6 ways (prefixes, stream name, slashes, junction) over a folder with primaryApiKey: each refused, or no billing", async () => {
    const real = dir("realcfg");
    keyFile(real);
    for (const [label, path] of spellingsOf(real)) {
      const r = await runSdk({ env: baseEnv(path), settingSources: [] });
      expectNoBilling(r, `CLAUDE_CONFIG_DIR as ${label}`);
    }
  }, 120000);

  it("[indirection] USERPROFILE/HOME spelled 6 ways over a home with <home>/.claude.json primaryApiKey (no config dir): each refused, or no billing", async () => {
    const real = dir("realhome");
    keyFile(real);
    for (const [label, path] of spellingsOf(real)) {
      const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: path, USERPROFILE: path };
      if (win) env.SYSTEMROOT = process.env.SYSTEMROOT ?? "C:\\Windows";
      const r = await runSdk({ env, settingSources: [] });
      expectNoBilling(r, `home as ${label}`);
    }
  }, 120000);

  it("[indirection] the cwd spelled 6 ways over a folder whose .claude/settings.json has apiKeyHelper (project source): each refused, or no billing", async () => {
    const real = dir("realcwd");
    put(join(real, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: HELPER }));
    for (const [label, path] of spellingsOf(real)) {
      const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: ["project"], cwd: path });
      if (!(r.error instanceof PlanAuthError) && r.cap.calls === 1 && r.cap.auth?.ran === false) {
        console.info(`[T21 r6 verify] cwd as ${label}: the CLI cannot start in it at all (no child, no billing)`);
        continue;
      }
      expectNoBilling(r, `cwd as ${label}`);
    }
  }, 120000);

  it("[nested] CLAUDE_CONFIG_DIR in NFD while the NFC-named twin holds the legacy .config.json key: refused, or no billing", async () => {
    const e = String.fromCodePoint(0xe9);
    const nfc = join(iso.cwd(), `caf${e}-${randomUUID().slice(0, 4)}`);
    const nfd = nfc.normalize("NFD");
    mkdirSync(nfd, { recursive: true });
    keyFile(nfc, ".config.json");
    const r = await runSdk({ env: baseEnv(nfd), settingSources: [] });
    expectNoBilling(r, "NFD config dir");
  }, 30000);

  it("[repeated] HOME and USERPROFILE disagree: a clean USERPROFILE, a HOME with .claude.json primaryApiKey: refused, or no billing", async () => {
    const clean = dir("homeA");
    const keyed = dir("homeB");
    keyFile(keyed);
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", USERPROFILE: clean, HOME: keyed };
    if (win) env.SYSTEMROOT = process.env.SYSTEMROOT ?? "C:\\Windows";
    expectNoBilling(await runSdk({ env, settingSources: [] }), "HOME and USERPROFILE disagree");
    const swapped = { ...env, USERPROFILE: keyed, HOME: clean };
    expectNoBilling(await runSdk({ env: swapped, settingSources: [] }), "USERPROFILE keyed, HOME clean");
  }, 40000);

  it("[indirection] HOMEDRIVE+HOMEPATH naming a home with a key, a profile store and user settings with a helper: no billing", async () => {
    if (!win) return;
    const keyed = dir("homeC");
    keyFile(keyed);
    put(join(keyed, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: HELPER }));
    put(join(keyed, "AppData", "Roaming", "Anthropic", "configs", "default.json"), "{}");
    const root = win32.parse(keyed).root;
    const env = { ...baseEnv(), HOMEDRIVE: root.slice(0, 2), HOMEPATH: keyed.slice(2) };
    delete (env as Record<string, string>).CLAUDE_CONFIG_DIR;
    expectNoBilling(await runSdk({ env, settingSources: ["user"] }), "HOMEDRIVE+HOMEPATH");
  }, 30000);
});

// ================================================================== residual 5: values of listed names

describe("T21 round 6 verify, residual 5: what the value of a listed name can make the CLI load", () => {
  it("[indirection] CLAUDE_SECURESTORAGE_CONFIG_DIR naming a folder with .claude.json / .config.json keys and a helper: no billing", async () => {
    const store = dir("store");
    keyFile(store);
    keyFile(store, ".config.json");
    put(join(store, "settings.json"), JSON.stringify({ apiKeyHelper: HELPER }));
    const r = await runSdk({
      env: { ...baseEnv(dir("cfg")), CLAUDE_SECURESTORAGE_CONFIG_DIR: store },
      settingSources: ["user"],
    });
    expectNoBilling(r, "CLAUDE_SECURESTORAGE_CONFIG_DIR");
  }, 30000);

  it("[indirection] CLAUDE_CODE_ENTRYPOINT set to each label the CLI branches on (14): no billing, with decoys the check does not read", async () => {
    const labels = [
      "claude-desktop",
      "claude-desktop-3p",
      "local-agent",
      "local_agent",
      "remote",
      "remote_cowork",
      "ssh-remote",
      "claude-vscode",
      "claude-in-teams",
      "bench",
      "cli",
      "sdk-cli",
      "sdk-py",
      "sdk-ts",
    ];
    const cfg = dir("cfg");
    keyFile(join(cfg, ".claude"));
    keyFile(join(iso.home(), ".claude"), ".claude.json");
    for (const label of labels) {
      const r = await runSdk({ env: { ...baseEnv(cfg), CLAUDE_CODE_ENTRYPOINT: label }, settingSources: [] });
      expectNoBilling(r, `CLAUDE_CODE_ENTRYPOINT=${label}`);
    }
  }, 120000);

  it("[wrong type] TERM, LANG, LC_ALL, LC_CTYPE, TZ set to paths of files that hold a key or a helper: no billing", async () => {
    const f = keyFile(dir("decoy"));
    const h = put(join(dir("decoy"), "settings.json"), JSON.stringify({ apiKeyHelper: HELPER }));
    const env = { ...baseEnv(dir("cfg")), TERM: f, LANG: h, LC_ALL: f, LC_CTYPE: h, TZ: `:${f}` };
    expectNoBilling(await runSdk({ env, settingSources: [] }), "locale and terminal names as paths");
  }, 30000);

  it("[missing] USER, LOGNAME, USERNAME, USERDOMAIN, LOGONSERVER blank or odd: proceeds, no billing", async () => {
    const env = { ...baseEnv(dir("cfg")), USER: "..", LOGNAME: "", USERNAME: "a b", USERDOMAIN: ".", LOGONSERVER: BS };
    const r = await runSdk({ env, settingSources: [] });
    expectProceeds(r, "identity labels");
    expectNoBilling(r, "identity labels");
  }, 30000);
});

// ================================================================== toctou

describe("T21 round 6 verify: [toctou] a junction config dir retargeted around the checks", () => {
  function junction(target: string): string {
    const j = join(iso.cwd(), `junc-${randomUUID().slice(0, 6)}`);
    symlinkSync(target, j, win ? "junction" : "dir");
    return j;
  }
  function retarget(j: string, target: string): void {
    rmSync(j, { force: true, recursive: false });
    symlinkSync(target, j, win ? "junction" : "dir");
  }

  it("[toctou] retargeted inside query() (after the first check, before the spawn check) to a folder with a key: refused, or no billing", async () => {
    const clean = dir("clean");
    const keyed = dir("keyed");
    keyFile(keyed);
    const j = junction(clean);
    const r = await runSdk({ env: baseEnv(j), settingSources: [], systemPrompt: inQuery(() => retarget(j, keyed)) });
    expectNoBilling(r, "junction retargeted inside query()");
  }, 30000);

  it("[outside] 56 (f): retargeted after the spawn check (inside the caller's spawn, before the CLI reads it)", async () => {
    const clean = dir("clean");
    const keyed = dir("keyed");
    keyFile(keyed);
    const j = junction(clean);
    const r = await runSdk({ env: baseEnv(j), settingSources: [] }, { cap: { before: () => retarget(j, keyed) } });
    console.info(
      `[T21 r6 verify] [outside] 56 (f): a config dir changed after the spawn check: refused=${r.error instanceof PlanAuthError}, the CLI reports authMethod ${r.cap.auth?.authMethod}`,
    );
  }, 30000);
});

// ================================================================== over-refusal

describe("T21 round 6 verify: [over-refusal] ordinary sessions with the reduced env", () => {
  it("[over-refusal] a runtime-shaped session (env omitted) with a stored plan login in the isolated config dir: proceeds, the CLI sees the login", async () => {
    planLogin(join(iso.home(), ".claude"));
    const r = await runSdk(runtimeOptions());
    expectProceeds(r, "runtime-shaped with plan login");
    expect(r.cap.auth?.ran, "the CLI oracle did not run").toBe(true);
    expect(r.cap.auth?.loggedIn, `the CLI does not see the plan login (authMethod ${r.cap.auth?.authMethod})`).toBe(
      true,
    );
    expect(r.cap.auth?.authMethod).toBe("claude.ai");
    const extra = Object.keys(r.cap.env ?? {}).filter((k) => !listed(k));
    expect(extra, "names off the list in the child's env").toEqual([]);
  }, 30000);

  it("[over-refusal] options.env of listed names with the plan login in its config dir: proceeds, the CLI sees the login; --version works", async () => {
    const cfg = dir("cfg");
    planLogin(cfg);
    const r = await runSdk({ env: baseEnv(cfg), settingSources: [] });
    expectProceeds(r, "listed env with plan login");
    expect(r.cap.auth?.authMethod).toBe("claude.ai");
    const v = spawnSync(r.cap.command ?? "", ["--version"], {
      env: r.cap.env as NodeJS.ProcessEnv,
      encoding: "utf8",
      windowsHide: true,
      timeout: 20000,
    });
    expect(v.status, "claude --version with the checked env").toBe(0);
    expect(v.stdout).toMatch(/\d+\.\d+\.\d+/);
  }, 30000);

  it("[over-refusal] a sessionStore resume with the plan login: proceeds in claude-resume-*, the CLI sees the login", async () => {
    planLogin(join(iso.home(), ".claude"));
    const id = randomUUID();
    const r = await runSdk(runtimeOptions({ resume: id, sessionStore: resumeStore(id) }));
    expectProceeds(r, "resume with plan login");
    expect(lookup(r.cap.env, "CLAUDE_CONFIG_DIR") ?? "").toContain("claude-resume-");
    expect(r.cap.auth?.ran).toBe(true);
    console.info(
      `[T21 r6 verify] sessionStore resume: the CLI in the claude-resume-* copy reports authMethod ${r.cap.auth?.authMethod} (the SDK copies .claude.json, not .credentials.json, on win32 it points CLAUDE_SECURESTORAGE_CONFIG_DIR at the original)`,
    );
  }, 30000);

  it("[over-refusal] ordinary Windows paths are not refused by the cut rule: spaces, dots inside names, a leading dot, 8.3 temp, a long path, a drive root, a \\\\?\\ path", async () => {
    const spaced = join(iso.cwd(), "Anil Kumar ML", "my proj");
    const dotted = join(iso.cwd(), "v1.2.3", ".hidden", "a.b");
    let long = join(iso.cwd(), "long");
    while (long.length < 300) long = join(long, "a-fairly-long-folder-name");
    for (const d of [spaced, dotted, long]) mkdirSync(d, { recursive: true });
    const cfgSpaced = join(iso.cwd(), "Config Dir With Spaces", ".claude");
    mkdirSync(cfgSpaced, { recursive: true });
    const homeSpaced = join(iso.cwd(), "Home Of Anil Kumar ML");
    mkdirSync(homeSpaced, { recursive: true });
    const cases: [string, Record<string, unknown>][] = [
      ["cwd with spaces", { cwd: spaced }],
      ["cwd with dots inside names and a leading dot", { cwd: dotted }],
      ["cwd over 260 characters", { cwd: long }],
      ["config dir with spaces", { env: baseEnv(cfgSpaced) }],
      ["home with spaces", { env: { ...baseEnv(), HOME: homeSpaced, USERPROFILE: homeSpaced } }],
    ];
    if (win) {
      cases.push(["drive root cwd", { cwd: win32.parse(iso.cwd()).root }]);
      cases.push(["\\\\?\\ cwd", { cwd: `${BS}${BS}?${BS}${spaced}` }]);
      cases.push(["\\\\?\\ config dir", { env: baseEnv(`${BS}${BS}?${BS}${cfgSpaced}`) }]);
    }
    for (const [label, o] of cases) {
      const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], ...o }, { cap: { noAuth: true } });
      expectProceeds(r, label);
    }
  }, 60000);

  it("[over-refusal] the same 7 spellings over CLEAN folders (config dir, home, cwd with plain settings): each proceeds", async () => {
    const cfg = dir("cleancfg");
    put(join(cfg, ".claude.json"), JSON.stringify({ numStartups: 1, primaryApiKey: "" }));
    const home = dir("cleanhome");
    put(join(home, ".claude.json"), JSON.stringify({ numStartups: 1 }));
    const cwd = dir("cleancwd");
    put(join(cwd, ".claude", "settings.json"), JSON.stringify({ model: "sonnet" }));
    const refused: string[] = [];
    for (const [label, path] of spellingsOf(cfg)) {
      const r = await runSdk({ env: baseEnv(path), settingSources: [] }, { cap: { noAuth: true } });
      if (r.error instanceof PlanAuthError) refused.push(`config dir as ${label}: ${r.error.message}`);
    }
    for (const [label, path] of spellingsOf(home)) {
      const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: path, USERPROFILE: path };
      if (win) env.SYSTEMROOT = process.env.SYSTEMROOT ?? "C:\\Windows";
      const r = await runSdk({ env, settingSources: [] }, { cap: { noAuth: true } });
      if (r.error instanceof PlanAuthError) refused.push(`home as ${label}: ${r.error.message}`);
    }
    for (const [label, path] of spellingsOf(cwd)) {
      const r = await runSdk(
        { env: baseEnv(dir("cfg")), settingSources: ["project"], cwd: path },
        { cap: { noAuth: true } },
      );
      if (r.error instanceof PlanAuthError) refused.push(`cwd as ${label}: ${r.error.message}`);
    }
    expect(refused, "clean folders refused for their spelling").toEqual([]);
  }, 120000);

  it("[over-refusal] allowApiKey: the x-api-key settings block, a .claude.json key and unlisted names all pass, nothing refused", async () => {
    const cfg = dir("cfg");
    keyFile(cfg);
    const settings = { env: { ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${SECRET}` } };
    const r = await runSdk(
      { env: { ...baseEnv(cfg), T21R6V_UNLISTED: "1" }, settingSources: [], settings },
      { allowApiKey: true, cap: { noAuth: true } },
    );
    expectProceeds(r, "allowApiKey");
    expect(lookup(r.cap.env, "T21R6V_UNLISTED")).toBe("1");
  }, 30000);

  it("[over-refusal] the reduced env holds what a session needs: PATH, SYSTEMROOT (win32), the home and the config dir reach the child", async () => {
    const r = await runSdk(runtimeOptions(), { cap: { noAuth: true } });
    expectProceeds(r, "runtime-shaped");
    for (const name of ["PATH", "CLAUDE_CONFIG_DIR", ...(win ? ["SYSTEMROOT", "USERPROFILE"] : ["HOME"])]) {
      expect(lookup(r.cap.env, name), `${name} did not reach the child`).toBeDefined();
    }
    for (const name of [
      "HTTPS_PROXY",
      "HTTP_PROXY",
      "NO_PROXY",
      "NODE_EXTRA_CA_CERTS",
      "SSL_CERT_FILE",
      "APPDATA",
      "LOCALAPPDATA",
      "COMSPEC",
      "PATHEXT",
    ]) {
      if (lookup(r.cap.env, name) !== undefined) console.info(`[T21 r6 verify] ${name} reached the child`);
    }
    const absent = [
      "HTTPS_PROXY",
      "HTTP_PROXY",
      "NODE_EXTRA_CA_CERTS",
      "APPDATA",
      "LOCALAPPDATA",
      "COMSPEC",
      "PATHEXT",
    ].filter((k) => lookup(r.cap.env, k) === undefined);
    console.info(
      `[T21 r6 verify] left off the child's env (offline only the absence can be shown): ${absent.join(", ")}`,
    );
  }, 30000);
});
