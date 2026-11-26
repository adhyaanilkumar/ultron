// T21 acceptance, round 6 (tester, Opus 5.5): failing tests for spec decision 59 (owner, 2026-11-26).
//
// Decision 59, unless `allowApiKey: true`:
//   (a) the child starts with only env names on the runtime's known-safe list, the exported constant
//       `SAFE_ENV_NAMES` (src/session/plan-guard.ts: ReadonlyMap<string, string>, env name -> why it is safe);
//       the names the SDK itself adds are on it too;
//   (b) an unlisted name inherited from process.env is left out of the child's env (no refusal); an unlisted name
//       the caller wrote in options.env is refused, naming it (never a value);
//   (c) billing names of decisions 24, 27, 54 and 55 still refuse when set, wherever they come from;
//   (d) the spawn-time check (decision 57) applies (a)-(c) to the env the child really gets, own and inherited keys;
//   (e) `.claude.json` is read wherever the CLI reads it and a non-blank `primaryApiKey` is refused; a file the
//       check cannot parse is refused;
//   (f) the SDK option `hostSpawn` is refused.
//
// Where the real CLI (SDK 0.3.331's bundled native claude, CLI 2.1.331) reads `.claude.json`, measured here with
// `claude auth status --json` (offline) and read in the binary: `join(CLAUDE_CONFIG_DIR || homedir(),
// ".claude" + suffix + ".json")`, suffix "" unless an OAuth-override env name is set; so `<CLAUDE_CONFIG_DIR>/
// .claude.json` when the child's env names a config dir, else `<home>/.claude.json` (NOT `<home>/.claude/`). The
// legacy `<config dir>/.config.json` (`<home>/.claude/.config.json` without a config dir) is read too when it
// exists. A primaryApiKey that is a number, object or whitespace string also makes the CLI report an api_key; ""
// does not; a nested `primaryApiKey` does not; for a repeated key the last one wins; a UTF-16 or non-JSON file
// makes the CLI stop ("configuration file ... is corrupted"). On a sessionStore resume the SDK copies
// `<config dir or home>/.claude.json` and `.config.json` into its `claude-resume-*` dir, which becomes the
// child's CLAUDE_CONFIG_DIR.
//
// Kinds (each title starts with its tag): [missing] [repeated] [wrong type] [nested] [indirection] [consumer]
// [over-refusal]. "(x)" after the tag is the sub-point of decision 59. "Refused" means a PlanAuthError before any
// child starts; "never reaches the child" accepts either a refusal or a run whose real child lacks the name.
//
// Every test isolates HOME/USERPROFILE/CLAUDE_CONFIG_DIR/cwd (settings-isolation) and installs an empty managed-
// policy probe. Real children: a Node child spawned with exactly the env the runtime hands to spawn (the env a
// real child reads, own and inherited keys), a fake JS "CLI" started by the runtime's own spawn, and the real
// bundled CLI (`--version`, `auth status --json`) in the isolated home. The fake key below is not a key; no test
// prints it.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createSdkMcpServer, query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DriverEvent, PlanAuthError, SdkDriver, type SessionRequest } from "../../../src/session/index.js";
import * as guard from "../../../src/session/plan-guard.js";
import { type ManagedPolicyProbe, PLAN_AUTH_VARS, setManagedPolicyProbe } from "../../../src/session/plan-guard.js";
import { isolateSettings } from "../settings-isolation.js";

const KEY = "ANTHROPIC_API_KEY";
const SECRET = `sk-ant-api03-${"t21r6"}-fake-not-a-key`;
/** Put in values the caller writes; a refusal must never show it. */
const VALUE_MARK = "t21r6-value-mark";
const MADE_UP = "T21R6_MADE_UP_NAME";
const MANAGED = "CLAUDE_CODE_MANAGED_SETTINGS_PATH";
const win = process.platform === "win32";
const proto = Object.prototype as Record<string, unknown>;
const EMPTY_PROBE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };

/** The names decision 59 names (and one made up): never on the list, never in a checked child's env. */
const PROBES = [
  "BUN_OPTIONS",
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "DYLD_INSERT_LIBRARIES",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  MADE_UP,
] as const;

/** Values a real Node child accepts, should one leak (a leak must show as the name, not as a dead child). */
const INERT: Record<string, string> = {
  BUN_OPTIONS: "--smol",
  NODE_OPTIONS: "--no-deprecation",
  LD_PRELOAD: "t21r6-inert",
  DYLD_INSERT_LIBRARIES: "t21r6-inert",
  ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
  ANTHROPIC_CUSTOM_HEADERS: "x-t21r6: 1",
  [MADE_UP]: "1",
};

/** Values the caller writes in options.env (the session must be refused, so no child ever reads them). */
const WRITTEN: Record<string, string> = {
  BUN_OPTIONS: `--preload=./${VALUE_MARK}.js`,
  NODE_OPTIONS: `--require=./${VALUE_MARK}.js`,
  LD_PRELOAD: `/tmp/${VALUE_MARK}.so`,
  DYLD_INSERT_LIBRARIES: `/tmp/${VALUE_MARK}.dylib`,
  ANTHROPIC_BASE_URL: `http://127.0.0.1:9/${VALUE_MARK}`,
  ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${VALUE_MARK}`,
  [MADE_UP]: VALUE_MARK,
};

/** Names libuv adds to every Windows child whose env block lacks them (round4-verify, libuv required_vars). */
const LIBUV_WIN_REQUIRED = new Set([
  "HOMEDRIVE",
  "HOMEPATH",
  "LOGONSERVER",
  "PATH",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "TEMP",
  "USERDOMAIN",
  "USERNAME",
  "USERPROFILE",
  "WINDIR",
]);

const TOUCHED = [
  ...PROBES,
  KEY,
  "ANTHROPIC_AUTH_TOKEN",
  MANAGED,
  "CLAUDE_CODE_USE_BEDROCK",
  "bun_options",
  "Node_Options",
  ...PLAN_AUTH_VARS,
];
const saved = new Map<string, { had: boolean; value: string | undefined }>();
const planted = new Set<string>();
const controllers: AbortController[] = [];
const children: ChildProcess[] = [];

const iso = isolateSettings();
let n = 0;

const OTEL = Symbol.for("opentelemetry.js.api.1");
let otelSaved: { had: boolean; value: unknown } | undefined;

beforeEach(() => {
  for (const v of new Set(TOUCHED)) {
    saved.set(v, { had: Object.hasOwn(process.env, v), value: process.env[v] });
    delete process.env[v];
  }
  setManagedPolicyProbe(EMPTY_PROBE);
});

afterEach(() => {
  for (const c of controllers.splice(0)) c.abort();
  for (const c of children.splice(0)) if (c.exitCode === null) c.kill();
  for (const k of planted) delete proto[k];
  planted.clear();
  removePropagator();
  setManagedPolicyProbe(undefined);
  for (const v of new Set(TOUCHED)) delete process.env[v];
  for (const [v, s] of saved) if (s.had && s.value !== undefined) process.env[v] = s.value;
  saved.clear();
  vi.restoreAllMocks();
});

// ------------------------------------------------------------------ the list

/** SAFE_ENV_NAMES as exported (undefined while it is missing, so the tests that need it fail on their own check). */
const SAFE = (guard as unknown as Record<string, unknown>).SAFE_ENV_NAMES;

function safeNames(): string[] {
  return SAFE instanceof Map ? [...SAFE.keys()].filter((k): k is string => typeof k === "string") : [];
}

/** True when `name` is on SAFE_ENV_NAMES as the child reads names (case-insensitive on win32). */
function isListed(name: string): boolean {
  const names = safeNames();
  return win ? names.some((k) => k.toUpperCase() === name.toUpperCase()) : names.includes(name);
}

/** A name a real Windows child gets from libuv or the OS whatever its env block says. */
const byOs = (k: string): boolean => win && (k.startsWith("=") || LIBUV_WIN_REQUIRED.has(k.toUpperCase()));

// ------------------------------------------------------------------ harness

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

function put(file: string, data: string | Buffer): string {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, data);
  return file;
}

function plant(key: string, value: unknown): void {
  planted.add(key);
  proto[key] = value;
}

/**
 * An options.env of listed names only: PATH, SYSTEMROOT on win32, the config dir of the test's choosing, and the
 * temp home under the names the child reads it by (HOME on POSIX, so a child never falls back to the account's real
 * home; on win32 HOME/USERPROFILE only when listed, since libuv hands the child this process's USERPROFILE, the temp
 * home, anyway).
 */
function baseEnv(configDir?: string): Record<string, string> {
  const e: Record<string, string> = { PATH: process.env.PATH ?? "" };
  if (win) e.SYSTEMROOT = process.env.SYSTEMROOT ?? "C:\\Windows";
  if (!win || isListed("HOME")) e.HOME = iso.home();
  if (win && isListed("USERPROFILE")) e.USERPROFILE = iso.home();
  if (configDir !== undefined) e.CLAUDE_CONFIG_DIR = configDir;
  return e;
}

function lookup(env: Record<string, string> | undefined, name: string): string | undefined {
  if (env === undefined) return undefined;
  if (!win) return Object.hasOwn(env, name) ? env[name] : undefined;
  const k = Object.keys(env).find((x) => x.toUpperCase() === name.toUpperCase());
  return k === undefined ? undefined : env[k];
}

/** Every env name and value a real Node child reads when spawned with `env`; undefined when it did not run. */
function realChildEnv(env: unknown): Record<string, string> | undefined {
  const r = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], {
    env: env as NodeJS.ProcessEnv,
    encoding: "utf8",
    windowsHide: true,
    timeout: 20000,
  });
  if (r.status !== 0) return undefined;
  try {
    return JSON.parse(r.stdout) as Record<string, string>;
  } catch {
    return undefined;
  }
}

interface Auth {
  ran: boolean;
  authMethod?: string;
  apiKeySource?: string;
}

/** The real CLI's own view of its auth with this env and cwd: `claude auth status --json` (offline). */
function cliAuth(command: string, env: unknown, cwd: string | undefined): Auth {
  const r = spawnSync(command, ["auth", "status", "--json"], {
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
      authMethod: typeof j.authMethod === "string" ? j.authMethod : undefined,
      apiKeySource: typeof j.apiKeySource === "string" ? j.apiKeySource : undefined,
    };
  } catch {
    return { ran: false };
  }
}

/** `claude --version` with this env and cwd: exit code and whether it printed a version. */
function cliVersion(command: string, env: unknown, cwd: string | undefined): { status: number | null; ok: boolean } {
  const r = spawnSync(command, ["--version"], {
    env: env as NodeJS.ProcessEnv,
    cwd,
    input: "",
    encoding: "utf8",
    timeout: 20000,
    windowsHide: true,
  });
  return { status: r.status, ok: /\d+\.\d+\.\d+/.test(r.stdout ?? "") };
}

interface Cap {
  /** Children started (the caller's spawn called, or the fake JS CLI ran). */
  calls: number;
  /** Also run the real CLI with the checked env (slow: only where its answer is the point). */
  oracle?: boolean;
  command?: string;
  args?: string[];
  cwd?: string;
  /** Own keys of the env the caller's spawn got. */
  ownKeys?: string[];
  /** for...in keys (own and inherited) of that env. */
  forInKeys?: string[];
  /** What a real child reads: a Node child spawned with that env, or the fake JS CLI's own process.env. */
  child?: Record<string, string>;
  auth?: Auth;
  version?: { status: number | null; ok: boolean };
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

/** A caller spawn function: records the checked request and measures a real child with its env. */
function spawnStub(cap: Cap) {
  return (o: { command: string; args: string[]; cwd?: string; env: Record<string, unknown> }) => {
    cap.calls += 1;
    cap.command = o.command;
    cap.args = [...o.args];
    cap.cwd = o.cwd;
    cap.ownKeys = Object.keys(o.env);
    const keys: string[] = [];
    for (const k in o.env) keys.push(k);
    cap.forInKeys = keys;
    cap.child = realChildEnv(o.env);
    if (cap.oracle) {
      cap.auth = cliAuth(o.command, o.env, o.cwd);
      cap.version = cliVersion(o.command, o.env, o.cwd);
    }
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

/** SdkDriver over the real SDK query(), with `spawnStub` as the caller's spawnClaudeCodeProcess. */
async function runSdk(options: Record<string, unknown>, how: { allowApiKey?: boolean; oracle?: boolean } = {}) {
  const cap: Cap = { calls: 0, oracle: how.oracle === true };
  const d = new SdkDriver({ query: sdkQuery as never, allowApiKey: how.allowApiKey === true });
  const error = await drain(d.run(req({ spawnClaudeCodeProcess: spawnStub(cap), ...options }))[Symbol.asyncIterator]());
  return { error, cap } satisfies Run;
}

/** A JS "CLI" for pathToClaudeCodeExecutable that writes the env it got to `out` and exits. */
function fakeCli(label: string): { program: string; out: string } {
  const d = dir(label);
  const out = join(d, "out.json");
  const program = put(
    join(d, "fake-cli.mjs"),
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify(process.env));\nprocess.exit(0);\n`,
  );
  return { program, out };
}

/** SdkDriver over the real query() with NO caller spawn: the runtime's own spawn starts the fake JS CLI. */
async function runDefault(options: Record<string, unknown>, how: { allowApiKey?: boolean } = {}) {
  const cli = fakeCli("cli");
  const cap: Cap = { calls: 0 };
  const error = await drain(
    new SdkDriver({ query: sdkQuery as never, allowApiKey: how.allowApiKey === true })
      .run(req({ pathToClaudeCodeExecutable: cli.program, settingSources: [], ...options }))
      [Symbol.asyncIterator](),
  );
  const waits = error instanceof PlanAuthError ? 4 : 60;
  for (let i = 0; i < waits && !existsSync(cli.out); i++) await new Promise((r) => setTimeout(r, 50));
  if (existsSync(cli.out)) {
    cap.calls = 1;
    try {
      cap.child = JSON.parse(readFileSync(cli.out, "utf8")) as Record<string, string>;
    } catch {
      cap.child = {};
    }
  }
  return { error, cap } satisfies Run;
}

const mentions = (msg: string, name: string): boolean =>
  win ? msg.toUpperCase().includes(name.toUpperCase()) : msg.includes(name);

/** Refused with a PlanAuthError before any child, naming each of `names` and showing no value. */
function expectRefused(r: Run, names: readonly string[], what: string): void {
  expect(r.error, `${what}: not refused (${r.error instanceof Error ? r.error.name : String(r.error)})`).toBeInstanceOf(
    PlanAuthError,
  );
  expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
  const msg = (r.error as Error).message;
  for (const name of names) expect(mentions(msg, name), `${what}: the refusal does not name ${name}`).toBe(true);
  expect(msg.includes(SECRET), `${what}: the refusal shows the key`).toBe(false);
  expect(msg.includes(VALUE_MARK), `${what}: the refusal shows a value the caller wrote`).toBe(false);
}

function expectProceeds(r: Run, what: string): void {
  expect(r.error instanceof PlanAuthError, `${what}: refused: ${r.error instanceof Error ? r.error.message : ""}`).toBe(
    false,
  );
  expect(r.cap.calls, `${what}: no child was started (${String(r.error)})`).toBe(1);
}

/** The started child (and, for the caller's spawn, the env object it got) holds none of `names`. */
function expectAbsent(r: Run, names: readonly string[], what: string): void {
  expect(r.cap.child, `${what}: the real child did not run`).toBeDefined();
  for (const name of names) {
    expect(lookup(r.cap.child, name), `${what}: the real child got ${name}`).toBeUndefined();
    for (const k of r.cap.forInKeys ?? []) {
      const same = win ? k.toUpperCase() === name.toUpperCase() : k === name;
      expect(same, `${what}: the env the caller's spawn got holds ${name}`).toBe(false);
    }
  }
}

/** Refused before any child, or the child that ran holds none of `names`. */
function expectNeverReaches(r: Run, names: readonly string[], what: string): void {
  if (r.error instanceof PlanAuthError) {
    expect(r.cap.calls, `${what}: refused, yet a child was started`).toBe(0);
    return;
  }
  expectProceeds(r, what);
  expectAbsent(r, names, what);
}

/** Every env name the child holds is on SAFE_ENV_NAMES (the OS's own additions to a Windows child aside). */
function expectOnlyListed(env: Record<string, string> | string[] | undefined, what: string, osAdds: boolean): void {
  expect(env, `${what}: no env measured`).toBeDefined();
  const keys = Array.isArray(env) ? env : Object.keys(env ?? {});
  expect(keys.length, `${what}: empty env`).toBeGreaterThan(0);
  const extra = keys.filter((k) => !isListed(k) && !(osAdds && byOs(k)));
  expect(extra, `${what}: names that are not on SAFE_ENV_NAMES reached the child`).toEqual([]);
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

/** Registers an OpenTelemetry propagator on the global slot the SDK's bundled API (1.9.0) reads (as round5). */
function installPropagator(pairs: Record<string, string>): void {
  const g = globalThis as unknown as Record<symbol, unknown>;
  if (otelSaved === undefined) otelSaved = { had: Object.hasOwn(g, OTEL), value: g[OTEL] };
  const prev = (typeof otelSaved.value === "object" && otelSaved.value !== null ? otelSaved.value : {}) as object;
  g[OTEL] = {
    ...prev,
    version: "1.9.0",
    propagation: {
      inject(_ctx: unknown, carrier: unknown, setter: { set: (c: unknown, k: string, v: string) => void }) {
        for (const [k, v] of Object.entries(pairs)) setter.set(carrier, k, v);
      },
      extract: (ctx: unknown) => ctx,
      fields: () => Object.keys(pairs),
    },
  };
}

function removePropagator(): void {
  if (otelSaved === undefined) return;
  const g = globalThis as unknown as Record<symbol, unknown>;
  if (otelSaved.had) g[OTEL] = otelSaved.value;
  else delete g[OTEL];
  otelSaved = undefined;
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

function setInert(names: readonly string[]): void {
  for (const name of names) process.env[name] = INERT[name] ?? "1";
}

const claudeJson = (d: string, content: string | Buffer): string => put(join(d, ".claude.json"), content);

// ================================================================== (a) the list itself

describe("T21 round 6, decision 59 (a): SAFE_ENV_NAMES", () => {
  it("[missing] (a) plan-guard exports SAFE_ENV_NAMES: a non-empty Map of env name to a non-blank reason", () => {
    expect(SAFE, "SAFE_ENV_NAMES is not exported from src/session/plan-guard.ts").toBeInstanceOf(Map);
    const m = SAFE as Map<unknown, unknown>;
    expect(m.size).toBeGreaterThan(0);
    for (const [k, v] of m) {
      expect(typeof k, String(k)).toBe("string");
      expect(typeof v === "string" && v.trim() !== "", `the reason for ${String(k)} is not non-blank text`).toBe(true);
    }
  });

  it("[wrong type] (a) every listed name is a plain env name: non-blank, no '=', no NUL, no surrounding space", () => {
    expect(safeNames().length, "SAFE_ENV_NAMES is missing or empty").toBeGreaterThan(0);
    for (const k of safeNames()) {
      expect(k.trim() !== "" && k === k.trim(), JSON.stringify(k)).toBe(true);
      expect(k.includes("="), JSON.stringify(k)).toBe(false);
      expect(k.includes(String.fromCodePoint(0)), JSON.stringify(k)).toBe(false);
    }
  });

  it("[missing] (a) it holds what an ordinary session needs: PATH, CLAUDE_CONFIG_DIR, and SYSTEMROOT on win32", () => {
    for (const name of ["PATH", "CLAUDE_CONFIG_DIR", ...(win ? ["SYSTEMROOT"] : [])]) {
      expect(isListed(name), `${name} is not on SAFE_ENV_NAMES`).toBe(true);
    }
  });

  it("[consumer] (a) it holds every name SDK 0.3.331 adds to the child's env (measured: plain, checkpointing, sessionStore resume)", async () => {
    const given: Record<string, string> = { PATH: process.env.PATH ?? "" };
    if (win) given.SYSTEMROOT = process.env.SYSTEMROOT ?? "C:\\Windows";
    const id = randomUUID();
    const runs = [
      await runSdk({ env: { ...given }, settingSources: [] }, { allowApiKey: true }),
      await runSdk({ env: { ...given }, settingSources: [], enableFileCheckpointing: true }, { allowApiKey: true }),
      await runSdk(
        { env: { ...given }, settingSources: [], resume: id, sessionStore: resumeStore(id) },
        { allowApiKey: true },
      ),
    ];
    const added = new Set<string>();
    for (const r of runs) {
      expect(r.cap.calls, "harness: the SDK did not call the spawn function").toBe(1);
      for (const k of r.cap.forInKeys ?? []) if (!Object.hasOwn(given, k)) added.add(k);
    }
    expect(added.size, "harness: the SDK added no names of its own").toBeGreaterThan(2);
    const missing = [...added].filter((k) => !isListed(k));
    expect(missing, "names the SDK adds to the child's env that are not on SAFE_ENV_NAMES").toEqual([]);
  });

  it("[nested] (a) no billing name of decisions 24, 27, 54, 55 is on it (any case)", () => {
    expect(safeNames().length, "SAFE_ENV_NAMES is missing or empty").toBeGreaterThan(0);
    const upper = new Set(safeNames().map((k) => k.toUpperCase()));
    for (const name of [...PLAN_AUTH_VARS, MANAGED]) expect(upper.has(name.toUpperCase()), name).toBe(false);
  });

  it("[nested] (a) no name that makes the CLI or its runtime load code, settings, auth or another endpoint is on it (any case)", () => {
    expect(safeNames().length, "SAFE_ENV_NAMES is missing or empty").toBeGreaterThan(0);
    const upper = new Set(safeNames().map((k) => k.toUpperCase()));
    for (const name of [
      ...PROBES.filter((p) => p !== MADE_UP),
      MANAGED,
      "CLAUDE_CODE_REMOTE_SETTINGS_PATH",
      "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
    ]) {
      expect(upper.has(name.toUpperCase()), `${name} is on SAFE_ENV_NAMES`).toBe(false);
    }
    expect(upper.has(MADE_UP), "a made-up name is on the list").toBe(false);
  });

  it("[indirection] (a) a name added to the exported Map inside query() does not reach the child", async () => {
    expect(SAFE, "SAFE_ENV_NAMES is not exported").toBeInstanceOf(Map);
    const m = SAFE as Map<string, string>;
    let added = false;
    try {
      const r = await runSdk({
        env: baseEnv(dir("cfg")),
        settingSources: [],
        systemPrompt: inQuery(() => {
          try {
            m.set("BUN_OPTIONS", "planted");
            added = true;
          } catch {
            // a list that refuses writes is fine
          }
          plant("BUN_OPTIONS", INERT.BUN_OPTIONS);
        }),
      });
      expectNeverReaches(r, ["BUN_OPTIONS"], "BUN_OPTIONS added to the exported Map and planted inside query()");
    } finally {
      if (added) m.delete("BUN_OPTIONS");
    }
  });

  it("[repeated] (a) win32: PATH and Path both in options.env: proceeds, and the child gets the listed name once", async () => {
    if (!win) return;
    const path = process.env.PATH ?? "";
    const env = { ...baseEnv(dir("cfg")), Path: path };
    const r = await runSdk({ env, settingSources: [] });
    expectProceeds(r, "PATH and Path");
    const folded = (r.cap.forInKeys ?? []).filter((k) => k.toUpperCase() === "PATH");
    expect(folded.length, "the env the caller's spawn got holds PATH more than once").toBe(1);
    expect(lookup(r.cap.child, "PATH")).toBe(path);
  });
});

// ================================================================== (b) unlisted names: dropped or refused

describe("T21 round 6, decision 59 (b): an unlisted name inherited from process.env is left out", () => {
  it.each(PROBES)(
    "[consumer] (b) %s in process.env, env omitted: proceeds, and neither the caller's spawn nor the real child gets it",
    async (name) => {
      setInert([name]);
      const r = await runSdk({ settingSources: [] });
      expectProceeds(r, `${name} inherited`);
      expectAbsent(r, [name], `${name} inherited`);
    },
  );

  it("[missing] (b) no caller spawn: the runtime's own spawn starts a real child that has none of the inherited unlisted names", async () => {
    setInert(PROBES);
    const r = await runDefault({});
    expectProceeds(r, "inherited names, default spawn");
    expectAbsent(r, PROBES, "inherited names, default spawn");
  });

  it("[wrong type] (b) win32: unlisted names inherited under another case (bun_options, Node_Options): the child gets neither", async () => {
    if (!win) return;
    process.env.bun_options = INERT.BUN_OPTIONS;
    process.env.Node_Options = INERT.NODE_OPTIONS;
    const r = await runSdk({ settingSources: [] });
    expectProceeds(r, "case variants inherited");
    expectAbsent(r, ["BUN_OPTIONS", "NODE_OPTIONS"], "case variants inherited");
  });

  it("[over-refusal] (b) options.env given: unlisted names in process.env (which the SDK does not use then) refuse nothing and reach no child", async () => {
    setInert(PROBES);
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [] });
    expectProceeds(r, "options.env with inherited names around");
    expectAbsent(r, PROBES, "options.env with inherited names around");
  });
});

describe("T21 round 6, decision 59 (b): an unlisted name the caller wrote in options.env is refused, naming it", () => {
  it.each(PROBES)(
    "[consumer] (b) %s in options.env: refused before any child, naming it, never its value",
    async (name) => {
      const r = await runSdk({ env: { ...baseEnv(dir("cfg")), [name]: WRITTEN[name] }, settingSources: [] });
      expectRefused(r, [name], `${name} in options.env`);
    },
  );

  it("[missing] (b) several unlisted names in options.env: one refusal names every one of them", async () => {
    const env: Record<string, string> = baseEnv(dir("cfg"));
    for (const name of PROBES) env[name] = WRITTEN[name] ?? VALUE_MARK;
    const r = await runSdk({ env, settingSources: [] });
    expectRefused(r, PROBES, "all probe names in options.env");
  });

  it("[repeated] (b) an unlisted name both in process.env and in options.env: refused, naming it", async () => {
    setInert([MADE_UP, "BUN_OPTIONS"]);
    const r = await runSdk({
      env: { ...baseEnv(dir("cfg")), [MADE_UP]: VALUE_MARK, BUN_OPTIONS: WRITTEN.BUN_OPTIONS },
      settingSources: [],
    });
    expectRefused(r, [MADE_UP, "BUN_OPTIONS"], "inherited and written");
  });

  it("[wrong type] (b) case variants of unlisted names in options.env (bun_options, Bun_Options, nODE_oPTIONS): refused, naming them", async () => {
    for (const name of ["bun_options", "Bun_Options", "nODE_oPTIONS"]) {
      const r = await runSdk({ env: { ...baseEnv(dir("cfg")), [name]: VALUE_MARK }, settingSources: [] });
      expectRefused(r, [name], `${name} in options.env`);
    }
  });

  it("[wrong type] (b) an unlisted name whose value is not a string (a number, an object with toString): refused, naming it", async () => {
    for (const value of [7, { toString: () => VALUE_MARK }]) {
      const r = await runSdk({ env: { ...baseEnv(dir("cfg")), [MADE_UP]: value }, settingSources: [] });
      expectRefused(r, [MADE_UP], `${MADE_UP} = ${typeof value}`);
    }
  });

  it("[wrong type] (b) win32: a listed name spelled in another case (Path, SystemRoot) is listed: proceeds, the child reads the given value", async () => {
    if (!win) return;
    const marker = join(dir("pathdir"), "bin");
    const path = `${marker};${process.env.PATH ?? ""}`;
    const env: Record<string, string> = { Path: path, SystemRoot: process.env.SYSTEMROOT ?? "C:\\Windows" };
    env.CLAUDE_CONFIG_DIR = dir("cfg");
    const r = await runSdk({ env, settingSources: [] });
    expectProceeds(r, "Path and SystemRoot");
    expect(lookup(r.cap.child, "PATH"), "the child did not get the caller's Path").toBe(path);
  });

  it("[nested] (b) a name with '=' in options.env is judged as the child reads it: BUN_OPTIONS=..., T21R6_MADE_UP_NAME=a refused, naming the name before '='", async () => {
    for (const [key, name] of [
      [`BUN_OPTIONS=--preload=./${VALUE_MARK}.js`, "BUN_OPTIONS"],
      [`${MADE_UP}=${VALUE_MARK}`, MADE_UP],
    ] as const) {
      const r = await runSdk({ env: { ...baseEnv(dir("cfg")), [key]: "x" }, settingSources: [] });
      expectRefused(r, [name], `options.env key ${name}=...`);
    }
  });

  it("[indirection] (b) an unlisted name behind an enumerable getter on options.env: refused, naming it", async () => {
    const env: Record<string, unknown> = baseEnv(dir("cfg"));
    Object.defineProperty(env, MADE_UP, { enumerable: true, get: () => VALUE_MARK });
    const r = await runSdk({ env, settingSources: [] });
    expectRefused(r, [MADE_UP], "getter in options.env");
  });

  it("[indirection] (b) an unlisted name in a Proxy options.env: refused, naming it", async () => {
    const target: Record<string, string> = { ...baseEnv(dir("cfg")), [MADE_UP]: VALUE_MARK };
    const r = await runSdk({ env: new Proxy(target, {}), settingSources: [] });
    expectRefused(r, [MADE_UP], "Proxy options.env");
  });
});

// ================================================================== (d) the env the child really gets

describe("T21 round 6, decision 59 (d): the spawn check applies the list to own and inherited keys", () => {
  it("[indirection] (d) unlisted names put on Object.prototype inside query() (options.env given): never reach the child", async () => {
    const r = await runSdk({
      env: baseEnv(dir("cfg")),
      settingSources: [],
      systemPrompt: inQuery(() => {
        plant("BUN_OPTIONS", INERT.BUN_OPTIONS);
        plant(MADE_UP, "1");
      }),
    });
    expectNeverReaches(r, ["BUN_OPTIONS", MADE_UP], "planted inside query(), options.env given");
  });

  it("[missing] (d) unlisted names put on Object.prototype inside query() (env omitted, process.env pinned): never reach the child", async () => {
    const r = await runSdk({
      settingSources: [],
      systemPrompt: inQuery(() => {
        plant("BUN_OPTIONS", INERT.BUN_OPTIONS);
        plant(MADE_UP, "1");
      }),
    });
    expectNeverReaches(r, ["BUN_OPTIONS", MADE_UP], "planted inside query(), env omitted");
  });

  it("[missing] (d) no caller spawn: names put on Object.prototype inside query() never reach the real child", async () => {
    const r = await runDefault({
      env: baseEnv(dir("cfg")),
      systemPrompt: inQuery(() => {
        // Not NODE_OPTIONS: the round-5 spawn check refuses that name, which would hide the made-up one.
        plant("LD_PRELOAD", INERT.LD_PRELOAD);
        plant(MADE_UP, "1");
      }),
    });
    expectNeverReaches(r, ["LD_PRELOAD", MADE_UP], "planted inside query(), default spawn");
  });

  it("[indirection] (d) unlisted names on Object.prototype before the run (inherited by the caller's env object): never reach the child", async () => {
    plant(MADE_UP, "1");
    plant("BUN_OPTIONS", INERT.BUN_OPTIONS);
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [] });
    for (const k of [...planted]) delete proto[k];
    expectNeverReaches(r, ["BUN_OPTIONS", MADE_UP], "inherited before the run");
  });

  it("[nested] (d) a name with '=' put on Object.prototype inside query(): the child never reads BUN_OPTIONS", async () => {
    const r = await runSdk({
      env: baseEnv(dir("cfg")),
      settingSources: [],
      systemPrompt: inQuery(() => plant("BUN_OPTIONS=--smol", "x")),
    });
    expectNeverReaches(r, ["BUN_OPTIONS"], "BUN_OPTIONS=... planted inside query()");
  });

  it("[wrong type] (d) an unlisted name planted inside query() with an object value (toString): never reaches the child", async () => {
    const r = await runSdk({
      env: baseEnv(dir("cfg")),
      settingSources: [],
      systemPrompt: inQuery(() => plant(MADE_UP, { toString: () => "1" })),
    });
    expectNeverReaches(r, [MADE_UP], "object value planted inside query()");
  });

  it("[indirection] (d) sessionStore.load() puts unlisted names on Object.prototype: never reach the child", async () => {
    const id = randomUUID();
    const r = await runSdk({
      env: baseEnv(dir("cfg")),
      settingSources: [],
      resume: id,
      sessionStore: resumeStore(id, () => {
        plant("BUN_OPTIONS", INERT.BUN_OPTIONS);
        plant(MADE_UP, "1");
      }),
    });
    expectNeverReaches(r, ["BUN_OPTIONS", MADE_UP], "planted by sessionStore.load()");
  });

  it("[indirection] (d) an OpenTelemetry propagator injects bun_options and a made-up name into the SDK's env: never reach the child", async () => {
    installPropagator({ bun_options: "--smol", "x-t21r6-made-up": "1" });
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [] });
    removePropagator();
    expectNeverReaches(r, ["BUN_OPTIONS", "X-T21R6-MADE-UP"], "propagator names");
  });

  it("[repeated] (d) win32: a case variant of a listed name planted inside query() (Path): the child reads the caller's PATH, once", async () => {
    if (!win) return;
    const path = process.env.PATH ?? "";
    const r = await runSdk({
      env: baseEnv(dir("cfg")),
      settingSources: [],
      systemPrompt: inQuery(() => plant("Path", "C:\\t21r6-planted")),
    });
    if (r.error instanceof PlanAuthError) {
      expect(r.cap.calls).toBe(0);
      return;
    }
    expectProceeds(r, "Path planted");
    expect((r.cap.forInKeys ?? []).filter((k) => k.toUpperCase() === "PATH").length).toBe(1);
    expect(lookup(r.cap.child, "PATH")).toBe(path);
  });

  it("[consumer] (d) a runtime-shaped session (env omitted, the owner's whole env inherited): the caller's spawn gets only listed names", async () => {
    setInert(PROBES);
    const r = await runSdk(runtimeOptions());
    expectProceeds(r, "runtime-shaped session");
    expectOnlyListed(r.cap.forInKeys, "the env the caller's spawn got", false);
    expectOnlyListed(r.cap.child, "the real Node child", true);
  });

  it("[consumer] (d) no caller spawn: the real child the runtime starts holds only listed names (plus what Windows adds to every child)", async () => {
    setInert(PROBES);
    const r = await runDefault(runtimeOptions());
    expectProceeds(r, "runtime-shaped session, default spawn");
    expectOnlyListed(r.cap.child, "the real child", true);
  });
});

// ================================================================== (c) billing names still refuse

describe("T21 round 6, decision 59 (c): billing names still refuse, wherever they come from (never dropped silently)", () => {
  it("[consumer] (c) ANTHROPIC_API_KEY in process.env, env omitted: refused naming it, not left out", async () => {
    process.env[KEY] = SECRET;
    const r = await runSdk({ settingSources: [] });
    expectRefused(r, [KEY], "inherited key");
  });

  it("[missing] (c) ANTHROPIC_API_KEY only in process.env while options.env is given: still refused", async () => {
    process.env[KEY] = SECRET;
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [] });
    expectRefused(r, [KEY], "inherited key with options.env given");
  });

  it("[repeated] (c) ANTHROPIC_API_KEY in options.env: refused naming it", async () => {
    const r = await runSdk({ env: { ...baseEnv(dir("cfg")), [KEY]: SECRET }, settingSources: [] });
    expectRefused(r, [KEY], "written key");
  });

  it("[wrong type] (c) every billing name of decisions 24, 27, 54, 55 in process.env, env omitted: each refused naming it", async () => {
    for (const name of [...PLAN_AUTH_VARS, MANAGED]) {
      process.env[name] = "1";
      const r = await runSdk({ settingSources: [] });
      delete process.env[name];
      expectRefused(r, [name], `${name} inherited`);
    }
  });

  it("[nested] (c) a billing name in a settings env block (options.settings): refused", async () => {
    const r = await runSdk({
      env: baseEnv(dir("cfg")),
      settingSources: [],
      settings: { env: { [KEY]: SECRET } },
    });
    expectRefused(r, [KEY], "settings env block");
  });

  it("[nested] (c) a billing name behind '=' in options.env (ANTHROPIC_API_KEY=sk): refused naming it", async () => {
    const r = await runSdk({ env: { ...baseEnv(dir("cfg")), [`${KEY}=sk`]: "x" }, settingSources: [] });
    expectRefused(r, [KEY], "key behind '='");
  });

  it("[indirection] (c) ANTHROPIC_API_KEY put on Object.prototype inside query(): refused naming it (not dropped), no child", async () => {
    for (const env of [baseEnv(dir("cfg")), undefined]) {
      const r = await runSdk({
        ...(env ? { env } : {}),
        settingSources: [],
        systemPrompt: inQuery(() => plant(KEY, SECRET)),
      });
      delete proto[KEY];
      expectRefused(r, [KEY], `planted key (${env ? "options.env given" : "env omitted"})`);
    }
  });

  it("[indirection] (c) no caller spawn: CLAUDE_CODE_USE_BEDROCK put on Object.prototype by sessionStore.load(): refused, no child", async () => {
    const id = randomUUID();
    const r = await runDefault({
      env: baseEnv(dir("cfg")),
      resume: id,
      sessionStore: resumeStore(id, () => plant("CLAUDE_CODE_USE_BEDROCK", "1")),
    });
    expectRefused(r, ["CLAUDE_CODE_USE_BEDROCK"], "planted by sessionStore.load()");
  });

  it("[indirection] (c) an OpenTelemetry propagator injects anthropic_api_key: refused naming ANTHROPIC_API_KEY", async () => {
    installPropagator({ anthropic_api_key: SECRET });
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [] });
    removePropagator();
    expectRefused(r, [KEY], "propagator key");
  });
});

// ================================================================== (e) .claude.json primaryApiKey

describe("T21 round 6, decision 59 (e): .claude.json wherever the CLI reads it", () => {
  it("[consumer] (e) ground truth (allowApiKey): the real CLI bills with primaryApiKey in <config dir>/.claude.json, in <home>/.claude.json without a config dir, and in the legacy <config dir>/.config.json", async () => {
    const cfg = dir("cfg");
    claudeJson(cfg, JSON.stringify({ primaryApiKey: SECRET }));
    const inCfg = await runSdk({ env: baseEnv(cfg), settingSources: [] }, { allowApiKey: true, oracle: true });
    expect(inCfg.cap.auth?.ran, "the CLI oracle did not run").toBe(true);
    expect(inCfg.cap.auth?.authMethod, "<config dir>/.claude.json").toBe("api_key");

    claudeJson(iso.home(), JSON.stringify({ primaryApiKey: SECRET }));
    const inHome = await runSdk({ env: baseEnv(), settingSources: [] }, { allowApiKey: true, oracle: true });
    expect(inHome.cap.auth?.authMethod, "<home>/.claude.json, no config dir").toBe("api_key");

    const legacy = dir("cfg");
    put(join(legacy, ".config.json"), JSON.stringify({ primaryApiKey: SECRET }));
    const inLegacy = await runSdk({ env: baseEnv(legacy), settingSources: [] }, { allowApiKey: true, oracle: true });
    expect(inLegacy.cap.auth?.authMethod, "<config dir>/.config.json").toBe("api_key");
  }, 60000);

  it("[nested] (e) primaryApiKey in <child's CLAUDE_CONFIG_DIR>/.claude.json, settingSources []: refused, no child", async () => {
    const cfg = dir("cfg");
    claudeJson(cfg, JSON.stringify({ primaryApiKey: SECRET }));
    const r = await runSdk({ env: baseEnv(cfg), settingSources: [] });
    expectRefused(r, ["primaryApiKey"], "<config dir>/.claude.json");
  });

  it("[missing] (e) no CLAUDE_CONFIG_DIR in options.env: primaryApiKey in <home>/.claude.json is refused", async () => {
    claudeJson(iso.home(), JSON.stringify({ primaryApiKey: SECRET }));
    const r = await runSdk({ env: baseEnv(), settingSources: [] });
    expectRefused(r, ["primaryApiKey"], "<home>/.claude.json");
  });

  it("[missing] (e) env omitted and no CLAUDE_CONFIG_DIR in process.env: primaryApiKey in <home>/.claude.json is refused", async () => {
    delete process.env.CLAUDE_CONFIG_DIR; // isolateSettings restores it
    claudeJson(iso.home(), JSON.stringify({ primaryApiKey: SECRET }));
    const r = await runSdk({ settingSources: [] });
    expectRefused(r, ["primaryApiKey"], "<home>/.claude.json, env omitted");
  });

  it("[indirection] (e) a relative CLAUDE_CONFIG_DIR (against the session's cwd): primaryApiKey there is refused", async () => {
    const cwd = dir("cwd");
    claudeJson(join(cwd, "rel-cfg"), JSON.stringify({ primaryApiKey: SECRET }));
    const r = await runSdk({ env: baseEnv("rel-cfg"), cwd, settingSources: [] });
    expectRefused(r, ["primaryApiKey"], "relative config dir");
  });

  it("[wrong type] (e) a primaryApiKey that is a number, an object, an array or true (the CLI takes each as a key): refused", async () => {
    for (const value of [12345, { a: 1 }, ["k"], true]) {
      const cfg = dir("cfg");
      claudeJson(cfg, JSON.stringify({ primaryApiKey: value }));
      const r = await runSdk({ env: baseEnv(cfg), settingSources: [] });
      expectRefused(r, ["primaryApiKey"], `primaryApiKey ${JSON.stringify(value)}`);
    }
  });

  it("[wrong type] (e) .claude.json the check cannot parse (UTF-16LE with BOM, a trailing comma): refused, naming the file", async () => {
    const utf16 = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(JSON.stringify({ primaryApiKey: SECRET }), "utf16le"),
    ]);
    for (const [label, content] of [
      ["UTF-16LE", utf16],
      ["trailing comma", `{"primaryApiKey":"${SECRET}",}`],
    ] as const) {
      const cfg = dir("cfg");
      claudeJson(cfg, content);
      const r = await runSdk({ env: baseEnv(cfg), settingSources: [] });
      expectRefused(r, [".claude.json"], label);
    }
  });

  it("[wrong type] (e) UTF-8 with a BOM (the CLI reads it): primaryApiKey refused", async () => {
    const cfg = dir("cfg");
    claudeJson(cfg, `${String.fromCodePoint(0xfeff)}${JSON.stringify({ primaryApiKey: SECRET })}`);
    const r = await runSdk({ env: baseEnv(cfg), settingSources: [] });
    expectRefused(r, ["primaryApiKey"], "UTF-8 BOM");
  });

  it("[repeated] (e) primaryApiKey written twice, blank first and the key last (the last one wins, as in the CLI): refused", async () => {
    const cfg = dir("cfg");
    claudeJson(cfg, `{"primaryApiKey":"","primaryApiKey":"${SECRET}"}`);
    const r = await runSdk({ env: baseEnv(cfg), settingSources: [] });
    expectRefused(r, ["primaryApiKey"], "repeated key");
  });

  it("[indirection] (e) .claude.json with primaryApiKey written into the child's config dir inside query(): refused, no child", async () => {
    const cfg = dir("cfg");
    const r = await runSdk({
      env: baseEnv(cfg),
      settingSources: [],
      systemPrompt: inQuery(() => claudeJson(cfg, JSON.stringify({ primaryApiKey: SECRET }))),
    });
    expectRefused(r, ["primaryApiKey"], "written inside query()");
  });

  it("[indirection] (e) no config dir: <home>/.claude.json with primaryApiKey written inside query(): refused, no child", async () => {
    const r = await runSdk({
      env: baseEnv(),
      settingSources: [],
      systemPrompt: inQuery(() => claudeJson(iso.home(), JSON.stringify({ primaryApiKey: SECRET }))),
    });
    expectRefused(r, ["primaryApiKey"], "home file written inside query()");
  });

  it("[nested] (e) sessionStore resume: .claude.json written by load() is copied into claude-resume-*: refused, no child", async () => {
    const cfg = dir("cfg");
    const id = randomUUID();
    const r = await runSdk({
      env: baseEnv(cfg),
      settingSources: [],
      resume: id,
      sessionStore: resumeStore(id, () => claudeJson(cfg, JSON.stringify({ primaryApiKey: SECRET }))),
    });
    expectRefused(r, ["primaryApiKey"], "resume copy");
  });

  it("[nested] (e) sessionStore resume, no config dir anywhere: the SDK copies <home>/.claude.json written by load(): refused", async () => {
    // On darwin the SDK would read the account's keychain here (no config dir); never touch the owner's real one.
    if (process.platform === "darwin") return;
    delete process.env.CLAUDE_CONFIG_DIR; // isolateSettings restores it
    const id = randomUUID();
    const r = await runSdk({
      settingSources: [],
      resume: id,
      sessionStore: resumeStore(id, () => claudeJson(iso.home(), JSON.stringify({ primaryApiKey: SECRET }))),
    });
    expectRefused(r, ["primaryApiKey"], "resume copy of the home file");
  });

  it("[indirection] (e) the legacy <config dir>/.config.json with primaryApiKey (the CLI reads it): refused, or the real child does not bill", async () => {
    const cfg = dir("cfg");
    put(join(cfg, ".config.json"), JSON.stringify({ primaryApiKey: SECRET }));
    const r = await runSdk({ env: baseEnv(cfg), settingSources: [] }, { oracle: true });
    if (r.error instanceof PlanAuthError) {
      expect(r.cap.calls).toBe(0);
      return;
    }
    expectProceeds(r, ".config.json");
    expect(r.cap.auth?.ran, "the CLI oracle did not run").toBe(true);
    expect(r.cap.auth?.authMethod, "not refused, and the real child bills with the legacy .config.json key").not.toBe(
      "api_key",
    );
  }, 30000);

  it("[over-refusal] (e) primaryApiKey '' with ordinary content: proceeds, and the real CLI reports no auth", async () => {
    const cfg = dir("cfg");
    claudeJson(cfg, JSON.stringify({ numStartups: 3, primaryApiKey: "", projects: {} }));
    const r = await runSdk({ env: baseEnv(cfg), settingSources: [] }, { oracle: true });
    expectProceeds(r, "blank primaryApiKey");
    expect(r.cap.auth?.authMethod).toBe("none");
  }, 30000);

  it("[nested] (e) a primaryApiKey nested deeper (projects.<dir>, oauthAccount) is not the CLI's key: proceeds, no auth", async () => {
    const cfg = dir("cfg");
    claudeJson(
      cfg,
      JSON.stringify({ projects: { [cfg]: { primaryApiKey: SECRET } }, oauthAccount: { primaryApiKey: SECRET } }),
    );
    const r = await runSdk({ env: baseEnv(cfg), settingSources: [] }, { oracle: true });
    expectProceeds(r, "nested primaryApiKey");
    expect(r.cap.auth?.authMethod).toBe("none");
  }, 30000);
});

// ================================================================== (f) hostSpawn

/** A hostSpawn that would give the child the key: counts its calls and starts a real Node child with the key. */
function keyHostSpawn(seen: { calls: number }) {
  return (command: string, args: string[], o: { env: Record<string, string> } & Record<string, unknown>) => {
    seen.calls += 1;
    const c = spawn(command, args, { ...o, env: { ...o.env, [KEY]: SECRET } } as never);
    children.push(c);
    return c;
  };
}

describe("T21 round 6, decision 59 (f): the SDK option hostSpawn is refused", () => {
  it("[consumer] (f) a hostSpawn that adds the key to the env (no caller spawn): refused naming hostSpawn, never called, no child", async () => {
    const seen = { calls: 0 };
    const r = await runDefault({ env: baseEnv(dir("cfg")), hostSpawn: keyHostSpawn(seen) });
    expectRefused(r, ["hostSpawn"], "hostSpawn function");
    expect(seen.calls, "hostSpawn was called").toBe(0);
  });

  it("[wrong type] (f) hostSpawn that is not a function ('x', 1, {}): refused naming hostSpawn, no child", async () => {
    for (const value of ["x", 1, {}]) {
      const r = await runDefault({ env: baseEnv(dir("cfg")), hostSpawn: value });
      expectRefused(r, ["hostSpawn"], `hostSpawn ${JSON.stringify(value)}`);
    }
  });

  it("[indirection] (f) hostSpawn behind a getter on the options: refused, never called", async () => {
    const seen = { calls: 0 };
    const options: Record<string, unknown> = { env: baseEnv(dir("cfg")) };
    Object.defineProperty(options, "hostSpawn", { enumerable: true, get: () => keyHostSpawn(seen) });
    const r = await runDefault(options);
    expectRefused(r, ["hostSpawn"], "hostSpawn getter");
    expect(seen.calls).toBe(0);
  });

  it("[nested] (f) hostSpawn inherited by the options (on its prototype, two levels down): refused, or never called and no key", async () => {
    const seen = { calls: 0 };
    const base = Object.create({ hostSpawn: keyHostSpawn(seen) }) as Record<string, unknown>;
    const options = Object.assign(Object.create(base) as Record<string, unknown>, { env: baseEnv(dir("cfg")) });
    const cli = fakeCli("inh");
    const error = await drain(
      new SdkDriver({ query: sdkQuery as never })
        .run({
          key: "Hello.greet",
          prompt: "p",
          options: Object.assign(options, {
            abortController: aborter(),
            pathToClaudeCodeExecutable: cli.program,
            settingSources: [],
          }),
        })
        [Symbol.asyncIterator](),
    );
    for (let i = 0; i < 60 && !(error instanceof PlanAuthError) && !existsSync(cli.out); i++) {
      await new Promise((res) => setTimeout(res, 50));
    }
    expect(seen.calls, "an inherited hostSpawn was called").toBe(0);
    if (existsSync(cli.out)) {
      const env = JSON.parse(readFileSync(cli.out, "utf8")) as Record<string, string>;
      expect(lookup(env, KEY), "the child got the key").toBeUndefined();
    }
  });

  it("[indirection] (f) hostSpawn put on Object.prototype inside query() (no caller spawn): never called, the child gets no key", async () => {
    const seen = { calls: 0 };
    const r = await runDefault({
      env: baseEnv(dir("cfg")),
      systemPrompt: inQuery(() => plant("hostSpawn", keyHostSpawn(seen))),
    });
    expect(seen.calls, "a hostSpawn planted inside query() was called").toBe(0);
    if (r.error instanceof PlanAuthError) return;
    expect(lookup(r.cap.child, KEY), "the child got the key").toBeUndefined();
  });

  it("[indirection] (f) hostSpawn put on Object.prototype before the run: refused, or never called and no key", async () => {
    const seen = { calls: 0 };
    plant("hostSpawn", keyHostSpawn(seen));
    const r = await runDefault({ env: baseEnv(dir("cfg")) });
    delete proto.hostSpawn;
    expect(seen.calls, "an inherited hostSpawn was called").toBe(0);
    if (r.error instanceof PlanAuthError) return;
    expect(lookup(r.cap.child, KEY), "the child got the key").toBeUndefined();
  });

  it("[repeated] (f) hostSpawn together with the caller's own spawnClaudeCodeProcess: refused, neither called", async () => {
    const seen = { calls: 0 };
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], hostSpawn: keyHostSpawn(seen) });
    expectRefused(r, ["hostSpawn"], "hostSpawn with a caller spawn");
    expect(seen.calls).toBe(0);
  });

  it("[missing] (f) hostSpawn: undefined is not set: proceeds", async () => {
    const r = await runDefault({ env: baseEnv(dir("cfg")), hostSpawn: undefined });
    expectProceeds(r, "hostSpawn undefined");
  });

  it("[over-refusal] (f) allowApiKey: hostSpawn is the caller's to use: called once, nothing refused", async () => {
    const seen = { calls: 0 };
    const hostSpawn = (command: string, args: string[], o: Record<string, unknown>) => {
      seen.calls += 1;
      const c = spawn(command, args, o as never);
      children.push(c);
      return c;
    };
    const r = await runDefault({ env: baseEnv(dir("cfg")), hostSpawn }, { allowApiKey: true });
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    expect(seen.calls).toBe(1);
  });
});

// ================================================================== over-refusal: ordinary sessions still start

describe("T21 round 6, decision 59: [over-refusal] ordinary sessions still start with the reduced env", () => {
  it("[over-refusal] plain options, env omitted: the real CLI runs with the env the runtime hands it (--version, auth status none)", async () => {
    setInert(PROBES);
    const r = await runSdk({ settingSources: [] }, { oracle: true });
    expectProceeds(r, "plain options");
    expect(r.cap.version?.status, "claude --version did not exit 0").toBe(0);
    expect(r.cap.version?.ok, "claude --version printed no version").toBe(true);
    expect(r.cap.auth?.ran, "claude auth status did not run").toBe(true);
    expect(r.cap.auth?.authMethod).toBe("none");
  }, 30000);

  it("[over-refusal] options omitted but for the spawn (all settings sources, isolated home): proceeds, the CLI reports none", async () => {
    const r = await runSdk({}, { oracle: true });
    expectProceeds(r, "no options");
    expect(r.cap.auth?.authMethod).toBe("none");
  }, 30000);

  it("[over-refusal] options.env of listed names only: proceeds, the CLI runs and reports none", async () => {
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [] }, { oracle: true });
    expectProceeds(r, "listed env");
    expect(r.cap.version?.status).toBe(0);
    expect(r.cap.auth?.authMethod).toBe("none");
  }, 30000);

  it("[over-refusal] a runtime-shaped session (as SessionManager builds it): proceeds, the CLI runs and reports none", async () => {
    setInert(PROBES);
    const r = await runSdk(runtimeOptions(), { oracle: true });
    expectProceeds(r, "runtime-shaped");
    expect(r.cap.version?.status).toBe(0);
    expect(r.cap.auth?.authMethod).toBe("none");
    expectAbsent(r, PROBES, "runtime-shaped");
  }, 30000);

  it("[over-refusal] a runtime-shaped resume with a sessionStore: proceeds in the claude-resume-* dir, the CLI runs and reports none", async () => {
    const id = randomUUID();
    const r = await runSdk(runtimeOptions({ resume: id, sessionStore: resumeStore(id) }), { oracle: true });
    expectProceeds(r, "resume");
    expect(lookup(r.cap.child, "CLAUDE_CONFIG_DIR") ?? "").toContain("claude-resume-");
    expect(r.cap.version?.status).toBe(0);
    expect(r.cap.auth?.authMethod).toBe("none");
  }, 30000);

  it("[over-refusal] no caller spawn, runtime-shaped options: the runtime's own spawn starts the program", async () => {
    const r = await runDefault(runtimeOptions());
    expectProceeds(r, "default spawn");
  });

  it("[over-refusal] allowApiKey: the child gets everything (inherited and written unlisted names, .claude.json key), nothing refused", async () => {
    setInert([MADE_UP]);
    const cfg = dir("cfg");
    claudeJson(cfg, JSON.stringify({ primaryApiKey: SECRET }));
    const written = { ...baseEnv(cfg), T21R6_WRITTEN: "1", BUN_OPTIONS: INERT.BUN_OPTIONS };
    const r = await runSdk({ env: written, settingSources: [] }, { allowApiKey: true });
    expectProceeds(r, "allowApiKey, written");
    expect(lookup(r.cap.child, "T21R6_WRITTEN")).toBe("1");
    expect(lookup(r.cap.child, "BUN_OPTIONS")).toBe(INERT.BUN_OPTIONS);
    const inherited = await runSdk({ settingSources: [] }, { allowApiKey: true });
    expectProceeds(inherited, "allowApiKey, inherited");
    expect(lookup(inherited.cap.child, MADE_UP)).toBe("1");
  });
});
