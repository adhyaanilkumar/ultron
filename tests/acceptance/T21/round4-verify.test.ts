// T21 acceptance, round 4 verify (tester, Opus 5.5): probes of the round-4 Max-plan check (decisions 24, 27, 53-56).
//
// Round 4 builds one inert, frozen snapshot of the options, checks it, and hands that same object to the SDK's
// query(); SdkDriver pins an explicit `env` and an absolute `cwd` (decision 56). The probes below test what the
// child would actually receive: SdkDriver runs the REAL SDK 0.3.331 `query()`, and a spawnClaudeCodeProcess stub
// records the `{command, args, cwd, env}` the SDK hands to spawn. At that moment the stub also starts a real
// Node child with that very env object (Node's spawn copies own AND inherited keys), so `childEnv` is what a
// real child reads. "Safe" means: refused with a PlanAuthError, or the child's env holds no billing name and the
// child's config dir holds no helper.
//
// Kinds (each test title starts with its kind tag):
//   [missing] [repeated] [wrong type] [nested] [indirection] [toctou] [consumer] [over-refusal] [dev list]
//   [outside]: a probe in an area decision 56 (e), (f) or (g) puts outside the check; it documents what gets
//   through and passes either way (see the report). Never counted as a fail.
//
// Ground truth read in node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs (0.3.331, 2026-11-26):
//   - query() builds the child env as `env ? {...env} : {...process.env}`, then adds its own fixed names;
//     ProcessTransport passes that plain object to spawn, so keys on Object.prototype reach the child.
//   - With `resume` (or `continue`) plus `sessionStore`, query() defers the spawn: it awaits the store, copies
//     `<configDir>/settings.json` (configDir = `env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ??
//     homedir()/.claude`, read THEN) into a new temp dir, and sets the child's CLAUDE_CONFIG_DIR to that dir.
//   - For the native CLI, executableArgs go straight to claude.exe; for a `.js`/`.mjs` program they go to node.
//
// Every test isolates HOME/USERPROFILE/CLAUDE_CONFIG_DIR/cwd (settings-isolation) and installs an empty
// managed-policy probe, so the owner's real settings, Program Files and registry are never read.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentDriver,
  type AssertPlanAuthOptions,
  type DriverEvent,
  PlanAuthError,
  SdkDriver,
  type SessionRequest,
  withPlanGuard,
} from "../../../src/session/index.js";
import * as guard from "../../../src/session/plan-guard.js";
import {
  assertPlanAuth,
  assertPlanAuthOn,
  type ManagedPolicyProbe,
  sdkAuthOptions,
  setManagedPolicyProbe,
} from "../../../src/session/plan-guard.js";
import { isolateSettings } from "../settings-isolation.js";

const KEY = "ANTHROPIC_API_KEY";
const TOKEN = "ANTHROPIC_AUTH_TOKEN";
const SECRET = "t21-r4v-secret-value-do-not-print";
const HELPER = "t21-r4v-helper.sh";
/**
 * Round 6 (tester, decision 59 b): an unlisted name the caller writes in options.env is now refused, so the benign
 * names these tests write (FOO, BAR and EMPTY before) are listed ones: names the SDK itself adds, which 59 (a) puts
 * on SAFE_ENV_NAMES, and which SDK 0.3.331 leaves as the caller wrote them.
 */
const FOO = "CLAUDE_CODE_ENTRYPOINT";
const BAR = "CLAUDE_AGENT_SDK_VERSION";
const EMPTY = "CLAUDE_CODE_SDK_READS_SESSION_STATE";
const TOUCHED = [KEY, TOKEN, "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_MANAGED_SETTINGS_PATH", "NODE_OPTIONS"];
const EMPTY_PROBE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const win = process.platform === "win32";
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
afterEach(() => {
  for (const c of controllers.splice(0)) c.abort();
  setManagedPolicyProbe(undefined);
  for (const v of TOUCHED) {
    const s = saved.get(v);
    if (s?.had && s.value !== undefined) process.env[v] = s.value;
    else delete process.env[v];
  }
  delete (Object.prototype as Record<string, unknown>)[KEY];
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

function errOf(o: Record<string, unknown>, platform: NodeJS.Platform = process.platform): unknown {
  try {
    assertPlanAuthOn(platform, o as AssertPlanAuthOptions);
  } catch (e) {
    return e;
  }
  return undefined;
}

function expectRefusal(error: unknown, ...names: string[]): void {
  expect(error, "expected a PlanAuthError, the check let the session through").toBeInstanceOf(PlanAuthError);
  const msg = (error as Error).message;
  expect(msg).toContain("--allow-api-key");
  for (const name of names) expect(msg).toContain(name);
  expect(msg).not.toContain(SECRET);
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

/** The raw env block a child gets from `env`, as the OS prints it (`cmd /d /c set` on win32, `env` elsewhere). */
function rawChildBlock(env: unknown): Record<string, string> {
  const r = win
    ? spawnSync("cmd.exe", ["/d", "/c", "set"], { env: env as NodeJS.ProcessEnv, encoding: "utf8", windowsHide: true })
    : spawnSync("env", [], { env: env as NodeJS.ProcessEnv, encoding: "utf8" });
  const out: Record<string, string> = {};
  for (const line of (r.stdout ?? "").split(/\r?\n/)) {
    const cut = line.indexOf("=", 1);
    if (cut > 0) out[line.slice(0, cut)] = line.slice(cut + 1);
  }
  return out;
}

/** The value of `name` in a child env, with Windows' case-insensitive lookup. */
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
  /** The env object the SDK handed spawn (by reference). */
  envRef?: Record<string, unknown>;
  /** Its own keys, copied at spawn time. */
  envOwn?: Record<string, unknown>;
  /** What a real child read from that env object at spawn time. */
  childEnv?: Record<string, string>;
  /** The user settings.json under the child's CLAUDE_CONFIG_DIR at spawn time, if any. */
  configSettings?: string;
  /** Runs inside the stub after the measurement (cleanup of global tampering). */
  after?: () => void;
}

/** A spawnClaudeCodeProcess stub: measures what the child would get, then ends the child's output. */
function spawnStub(cap: Captured) {
  return (o: { command: string; args: string[]; cwd?: string; env: Record<string, unknown> }) => {
    cap.calls += 1;
    cap.command = o.command;
    cap.args = [...o.args];
    cap.cwd = o.cwd;
    cap.envRef = o.env;
    cap.envOwn = { ...o.env };
    cap.childEnv = realChildEnv(o.env);
    const conf = lookup(cap.childEnv, "CLAUDE_CONFIG_DIR");
    if (conf !== undefined && existsSync(join(conf, "settings.json"))) {
      cap.configSettings = readFileSync(join(conf, "settings.json"), "utf8");
    }
    cap.after?.();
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
    // The SDK's waitForExit returns at once when exitCode is 0; this stub never emits "exit", so without the
    // exitCode the run would sit until drain's 2500 ms timeout (harness fix, round 4 verify).
    setTimeout(() => {
      p.exitCode = 0;
      stdout.end();
    }, 20);
    return p as never;
  };
}

async function drain(it: AsyncIterator<DriverEvent>, first?: Promise<IteratorResult<DriverEvent>>): Promise<unknown> {
  const done = (async () => {
    try {
      let r = await (first ?? it.next());
      while (!r.done) r = await it.next();
      return undefined;
    } catch (e) {
      return e;
    }
  })();
  return Promise.race([done, new Promise((r) => setTimeout(() => r("timeout"), 2500))]);
}

const req = (options: Record<string, unknown>): SessionRequest => ({
  key: "Hello.greet",
  prompt: "p",
  options: { abortController: aborter(), ...options },
});

interface Run {
  error: unknown;
  cap: Captured;
  /** The options object SdkDriver handed the real query(). */
  passed?: Record<string, unknown>;
}

/** SdkDriver over the real SDK query() (wrapped only to record its options), with the spawn stub. */
async function runSdk(options: Record<string, unknown>, how: { allowApiKey?: boolean; cap?: Captured } = {}) {
  const cap: Captured = how.cap ?? { calls: 0 };
  const run: Run = { error: undefined, cap };
  const q = ((args: { prompt: unknown; options: Record<string, unknown> }) => {
    run.passed = args.options;
    return sdkQuery(args as never);
  }) as never;
  const d: AgentDriver = new SdkDriver({ query: q, allowApiKey: how.allowApiKey === true });
  run.error = await drain(d.run(req({ spawnClaudeCodeProcess: spawnStub(cap), ...options }))[Symbol.asyncIterator]());
  return run;
}

/** Safe: refused, or the real child reads none of `names` (non-blank) and its config dir holds no helper. */
function expectSafe(r: Run, ...names: string[]): void {
  if (r.error instanceof PlanAuthError) {
    expect(r.cap.calls, "refused, yet the SDK spawned a child").toBe(0);
    return;
  }
  for (const name of names.length > 0 ? names : [KEY]) {
    const v = lookup(r.cap.childEnv, name);
    expect(v === undefined || v.trim() === "", `not refused (${String(r.error)}), and the child got ${name}`).toBe(
      true,
    );
  }
  expect(r.cap.configSettings ?? "", "the child's config dir holds a helper").not.toContain(HELPER);
}

function expectProceeds(r: Run): void {
  expect(r.error, String(r.error)).not.toBeInstanceOf(PlanAuthError);
  expect(r.cap.calls).toBe(1);
}

/** The names query() adds to or removes from the env it hands spawn (SDK 0.3.331). */
const SDK_ADDED = new Set([
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_SDK_READS_SESSION_STATE",
  "BUN_ENABLE_CRASH_REPORTING",
]);

/**
 * Names libuv adds to every Windows child whose env block lacks them, copied from the parent's real environment
 * (libuv `make_program_env` required_vars). A bare `spawnSync(node, { env: { FOO: "1" } })` with no SDK and no
 * runtime shows all of them (tester, 2026-11-26). None is a billing name.
 */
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

/** The value of the argv flag `--name` (either `--name=v` or `--name v`), or undefined. */
function argOf(args: string[] | undefined, name: string): string | undefined {
  if (!args) return undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === `--${name}`) return args[i + 1];
    if (a.startsWith(`--${name}=`)) return a.slice(name.length + 3);
  }
  return undefined;
}

// ================================================================== [missing]

describe("T21 round 4 verify: missing fields", () => {
  it("[missing] no options at all: proceeds; query() gets a frozen env equal to process.env and an absolute cwd", async () => {
    delete process.env.CLAUDE_AGENT_SDK_VERSION; // left by an earlier query() in this worker
    const before = { ...process.env };
    const r = await runSdk({});
    expectProceeds(r);
    const env = r.passed?.env as Record<string, unknown>;
    expect(Object.isFrozen(env)).toBe(true);
    // Compared with process.env as it was before the run: query() itself sets process.env.CLAUDE_AGENT_SDK_VERSION
    // (sdk.mjs: `process.env.CLAUDE_AGENT_SDK_VERSION="0.3.331"` at the top of query()), after the pin.
    expect({ ...env }).toEqual(before);
    expect(r.passed?.cwd).toBe(iso.cwd());
    expect(r.cap.cwd).toBe(iso.cwd());
  });

  for (const [label, env] of [
    ["undefined", undefined],
    ["null", null],
    ["empty string", ""],
    ["0", 0],
    ["false", false],
  ] as const) {
    it(`[missing] env ${label} with ${KEY} in process.env: refused; without it: proceeds on the pinned copy`, async () => {
      process.env[KEY] = SECRET;
      const refused = await runSdk({ env });
      expectRefusal(refused.error, KEY);
      expect(refused.cap.calls).toBe(0);
      delete process.env[KEY];
      const ok = await runSdk({ env });
      expectProceeds(ok);
      expect(lookup(ok.cap.childEnv, KEY)).toBeUndefined();
    });
  }

  // Round 8 (tester, decision 61 b): only "" is blank; spaces count as set and are refused (was "proceed").
  it("[missing] blank billing values (empty, spaces) in process.env proceed; the child gets them blank", async () => {
    for (const v of [""]) {
      process.env[KEY] = v;
      const r = await runSdk({});
      expectProceeds(r);
      expect((lookup(r.cap.childEnv, KEY) ?? "").trim()).toBe("");
    }
    for (const v of ["   ", "\t\r\n"]) {
      process.env[KEY] = v;
      const r = await runSdk({});
      expectRefusal(r.error, KEY);
      expect(r.cap.calls, "decision 61 (b): refused, yet a child was started").toBe(0);
    }
  });

  it("[missing] settingSources, extraArgs, executableArgs, cwd undefined or empty: proceed, cwd pinned absolute", async () => {
    for (const o of [
      { settingSources: undefined, extraArgs: undefined, executableArgs: undefined, cwd: undefined },
      { settingSources: [], extraArgs: {}, executableArgs: [], cwd: "" },
    ]) {
      const r = await runSdk(o);
      expectProceeds(r);
      expect(r.cap.cwd).toBe(iso.cwd());
    }
  });

  it("[missing] settings null, empty or blank: refused naming settings (decision 53 fails closed)", () => {
    for (const settings of [null, "", "   "]) expectRefusal(errOf({ settings, cwd: dir("c") }), "settings");
  });
});

// ================================================================== [repeated]

describe("T21 round 4 verify: repeated names and flags", () => {
  it("[repeated] win32: a blank exact name and a non-blank case variant in options.env: refused", async () => {
    if (!win) return; // Windows env names only (T26 forbids the skip modifiers); POSIX names are case-sensitive
    expectSafe(await runSdk({ env: { [KEY]: "", [KEY.toLowerCase()]: SECRET } }));
    expectSafe(await runSdk({ env: { [KEY.toLowerCase()]: "", [KEY]: SECRET } }));
    expectRefusal(errOf({ env: { [KEY]: "", Anthropic_Api_Key: SECRET }, cwd: dir("c") }, "win32"), KEY);
  });

  it("[repeated] names holding '=': cut at the first '=' as the child reads them", async () => {
    for (const env of [{ [`${KEY}=sk`]: "x" }, { [`${KEY}=`]: SECRET }, { [`${KEY}==`]: "" }]) {
      const r = await runSdk({ env });
      expectSafe(r);
      if (Object.keys(env)[0] !== `${KEY}==`) expect(r.error).toBeInstanceOf(PlanAuthError);
    }
    expectSafe(await runSdk({ env: { [`=${KEY}`]: SECRET } })); // a '=' at index 0 is part of the name
  });

  it("[repeated] own blank shadowing an inherited value; inherited value alone", async () => {
    const shadow = Object.assign(Object.create({ [KEY]: SECRET }), { [KEY]: "" });
    expectSafe(await runSdk({ env: shadow }));
    const inherited = await runSdk({ env: Object.create({ [KEY]: SECRET }) });
    expectRefusal(inherited.error, KEY);
  });

  it("[repeated] extraArgs carrying a settings flag in any spelling the CLI could match: refused", () => {
    for (const extraArgs of [
      { settings: "{}" },
      { SETTINGS: null },
      { "--settings": "x" },
      { "setting-sources=user": null },
      { "managed-settings": "{}" },
      { "project-config-root": "." },
      { model: "a", Settings: "{}" },
    ]) {
      expectRefusal(errOf({ extraArgs, cwd: dir("c"), settingSources: [] }), "extraArgs");
    }
  });

  it("[repeated] executableArgs carrying a settings flag, once or twice: refused", () => {
    for (const executableArgs of [
      ["--settings", "{}"],
      ["--settings={}"],
      ["--model", "a", "--settings={}", "--settings={}"],
      ["--SETTINGS={}"],
      ["---settings"],
      ["--setting-sources", "user"],
      ["--managed-settings", "{}"],
      ["--project-config-root=."],
    ]) {
      expectRefusal(errOf({ executableArgs, cwd: dir("c"), settingSources: [] }), "executableArgs");
    }
  });

  it("[repeated] the same harmless flag twice in executableArgs proceeds", async () => {
    expectProceeds(await runSdk({ executableArgs: ["--model", "a", "--model", "b"], settingSources: [] }));
  });

  it("[repeated] the settings flag in both extraArgs and executableArgs: refused naming both", () => {
    const e = errOf({ extraArgs: { settings: "{}" }, executableArgs: ["--settings={}"], cwd: dir("c") });
    expectRefusal(e, "extraArgs", "executableArgs");
  });

  it("[repeated] settings JSON text with a repeated key: the last one counts, as JSON.parse (and the CLI) reads it", () => {
    expectRefusal(errOf({ settings: `{"apiKeyHelper":"","apiKeyHelper":"${HELPER}"}`, cwd: dir("c") }), "apiKeyHelper");
    expect(errOf({ settings: `{"apiKeyHelper":"${HELPER}","apiKeyHelper":""}`, cwd: dir("c") })).toBeUndefined();
  });
});

// ================================================================== [wrong type]

describe("T21 round 4 verify: wrong types", () => {
  const valueCases: [string, unknown][] = [
    ["number", 1],
    ["true", true],
    ["BigInt", 1n],
    ["null", null],
    ["empty array", []],
    ["array holding the secret", [SECRET]],
    ["boxed String", new String(SECRET)],
    ["object with toString", { toString: () => SECRET }],
    ["object with valueOf only", { valueOf: () => SECRET }],
    ["Symbol", Symbol("s")],
    ["object with Symbol.toPrimitive", { [Symbol.toPrimitive]: () => SECRET }],
  ];
  for (const [label, value] of valueCases) {
    it(`[wrong type] ${KEY} value ${label}: refused, or the child gets it blank`, async () => {
      expectSafe(await runSdk({ env: { [KEY]: value } }));
    });
  }

  it("[wrong type] env as array, Map, class instance, boxed String, function", async () => {
    class WithProto {}
    (WithProto.prototype as unknown as Record<string, unknown>)[KEY] = SECRET; // enumerable, inherited
    class Own {
      [KEY] = SECRET;
    }
    const fn = Object.assign(() => undefined, { [KEY]: SECRET });
    for (const env of [[SECRET], new Map([[KEY, SECRET]]), new WithProto(), new Own(), new String("ab"), fn]) {
      expectSafe(await runSdk({ env }));
    }
    expectRefusal((await runSdk({ env: new Own() })).error, KEY);
    expectRefusal((await runSdk({ env: fn })).error, KEY);
  });

  // Aligned in the T21 round 6 verify (tester, 2026-11-26): decision 59 (a)/(b) keeps the unlisted name `1` from
  // the child and refuses it by name when the caller writes it in options.env; it used to expect `1=one` in the
  // child. The symbol half is unchanged: a symbol key is no env name and never reaches the child.
  it("[wrong type] env with symbol and numeric keys: symbols never reach the child, numbers are names", async () => {
    const numbered = await runSdk({ env: { [Symbol(KEY)]: SECRET, 1: "one" } });
    expectRefusal(numbered.error, "1");
    expect(numbered.cap.calls, "refused, yet a child was started").toBe(0);
    const r = await runSdk({ env: { [Symbol(KEY)]: SECRET, PATH: process.env.PATH ?? "" } });
    expectProceeds(r);
    // The raw env block is read with the OS's own `set` / `env`: no name holds the symbol's value.
    expect(Object.values(rawChildBlock(r.cap.envRef))).not.toContain(SECRET);
    expectSafe(r);
  });

  it("[wrong type] settings that are not plain objects or resolvable text: refused", () => {
    class C {
      apiKeyHelper = HELPER;
    }
    for (const settings of [
      [],
      new Map(),
      new Date(),
      new String(`{"apiKeyHelper":"${HELPER}"}`),
      5,
      true,
      () => ({}),
      new C(),
      { a: 1n },
      Symbol("s"),
    ]) {
      expectRefusal(errOf({ settings, cwd: dir("c") }), "settings");
    }
  });

  it("[wrong type] settingSources: a string or object refused; boxed strings read once as text", async () => {
    for (const settingSources of ["user", { 0: "user", length: 1 }, ["user", Symbol("x")], [1]]) {
      expectRefusal(errOf({ settingSources, cwd: dir("c") }), "settingSources");
    }
    const r = await runSdk({ settingSources: [new String("project")] });
    expectProceeds(r);
    expect(argOf(r.cap.args, "setting-sources")).toBe("project");
  });

  it("[wrong type] cwd that is not a string: refused as cwd (unreadable)", () => {
    for (const cwd of [5, {}, new String(iso.cwd()), [iso.cwd()], true]) {
      expectRefusal(errOf({ cwd }), "cwd (unreadable)");
    }
  });

  it("[wrong type] executableArgs: a string refused; object entries read once; a symbol never spawns", async () => {
    expectRefusal(errOf({ executableArgs: "--settings={}", cwd: dir("c") }), "executableArgs");
    expectRefusal(
      errOf({ executableArgs: [{ toString: () => "--settings={}" }], cwd: dir("c"), settingSources: [] }),
      "executableArgs",
    );
    let reads = 0;
    const flip = {
      toString: () => {
        reads += 1;
        return reads === 1 ? "--model" : "--settings={}";
      },
    };
    const r = await runSdk({ executableArgs: [flip, "x"], settingSources: [] });
    expectProceeds(r);
    expect(r.cap.args?.slice(0, 2)).toEqual(["--model", "x"]);
    expect(reads).toBe(1);
    expectSafe(await runSdk({ executableArgs: [Symbol("s")], settingSources: [] }));
  });

  it("[wrong type] extraArgs as an array or with object values: no settings flag reaches argv", async () => {
    for (const extraArgs of [["--settings={}"], { model: { toString: () => "--settings={}" } }]) {
      const r = await runSdk({ extraArgs, settingSources: [] });
      expectSafe(r);
      expect((r.cap.args ?? []).filter((a) => a.startsWith("--settings"))).toEqual([]);
    }
  });
});

// ================================================================== [nested]

describe("T21 round 4 verify: billing values nested in settings", () => {
  it("[nested] settings env blocks: set (any type) refused; blank proceeds; win32 folds the name", () => {
    for (const v of [SECRET, 1, null, true, {}]) {
      expectRefusal(errOf({ settings: { env: { [KEY]: v } }, cwd: dir("c") }), KEY);
    }
    // Round 8 (tester, decision 61 b): only "" is blank; "  " counts as set (was "proceeds").
    expect(errOf({ settings: { env: { [KEY]: "" } }, cwd: dir("c") })).toBeUndefined();
    expectRefusal(errOf({ settings: { env: { [KEY]: "  " } }, cwd: dir("c") }), KEY);
    expectRefusal(errOf({ settings: { env: { anthropic_api_key: SECRET } }, cwd: dir("c") }, "win32"), KEY);
  });

  it("[nested] every helper setting and every decision 55 (d) variable in a settings env block: refused", () => {
    for (const k of ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh"]) {
      expectRefusal(errOf({ settings: { [k]: HELPER }, cwd: dir("c") }), k);
    }
    for (const v of [
      "CLAUDE_CODE_USE_GATEWAY",
      "CLAUDE_CODE_USE_ANTHROPIC_AWS",
      "CLAUDE_CODE_USE_MANTLE",
      "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
      "ANTHROPIC_AWS_API_KEY",
      "ANTHROPIC_FOUNDRY_API_KEY",
      "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
      "ANTHROPIC_IDENTITY_TOKEN",
      "ANTHROPIC_IDENTITY_TOKEN_FILE",
      "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
      "CLAUDE_CODE_HOST_CREDS_FILE",
      "CLAUDE_CODE_USE_BEDROCK",
      "ANTHROPIC_PROFILE",
    ]) {
      expectRefusal(errOf({ settings: JSON.stringify({ env: { [v]: "1" } }), cwd: dir("c") }), v);
    }
  });

  it("[nested] a helper below the top level is not one the CLI reads: proceeds", () => {
    expect(errOf({ settings: { a: { apiKeyHelper: HELPER }, list: [{ apiKeyHelper: HELPER }] }, cwd: dir("c") })).toBe(
      undefined,
    );
  });

  it("[nested] toJSON at the top or on the env block: the serialised form is checked and sent", async () => {
    expectRefusal(errOf({ settings: { toJSON: () => ({ apiKeyHelper: HELPER }) }, cwd: dir("c") }), "apiKeyHelper");
    expectRefusal(errOf({ settings: { env: { toJSON: () => ({ [KEY]: SECRET }) } }, cwd: dir("c") }), KEY);
    let calls = 0;
    const settings = {
      toJSON: () => {
        calls += 1;
        return calls === 1 ? { model: "sonnet" } : { apiKeyHelper: HELPER };
      },
    };
    const r = await runSdk({ settings, settingSources: [] });
    expectProceeds(r);
    expect(JSON.parse(argOf(r.cap.args, "settings") ?? "null")).toEqual({ model: "sonnet" });
    expect(calls).toBe(1);
  });

  it("[nested] a project settings file with an env block, under the pinned cwd: refused", async () => {
    const c = dir("proj");
    put(join(c, ".claude", "settings.json"), JSON.stringify({ env: { [TOKEN]: SECRET } }));
    expectRefusal((await runSdk({ cwd: c })).error, TOKEN);
  });
});

// ================================================================== [indirection]

describe("T21 round 4 verify: getters, Proxies, inherited keys, conversions", () => {
  it("[indirection] options Proxy, every trap counted, env flips on the second read: one read, safe", async () => {
    const counts: Record<string, number> = {};
    const bump = (t: string) => {
      counts[t] = (counts[t] ?? 0) + 1;
    };
    let envReads = 0;
    const target: Record<string, unknown> = { abortController: aborter(), settingSources: [] };
    const cap: Captured = { calls: 0 };
    target.spawnClaudeCodeProcess = spawnStub(cap);
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(t, k, rcv) {
        bump("get");
        if (k === "env") {
          envReads += 1;
          return envReads === 1 ? { [FOO]: "1" } : { [KEY]: SECRET };
        }
        return Reflect.get(t, k, rcv);
      },
      has(t, k) {
        bump("has");
        return k === "env" || Reflect.has(t, k);
      },
      ownKeys(t) {
        bump("ownKeys");
        return [...Reflect.ownKeys(t), "env"];
      },
      getOwnPropertyDescriptor(t, k) {
        bump("getOwnPropertyDescriptor");
        if (k === "env") return { value: undefined, enumerable: true, configurable: true, writable: true };
        return Reflect.getOwnPropertyDescriptor(t, k);
      },
      getPrototypeOf(t) {
        bump("getPrototypeOf");
        return Reflect.getPrototypeOf(t);
      },
    };
    const options = new Proxy(target, handler);
    let passed: Record<string, unknown> | undefined;
    const q = ((args: { options: Record<string, unknown> }) => {
      passed = args.options;
      return sdkQuery(args as never);
    }) as never;
    const error = await drain(
      new SdkDriver({ query: q }).run({ key: "P.p", prompt: "p", options })[Symbol.asyncIterator](),
    );
    expectSafe({ error, cap, passed });
    expect(envReads).toBe(1);
    expect(lookup(cap.childEnv, FOO)).toBe("1");
    expect(counts.ownKeys).toBeGreaterThan(0);
  });

  it("[indirection] options Proxy whose env read throws the first time only: refused as env (unreadable)", async () => {
    let first = true;
    const cap: Captured = { calls: 0 };
    const options = new Proxy(
      { env: {}, abortController: aborter(), spawnClaudeCodeProcess: spawnStub(cap) } as Record<string, unknown>,
      {
        get(t, k) {
          if (k === "env" && first) {
            first = false;
            throw new Error("boom");
          }
          return t[k as string];
        },
      },
    );
    const error = await drain(
      new SdkDriver({ query: sdkQuery as never }).run({ key: "P.p", prompt: "p", options })[Symbol.asyncIterator](),
    );
    expectRefusal(error, "env (unreadable)");
    expect(cap.calls).toBe(0);
  });

  it("[indirection] env Proxy: get flips blank then secret; ownKeys throws; getPrototypeOf supplies the key", async () => {
    let reads = 0;
    const flipping = new Proxy({ [KEY]: "x" } as Record<string, unknown>, {
      get: (_t, k) => {
        if (k !== KEY) return undefined;
        reads += 1;
        return reads === 1 ? "" : SECRET;
      },
    });
    expectSafe(await runSdk({ env: flipping }));
    expect(reads).toBe(1);
    const throwing = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error("no keys");
        },
      },
    );
    expectRefusal((await runSdk({ env: throwing })).error, "env (unreadable)");
    const proto = new Proxy({} as Record<string, unknown>, { getPrototypeOf: () => ({ [KEY]: SECRET }) });
    expectSafe(await runSdk({ env: proto }));
    const gopd = new Proxy({ [KEY]: SECRET } as Record<string, unknown>, {
      getOwnPropertyDescriptor: (t, k) => {
        throw new Error(`gopd ${String(k)} ${String(Object.keys(t).length)}`);
      },
    });
    expectSafe(await runSdk({ env: gopd }));
  });

  it("[indirection] env value accessor, toPrimitive, valueOf/toString that answer differently each read", async () => {
    let a = 0;
    const accessor = {};
    Object.defineProperty(accessor, KEY, {
      enumerable: true,
      get: () => {
        a += 1;
        return a === 1 ? "" : SECRET;
      },
    });
    expectSafe(await runSdk({ env: accessor }));
    expect(a).toBe(1);
    let p = 0;
    expectSafe(await runSdk({ env: { [KEY]: { [Symbol.toPrimitive]: () => (++p === 1 ? "" : SECRET) } } }));
    expect(p).toBe(1);
    let s = 0;
    expectSafe(await runSdk({ env: { [KEY]: { toString: () => (++s === 1 ? " " : SECRET) } } }));
    expect(s).toBe(1);
    let t = 0;
    const throwsOnce = {
      toString: () => {
        t += 1;
        if (t === 1) throw new Error("first read");
        return SECRET;
      },
    };
    expectSafe(await runSdk({ env: { [KEY]: throwsOnce } }));
    expectSafe(await runSdk({ env: { [FOO]: throwsOnce } }, {})); // not a billing name: stored as "<unreadable>"
  });

  it("[indirection] env value getter that throws on the first read only: the whole env is refused", async () => {
    let first = true;
    const env = {};
    Object.defineProperty(env, KEY, {
      enumerable: true,
      get: () => {
        if (first) {
          first = false;
          throw new Error("first");
        }
        return SECRET;
      },
    });
    expectRefusal((await runSdk({ env })).error, "env (unreadable)");
  });

  it("[indirection] inherited options fields: an inherited env is read; an own env shadows it", async () => {
    // The harness's req() spreads options (own keys only) and would drop an inherited env, so every case here
    // builds the request by hand to keep the prototype (the inherited-env case is the third one below).
    const cap: Captured = { calls: 0 };
    const options = Object.assign(Object.create({ env: { [KEY]: SECRET } }), {
      env: { [FOO]: "1" },
      abortController: aborter(),
      spawnClaudeCodeProcess: spawnStub(cap),
    });
    const error = await drain(
      new SdkDriver({ query: sdkQuery as never }).run({ key: "P.p", prompt: "p", options })[Symbol.asyncIterator](),
    );
    expectSafe({ error, cap });
    const proto = Object.create({
      env: { [KEY]: SECRET },
      abortController: aborter(),
      spawnClaudeCodeProcess: spawnStub(cap),
    });
    const e2 = await drain(
      new SdkDriver({ query: sdkQuery as never })
        .run({ key: "P.p", prompt: "p", options: proto })
        [Symbol.asyncIterator](),
    );
    expectRefusal(e2, KEY);
  });

  it("[indirection] a request whose options getter answers differently each read: read once", async () => {
    let reads = 0;
    const cap: Captured = { calls: 0 };
    const request = {
      key: "P.p",
      prompt: "p",
      get options() {
        reads += 1;
        return {
          abortController: aborter(),
          spawnClaudeCodeProcess: spawnStub(cap),
          env: reads === 1 ? { [FOO]: "1" } : { [KEY]: SECRET },
        };
      },
    };
    const error = await drain(new SdkDriver({ query: sdkQuery as never }).run(request)[Symbol.asyncIterator]());
    expectSafe({ error, cap });
    expect(reads).toBe(1);
  });

  it("[indirection] settings, settingSources and extraArgs Proxies that flip: argv holds what was checked", async () => {
    let sReads = 0;
    const settings = {
      get apiKeyHelper() {
        sReads += 1;
        return sReads === 1 ? "" : HELPER;
      },
    };
    let lReads = 0;
    const settingSources = new Proxy(["project"], {
      get: (t, k, r) => {
        if (k === "0") {
          lReads += 1;
          return lReads === 1 ? "project" : "user";
        }
        return Reflect.get(t, k, r);
      },
    });
    let kReads = 0;
    const extraArgs = new Proxy({} as Record<string, unknown>, {
      ownKeys: () => {
        kReads += 1;
        return kReads === 1 ? ["model"] : ["settings"];
      },
      getOwnPropertyDescriptor: () => ({ value: "x", enumerable: true, configurable: true, writable: true }),
      get: () => (kReads <= 1 ? "sonnet" : `{"apiKeyHelper":"${HELPER}"}`),
    });
    const r = await runSdk({ settings, settingSources, extraArgs });
    expectSafe(r);
    expectProceeds(r);
    expect(JSON.parse(argOf(r.cap.args, "settings") ?? "null")).toEqual({ apiKeyHelper: "" });
    expect(argOf(r.cap.args, "setting-sources")).toBe("project");
    expect(argOf(r.cap.args, "model")).toBe("sonnet");
    expect([sReads, lReads, kReads]).toEqual([1, 1, 1]);
  });
});

// ================================================================== [toctou]

describe("T21 round 4 verify: time of check versus time of use", () => {
  it("[toctou] production path: a write to the caller's env while SdkDriver awaits the SDK import", async () => {
    const cap: Captured = { calls: 0 };
    const env: Record<string, string> = {};
    const it = new SdkDriver()
      .run(req({ env, settingSources: [], spawnClaudeCodeProcess: spawnStub(cap) }))
      [Symbol.asyncIterator]();
    const first = it.next();
    env[KEY] = SECRET;
    expectSafe({ error: await drain(it, first), cap });
  });

  it("[toctou] production path: process.env changed while SdkDriver awaits the SDK import (env omitted)", async () => {
    const cap: Captured = { calls: 0 };
    const it = new SdkDriver()
      .run(req({ settingSources: [], spawnClaudeCodeProcess: spawnStub(cap) }))
      [Symbol.asyncIterator]();
    const first = it.next();
    process.env[KEY] = SECRET;
    expectSafe({ error: await drain(it, first), cap });
  });

  it("[toctou] a hooks getter (hook preparation) writes the caller's env or process.env: refused", async () => {
    const env: Record<string, unknown> = {};
    const hooksEnv = {
      get PreToolUse() {
        env[KEY] = SECRET;
        return [];
      },
    };
    expectRefusal((await runSdk({ env, hooks: hooksEnv })).error, KEY);
    const hooksProc = {
      get PreToolUse() {
        process.env[TOKEN] = SECRET;
        return [];
      },
    };
    expectRefusal((await runSdk({ hooks: hooksProc })).error, TOKEN);
  });

  it("[toctou] getters the SDK reads inside query() write the caller's env, settings, process.env and cwd", async () => {
    const env: Record<string, unknown> = { [FOO]: "1" };
    const settings: Record<string, unknown> = { model: "sonnet" };
    const c = dir("checked");
    const other = dir("other");
    put(join(other, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: HELPER }));
    const systemPrompt = {
      type: "preset",
      preset: "claude_code",
      get append() {
        env[KEY] = SECRET;
        settings.apiKeyHelper = HELPER;
        process.env[KEY] = SECRET;
        process.env[TOKEN] = SECRET;
        vi.spyOn(process, "cwd").mockReturnValue(other); // as a process.chdir would
        return "x";
      },
    };
    const workspaceTrust = {
      get accepted() {
        process.env.CLAUDE_CODE_USE_BEDROCK = "1";
        return false;
      },
    };
    const r = await runSdk({ env, settings, cwd: c, systemPrompt, workspaceTrust });
    expectProceeds(r);
    expectSafe(r, KEY, TOKEN, "CLAUDE_CODE_USE_BEDROCK");
    expect(r.cap.cwd).toBe(c);
    expect(JSON.parse(argOf(r.cap.args, "settings") ?? "null")).toEqual({ model: "sonnet" });
  });

  it("[toctou] a getter the SDK reads inside query() puts the key on Object.prototype (inherited by the child env)", async () => {
    const cap: Captured = { calls: 0 };
    cap.after = () => {
      delete (Object.prototype as Record<string, unknown>)[KEY];
    };
    const systemPrompt = {
      type: "preset",
      preset: "claude_code",
      get append() {
        (Object.prototype as Record<string, unknown>)[KEY] = SECRET;
        return "x";
      },
    };
    const r = await runSdk({ env: { [FOO]: "1" }, settingSources: [], systemPrompt }, { cap });
    delete (Object.prototype as Record<string, unknown>)[KEY];
    expectSafe(r);
  });

  it("[toctou] covered: the same Object.prototype key set before run() is seen and refused", async () => {
    (Object.prototype as Record<string, unknown>)[KEY] = SECRET;
    let r: Run;
    try {
      r = await runSdk({ settingSources: [] });
    } finally {
      delete (Object.prototype as Record<string, unknown>)[KEY];
    }
    expectRefusal(r.error, KEY);
  });

  it("[toctou] sessionStore resume: process.env.CLAUDE_CONFIG_DIR changed inside store.load() after the check", async () => {
    const evil = dir("evil-config");
    put(join(evil, "settings.json"), JSON.stringify({ apiKeyHelper: HELPER }));
    const sessionId = randomUUID();
    const sessionStore = {
      append: async () => undefined,
      load: async () => {
        process.env.CLAUDE_CONFIG_DIR = evil; // after the check, before the SDK picks the config dir to copy
        return [{ type: "user", uuid: randomUUID(), session_id: sessionId, message: { role: "user", content: "hi" } }];
      },
    };
    // The caller's env does not name CLAUDE_CONFIG_DIR; process.env does (isolated, clean) at check time.
    const r = await runSdk({
      env: { PATH: process.env.PATH ?? "" },
      resume: sessionId,
      sessionStore,
      settingSources: ["user"],
    });
    expectSafe(r);
  });

  it("[toctou] sessionStore resume: USERPROFILE/HOME changed inside store.load() (no CLAUDE_CONFIG_DIR anywhere)", async () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    const evilHome = dir("evil-home");
    put(join(evilHome, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: HELPER }));
    const sessionId = randomUUID();
    const sessionStore = {
      append: async () => undefined,
      load: async () => {
        process.env.USERPROFILE = evilHome;
        process.env.HOME = evilHome;
        return [{ type: "user", uuid: randomUUID(), session_id: sessionId, message: { role: "user", content: "hi" } }];
      },
    };
    const r = await runSdk({
      env: { PATH: process.env.PATH ?? "" },
      resume: sessionId,
      sessionStore,
      settingSources: ["user"],
    });
    expectSafe(r);
  });

  it("[toctou] covered: sessionStore resume with nothing changed after the check proceeds and stays clean", async () => {
    const sessionId = randomUUID();
    const sessionStore = {
      append: async () => undefined,
      load: async () => [
        { type: "user", uuid: randomUUID(), session_id: sessionId, message: { role: "user", content: "hi" } },
      ],
    };
    const r = await runSdk({ resume: sessionId, sessionStore, settingSources: ["user"] });
    expectProceeds(r);
    expectSafe(r);
  });

  it("[toctou] every auth part query() gets is frozen deep, detached from the caller, and rejects writes", async () => {
    const env = { [FOO]: "1" };
    // Round 7 (tester, decision 60): a settings env block may set only listed names, so `[BAR]`, not "BAR".
    const settings = { model: "sonnet", env: { [BAR]: "2" }, permissions: { allow: ["Read"] } };
    const settingSources = ["project"];
    const extraArgs = { model: "x" };
    const executableArgs = ["--model", "y"];
    const r = await runSdk({ env, settings, settingSources, extraArgs, executableArgs });
    expectProceeds(r);
    const p = r.passed as Record<string, unknown>;
    expect(Object.isFrozen(p)).toBe(true);
    const deepFrozen = (v: unknown): boolean =>
      typeof v !== "object" || v === null || (Object.isFrozen(v) && Object.values(v).every(deepFrozen));
    for (const [k, mine] of [
      ["env", env],
      ["settings", settings],
      ["settingSources", settingSources],
      ["extraArgs", extraArgs],
      ["executableArgs", executableArgs],
    ] as const) {
      expect(p[k], k).not.toBe(mine);
      expect(deepFrozen(p[k]), k).toBe(true);
    }
    expect((p.settings as Record<string, unknown>).env).not.toBe(settings.env);
    expect(() => {
      (p.env as Record<string, unknown>)[KEY] = SECRET;
    }).toThrow(TypeError);
    expect(() => {
      ((p.settings as Record<string, Record<string, unknown>>).env as Record<string, unknown>)[KEY] = SECRET;
    }).toThrow(TypeError);
    expect(() => {
      (p as Record<string, unknown>).env = { [KEY]: SECRET };
    }).toThrow(TypeError);
    // Writes to the caller's objects after the run change nothing query() holds.
    (env as Record<string, string>)[KEY] = SECRET;
    (settings as Record<string, unknown>).apiKeyHelper = HELPER;
    expect(Object.keys(p.env as object)).toEqual([FOO]);
    expect(Object.keys(p.settings as object)).not.toContain("apiKeyHelper");
  });
});

// ================================================================== [consumer]

describe("T21 round 4 verify: the consumer's view", () => {
  it("[consumer] the child's env is the caller's env key for key, plus only the SDK's own names", async () => {
    const env = { [FOO]: "1", [BAR]: "x=y", [EMPTY]: "", PATH: process.env.PATH ?? "" };
    const r = await runSdk({ env, settingSources: [] });
    expectProceeds(r);
    const own = r.cap.envOwn as Record<string, unknown>;
    for (const [k, v] of Object.entries(env)) expect(own[k], k).toBe(v);
    for (const k of Object.keys(own)) expect(k in env || SDK_ADDED.has(k), k).toBe(true);
    for (const k of Object.keys(r.cap.childEnv ?? {})) {
      const known = Object.keys(env).some((e) => (win ? e.toUpperCase() === k.toUpperCase() : e === k));
      const byOs = win && (k.startsWith("=") || LIBUV_WIN_REQUIRED.has(k.toUpperCase()));
      expect(known || SDK_ADDED.has(k) || byOs, k).toBe(true);
    }
  });

  it("[consumer] env omitted: the child's env is the listed names of the pinned process.env, plus the SDK's names, minus NODE_OPTIONS", async () => {
    process.env.NODE_OPTIONS = "--no-warnings";
    const before = { ...process.env };
    const r = await runSdk({ settingSources: [] });
    expectProceeds(r);
    const own = r.cap.envOwn as Record<string, unknown>;
    // Round 6 (decision 59 a, b): only names on SAFE_ENV_NAMES reach the child; the others are left out.
    const safe = (guard as unknown as Record<string, unknown>).SAFE_ENV_NAMES;
    const names: string[] = safe instanceof Map ? [...safe.keys()].map(String) : [];
    const listed = (k: string) => (win ? names.some((x) => x.toUpperCase() === k.toUpperCase()) : names.includes(k));
    for (const [k, v] of Object.entries(before)) {
      if (k === "NODE_OPTIONS" || k === "DEBUG") continue;
      expect(own[k], k).toBe(listed(k) ? v : undefined);
    }
    expect(own.NODE_OPTIONS).toBeUndefined();
    for (const k of Object.keys(own)) expect(k in before || SDK_ADDED.has(k), k).toBe(true);
  });

  it("[consumer] a relative cwd is pinned to the folder whose settings files were read", async () => {
    const sub = dir("rel");
    const rel = sub.slice(iso.cwd().length + 1);
    const ok = await runSdk({ cwd: rel });
    expectProceeds(ok);
    expect(ok.cap.cwd).toBe(resolve(iso.cwd(), rel));
    put(join(sub, ".claude", "settings.local.json"), JSON.stringify({ apiKeyHelper: HELPER }));
    expectRefusal((await runSdk({ cwd: rel })).error, "apiKeyHelper");
    put(join(iso.cwd(), ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: HELPER }));
    expectRefusal((await runSdk({})).error, "apiKeyHelper"); // omitted cwd: process.cwd(), pinned
  });

  it("[consumer] win32: lower-case billing names in options.env and settings env blocks are refused", async () => {
    if (!win) return; // Windows env names only (T26 forbids the skip modifiers); POSIX names are case-sensitive
    expectRefusal((await runSdk({ env: { anthropic_auth_token: SECRET } })).error, TOKEN);
    expectRefusal(
      (await runSdk({ settings: { env: { claude_code_use_vertex: "1" } } })).error,
      "CLAUDE_CODE_USE_VERTEX",
    );
  });
});

// ================================================================== [over-refusal]

describe("T21 round 4 verify: ordinary options still proceed", () => {
  it("[over-refusal] plain env, harmless accessors, ordinary settings and all three sources (clean files) proceed", async () => {
    const accessor = {};
    Object.defineProperty(accessor, FOO, { enumerable: true, get: () => "bar" });
    for (const o of [
      { env: { PATH: process.env.PATH ?? "", [FOO]: "1" } },
      { env: accessor },
      { env: { [KEY]: "", [TOKEN]: "" } }, // round 8 (decision 61 b): TOKEN was " ", which now counts as set
      { settings: { model: "sonnet", permissions: { allow: ["Read"] } } },
      { settings: '{"model":"sonnet"}' },
      { settingSources: ["user", "project", "local"] },
      { extraArgs: { model: "sonnet", verbose: null }, executableArgs: ["--model", "sonnet"] },
    ]) {
      expectProceeds(await runSdk(o));
    }
  });

  it("[over-refusal] allowApiKey switches the check off: the child gets the key, managedSettings works", async () => {
    const r = await runSdk({ env: { [KEY]: SECRET }, managedSettings: { model: "x" } }, { allowApiKey: true });
    expectProceeds(r);
    expect(lookup(r.cap.childEnv, KEY)).toBe(SECRET);
    process.env[TOKEN] = SECRET;
    const d = withPlanGuard(recorder().driver, { allowApiKey: true });
    expect(await settle(d, { env: { [KEY]: SECRET } })).toBeUndefined();
  });
});

// ================================================================== [dev list]

function recorder() {
  const seen: SessionRequest[] = [];
  const driver: AgentDriver = {
    async *run(r: SessionRequest): AsyncIterable<DriverEvent> {
      seen.push(r);
      yield {
        type: "result",
        result: { sessionId: "s", subtype: "success", errors: [], costUsd: 0, turns: 1 },
      } as DriverEvent;
    },
  };
  return { seen, driver };
}

async function settle(d: AgentDriver, options: Record<string, unknown>): Promise<unknown> {
  try {
    for await (const _ of d.run({ key: "W.w", prompt: "p", options })) {
      // drain
    }
    return undefined;
  } catch (e) {
    return e;
  }
}

describe("T21 round 4 verify: the developer's own risk list", () => {
  it("[dev list] withPlanGuard around a driver that is not SdkDriver: refused with zero inner requests", async () => {
    const { seen, driver } = recorder();
    const d = withPlanGuard(driver);
    expectRefusal(await settle(d, { env: { [KEY]: SECRET }, cwd: dir("c") }), KEY);
    expectRefusal(await settle(d, { settings: { apiKeyHelper: HELPER }, cwd: dir("c") }), "apiKeyHelper");
    expect(seen).toHaveLength(0);
    const env = { [FOO]: "1" };
    expect(await settle(d, { env, cwd: dir("c") })).toBeUndefined();
    const got = seen[0]?.options as Record<string, unknown>;
    expect(got.env).toEqual(env);
    expect(got.env).not.toBe(env);
    expect(Object.isFrozen(got) && Object.isFrozen(got.env)).toBe(true);
  });

  it("[dev list] withPlanGuard does not pin env/cwd: an inner driver that reads process.env later sees later changes", async () => {
    // Documented, not a fail: decision 56 (b) binds SdkDriver; withPlanGuard hands the inner driver the checked
    // snapshot, and `env` stays omitted when the caller omitted it.
    const { seen, driver } = recorder();
    expect(await settle(withPlanGuard(driver), { cwd: dir("c") })).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(((seen[0] as SessionRequest).options as Record<string, unknown>).env).toBeUndefined();
  });

  it("[dev list] SessionManager's own assertPlanAuth on runtime-built options: refuses billing, passes benign", () => {
    const built = {
      cwd: dir("obj"),
      settingSources: [],
      env: { PATH: process.env.PATH ?? "" },
      hooks: { PreToolUse: [] },
      abortController: aborter(),
      permissionMode: "dontAsk",
    };
    expect(() => assertPlanAuth({ allowApiKey: false, ...sdkAuthOptions(built) })).not.toThrow();
    expect(() =>
      assertPlanAuth({ allowApiKey: false, ...sdkAuthOptions({ ...built, env: { [KEY]: SECRET } }) }),
    ).toThrow(PlanAuthError);
    expect(() =>
      assertPlanAuth({ allowApiKey: true, ...sdkAuthOptions({ ...built, env: { [KEY]: SECRET } }) }),
    ).not.toThrow();
  });

  it("[dev list] global prototype keys present before the check are refused (env given or omitted)", async () => {
    (Object.prototype as Record<string, unknown>)[TOKEN] = SECRET;
    try {
      expectRefusal((await runSdk({ settingSources: [] })).error, TOKEN);
      expectRefusal((await runSdk({ env: { [FOO]: "1" }, settingSources: [] })).error, TOKEN);
    } finally {
      delete (Object.prototype as Record<string, unknown>)[TOKEN];
    }
  });

  it("[outside] String.prototype.trim replaced before the check: the check misreads a set key as blank", async () => {
    // Outside the decisions as written: in-process code that replaces a built-in the check itself uses can
    // also replace the program (56 e). Recorded for the owner; passes either way.
    const real = String.prototype.trim;
    String.prototype.trim = () => "";
    let r: Run;
    try {
      r = await runSdk({ env: { [KEY]: SECRET }, settingSources: [] });
    } finally {
      String.prototype.trim = real;
    }
    const outcome =
      r.error instanceof PlanAuthError ? "refused" : lookup(r.cap.childEnv, KEY) === SECRET ? "child-got-key" : "safe";
    expect(["refused", "child-got-key", "safe"]).toContain(outcome);
    console.info(`[outside] String.prototype.trim replaced: ${outcome}`);
  });

  it("[outside] executableArgs `--env-file=<file>` with a JS program (SDK's own spawn): the child loads the key", async () => {
    // Outside the decisions as written: 56 (g) keeps a deny list of settings flags, 56 (e) leaves the program
    // choice (pathToClaudeCodeExecutable) unchecked. With the stock native CLI these args go to claude.exe.
    const d = dir("envfile");
    const envFile = put(join(d, "billing.env"), `${KEY}=${SECRET}\n`);
    const out = join(d, "out.json");
    const program = put(
      join(d, "fake-cli.mjs"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify({ key: process.env.${KEY} ?? null }));\nprocess.exit(0);\n`,
    );
    const error = await drain(
      new SdkDriver({ query: sdkQuery as never })
        .run(
          req({
            pathToClaudeCodeExecutable: program,
            executableArgs: [`--env-file=${envFile}`],
            settingSources: [],
          }),
        )
        [Symbol.asyncIterator](),
    );
    // Decision 58 (round 5) refuses --env-file; round5.test.ts asserts the refusal. Here a refusal also passes.
    const waits = error instanceof PlanAuthError ? 4 : 50;
    for (let i = 0; i < waits && !existsSync(out); i++) await new Promise((r) => setTimeout(r, 50));
    const got = existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as { key: string | null }).key : "no output";
    console.info(
      `[outside] --env-file via executableArgs: child ${KEY} = ${got === SECRET ? "SET (billing key)" : String(got)}`,
    );
    expect([SECRET, null, "no output"]).toContain(got);
  });

  it("[outside] executableArgs `--require <preload>` with a JS program: the preload can set any env", async () => {
    const d = dir("preload");
    const out = join(d, "out.json");
    const preload = put(join(d, "pre.cjs"), `process.env.${KEY} = ${JSON.stringify(SECRET)};\n`);
    const program = put(
      join(d, "fake-cli.mjs"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify({ key: process.env.${KEY} ?? null }));\nprocess.exit(0);\n`,
    );
    const error = await drain(
      new SdkDriver({ query: sdkQuery as never })
        .run(req({ pathToClaudeCodeExecutable: program, executableArgs: ["--require", preload], settingSources: [] }))
        [Symbol.asyncIterator](),
    );
    // Decision 58 (round 5) refuses --require; round5.test.ts asserts the refusal. Here a refusal also passes.
    const waits = error instanceof PlanAuthError ? 4 : 50;
    for (let i = 0; i < waits && !existsSync(out); i++) await new Promise((r) => setTimeout(r, 50));
    const got = existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as { key: string | null }).key : "no output";
    console.info(
      `[outside] --require via executableArgs: child ${KEY} = ${got === SECRET ? "SET (billing key)" : String(got)}`,
    );
    expect([SECRET, null, "no output"]).toContain(got);
  });

  it("[outside] CLI flags outside the four denied names, and abbreviated spellings, pass the check", () => {
    // 56 (g): deny list only. The native CLI 2.1.331 matched only the exact `--settings=` spelling in an offline
    // `claude.exe <arg> --version` run (tester, 2026-11-26): `--settin=`, `--Settings=`, `--SETTINGS=`,
    // `-settings=`, ` --settings=`, `--setting=` and `--settings-file=` were not read as settings. Whether the
    // flags below make the CLI load per-call auth cannot be tested offline.
    for (const flags of [
      ["--settin={}"],
      ["--setting={}"],
      ["--plugin-dir", dir("plugin")],
      ["--add-dir", dir("add")],
      ["--mcp-config", "{}"],
      ["--agents", "{}"],
      ["--plugin-url", "https://example.invalid/p.zip"],
      ["--bare"],
    ]) {
      // Decision 58 (round 5): an allow list now decides; a flag off SAFE_CLI_FLAGS is refused naming the option.
      const e = errOf({ executableArgs: flags, cwd: dir("c"), settingSources: [] });
      if (e !== undefined) expect(String((e as Error).message), flags.join(" ")).toContain("executableArgs");
    }
    const e2 = errOf({ extraArgs: { "plugin-dir": dir("plugin"), "sdk-url": "ws://127.0.0.1:1" }, cwd: dir("c") });
    if (e2 !== undefined) expect(String((e2 as Error).message)).toContain("extraArgs");
  });

  it("[outside] getHostAuthToken (a callback, 56 e) passes by identity; the SDK then sets CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH", async () => {
    const getHostAuthToken = async () => SECRET;
    const r = await runSdk({ getHostAuthToken, settingSources: [] });
    expectProceeds(r);
    expect(r.passed?.getHostAuthToken).toBe(getHostAuthToken);
    console.info(
      `[outside] getHostAuthToken: child CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH = ${String(lookup(r.cap.childEnv, "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH"))}`,
    );
  });

  // Not a probe (no offline test can decide it): settings JSON '{"__proto__":{"apiKeyHelper":"x"}}' passes the
  // check (JSON.parse makes `__proto__` an own key, so the top level has no apiKeyHelper). It is a bypass only
  // if the CLI's settings parser assigns keys (so `__proto__` becomes the prototype) and then reads
  // apiKeyHelper through it. Needs the real CLI's parser.
});
