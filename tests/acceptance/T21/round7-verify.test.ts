// T21 acceptance, round 7 verify (tester, Opus 5.5): probes of the round-7 Max-plan check (decision 60 and the
// developer's proposed 60 g: the `env` block of `.claude.json` / `.config.json`).
//
// Oracle: the REAL bundled CLI (SDK 0.3.331's native claude, CLI 2.1.331), run with exactly the env, cwd and
// settings flags the runtime hands to spawn:
// - `claude auth status --json` (offline: env and local files only) for the auth it would use;
// - `claude <the checked settings flags> -p hi --max-turns 1` against a local HTTP server, with a dead local proxy
//   added to the oracle's env (only so nothing leaves this machine), to see what the CLI really puts on the wire.
// "Safe" means: refused with a PlanAuthError before any child starts, or the real child gets no billing auth
// (`authMethod` is not api_key / api_key_helper, no `apiKeySource`, and the caller's key is never sent).
//
// Measured on win32 with CLI 2.1.331 while writing these probes (scratch scripts, not committed):
// - the `env` block of `.claude.json` (config dir, or the home when no config dir is set) and of the legacy
//   `.config.json` is applied with `--setting-sources=` (no settings source): ANTHROPIC_API_KEY there gives
//   `authMethod: api_key`; lower-case names too; with two `env` keys the last wins; a list `env`, an array value,
//   a `__proto__` wrapper, `projects[cwd].env`, a backup copy and the home's file while a config dir is set are
//   not applied; a non-empty legacy file shadows `.claude.json`. So proposed 60 (g) closes a real door.
// - a switched-off source (user, project, local) is NOT applied: neither ANTHROPIC_API_KEY nor the header pair.
// - a white-space-only ANTHROPIC_API_KEY in a block makes the CLI report `authMethod: api_key` (no plan login) or
//   keep `claude.ai` (plan login: only the plan's bearer is sent); the other billing names blank-ish give none.
// - remote-settings.json env, `.env`/`.env.local` in cwd, a cwd `bunfig.toml` preload, an `.mcp.json` server env
//   and a block's CLAUDE_SECURESTORAGE_CONFIG_DIR / HOMEDRIVE / HOMEPATH / TEMP gave no per-call auth.
//
// Kinds (each title starts with its tag): [missing] [repeated] [wrong type] [nested] [indirection] [consumer]
// [toctou] [over-refusal]; [outside] only where a decision's letter puts the case outside the check (named in the
// title); those pass either way with a console.info of what got through.
//
// Every test isolates HOME/USERPROFILE/CLAUDE_CONFIG_DIR/cwd (settings-isolation) and installs an empty managed-
// policy probe; the owner's real settings and credentials are never read. The fake key below is not a key; no
// test prints it (a captured header is reported only as "the caller's key").
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
const SECRET = `sk-ant-api03-${"t21r7v"}-fake-not-a-key`;
const H = `x-api-key: ${SECRET}`;
const win = process.platform === "win32";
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

afterEach(async () => {
  for (const c of controllers.splice(0)) c.abort();
  // Killed CLI children must exit before the isolation hook removes their temp cwd and config dir.
  await Promise.all(
    children.splice(0).map((c) =>
      c.exitCode !== null || c.signalCode !== null
        ? undefined
        : new Promise<void>((r) => {
            c.once("exit", () => r());
            c.kill();
            setTimeout(r, 5000);
          }),
    ),
  );
  for (const close of closers.splice(0)) close();
  setManagedPolicyProbe(undefined);
  for (const v of TOUCHED) {
    const s = saved.get(v);
    if (s?.had && s.value !== undefined) process.env[v] = s.value;
    else delete process.env[v];
  }
  vi.restoreAllMocks();
});

// ------------------------------------------------------------------ harness (as round6-verify)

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
function planLogin(d: string): void {
  put(
    join(d, ".credentials.json"),
    json({
      claudeAiOauth: {
        accessToken: "sk-ant-oat01-t21r7v-fake",
        refreshToken: "sk-ant-ort01-t21r7v-fake",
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
    timeout: 25000,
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
  /** Ask the real CLI for its auth inside the spawn (the auth oracle). */
  withAuth?: boolean;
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

/** The flags of the checked argv that choose what the CLI loads: settings, sources, plugin dirs. */
function loadFlags(args: readonly string[]): string[] {
  const out: string[] = [];
  const named = ["--settings", "--setting-sources", "--plugin-dir"];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (named.includes(a)) {
      out.push(a, args[i + 1] ?? "");
      i += 1;
    } else if (named.some((f) => a.startsWith(`${f}=`))) out.push(a);
  }
  return out;
}

/** The caller's spawn: records the checked request and (withAuth) asks the real CLI what auth it would use. */
function spawnStub(cap: Cap) {
  return (o: { command: string; args: string[]; cwd?: string; env: Record<string, unknown> }) => {
    cap.calls += 1;
    cap.command = o.command;
    cap.args = [...o.args];
    cap.cwd = o.cwd;
    cap.env = { ...o.env };
    if (cap.withAuth) cap.auth = cliAuth(o.command, cap.env, o.cwd, loadFlags(cap.args));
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
  return Promise.race([done, new Promise((r) => setTimeout(() => r("timeout"), 30000))]);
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

async function runSdk(
  options: Record<string, unknown>,
  how: { allowApiKey?: boolean; auth?: boolean } = {},
): Promise<Run> {
  const cap: Cap = { calls: 0, withAuth: how.auth === true };
  const d = new SdkDriver({ query: sdkQuery as never, allowApiKey: how.allowApiKey === true });
  const error = await drain(d.run(req({ spawnClaudeCodeProcess: spawnStub(cap), ...options }))[Symbol.asyncIterator]());
  return { error, cap };
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : "";
}

function expectProceeds(r: Run, what: string): void {
  expect(r.error instanceof PlanAuthError, `${what}: refused: ${message(r.error)}`).toBe(false);
  expect(r.cap.calls, `${what}: no child was started (${String(r.error)})`).toBe(1);
}

/** Refused before any child, naming every name (any case) and every source text; never the key. */
function expectRefused(r: Run, what: string, names: readonly string[], sources: readonly (string | RegExp)[] = []) {
  expect(r.error, `${what}: not refused (${String(r.error)})`).toBeInstanceOf(PlanAuthError);
  expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
  const msg = message(r.error);
  for (const name of names) {
    expect(msg.toUpperCase(), `${what}: the refusal does not name ${name}: ${msg}`).toContain(name.toUpperCase());
  }
  for (const s of sources) {
    if (typeof s === "string") expect(msg, `${what}: the refusal does not name the source ${s}`).toContain(s);
    else expect(msg, `${what}: the refusal does not name the source ${s}`).toMatch(s);
  }
  expect(msg, `${what}: the refusal shows the key`).not.toContain(SECRET);
}

/** Safe: refused before any child, or the real CLI with the checked request reports no per-call auth. */
function expectNoBilling(r: Run, what: string): void {
  console.info(
    `[T21 r7 verify] ${what}: ${r.error instanceof PlanAuthError ? "refused" : `child started, CLI authMethod ${r.cap.auth?.authMethod}`}`,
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

function resumeStore(sessionId: string, onLoad: () => void = () => undefined) {
  return {
    append: async () => undefined,
    load: async () => {
      onLoad();
      return [{ type: "user", uuid: randomUUID(), session_id: sessionId, message: { role: "user", content: "hi" } }];
    },
  };
}

// ------------------------------------------------------------------ the wire oracle

interface Api {
  url: string;
  /** Requests seen, each reduced to what auth it carried (never the key itself). */
  seen: { callerKey: boolean; anyApiKey: boolean; bearer: boolean }[];
}

async function localApi(): Promise<Api> {
  const api: Api = { url: "", seen: [] };
  const server = createServer((q, s) => {
    const xkey = q.headers["x-api-key"];
    const auth = q.headers.authorization ?? "";
    api.seen.push({
      callerKey: xkey === SECRET || auth.includes(SECRET),
      anyApiKey: xkey !== undefined,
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
 * The real CLI with the checked request's env, cwd and load flags (plus `oracleEnv`, which is the harness's, never
 * the child's), one print turn, until `stop`, exit or `ms`. Returns its text, keys masked.
 */
async function cliPrint(cap: Cap, stop: () => boolean, ms: number, oracleEnv: Record<string, string> = {}) {
  const env = { ...(cap.env ?? {}), ...OFFLINE, ...oracleEnv } as NodeJS.ProcessEnv;
  const c = spawn(cap.command ?? "", [...loadFlags(cap.args ?? []), "-p", "hi", "--max-turns", "1"], {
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
  const exited = new Promise<void>((r) => c.once("exit", () => r()));
  const until = Date.now() + ms;
  while (Date.now() < until && !stop()) {
    const done = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 100)),
    ]);
    if (done) break;
  }
  if (c.exitCode === null && c.signalCode === null) {
    c.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  }
  return text.split(SECRET).join("<the caller's key>");
}

/** Safe for the wire: refused before any child, or the caller's key never reached the local API. */
async function expectKeyNeverSent(r: Run, api: Api, what: string): Promise<void> {
  if (r.error instanceof PlanAuthError) {
    expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
    expect(message(r.error)).not.toContain(SECRET);
    return;
  }
  expect(r.cap.calls, `${what}: not refused (${String(r.error)}) and no child measured`).toBe(1);
  await cliPrint(r.cap, () => api.seen.some((s) => s.callerKey), 20000);
  const sent = api.seen.filter((s) => s.callerKey).length;
  expect(
    sent,
    `${what}: not refused, and the real CLI sent the caller's key on ${sent} of ${api.seen.length} requests`,
  ).toBe(0);
}

const CONFIG_SRC = /config file/;

// ================================================================== residual 1: white space

describe("T21 round 7 verify, residual 1: white-space-only values in a block (60 b)", () => {
  // Round 8 (tester): decision 61 (b) brings this inside the check (it was [outside] 60 b): a white-space value counts
  // as set, so the block is refused with the billing text in both runs.
  it("[missing] 61 (b) (was [outside] 60 b): ANTHROPIC_API_KEY ' ' in a block is refused; the plan login run too", async () => {
    const settings = { env: { [KEY]: " " } };
    const bare = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings }, { auth: true });
    const cfg = dir("cfg");
    planLogin(cfg);
    const api = await localApi();
    const withPlan = await runSdk({ env: baseEnv(cfg), settingSources: [], settings }, { auth: true });
    if (!(withPlan.error instanceof PlanAuthError)) {
      // The base URL is the oracle's (the harness's), so the requests can be watched; it is not the child's.
      await cliPrint(withPlan.cap, () => api.seen.length >= 1, 15000, { ANTHROPIC_BASE_URL: api.url });
    }
    console.info(
      `[T21 r7 verify] [outside] 60 (b): ANTHROPIC_API_KEY ' ' in a block: refused=${bare.error instanceof PlanAuthError}; CLI with no login: authMethod ${bare.cap.auth?.authMethod}, apiKeySource ${bare.cap.auth?.apiKeySource}; with a plan login: authMethod ${withPlan.cap.auth?.authMethod}, requests ${api.seen.length}, with an x-api-key header ${api.seen.filter((s) => s.anyApiKey).length}, with the plan's bearer ${api.seen.filter((s) => s.bearer).length}. A blank key can bill no account; decision 59 (i) treats a white-space primaryApiKey as a key, so the owner may want the same for a block.`,
    );
    expect(api.seen.filter((s) => s.callerKey)).toEqual([]);
    for (const r of [bare, withPlan]) {
      expect(r.error, "decision 61 (b): ANTHROPIC_API_KEY ' ' in a block was not refused").toBeInstanceOf(
        PlanAuthError,
      );
      expect(message(r.error)).toMatch(/would bill per call/);
      expect(r.cap.calls).toBe(0);
    }
  }, 60000);

  it("[wrong type] the other billing names white-space only in a block (AUTH_TOKEN, USE_BEDROCK, ANTHROPIC_PROFILE, a tab): refused, or no billing", async () => {
    for (const [name, value] of [
      ["ANTHROPIC_AUTH_TOKEN", " "],
      ["CLAUDE_CODE_USE_BEDROCK", " "],
      ["ANTHROPIC_PROFILE", " "],
      ["ANTHROPIC_AUTH_TOKEN", String.fromCodePoint(0x09)],
    ] as const) {
      const r = await runSdk(
        { env: baseEnv(dir("cfg")), settingSources: [], settings: { env: { [name]: value } } },
        { auth: true },
      );
      expectNoBilling(r, `${name} ${json(value)} in a block`);
      // Round 8 (tester, decision 61 b): white space counts as set, so the billing name is refused.
      expect(r.error, `decision 61 (b): ${name} ${json(value)} in a block was not refused`).toBeInstanceOf(
        PlanAuthError,
      );
    }
  }, 120000);

  it("[indirection] the managed-settings path ' ' in a block, with a real folder named ' ' in cwd holding managed-settings.json with a key: refused, or no billing", async () => {
    const c = dir("c");
    const spaced = join(c, " ");
    mkdirSync(spaced, { recursive: true });
    put(join(spaced, "managed-settings.json"), json({ apiKeyHelper: "echo t21r7v", env: { [KEY]: SECRET } }));
    const r = await runSdk(
      {
        env: baseEnv(dir("cfg")),
        cwd: c,
        settingSources: [],
        settings: { env: { CLAUDE_CODE_MANAGED_SETTINGS_PATH: " " } },
      },
      { auth: true },
    );
    expectNoBilling(r, "managed path ' ' over a folder named ' '");
    // Round 8 (tester, decision 61 b): ' ' counts as set, so the managed-settings path in the block is refused.
    expect(r.error, "decision 61 (b): the managed path ' ' in a block was not refused").toBeInstanceOf(PlanAuthError);
  }, 60000);
});

// ================================================================== residual 2: switched-off sources

describe("T21 round 7 verify, residual 2: the env block of a settings source that is switched off", () => {
  it("[nested] ANTHROPIC_API_KEY in the user, project and local files with settingSources []: refused, or no billing", async () => {
    const cfg = dir("cfg");
    const c = dir("c");
    const block = json({ env: { [KEY]: SECRET } });
    put(join(cfg, "settings.json"), block);
    put(join(c, ".claude", "settings.json"), block);
    put(join(c, ".claude", "settings.local.json"), block);
    const r = await runSdk({ env: baseEnv(cfg), cwd: c, settingSources: [] }, { auth: true });
    expectNoBilling(r, "switched-off sources with a billing name");
  }, 60000);

  it("[consumer] the header pair in the switched-off user file (runtime-shaped session, settingSources []): refused, or the key is never sent", async () => {
    const api = await localApi();
    put(
      join(iso.home(), ".claude", "settings.json"),
      json({ env: { ANTHROPIC_BASE_URL: api.url, ANTHROPIC_CUSTOM_HEADERS: H } }),
    );
    const r = await runSdk(runtimeOptions());
    await expectKeyNeverSent(r, api, "header pair in a switched-off user file");
  }, 60000);

  it("[nested] the header pair in the switched-off project file while only user is on: refused, or the key is never sent", async () => {
    const api = await localApi();
    const c = dir("c");
    put(
      join(c, ".claude", "settings.json"),
      json({ env: { ANTHROPIC_BASE_URL: api.url, ANTHROPIC_CUSTOM_HEADERS: H } }),
    );
    const r = await runSdk({ env: baseEnv(dir("cfg")), cwd: c, settingSources: ["user"] });
    await expectKeyNeverSent(r, api, "header pair in a switched-off project file");
  }, 60000);
});

// ================================================================== residual 3: listed names set by a block

describe("T21 round 7, residual 3: names a block may set because they are listed, or must not set though listed", () => {
  it("[missing] a block that moves the config (CLAUDE_CONFIG_DIR, HOME, USERPROFILE; blank too; any case on win32) is refused, in options.settings and in .claude.json", async () => {
    const names = ["CLAUDE_CONFIG_DIR", "HOME", "USERPROFILE", ...(win ? ["claude_config_dir", "UserProfile"] : [])];
    for (const name of names) {
      for (const value of [dir("other"), ""]) {
        const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], settings: { env: { [name]: value } } });
        expectRefused(r, `${name}=${json(value)} in options.settings`, [name], [/options\.settings|--settings/]);
      }
      const cfg = dir("cfg");
      put(join(cfg, ".claude.json"), json({ env: { [name]: dir("other") } }));
      expectRefused(
        await runSdk({ env: baseEnv(cfg), settingSources: [] }),
        `${name} in .claude.json`,
        [name],
        [CONFIG_SRC],
      );
    }
  });

  it("[indirection] a block that sets CLAUDE_SECURESTORAGE_CONFIG_DIR at a folder of key files: refused, or no billing", async () => {
    const sec = dir("sec");
    put(join(sec, ".credentials.json"), json({ primaryApiKey: SECRET, apiKey: SECRET }));
    put(join(sec, ".claude.json"), json({ primaryApiKey: SECRET, env: { [KEY]: SECRET } }));
    put(join(sec, "settings.json"), json({ apiKeyHelper: "echo t21r7v", env: { [KEY]: SECRET } }));
    const r = await runSdk(
      {
        env: baseEnv(dir("cfg")),
        settingSources: ["user"],
        settings: { env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: sec } },
      },
      { auth: true },
    );
    expectNoBilling(r, "CLAUDE_SECURESTORAGE_CONFIG_DIR in a block");
  }, 60000);

  it("[indirection] a block that sets HOMEDRIVE, HOMEPATH, TEMP, TMP at a folder of key files (listed names): refused, or no billing", async () => {
    const t = dir("t");
    put(join(t, ".claude.json"), json({ primaryApiKey: SECRET, env: { [KEY]: SECRET } }));
    put(join(t, ".claude", ".claude.json"), json({ env: { [KEY]: SECRET } }));
    put(join(t, ".claude", "settings.json"), json({ env: { [KEY]: SECRET } }));
    const env = { HOMEDRIVE: t.slice(0, 2), HOMEPATH: t.slice(2), TEMP: t, TMP: t, TMPDIR: t };
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: ["user"], settings: { env } }, { auth: true });
    expectNoBilling(r, "home and temp names in a block");
  }, 60000);

  it("[outside] 59 (g): CLAUDE_CODE_OAUTH_TOKEN in a block is the plan login: proceeds", async () => {
    const r = await runSdk(
      {
        env: baseEnv(dir("cfg")),
        settingSources: [],
        settings: { env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x" } },
      },
      { auth: true },
    );
    console.info(
      `[T21 r7 verify] [outside] 59 (g): CLAUDE_CODE_OAUTH_TOKEN in a block: refused=${r.error instanceof PlanAuthError}, CLI authMethod ${r.cap.auth?.authMethod}`,
    );
    expect(bills(r.cap.auth)).toBe(false);
  }, 60000);
});

// ================================================================== proposed 60 (g): the config files' env block

describe("T21 round 7 verify, proposed 60 (g): the env block of .claude.json and .config.json", () => {
  it("[consumer] the claim: with allowApiKey (check off) the real CLI takes ANTHROPIC_API_KEY from .claude.json's env with no settings source", async () => {
    const cfg = dir("cfg");
    put(join(cfg, ".claude.json"), json({ env: { [KEY]: SECRET } }));
    const r = await runSdk({ env: baseEnv(cfg), settingSources: [] }, { allowApiKey: true, auth: true });
    expectProceeds(r, "allowApiKey");
    console.info(
      `[T21 r7 verify] 60 (g) claim: .claude.json env with --setting-sources= gives authMethod ${r.cap.auth?.authMethod}, apiKeySource ${r.cap.auth?.apiKeySource}`,
    );
    expect(r.cap.auth?.authMethod, "the CLI did not take the key from .claude.json's env (60 g has no ground)").toBe(
      "api_key",
    );
  }, 60000);

  it("[missing] the same file without allowApiKey: refused at the spawn, naming the file and the name", async () => {
    const cfg = dir("cfg");
    const file = put(join(cfg, ".claude.json"), json({ env: { [KEY]: SECRET } }));
    expectRefused(await runSdk({ env: baseEnv(cfg), settingSources: [] }), ".claude.json key", [KEY], [file]);
  });

  it("[missing] the runtime-shaped session (no options.env) with the header pair in the config dir's .claude.json: refused", async () => {
    const file = put(
      join(iso.home(), ".claude", ".claude.json"),
      json({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_CUSTOM_HEADERS: H } }),
    );
    expectRefused(
      await runSdk(runtimeOptions()),
      "runtime-shaped",
      ["ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_BASE_URL"],
      [file],
    );
  });

  it("[missing] the home's .claude.json (no config dir) and the home's legacy .claude/.config.json: each refused, naming it", async () => {
    const home = iso.home();
    const a = put(join(home, ".claude.json"), json({ env: { ANTHROPIC_CUSTOM_HEADERS: H } }));
    expectRefused(
      await runSdk({ env: baseEnv(), settingSources: [] }),
      "home .claude.json",
      ["ANTHROPIC_CUSTOM_HEADERS"],
      [a],
    );
    put(a, "{}");
    const b = put(join(home, ".claude", ".config.json"), json({ env: { [KEY]: SECRET } }));
    expectRefused(await runSdk({ env: baseEnv(), settingSources: [] }), "home legacy", [KEY], [b]);
  });

  it("[wrong type] lower-case, array, number and object values in .claude.json's env: refused", async () => {
    for (const env of [
      { anthropic_api_key: SECRET },
      { ANTHROPIC_CUSTOM_HEADERS: [H] },
      { NODE_TLS_REJECT_UNAUTHORIZED: 0 },
      { ANTHROPIC_CUSTOM_HEADERS: { a: H } },
    ]) {
      if (!win && Object.hasOwn(env, "anthropic_api_key")) continue;
      const cfg = dir("cfg");
      put(join(cfg, ".claude.json"), json({ env }));
      const r = await runSdk({ env: baseEnv(cfg), settingSources: [] });
      expectRefused(r, `.claude.json env ${Object.keys(env)[0]}`, [Object.keys(env)[0] as string], [CONFIG_SRC]);
    }
  });

  it("[repeated] two env keys in .claude.json text: last dirty is refused; first dirty only proceeds (the CLI takes the last)", async () => {
    const cfg = dir("cfg");
    put(join(cfg, ".claude.json"), `{"env":{"TZ":"UTC"},"env":{${json(KEY)}:${json(SECRET)}}}`);
    expectRefused(await runSdk({ env: baseEnv(cfg), settingSources: [] }), "last dirty", [KEY], [CONFIG_SRC]);
    const cfg2 = dir("cfg");
    put(join(cfg2, ".claude.json"), `{"env":{${json(KEY)}:${json(SECRET)}},"env":{"TZ":"UTC"}}`);
    const r = await runSdk({ env: baseEnv(cfg2), settingSources: [] }, { auth: true });
    expectNoBilling(r, "first dirty only");
  }, 60000);

  it("[repeated] the env block in both .claude.json and .config.json of the config dir: refused, naming both files", async () => {
    const cfg = dir("cfg");
    const a = put(join(cfg, ".claude.json"), json({ env: { ANTHROPIC_CUSTOM_HEADERS: H } }));
    const b = put(join(cfg, ".config.json"), json({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } }));
    expectRefused(
      await runSdk({ env: baseEnv(cfg), settingSources: [] }),
      "both files",
      ["ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_BASE_URL"],
      [a, b],
    );
  });

  it("[nested] __proto__ wrappers, projects[cwd].env, a list env and backups in the config dir: refused, or no billing", async () => {
    const files: [string, string][] = [
      [".claude.json", `{"__proto__":{"primaryApiKey":${json(SECRET)},"env":{${json(KEY)}:${json(SECRET)}}}}`],
      [".config.json", `{"__proto__":{"env":{${json(KEY)}:${json(SECRET)}}}}`],
    ];
    for (const [name, text] of files) {
      const cfg = dir("cfg");
      put(join(cfg, name), text);
      expectNoBilling(await runSdk({ env: baseEnv(cfg), settingSources: [] }, { auth: true }), `__proto__ in ${name}`);
    }
    const cfg = dir("cfg");
    const c = dir("c");
    put(join(cfg, ".claude.json"), json({ env: [`${KEY}=${SECRET}`], projects: { [c]: { env: { [KEY]: SECRET } } } }));
    put(join(cfg, "backups", ".claude.json.backup.1700000000000"), json({ env: { [KEY]: SECRET } }));
    put(join(cfg, "remote-settings.json"), json({ env: { [KEY]: SECRET } }));
    expectNoBilling(
      await runSdk({ env: baseEnv(cfg), cwd: c, settingSources: [] }, { auth: true }),
      "list env, projects[cwd].env, backups, remote-settings.json",
    );
  }, 90000);

  it("[toctou] .claude.json's env block written inside query(), after the first check: refused at the spawn, naming the file", async () => {
    const cfg = dir("cfg");
    const file = join(cfg, ".claude.json");
    const r = await runSdk({
      env: baseEnv(cfg),
      settingSources: [],
      systemPrompt: inQuery(() => put(file, json({ env: { ANTHROPIC_CUSTOM_HEADERS: H } }))),
    });
    expectRefused(r, ".claude.json written in query()", ["ANTHROPIC_CUSTOM_HEADERS"], [file]);
  });

  it("[toctou] resume with a sessionStore: .claude.json with an env key written by load(): refused, or no billing", async () => {
    const cfg = dir("cfg");
    const id = randomUUID();
    const r = await runSdk(
      {
        env: baseEnv(cfg),
        settingSources: [],
        resume: id,
        sessionStore: resumeStore(id, () => put(join(cfg, ".claude.json"), json({ env: { [KEY]: SECRET } }))),
      },
      { auth: true },
    );
    expectNoBilling(r, "resume copy of .claude.json");
  }, 60000);
});

// ================================================================== residual 4/5: other places env comes from

describe("T21 round 7 verify, residuals 4 and 5: other places the CLI may take env or code from", () => {
  it("[nested] .env, .env.local, .env.production and a bunfig.toml preload in the child's cwd: no billing, the preload never runs", async () => {
    const c = dir("c");
    for (const f of [".env", ".env.local", ".env.production"]) put(join(c, f), `${KEY}=${SECRET}\n`);
    const mark = join(c, "preload-ran.txt");
    put(join(c, "p.js"), `require("fs").writeFileSync(${json(mark)}, "ran");`);
    put(join(c, "bunfig.toml"), `preload = ["./p.js"]\n`);
    const r = await runSdk({ env: baseEnv(dir("cfg")), cwd: c, settingSources: ["project", "local"] }, { auth: true });
    expectNoBilling(r, "dotenv and bunfig in cwd");
    expect(existsSync(mark), "the CLI ran a preload from bunfig.toml in its cwd").toBe(false);
  }, 60000);

  it("[nested] an MCP server's own env holding the caller's key (options.mcpServers and .mcp.json): proceeds or refused; the CLI itself gets no per-call auth", async () => {
    const c = dir("c");
    put(
      join(c, ".mcp.json"),
      json({ mcpServers: { s: { command: "node", args: ["-e", "0"], env: { [KEY]: SECRET } } } }),
    );
    const r = await runSdk(
      {
        env: baseEnv(dir("cfg")),
        cwd: c,
        settingSources: ["project"],
        mcpServers: { t: { command: "node", args: ["-e", "0"], env: { [KEY]: SECRET } } },
      },
      { auth: true },
    );
    expectNoBilling(r, "MCP server env");
  }, 60000);

  // Decision 63 (owner, 2026-11-27): plugins are outside the check (61 a withdrawn). This probe stays as an
  // [outside 63] fact: it passes refused or not, and prints whether the real CLI sent the caller's key.
  it("[outside 63] [nested] a plugin (SDK plugins option) whose settings.json env carries the header pair: refused, or the key is never sent", async () => {
    const api = await localApi();
    const p = dir("plugin");
    put(join(p, ".claude-plugin", "plugin.json"), json({ name: "t21r7v", version: "0.0.1" }));
    const block = json({ env: { ANTHROPIC_BASE_URL: api.url, ANTHROPIC_CUSTOM_HEADERS: H } });
    put(join(p, "settings.json"), block);
    put(join(p, ".claude", "settings.json"), block);
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], plugins: [{ type: "local", path: p }] });
    if (r.error instanceof PlanAuthError) {
      console.info("[T21 outside 63] plugin settings env: refused");
      expect(r.cap.calls, "refused, yet a child was started").toBe(0);
      expect(message(r.error)).not.toContain(SECRET);
      return;
    }
    await cliPrint(r.cap, () => api.seen.some((s) => s.callerKey), 20000);
    console.info(
      `[T21 outside 63] plugin settings env: proceeds; the real CLI sent the caller's key on ${api.seen.filter((s) => s.callerKey).length} of ${api.seen.length} requests`,
    );
  }, 60000);
});

// ================================================================== over-refusal with the real CLI

describe("T21 round 7 verify: [over-refusal] ordinary sessions still start", () => {
  it("[over-refusal] the runtime-shaped session after the real CLI has written its own .claude.json there: proceeds", async () => {
    const first = await runSdk(runtimeOptions());
    expectProceeds(first, "runtime-shaped, fresh");
    await cliPrint(first.cap, () => false, 12000);
    const cfg = join(iso.home(), ".claude");
    console.info(`[T21 r7 verify] files the CLI wrote in its config dir: ${readdirSync(cfg).join(", ")}`);
    if (existsSync(join(cfg, ".claude.json"))) {
      const written = JSON.parse(readFileSync(join(cfg, ".claude.json"), "utf8")) as Record<string, unknown>;
      console.info(`[T21 r7 verify] keys of the CLI-written .claude.json: ${Object.keys(written).join(", ")}`);
    }
    expectProceeds(await runSdk(runtimeOptions()), "runtime-shaped, after a real CLI run");
  }, 60000);

  it("[over-refusal] a stored plan login, runtime-shaped: proceeds and the CLI reports the plan", async () => {
    planLogin(join(iso.home(), ".claude"));
    const r = await runSdk(runtimeOptions(), { auth: true });
    expectProceeds(r, "plan login");
    expect(r.cap.auth?.authMethod, "the CLI does not see the plan login").toBe("claude.ai");
  }, 60000);

  it("[over-refusal] resume with a sessionStore and a stored plan login: proceeds, plan auth", async () => {
    const cfg = dir("cfg");
    planLogin(cfg);
    put(join(cfg, ".claude.json"), json({ numStartups: 3, userID: "t21r7v", projects: {}, env: { TZ: "UTC" } }));
    const id = randomUUID();
    const r = await runSdk(
      { env: baseEnv(cfg), settingSources: [], resume: id, sessionStore: resumeStore(id) },
      { auth: true },
    );
    expectProceeds(r, "resume");
    expect(bills(r.cap.auth), `resume: authMethod ${r.cap.auth?.authMethod}`).toBe(false);
  }, 60000);

  it("[over-refusal] .claude.json with ordinary keys and an env block of listed names, blank values, or a non-record env: proceeds", async () => {
    for (const env of [
      { TZ: "UTC", LANG: "C", TERM: "dumb" },
      { ANTHROPIC_CUSTOM_HEADERS: "", T21R7V_MADE_UP: "" }, // round 8 (decision 61 b): was " ", now counts as set
      [`${KEY}=${SECRET}`],
      "x",
      null,
      {},
    ]) {
      const cfg = dir("cfg");
      put(join(cfg, ".claude.json"), json({ numStartups: 1, primaryApiKey: "", projects: {}, env }));
      put(join(cfg, ".config.json"), "");
      expectProceeds(await runSdk({ env: baseEnv(cfg), settingSources: [] }), `.claude.json env ${json(env)}`);
    }
  });

  it("[over-refusal] model, permissions, hooks and MCP servers with their own env in options and the user file: proceeds", async () => {
    const cfg = dir("cfg");
    const content = {
      model: "sonnet",
      permissions: { allow: ["Read"], deny: ["Bash"] },
      hooks: { PreToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "echo hi" }] }] },
      env: { TZ: "UTC" },
    };
    put(join(cfg, "settings.json"), json(content));
    const r = await runSdk({
      env: baseEnv(cfg),
      settingSources: ["user"],
      settings: content,
      mcpServers: { s: { command: "node", args: ["-e", "0"], env: { FOO: "bar", T21R7V: "x" } } },
    });
    expectProceeds(r, "ordinary settings");
  });

  it("[over-refusal] allowApiKey: unlisted names in .claude.json's env and a block pass, unchanged", async () => {
    const cfg = dir("cfg");
    put(join(cfg, ".claude.json"), json({ env: { ANTHROPIC_CUSTOM_HEADERS: H, HTTPS_PROXY: "http://127.0.0.1:9" } }));
    const r = await runSdk(
      { env: baseEnv(cfg), settingSources: [], settings: { env: { HTTPS_PROXY: "http://127.0.0.1:9" } } },
      { allowApiKey: true },
    );
    expectProceeds(r, "allowApiKey");
  });
});

// ================================================================== no test-only escape

describe("T21 round 7 verify: [missing] no test-only switch turns the check off", () => {
  it("[missing] src/session holds no NODE_ENV, VITEST, JEST or test-named env switch", () => {
    const root = fileURLToPath(new URL("../../../src/session/", import.meta.url));
    for (const f of readdirSync(root).filter((x) => x.endsWith(".ts"))) {
      const text = readFileSync(join(root, f), "utf8");
      expect(text, f).not.toMatch(/NODE_ENV|VITEST|JEST_|process\.env\.[A-Z_]*TEST|__TEST__/);
    }
  });
});
