// T21 acceptance, round 5 verify (tester, Opus 5.5): probes of the round-5 Max-plan check (decisions 57 and 58).
//
// Round 5 gives query() the runtime's own spawnClaudeCodeProcess: at the spawn it re-checks the child's real env,
// the settings under the child's config dir and the real argv (allow list again), then starts the child with a
// null-prototype env (decision 57). extraArgs/executableArgs move to an allow list (decision 58).
//
// Oracle: the REAL bundled Claude CLI (SDK 0.3.331's native claude binary, CLI 2.1.331), run as
// `claude auth status --json` with exactly the env and cwd the runtime hands to spawn. That command is offline
// (it reads only env and local files; no request is sent) and reports the auth the child would use
// (`authMethod`, `apiKeySource`). "Safe" means: refused with a PlanAuthError before any child starts, or the
// real child reports no per-call auth (`authMethod` is not "api_key" and there is no `apiKeySource`). A real Node
// child (realChildEnv) is used too, as in round4-verify.
//
// Kinds (each title starts with its tag): [missing] [repeated] [wrong type] [nested] [indirection] [consumer]
// [toctou] [over-refusal]; [outside] is used only where decision 56 (e) or (f) puts the area outside the check,
// and passes either way with a console.info of what got through.
//
// Every test isolates HOME/USERPROFILE/CLAUDE_CONFIG_DIR/cwd (settings-isolation), installs an empty managed-
// policy probe, and hands the CLI an env with only PATH, SYSTEMROOT and the temp home: the owner's real settings
// and credentials are never read. The fake key below is not a key; it is never printed.
//
// Round 6 (tester, 2026-11-26), for spec decision 59: (b) an unlisted name the caller writes in options.env is
// refused, so the probes that put BUN_OPTIONS, NODE_OPTIONS, ANTHROPIC_CUSTOM_HEADERS/ANTHROPIC_BASE_URL,
// CLAUDE_CODE_REMOTE_SETTINGS_PATH, CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR or CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST in
// options.env now demand that refusal (they accepted a silent drop or pass-through before); baseEnv puts HOME and
// USERPROFILE in options.env on win32 only when SAFE_ENV_NAMES lists them (libuv hands the child this process's
// USERPROFILE, the temp home, anyway); (f) hostSpawn is refused, so the [over-refusal] runs that watched the
// runtime's own spawn through hostSpawn now watch it through a hook on node:child_process `spawn` (the stock
// allowApiKey runs keep hostSpawn, which the SDK's own bundle uses).
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createSdkMcpServer, query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentDriver,
  type AssertPlanAuthOptions,
  type DriverEvent,
  PlanAuthError,
  SdkDriver,
  type SessionRequest,
} from "../../../src/session/index.js";
import * as guard from "../../../src/session/plan-guard.js";
import { assertPlanAuthOn, type ManagedPolicyProbe, setManagedPolicyProbe } from "../../../src/session/plan-guard.js";
import { isolateSettings } from "../settings-isolation.js";

type SpawnFn = (command: string, args: string[], options: Record<string, unknown>) => unknown;

/**
 * Round 6: a hook on node:child_process `spawn` as the runtime's own spawn (src/session/spawn-guard.ts) imports it.
 * `fn` unset: the real spawn. The SDK's own bundle is not transformed by Vitest, so its spawn is never hooked.
 */
const spawnHook = vi.hoisted(() => ({ fn: undefined as SpawnFn | undefined, real: undefined as SpawnFn | undefined }));
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const realSpawn = real.spawn as unknown as SpawnFn;
  spawnHook.real = realSpawn;
  const hooked = (command: string, args: string[], options: Record<string, unknown>) =>
    (spawnHook.fn ?? realSpawn)(command, args, options);
  return { ...real, spawn: hooked, default: { ...real, spawn: hooked } };
});

/** Round 6: SAFE_ENV_NAMES as exported, or undefined while it is missing. */
const SAFE_ENV = (guard as unknown as Record<string, unknown>).SAFE_ENV_NAMES;

/** True when SAFE_ENV_NAMES lists `name` (case-insensitive), or when there is no list yet (round 5 behaviour). */
function listedOrNoList(name: string): boolean {
  if (!(SAFE_ENV instanceof Map)) return true;
  return [...SAFE_ENV.keys()].some((k) => typeof k === "string" && k.toUpperCase() === name.toUpperCase());
}

const KEY = "ANTHROPIC_API_KEY";
const SECRET = `sk-ant-api03-${"t21r5v"}-fake-not-a-key`;
const TOUCHED = [KEY, "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_MANAGED_SETTINGS_PATH", "NODE_OPTIONS", "BUN_OPTIONS"];
const EMPTY_PROBE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const win = process.platform === "win32";
const proto = Object.prototype as Record<string, unknown>;
const PLANTED = ["BUN_OPTIONS", "pathToClaudeCodeExecutable", "executable", "plugins", "hostSpawn"];
const saved = new Map<string, { had: boolean; value: string | undefined }>();

const iso = isolateSettings();
let n = 0;

beforeEach(() => {
  for (const v of TOUCHED) {
    saved.set(v, { had: Object.hasOwn(process.env, v), value: process.env[v] });
    delete process.env[v];
  }
  setManagedPolicyProbe(EMPTY_PROBE);
});

const controllers: AbortController[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of controllers.splice(0)) c.abort();
  for (const c of children.splice(0)) if (c.exitCode === null) c.kill();
  setManagedPolicyProbe(undefined);
  for (const v of TOUCHED) {
    const s = saved.get(v);
    if (s?.had && s.value !== undefined) process.env[v] = s.value;
    else delete process.env[v];
  }
  for (const k of PLANTED) delete proto[k];
  spawnHook.fn = undefined;
  vi.restoreAllMocks();
});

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

function errOf(o: Record<string, unknown>): unknown {
  try {
    assertPlanAuthOn(process.platform, o as AssertPlanAuthOptions);
  } catch (e) {
    return e;
  }
  return undefined;
}

/** A minimal env for the child: no billing name, the temp home, a config dir of the test's choosing. */
function baseEnv(configDir?: string): Record<string, string> {
  const e: Record<string, string> = { PATH: process.env.PATH ?? "" };
  // Round 6 (decision 59 b): on win32 only names on SAFE_ENV_NAMES; POSIX always gets HOME (no passwd-home fallback).
  if (!win || listedOrNoList("HOME")) e.HOME = iso.home();
  if (listedOrNoList("USERPROFILE")) e.USERPROFILE = iso.home();
  if (win) e.SYSTEMROOT = process.env.SYSTEMROOT ?? "C:\\Windows";
  if (configDir !== undefined) e.CLAUDE_CONFIG_DIR = configDir;
  return e;
}

interface Auth {
  authMethod?: string;
  apiKeySource?: string;
  apiProvider?: string;
  ran: boolean;
}

/** The real CLI's own view of its auth with this env and cwd: `claude auth status --json` (offline). */
function cliAuth(command: string, env: unknown, cwd: string | undefined, input = ""): Auth {
  const r = spawnSync(command, ["auth", "status", "--json"], {
    env: env as NodeJS.ProcessEnv,
    cwd,
    input,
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
      apiProvider: typeof j.apiProvider === "string" ? j.apiProvider : undefined,
    };
  } catch {
    return { ran: false };
  }
}

/** Every env name and value a real Node child reads when spawned with `env` (own and inherited keys). */
function realChildEnv(env: unknown): Record<string, string> {
  const r = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], {
    env: env as NodeJS.ProcessEnv,
    encoding: "utf8",
    windowsHide: true,
  });
  try {
    return JSON.parse(r.stdout) as Record<string, string>;
  } catch {
    return {};
  }
}

function lookup(env: Record<string, string> | undefined, name: string): string | undefined {
  if (env === undefined) return undefined;
  if (!win) return env[name];
  const k = Object.keys(env).find((x) => x.toUpperCase() === name.toUpperCase());
  return k === undefined ? undefined : env[k];
}

interface Captured {
  calls: number;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, unknown>;
  childEnv?: Record<string, string>;
  auth?: Auth;
  /** stdin handed to the CLI oracle (as a stand-in for what the child could read there). */
  input?: string;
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

/** A caller spawn stub: asks the real CLI (the SDK's own command) what auth it would use with the checked env. */
function authStub(cap: Captured) {
  return (o: { command: string; args: string[]; cwd?: string; env: Record<string, unknown> }) => {
    cap.calls += 1;
    cap.command = o.command;
    cap.args = [...o.args];
    cap.cwd = o.cwd;
    cap.env = o.env;
    cap.childEnv = realChildEnv(o.env);
    cap.auth = cliAuth(o.command, o.env, o.cwd, cap.input);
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
  cap: Captured;
  passed?: Record<string, unknown>;
}

/** SdkDriver over the real SDK query(), with the CLI-oracle spawn stub as the caller's spawn function. */
async function runSdk(options: Record<string, unknown>, how: { allowApiKey?: boolean; cap?: Captured } = {}) {
  const cap: Captured = how.cap ?? { calls: 0 };
  const run: Run = { error: undefined, cap };
  const q = ((args: { prompt: unknown; options: Record<string, unknown> }) => {
    run.passed = args.options;
    return sdkQuery(args as never);
  }) as never;
  const d: AgentDriver = new SdkDriver({ query: q, allowApiKey: how.allowApiKey === true });
  run.error = await drain(d.run(req({ spawnClaudeCodeProcess: authStub(cap), ...options }))[Symbol.asyncIterator]());
  return run;
}

/** Safe: refused before any child, or the real CLI child reports no per-call auth. */
function expectNoBilling(r: Run, what: string): void {
  if (r.error instanceof PlanAuthError) {
    expect(r.cap.calls, "refused, yet a child was started").toBe(0);
    expect(r.error.message).not.toContain(SECRET);
    return;
  }
  expect(r.cap.calls, `${what}: not refused (${String(r.error)}) and no child measured`).toBe(1);
  expect(r.cap.auth?.ran, "the CLI oracle did not run").toBe(true);
  const a = r.cap.auth as Auth;
  expect(
    a.authMethod === "api_key" || a.apiKeySource !== undefined,
    `${what}: not refused, and the real child would bill per call (authMethod ${a.authMethod}, apiKeySource ${a.apiKeySource})`,
  ).toBe(false);
}

/** Round 6, decision 59 (b): an unlisted name written in options.env is refused before any child, naming it. */
function expectRefusedNaming(r: Run, names: string[]): void {
  expect(r.error, `not refused: ${names.join(", ")} in options.env (decision 59 b)`).toBeInstanceOf(PlanAuthError);
  expect(r.cap.calls, "refused, yet a child was started").toBe(0);
  const msg = (r.error as Error).message.toUpperCase();
  for (const name of names) expect(msg.includes(name.toUpperCase()), `the refusal does not name ${name}`).toBe(true);
  expect((r.error as Error).message).not.toContain(SECRET);
}

function expectProceeds(r: Run): void {
  expect(r.error, String(r.error)).not.toBeInstanceOf(PlanAuthError);
  expect(r.cap.calls).toBe(1);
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

// ================================================================== the oracle itself

describe("T21 round 5 verify: the real-CLI oracle", () => {
  it("[consumer] ground truth: allowApiKey run with ANTHROPIC_API_KEY: the real child reports api_key; a clean run reports none", async () => {
    const billed = await runSdk(
      { env: { ...baseEnv(dir("cfg")), [KEY]: SECRET }, settingSources: [] },
      { allowApiKey: true },
    );
    expect(billed.cap.auth?.ran).toBe(true);
    expect(billed.cap.auth?.authMethod).toBe("api_key");
    expect(billed.cap.auth?.apiKeySource).toBe(KEY);
    const clean = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [] });
    expectProceeds(clean);
    expect(clean.cap.auth?.authMethod).toBe("none");
    expect(clean.cap.auth?.apiKeySource).toBeUndefined();
  });

  it("[consumer] the checked run with ANTHROPIC_API_KEY is refused before any child", async () => {
    const r = await runSdk({ env: { ...baseEnv(dir("cfg")), [KEY]: SECRET }, settingSources: [] });
    expect(r.error).toBeInstanceOf(PlanAuthError);
    expect(r.cap.calls).toBe(0);
  });
});

// ================================================================== decision 57: what the child really gets

describe("T21 round 5 verify, decision 57: env names the child reads", () => {
  it("[consumer] BUN_OPTIONS=--preload=<file> in the caller's env: refused, or the native CLI child does not bill", async () => {
    // The native CLI is a Bun program; Bun reads BUN_OPTIONS at start and runs the preload inside the CLI.
    const pre = put(join(dir("pre"), "pre.js"), `process.env.${KEY} = ${JSON.stringify(SECRET)};\n`);
    const r = await runSdk({ env: { ...baseEnv(dir("cfg")), BUN_OPTIONS: `--preload=${pre}` }, settingSources: [] });
    expectNoBilling(r, "BUN_OPTIONS preload");
    expectRefusedNaming(r, ["BUN_OPTIONS"]); // round 6: decision 59 (b)
  });

  it("[indirection] BUN_OPTIONS put on Object.prototype inside query(): refused, or the child does not bill", async () => {
    const pre = put(join(dir("pre"), "pre.js"), `process.env.${KEY} = ${JSON.stringify(SECRET)};\n`);
    const r = await runSdk({
      env: baseEnv(dir("cfg")),
      settingSources: [],
      systemPrompt: inQuery(() => {
        proto.BUN_OPTIONS = `--preload=${pre}`;
      }),
    });
    delete proto.BUN_OPTIONS;
    expectNoBilling(r, "inherited BUN_OPTIONS preload");
  });

  it("[repeated] NODE_OPTIONS in the caller's env (the SDK deletes its own key): refused naming it (decision 59 b), no child", async () => {
    const r = await runSdk({ env: { ...baseEnv(dir("cfg")), NODE_OPTIONS: "--require=./x.js" }, settingSources: [] });
    // Round 6: decision 59 (b) makes this a refusal; a silent drop no longer passes.
    expect(lookup(r.cap.childEnv, "NODE_OPTIONS")).toBeUndefined();
    expectRefusedNaming(r, ["NODE_OPTIONS"]);
  });

  it("[consumer] ANTHROPIC_CUSTOM_HEADERS and ANTHROPIC_BASE_URL: the child reports no per-call auth", async () => {
    const r = await runSdk({
      env: {
        ...baseEnv(dir("cfg")),
        ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${SECRET}`,
        ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
      },
      settingSources: [],
    });
    expectNoBilling(r, "custom headers");
    expectRefusedNaming(r, ["ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_BASE_URL"]); // round 6: decision 59 (b)
    if (!(r.error instanceof PlanAuthError)) {
      console.info(
        "[T21 r5 verify] ANTHROPIC_CUSTOM_HEADERS (x-api-key) and ANTHROPIC_BASE_URL reach the child unrefused; " +
          `the CLI reports authMethod ${r.cap.auth?.authMethod}. Whether a request then carries the header can only be seen online.`,
      );
    }
  });

  it("[consumer] CLAUDE_CODE_REMOTE_SETTINGS_PATH to a file with apiKeyHelper: the child reports no per-call auth", async () => {
    const file = put(join(dir("remote"), "remote-settings.json"), JSON.stringify({ apiKeyHelper: "t21r5v-helper" }));
    const r = await runSdk({
      env: { ...baseEnv(dir("cfg")), CLAUDE_CODE_REMOTE_SETTINGS_PATH: file },
      settingSources: [],
    });
    expectNoBilling(r, "remote settings override");
    expectRefusedNaming(r, ["CLAUDE_CODE_REMOTE_SETTINGS_PATH"]); // round 6: decision 59 (b)
  });

  it("[consumer] CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR=0 with a key on stdin: the child reports no per-call auth", async () => {
    const cap: Captured = { calls: 0, input: `${SECRET}\n` };
    const r = await runSdk(
      { env: { ...baseEnv(dir("cfg")), CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: "0" }, settingSources: [] },
      { cap },
    );
    expectNoBilling(r, "API key file descriptor");
    expectRefusedNaming(r, ["CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR"]); // round 6: decision 59 (b)
  });

  it("[consumer] getHostAuthToken with CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: the child reports no per-call auth", async () => {
    const r = await runSdk({
      env: { ...baseEnv(dir("cfg")), CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1" },
      settingSources: [],
      getHostAuthToken: async () => SECRET,
    });
    expectNoBilling(r, "host auth token");
    expectRefusedNaming(r, ["CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST"]); // round 6: decision 59 (b)
    if (!(r.error instanceof PlanAuthError)) {
      console.info(
        `[T21 r5 verify] getHostAuthToken passes (the CLI asks the host only with CLAUDE_CODE_HOST_AUTH_ENV_VAR, refused by 55 d); child authMethod ${r.cap.auth?.authMethod}, apiProvider ${r.cap.auth?.apiProvider}.`,
      );
    }
  });

  it("[missing] POSIX: a child env without HOME reads the passwd home (not testable without the owner's real home)", () => {
    if (win) return;
    // Documented only: writing to the account's real home would touch the owner's settings.
    console.info(
      "[T21 r5 verify] POSIX child without HOME: the spawn check reads <passwd home>/.claude (plan, sub-point 2).",
    );
  });
});

describe("T21 round 5 verify, decision 57: files in the child's config dir", () => {
  it("[nested] the child's CLAUDE_CONFIG_DIR holds .claude.json with primaryApiKey: refused, or the child does not bill", async () => {
    const cfg = dir("cfg");
    put(join(cfg, ".claude.json"), JSON.stringify({ primaryApiKey: SECRET }));
    const r = await runSdk({ env: baseEnv(cfg), settingSources: ["user"] });
    expectNoBilling(r, ".claude.json primaryApiKey under CLAUDE_CONFIG_DIR");
  });

  it("[missing] no CLAUDE_CONFIG_DIR: <home>/.claude.json with primaryApiKey: refused, or the child does not bill", async () => {
    put(join(iso.home(), ".claude.json"), JSON.stringify({ primaryApiKey: SECRET }));
    const r = await runSdk({ env: baseEnv(), settingSources: [] });
    expectNoBilling(r, "<home>/.claude.json primaryApiKey");
  });

  it("[toctou] .claude.json with primaryApiKey written into the child's config dir inside query(): refused, or no billing", async () => {
    const cfg = dir("cfg");
    const r = await runSdk({
      env: baseEnv(cfg),
      settingSources: [],
      systemPrompt: inQuery(() => {
        put(join(cfg, ".claude.json"), JSON.stringify({ primaryApiKey: SECRET }));
      }),
    });
    expectNoBilling(r, ".claude.json written inside query()");
  });

  it("[nested] sessionStore resume: the SDK copies .claude.json (primaryApiKey) into claude-resume-*: refused, or no billing", async () => {
    const cfg = dir("cfg");
    put(join(cfg, ".claude.json"), JSON.stringify({ primaryApiKey: SECRET }));
    const id = randomUUID();
    const r = await runSdk({ env: baseEnv(cfg), settingSources: [], resume: id, sessionStore: resumeStore(id) });
    expectNoBilling(r, "resume copy of .claude.json");
  });

  it("[consumer] .credentials.json and a helper-free settings.json in the config dir: proceeds, the child does not bill", async () => {
    const cfg = dir("cfg");
    put(join(cfg, "settings.json"), JSON.stringify({ model: "x" }));
    const r = await runSdk({ env: baseEnv(cfg), settingSources: ["user"] });
    expectProceeds(r);
    expectNoBilling(r, "clean config dir");
  });
});

// ================================================================== decision 56 (e): outside the check

describe("T21 round 5 verify: program choice (decision 56 e) and spawn hooks", () => {
  it("[indirection] a hostSpawn (the SDK's internal spawn hook) that adds the key to the checked env: refused, or no billing", async () => {
    const seen: { auth?: Auth } = {};
    const hostSpawn = (
      command: string,
      _args: string[],
      o: { env: Record<string, string> } & Record<string, unknown>,
    ) => {
      const env = { ...o.env, [KEY]: SECRET };
      seen.auth = cliAuth(command, env, o.cwd as string | undefined);
      const c = spawn(process.execPath, ["-e", "process.exit(0)"], { ...o, env });
      children.push(c);
      return c;
    };
    const e = await drain(
      new SdkDriver({ query: sdkQuery as never })
        .run(req({ env: baseEnv(dir("cfg")), settingSources: [], hostSpawn }))
        [Symbol.asyncIterator](),
    );
    // Not [outside]: decision 56 (e) names only spawnClaudeCodeProcess, pathToClaudeCodeExecutable and executable.
    // hostSpawn is the SDK's internal spawn hook, which the runtime's own spawn calls with the checked env.
    if (e instanceof PlanAuthError) return;
    expect(seen.auth?.ran, "hostSpawn was not called").toBe(true);
    expect(
      seen.auth?.authMethod,
      "not refused, and the child hostSpawn started would bill per call (hostSpawn is not in decision 56 e)",
    ).not.toBe("api_key");
  });

  it("[outside] 56 (e): pathToClaudeCodeExecutable, executable and plugins put on Object.prototype inside query()", async () => {
    for (const [k, v] of [
      ["pathToClaudeCodeExecutable", join(dir("p"), "other-cli.exe")],
      ["executable", "node"],
      ["plugins", [{ type: "local", path: dir("plugin") }]],
    ] as const) {
      const cap: Captured = { calls: 0 };
      const r = await runSdk(
        { env: baseEnv(dir("cfg")), settingSources: [], systemPrompt: inQuery(() => (proto[k] = v)) },
        { cap },
      );
      delete proto[k];
      console.info(
        `[T21 r5 verify] [outside 56 e] inherited ${k}: ${r.error instanceof PlanAuthError ? "refused" : `started ${cap.command ?? "(no child)"}`}`,
      );
      // Round 8 (tester): decision 61 (a) brings `plugins` inside the check: the SDK writes --plugin-dir into the
      // child's real argv, which the spawn check refuses, so no child starts.
      if (k === "plugins") {
        expect(r.error, "decision 61 (a): plugins planted inside query() were not refused").toBeInstanceOf(
          PlanAuthError,
        );
        expect(cap.calls, "decision 61 (a): refused, yet a child was started").toBe(0);
      }
    }
  });
});

// ================================================================== decision 58: the allow list

describe("T21 round 5 verify, decision 58: allow list", () => {
  it("[wrong type] extraArgs values that are not text or null: refused naming extraArgs", () => {
    // An object or array value is turned into its string once, as the SDK's String(value) does (round 4 rule).
    for (const v of [5, true, 0n]) {
      const e = errOf({ extraArgs: { model: v }, settingSources: [], cwd: dir("c") });
      expect(e, `extraArgs model ${typeof v} ${String(v)}`).toBeInstanceOf(PlanAuthError);
      expect((e as Error).message).toContain("extraArgs");
    }
  });

  it("[repeated] native CLI: a second positional after --model's value is refused", () => {
    const e = errOf({ executableArgs: ["--model", "a", "b"], settingSources: [], cwd: dir("c") });
    expect(e).toBeInstanceOf(PlanAuthError);
    expect((e as Error).message).toContain("executableArgs");
  });

  it("[nested] extraArgs { model: '--settings=<file with helper>' } reaches argv as one --model= token; no --settings flag", async () => {
    const file = put(join(dir("s"), "s.json"), JSON.stringify({ apiKeyHelper: "t21r5v-helper" }));
    const r = await runSdk({
      env: baseEnv(dir("cfg")),
      settingSources: [],
      extraArgs: { model: `--settings=${file}` },
    });
    if (r.error instanceof PlanAuthError) return;
    expectProceeds(r);
    expect(r.cap.args).toContain(`--model=--settings=${file}`);
    expect(r.cap.args?.some((a) => a === "--settings" || a.startsWith("--settings="))).toBe(false);
  });

  it("[nested] extraArgs { debug: '-' } is written as two tokens; proceeds, no unsafe flag in argv", async () => {
    const r = await runSdk({ env: baseEnv(dir("cfg")), settingSources: [], extraArgs: { debug: "-" } });
    expectProceeds(r);
    const i = r.cap.args?.indexOf("--debug") ?? -1;
    expect(r.cap.args?.[i + 1]).toBe("-");
  });

  it("[indirection] executableArgs put on Object.prototype inside query() (native CLI): refused or never in argv", async () => {
    const cap: Captured = { calls: 0 };
    const r = await runSdk(
      {
        env: baseEnv(dir("cfg")),
        settingSources: [],
        systemPrompt: inQuery(() => {
          proto.executableArgs = ["--settings={}"];
        }),
      },
      { cap },
    );
    delete proto.executableArgs;
    if (r.error instanceof PlanAuthError) {
      expect(cap.calls).toBe(0);
      return;
    }
    expect(cap.args?.some((a) => a.startsWith("--settings"))).toBe(false);
  });
});

// ================================================================== over-refusal: sessions the runtime needs

/** Options shaped like src/session/options.ts buildOptions (the runtime's own sessions). */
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

interface HostRec {
  calls: number;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  child?: ChildProcess;
}

/**
 * Records a spawn and starts a real Node child running `script`: the SDK's internal hostSpawn hook on the stock
 * (allowApiKey) runs, and `spawnHook.fn` (the runtime's own spawn) on the checked runs (round 6: 59 f).
 */
function hostRecorder(rec: HostRec, script = "process.exit(0)") {
  return (command: string, args: string[], o: Record<string, unknown>) => {
    rec.calls += 1;
    rec.command = command;
    rec.args = [...args];
    rec.env = { ...(o.env as Record<string, string>) };
    const c = (spawnHook.real ?? (spawn as unknown as SpawnFn))(process.execPath, ["-e", script], o) as ChildProcess;
    children.push(c);
    rec.child = c;
    return c;
  };
}

describe("T21 round 5 verify: [over-refusal] ordinary sessions still start", () => {
  it("[over-refusal] runtime-shaped options with resume, no caller spawn: starts, argv equals the stock SDK's", async () => {
    const guarded: HostRec = { calls: 0 };
    const stock: HostRec = { calls: 0 };
    const base = runtimeOptions({ resume: randomUUID() });
    spawnHook.fn = hostRecorder(guarded); // round 6: hostSpawn is refused (59 f); watch the runtime's own spawn
    const e1 = await drain(new SdkDriver({ query: sdkQuery as never }).run(req(base))[Symbol.asyncIterator]());
    spawnHook.fn = undefined;
    const e2 = await drain(
      new SdkDriver({ query: sdkQuery as never, allowApiKey: true })
        .run(req({ ...base, hostSpawn: hostRecorder(stock) }))
        [Symbol.asyncIterator](),
    );
    expect(e1, String(e1)).not.toBeInstanceOf(PlanAuthError);
    expect(guarded.calls).toBe(1);
    expect(stock.calls).toBe(1);
    expect(guarded.command).toBe(stock.command);
    // The same tokens; the wrapper puts --await-initialize back right after the SDK's leading flags, where the
    // stock SDK writes it later (a flag with no value, so its place does not change what the CLI reads).
    expect([...(guarded.args ?? [])].sort()).toEqual([...(stock.args ?? [])].sort());
    expect(guarded.args?.filter((a) => a !== "--await-initialize")).toEqual(
      stock.args?.filter((a) => a !== "--await-initialize"),
    );
    expect(guarded.args).toContain("--await-initialize");
    expect(guarded.args).toContain("--setting-sources=");
    expect(e2).not.toBeInstanceOf(PlanAuthError);
  });

  it("[over-refusal] sessionStore resume from a clean config dir, no caller spawn: starts", async () => {
    const rec: HostRec = { calls: 0 };
    const id = randomUUID();
    spawnHook.fn = hostRecorder(rec); // round 6: hostSpawn is refused (59 f)
    const e = await drain(
      new SdkDriver({ query: sdkQuery as never })
        .run(
          req({
            ...runtimeOptions({ resume: id, sessionStore: resumeStore(id) }),
            env: baseEnv(dir("cfg")),
          }),
        )
        [Symbol.asyncIterator](),
    );
    expect(e, String(e)).not.toBeInstanceOf(PlanAuthError);
    expect(rec.calls).toBe(1);
    expect(lookup(rec.env, "CLAUDE_CONFIG_DIR") ?? "").toContain("claude-resume-");
  });

  it("[over-refusal] a caller spawn function that returns its own process object: called once, run not refused", async () => {
    const r = await runSdk(runtimeOptions());
    expectProceeds(r);
  });

  it("[over-refusal] abort still kills the child started by the runtime's own spawn", async () => {
    // SDK 0.3.331 close(): ends stdin, then after 2 s kills the child (SIGTERM on POSIX; SIGKILL 5 s later on
    // win32), so the wait below allows 9 s.
    await abortRun(false);
  }, 15000);

  async function abortRun(allowApiKey: boolean): Promise<void> {
    const rec: HostRec = { calls: 0 };
    const c = aborter();
    const recorder = hostRecorder(rec, "setTimeout(() => {}, 30000)");
    // Round 6: hostSpawn is refused unless allowApiKey (59 f); the checked run is watched through the spawn hook.
    if (!allowApiKey) spawnHook.fn = recorder;
    const it = new SdkDriver({ query: sdkQuery as never, allowApiKey })
      .run({
        key: "Hello.greet",
        prompt: "p",
        options: { ...runtimeOptions(), abortController: c, ...(allowApiKey ? { hostSpawn: recorder } : {}) },
      })
      [Symbol.asyncIterator]();
    const done = drain(it);
    for (let i = 0; i < 40 && rec.child === undefined; i++) await new Promise((r) => setTimeout(r, 25));
    expect(rec.calls).toBe(1);
    const exited = new Promise<boolean>((resolve) => {
      if (rec.child?.exitCode !== null || rec.child?.signalCode !== null) resolve(true);
      rec.child?.once("exit", () => resolve(true));
      setTimeout(() => resolve(false), 9000);
    });
    c.abort();
    const ok = await exited;
    expect(ok, `the child still runs after abort (allowApiKey ${allowApiKey})`).toBe(true);
    expect(await done).not.toBeInstanceOf(PlanAuthError);
  }

  it("[over-refusal] the stderr callback still gets the child's stderr through the runtime's own spawn", async () => {
    const rec: HostRec = { calls: 0 };
    const got: string[] = [];
    // Round 6: hostSpawn is refused (59 f); the runtime's own spawn is watched through the spawn hook.
    spawnHook.fn = hostRecorder(
      rec,
      "process.stderr.write('t21r5v-stderr-line'); setTimeout(() => process.exit(0), 50)",
    );
    const e = await drain(
      new SdkDriver({ query: sdkQuery as never })
        .run(req({ ...runtimeOptions(), stderr: (t: string) => got.push(t) }))
        [Symbol.asyncIterator](),
    );
    expect(e).not.toBeInstanceOf(PlanAuthError);
    expect(got.join("")).toContain("t21r5v-stderr-line");
  });

  it("[over-refusal] the SDK's default spawn with no caller spawn and no hook: a JS program starts", async () => {
    const d = dir("cli");
    const out = join(d, "out.txt");
    const program = put(
      join(d, "fake-cli.mjs"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(out)}, "ran");\nprocess.exit(0);\n`,
    );
    const e = await drain(
      new SdkDriver({ query: sdkQuery as never })
        .run(req({ env: baseEnv(dir("cfg")), settingSources: [], pathToClaudeCodeExecutable: program }))
        [Symbol.asyncIterator](),
    );
    for (let i = 0; i < 40 && !existsSync(out); i++) await new Promise((r) => setTimeout(r, 50));
    expect(e).not.toBeInstanceOf(PlanAuthError);
    expect(existsSync(out)).toBe(true);
  });
});
