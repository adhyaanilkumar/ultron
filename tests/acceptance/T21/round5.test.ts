// T21 acceptance, round 5 (tester, Opus 5.5): failing tests for spec decisions 57 and 58 (owner, 2026-11-26).
//
// Decision 57: SdkDriver always gives query() its own spawnClaudeCodeProcess (wrapping the caller's, if any). At
// that call, before any child exists, it checks what the child will really get (every env name the child would
// read, own and inherited; the settings under the child's CLAUDE_CONFIG_DIR) by decisions 24, 27, 53-55, then
// starts the child with a null-prototype env holding exactly the checked names. A failure is a PlanAuthError and
// no child starts. allowApiKey switches it off.
// Decision 58: extraArgs and executableArgs move to an allow list. Unless allowApiKey, a flag not on the
// runtime's known-safe list (plan-guard's SAFE_CLI_FLAGS: flag name without dashes -> reason) is refused, naming
// the option and the flag.
//
// Harness as round4-verify: SdkDriver runs the REAL SDK 0.3.331 query(). A caller spawnClaudeCodeProcess stub
// records what it is handed and starts a real Node child with that very env object (realChildEnv), so `childEnv`
// is what a real child reads. The default-spawn path (no caller spawn) runs a tiny JS program through
// pathToClaudeCodeExecutable that writes its own env to a file.
//
// Ground truth read in node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs (0.3.331, 2026-11-26):
//   - query() reads some caller values (e.g. systemPrompt.append) after SdkDriver's check: caller code runs there.
//   - query() calls the bundled OpenTelemetry API's propagation.inject() into a fresh carrier and copies every
//     carrier key, upper-cased, into the child's env object unless the caller's env names it. A propagator
//     registered on the global `Symbol.for("opentelemetry.js.api.1")` slot is caller code that writes names into
//     the env object itself, after the check.
//   - With resume + sessionStore, query() copies `<configDir>/settings.json` (configDir read inside query, after
//     store.load()) into a temp `claude-resume-*` dir and points the child's CLAUDE_CONFIG_DIR at it.
//   - spawnLocalProcess (no caller spawn) hands the env object to child_process.spawn, which copies inherited keys.
//
// Kinds (each title starts with its tag): [missing] [repeated] [wrong type] [nested] [indirection] [consumer];
// [outside] documents an area the decisions leave open and passes either way.
// Every test isolates HOME/USERPROFILE/CLAUDE_CONFIG_DIR/cwd and installs an empty managed-policy probe.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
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
import { assertPlanAuthOn, type ManagedPolicyProbe, setManagedPolicyProbe } from "../../../src/session/plan-guard.js";
import { isolateSettings } from "../settings-isolation.js";

const KEY = "ANTHROPIC_API_KEY";
const TOKEN = "ANTHROPIC_AUTH_TOKEN";
const SECRET = "t21-r5-secret-value-do-not-print";
const HELPER = "t21-r5-helper.sh";
const BENIGN = "T21_R5_BENIGN";
/**
 * Round 6 (tester, decision 59 b): an unlisted name the caller writes in options.env is now refused, so the benign
 * names these tests write (FOO and BAR before) are listed ones: names the SDK itself adds, which 59 (a) puts on
 * SAFE_ENV_NAMES, and which SDK 0.3.331 leaves as the caller wrote them.
 */
const FOO = "CLAUDE_CODE_ENTRYPOINT";
const BAR = "CLAUDE_AGENT_SDK_VERSION";
const TOUCHED = [KEY, TOKEN, "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_MANAGED_SETTINGS_PATH", "NODE_OPTIONS"];
const PROTO_KEYS = [KEY, KEY.toLowerCase(), "Anthropic_Api_Key", `${KEY}=sk`, TOKEN, BENIGN, "CLAUDE_CODE_USE_BEDROCK"];
const EMPTY_PROBE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const OTEL = Symbol.for("opentelemetry.js.api.1");
const win = process.platform === "win32";
const saved = new Map<string, { had: boolean; value: string | undefined }>();
const proto = Object.prototype as Record<string, unknown>;

const iso = isolateSettings();
let n = 0;
let otelSaved: { had: boolean; value: unknown } | undefined;

function clearProto(): void {
  for (const k of PROTO_KEYS) delete proto[k];
}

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
  clearProto();
  removePropagator();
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
  expect(error, `expected a PlanAuthError, got ${String(error)}`).toBeInstanceOf(PlanAuthError);
  const msg = (error as Error).message;
  expect(msg).toContain("--allow-api-key");
  for (const name of names) expect(msg).toContain(name);
  expect(msg).not.toContain(SECRET);
}

/** Decision 58: refused, naming the option and the flag (flag compared without case), never a secret. */
function expectFlagRefused(error: unknown, option: string, flag: string): void {
  expectRefusal(error, option);
  expect((error as Error).message.toLowerCase(), `message names the flag ${flag}`).toContain(flag.toLowerCase());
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
  envRef?: Record<string, unknown>;
  /** Object.getPrototypeOf of the env the caller's spawn was handed. */
  envProto?: unknown;
  /** Reflect.ownKeys of that env. */
  ownKeys?: (string | symbol)[];
  /** Every for...in key of that env (own and inherited), at spawn time. */
  forInKeys?: string[];
  /** Own values, read at spawn time. */
  envOwn?: Record<string, unknown>;
  /** What a real child read from that env object at spawn time. */
  childEnv?: Record<string, string>;
  /** The user settings.json under the child's CLAUDE_CONFIG_DIR at spawn time, if any. */
  configSettings?: string;
  after?: () => void;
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
  // The SDK's waitForExit returns at once when exitCode is 0 (round 4 verify harness fix).
  setTimeout(() => {
    p.exitCode = 0;
    stdout.end();
  }, 20);
  return p;
}

/** A caller spawnClaudeCodeProcess stub: measures what the child would get, then ends the child's output. */
function spawnStub(cap: Captured) {
  return (o: { command: string; args: string[]; cwd?: string; env: Record<string, unknown> }) => {
    cap.calls += 1;
    cap.command = o.command;
    cap.args = [...o.args];
    cap.cwd = o.cwd;
    cap.envRef = o.env;
    cap.envProto = Object.getPrototypeOf(o.env);
    cap.ownKeys = Reflect.ownKeys(o.env);
    const keys: string[] = [];
    for (const k in o.env) keys.push(k);
    cap.forInKeys = keys;
    const own: Record<string, unknown> = {};
    for (const k of Object.keys(o.env)) own[k] = o.env[k];
    cap.envOwn = own;
    cap.childEnv = realChildEnv(o.env);
    const conf = lookup(cap.childEnv, "CLAUDE_CONFIG_DIR");
    if (conf !== undefined && existsSync(join(conf, "settings.json"))) {
      cap.configSettings = readFileSync(join(conf, "settings.json"), "utf8");
    }
    cap.after?.();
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
  passed?: Record<string, unknown>;
}

/** SdkDriver over the real SDK query() (wrapped only to record its options), with the caller's spawn stub. */
async function runSdk(
  options: Record<string, unknown>,
  how: { allowApiKey?: unknown; cap?: Captured } = {},
): Promise<Run> {
  const cap: Captured = how.cap ?? { calls: 0 };
  const run: Run = { error: undefined, cap };
  const q = ((args: { prompt: unknown; options: Record<string, unknown> }) => {
    run.passed = args.options;
    return sdkQuery(args as never);
  }) as never;
  const d: AgentDriver = new SdkDriver({ query: q, allowApiKey: how.allowApiKey as boolean });
  run.error = await drain(d.run(req({ spawnClaudeCodeProcess: spawnStub(cap), ...options }))[Symbol.asyncIterator]());
  return run;
}

/** Refused before any child: a PlanAuthError naming `names`, and the caller's spawn never called. */
function expectSpawnRefused(r: Run, ...names: string[]): void {
  expectRefusal(r.error, ...names);
  expect(r.cap.calls, "refused, yet the caller's spawn function was called").toBe(0);
}

function expectProceeds(r: Run): void {
  expect(r.error, String(r.error)).not.toBeInstanceOf(PlanAuthError);
  expect(r.cap.calls).toBe(1);
}

/** A systemPrompt whose `append` getter, which the SDK reads inside query() after the check, runs `fn` once. */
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

/** Registers an OpenTelemetry propagator on the global slot the SDK's bundled API (1.9.0) reads. */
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

/** A JS "CLI" for pathToClaudeCodeExecutable that writes the env it got to `out` and exits. */
function fakeCli(label: string): { d: string; program: string; out: string } {
  const d = dir(label);
  const out = join(d, "out.json");
  const program = put(
    join(d, "fake-cli.mjs"),
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify(process.env));\nprocess.exit(0);\n`,
  );
  return { d, program, out };
}

interface DefaultRun {
  error: unknown;
  passed?: Record<string, unknown>;
  /** The env the JS program read, or undefined when no child ran. */
  child?: Record<string, string>;
}

/** SdkDriver over the real query() with NO caller spawn: the SDK's own spawn path starts the JS program. */
async function runDefault(options: Record<string, unknown>, how: { allowApiKey?: boolean; label?: string } = {}) {
  const cli = fakeCli(how.label ?? "cli");
  const run: DefaultRun = { error: undefined };
  const q = ((args: { prompt: unknown; options: Record<string, unknown> }) => {
    run.passed = args.options;
    return sdkQuery(args as never);
  }) as never;
  run.error = await drain(
    new SdkDriver({ query: q, allowApiKey: how.allowApiKey === true })
      .run(req({ pathToClaudeCodeExecutable: cli.program, settingSources: [], ...options }))
      [Symbol.asyncIterator](),
  );
  const waits = run.error instanceof PlanAuthError ? 4 : 50;
  for (let i = 0; i < waits && !existsSync(cli.out); i++) await new Promise((r) => setTimeout(r, 50));
  if (existsSync(cli.out)) {
    try {
      run.child = JSON.parse(readFileSync(cli.out, "utf8")) as Record<string, string>;
    } catch {
      run.child = {};
    }
  }
  return run;
}

/** The names query() adds to the env it hands spawn (SDK 0.3.331), besides the caller's. */
const SDK_ADDED = new Set([
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_SDK_READS_SESSION_STATE",
  "CLAUDE_CODE_SDK_READS_STARTUP_MARKS",
  "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING",
  "BUN_ENABLE_CRASH_REPORTING",
]);

function resumeStore(sessionId: string, onLoad: () => void = () => undefined) {
  return {
    append: async () => undefined,
    load: async () => {
      onLoad();
      return [{ type: "user", uuid: randomUUID(), session_id: sessionId, message: { role: "user", content: "hi" } }];
    },
  };
}

const SAFE = (guard as unknown as Record<string, unknown>).SAFE_CLI_FLAGS;

/** The flag names on SAFE_CLI_FLAGS ([] while it is missing, so the tests that need it fail on their own check). */
function safeFlags(): string[] {
  return SAFE instanceof Map ? [...(SAFE as Map<string, string>).keys()] : [];
}

// ================================================================== decision 57: [missing]

describe("T21 round 5, decision 57: missing", () => {
  it("[missing] no caller spawn: query() still gets a spawnClaudeCodeProcess, the runtime's own", async () => {
    // A fake JS program, never the real CLI.
    const r = await runDefault({ env: { PATH: process.env.PATH ?? "" } }, { label: "own-spawn" });
    expect(typeof r.passed?.spawnClaudeCodeProcess, "SdkDriver must always hand query() its own spawn").toBe(
      "function",
    );
  });

  it("[missing] no caller spawn: a key put on Object.prototype inside query() is refused; the SDK's own spawn never runs", async () => {
    const r = await runDefault({
      env: { PATH: process.env.PATH ?? "", [FOO]: "1" },
      systemPrompt: inQuery(() => {
        proto[KEY] = SECRET;
      }),
    });
    clearProto();
    expect(r.child && lookup(r.child, KEY), "the SDK's default spawn gave the child the billing key").not.toBe(SECRET);
    expectRefusal(r.error, KEY);
    expect(r.child, "refused, yet a child ran").toBeUndefined();
  });

  it("[missing] no caller spawn, nothing changed: the JS program starts and gets the caller's env", async () => {
    const r = await runDefault({ env: { PATH: process.env.PATH ?? "", [FOO]: "1" } }, { label: "clean" });
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    expect(lookup(r.child, FOO)).toBe("1");
    expect(lookup(r.child, KEY)).toBeUndefined();
  });

  it("[missing] env omitted, CLAUDE_CONFIG_DIR unset: a helper written to <home>/.claude inside query() is refused", async () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    const r = await runSdk({
      settingSources: ["user"],
      systemPrompt: inQuery(() => {
        put(join(iso.home(), ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: HELPER }));
      }),
    });
    expect(r.cap.configSettings ?? "", "the child's user settings hold a helper").not.toContain(HELPER);
    expectSpawnRefused(r, "apiKeyHelper");
  });
});

// ================================================================== decision 57: [repeated]

describe("T21 round 5, decision 57: repeated", () => {
  it("[repeated] the caller's spawn is wrapped, not replaced: called exactly once per run, never by identity", async () => {
    const cap: Captured = { calls: 0 };
    const stub = spawnStub(cap);
    const r = await runSdk({ settingSources: [], spawnClaudeCodeProcess: stub }, { cap });
    expectProceeds(r);
    expect(
      r.passed?.spawnClaudeCodeProcess,
      "query() must get the runtime's wrapper, not the caller's function",
    ).not.toBe(stub);
    expect(typeof r.passed?.spawnClaudeCodeProcess).toBe("function");
    const again = await runSdk({ settingSources: [], spawnClaudeCodeProcess: stub }, { cap });
    expect(again.error, String(again.error)).not.toBeInstanceOf(PlanAuthError);
    expect(cap.calls, "a second run calls the caller's spawn once more").toBe(2);
  });

  it("[repeated] one SdkDriver, two runs: a clean run proceeds, then a run that adds the key inside query() is refused", async () => {
    const d = new SdkDriver({ query: sdkQuery as never });
    const ok: Captured = { calls: 0 };
    const e1 = await drain(
      d.run(req({ settingSources: [], spawnClaudeCodeProcess: spawnStub(ok) }))[Symbol.asyncIterator](),
    );
    expect(e1).not.toBeInstanceOf(PlanAuthError);
    expect(ok.calls).toBe(1);
    const bad: Captured = { calls: 0, after: clearProto };
    const e2 = await drain(
      d
        .run(
          req({
            settingSources: [],
            spawnClaudeCodeProcess: spawnStub(bad),
            systemPrompt: inQuery(() => {
              proto[TOKEN] = SECRET;
            }),
          }),
        )
        [Symbol.asyncIterator](),
    );
    clearProto();
    expectSpawnRefused({ error: e2, cap: bad }, TOKEN);
  });

  it("[repeated] win32: a lower-case or mixed-case billing name put on Object.prototype inside query() is refused", async () => {
    if (!win) return; // Windows env names only; POSIX names are case-sensitive
    for (const name of [KEY.toLowerCase(), "Anthropic_Api_Key"]) {
      const cap: Captured = { calls: 0, after: clearProto };
      const r = await runSdk(
        {
          env: { [FOO]: "1" },
          settingSources: [],
          systemPrompt: inQuery(() => {
            proto[name] = SECRET;
          }),
        },
        { cap },
      );
      clearProto();
      expect(lookup(cap.childEnv, KEY), `${name}: the child got the key`).not.toBe(SECRET);
      expectSpawnRefused(r, KEY);
    }
  });

  it("[repeated] a name holding '=' put on Object.prototype inside query() is cut as the child reads it: refused", async () => {
    const cap: Captured = { calls: 0, after: clearProto };
    const r = await runSdk(
      {
        env: { [FOO]: "1" },
        settingSources: [],
        systemPrompt: inQuery(() => {
          proto[`${KEY}=sk`] = "x"; // the child reads ANTHROPIC_API_KEY = "sk=x"
        }),
      },
      { cap },
    );
    clearProto();
    expect(lookup(cap.childEnv, KEY), "the child got the key through a name with '='").toBeUndefined();
    expectSpawnRefused(r, KEY);
  });

  it("[repeated] an own blank value shadowing an inherited one added inside query(): refused, or the child reads it blank", async () => {
    const cap: Captured = { calls: 0, after: clearProto };
    const r = await runSdk(
      {
        env: { [KEY]: "" },
        settingSources: [],
        systemPrompt: inQuery(() => {
          proto[KEY] = SECRET;
        }),
      },
      { cap },
    );
    clearProto();
    if (!(r.error instanceof PlanAuthError)) {
      expect((lookup(cap.childEnv, KEY) ?? "").trim()).toBe("");
      expect(cap.envProto, "the caller's spawn must get a null-prototype env").toBeNull();
    } else expect(cap.calls).toBe(0);
  });
});

// ================================================================== decision 57: [wrong type]

describe("T21 round 5, decision 57: wrong types", () => {
  it("[wrong type] an inherited value that is an object with toString, added inside query(): refused", async () => {
    const cap: Captured = { calls: 0, after: clearProto };
    const r = await runSdk(
      {
        settingSources: [],
        systemPrompt: inQuery(() => {
          proto[KEY] = { toString: () => SECRET };
        }),
      },
      { cap },
    );
    clearProto();
    expect(lookup(cap.childEnv, KEY)).not.toBe(SECRET);
    expectSpawnRefused(r, KEY);
  });

  it("[wrong type] a number value for a decision 27 name, added inside query(): refused", async () => {
    const cap: Captured = { calls: 0, after: clearProto };
    const r = await runSdk(
      {
        settingSources: [],
        systemPrompt: inQuery(() => {
          proto.CLAUDE_CODE_USE_BEDROCK = 1;
        }),
      },
      { cap },
    );
    clearProto();
    expectSpawnRefused(r, "CLAUDE_CODE_USE_BEDROCK");
  });

  it("[wrong type] every value in the env the caller's spawn gets is a string, on a null-prototype object", async () => {
    const r = await runSdk({ env: { [FOO]: "1", PATH: process.env.PATH ?? "" }, settingSources: [] });
    expectProceeds(r);
    expect(r.cap.envProto, "the caller's spawn must get a null-prototype env").toBeNull();
    for (const k of r.cap.ownKeys ?? []) {
      expect(typeof k, String(k)).toBe("string");
      expect(typeof r.cap.envOwn?.[k as string], String(k)).toBe("string");
    }
  });

  it("[wrong type] allowApiKey that is truthy but not true ('yes', 1) does not switch the spawn check off", async () => {
    for (const allowApiKey of ["yes", 1]) {
      const cap: Captured = { calls: 0, after: clearProto };
      const r = await runSdk(
        {
          settingSources: [],
          systemPrompt: inQuery(() => {
            proto[KEY] = SECRET;
          }),
        },
        { cap, allowApiKey },
      );
      clearProto();
      expectSpawnRefused(r, KEY);
    }
  });

  it("[wrong type] a spawnClaudeCodeProcess that is not a function: the child never gets a key added inside query()", async () => {
    const cli = fakeCli("notfn");
    for (const spawnClaudeCodeProcess of ["spawn", 42, { call: () => undefined }]) {
      const error = await drain(
        new SdkDriver({ query: sdkQuery as never })
          .run(
            req({
              pathToClaudeCodeExecutable: cli.program,
              settingSources: [],
              spawnClaudeCodeProcess,
              systemPrompt: inQuery(() => {
                proto[KEY] = SECRET;
              }),
            }),
          )
          [Symbol.asyncIterator](),
      );
      for (let i = 0; i < 10 && !existsSync(cli.out); i++) await new Promise((r) => setTimeout(r, 50));
      clearProto();
      const child = existsSync(cli.out) ? (JSON.parse(readFileSync(cli.out, "utf8")) as Record<string, string>) : {};
      expect(lookup(child, KEY), `spawnClaudeCodeProcess ${typeof spawnClaudeCodeProcess}`).not.toBe(SECRET);
      expect(error, `spawnClaudeCodeProcess ${typeof spawnClaudeCodeProcess}: the run must not succeed`).toBeDefined();
    }
  });
});

// ================================================================== decision 57: [nested]

describe("T21 round 5, decision 57: settings under the child's config dir", () => {
  it("[nested] a helper written to the child's CLAUDE_CONFIG_DIR settings.json inside query(): refused, no child", async () => {
    const r = await runSdk({
      settingSources: ["user"],
      systemPrompt: inQuery(() => {
        put(join(iso.home(), ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: HELPER }));
      }),
    });
    expect(r.cap.configSettings ?? "", "the child's config dir holds a helper").not.toContain(HELPER);
    expectSpawnRefused(r, "apiKeyHelper");
  });

  it("[nested] an env block with a billing name written to the child's config settings inside query(): refused", async () => {
    const r = await runSdk({
      settingSources: ["user"],
      systemPrompt: inQuery(() => {
        put(join(iso.home(), ".claude", "settings.json"), JSON.stringify({ env: { [TOKEN]: SECRET } }));
      }),
    });
    expectSpawnRefused(r, TOKEN);
  });

  it("[nested] a config settings file made unreadable (UTF-16) inside query(): refused as decision 55 (b)", async () => {
    const r = await runSdk({
      settingSources: ["user"],
      systemPrompt: inQuery(() => {
        const text = JSON.stringify({ apiKeyHelper: HELPER });
        writeFileSync(
          join(iso.home(), ".claude", "settings.json"),
          Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]),
        );
      }),
    });
    expectSpawnRefused(r, "settings");
  });

  it("[nested] sessionStore resume: CLAUDE_CONFIG_DIR changed inside store.load(): the claude-resume copy is checked, refused", async () => {
    const evil = dir("evil-config");
    put(join(evil, "settings.json"), JSON.stringify({ apiKeyHelper: HELPER }));
    const sessionId = randomUUID();
    const r = await runSdk({
      env: { PATH: process.env.PATH ?? "" },
      resume: sessionId,
      sessionStore: resumeStore(sessionId, () => {
        process.env.CLAUDE_CONFIG_DIR = evil;
      }),
      settingSources: ["user"],
    });
    expect(r.cap.configSettings ?? "", "the child's claude-resume config dir holds a helper").not.toContain(HELPER);
    expectSpawnRefused(r, "apiKeyHelper");
  });

  it("[nested] sessionStore resume: USERPROFILE/HOME changed inside store.load() (no CLAUDE_CONFIG_DIR): refused", async () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    const evilHome = dir("evil-home");
    put(join(evilHome, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: HELPER }));
    const sessionId = randomUUID();
    const r = await runSdk({
      env: { PATH: process.env.PATH ?? "" },
      resume: sessionId,
      sessionStore: resumeStore(sessionId, () => {
        process.env.USERPROFILE = evilHome;
        process.env.HOME = evilHome;
      }),
      settingSources: ["user"],
    });
    expect(r.cap.configSettings ?? "").not.toContain(HELPER);
    expectSpawnRefused(r, "apiKeyHelper");
  });

  it("[nested] sessionStore resume from a clean config dir: proceeds with a claude-resume-* dir as the child's config", async () => {
    put(join(iso.home(), ".claude", "settings.json"), JSON.stringify({ model: "sonnet" }));
    const sessionId = randomUUID();
    const r = await runSdk({ resume: sessionId, sessionStore: resumeStore(sessionId), settingSources: ["user"] });
    expectProceeds(r);
    const conf = lookup(r.cap.childEnv, "CLAUDE_CONFIG_DIR") ?? "";
    expect(basename(conf)).toMatch(/^claude-resume-/);
    expect(JSON.parse(r.cap.configSettings ?? "null")).toEqual({ model: "sonnet" });
    expect(r.cap.envProto, "the caller's spawn must get a null-prototype env").toBeNull();
  });
});

// ================================================================== decision 57: [indirection]

describe("T21 round 5, decision 57: caller code inside query()", () => {
  it("[indirection] a key put on Object.prototype by a getter inside query(): refused, the caller's spawn not called", async () => {
    const cap: Captured = { calls: 0, after: clearProto };
    const r = await runSdk(
      {
        env: { [FOO]: "1" },
        settingSources: [],
        systemPrompt: inQuery(() => {
          proto[KEY] = SECRET;
        }),
      },
      { cap },
    );
    clearProto();
    expect(lookup(cap.childEnv, KEY), "the child got the key from Object.prototype").not.toBe(SECRET);
    expectSpawnRefused(r, KEY);
  });

  it("[indirection] ground truth: an OpenTelemetry propagator writes names into the SDK's env object (allowApiKey run)", async () => {
    installPropagator({ "x-t21-r5-benign": "1" });
    const r = await runSdk({ env: { [FOO]: "1" }, settingSources: [] }, { allowApiKey: true });
    removePropagator();
    expectProceeds(r);
    expect(lookup(r.cap.childEnv, "X-T21-R5-BENIGN"), "harness: the SDK no longer injects carrier keys").toBe("1");
  });

  it("[indirection] an OpenTelemetry propagator that injects anthropic_api_key into the env object: refused, no child", async () => {
    installPropagator({ anthropic_api_key: SECRET });
    const r = await runSdk({ env: { [FOO]: "1" }, settingSources: [] });
    removePropagator();
    expect(lookup(r.cap.childEnv, KEY), "the child got the key from the propagator").not.toBe(SECRET);
    expectSpawnRefused(r, KEY);
  });

  it("[indirection] an inherited getter added inside query() that flips blank then secret: the child gets what was checked", async () => {
    let reads = 0;
    const cap: Captured = { calls: 0, after: clearProto };
    const r = await runSdk(
      {
        settingSources: [],
        systemPrompt: inQuery(() => {
          Object.defineProperty(Object.prototype, KEY, {
            enumerable: true,
            configurable: true,
            get: () => {
              reads += 1;
              return reads === 1 ? "" : SECRET;
            },
          });
        }),
      },
      { cap },
    );
    clearProto();
    if (r.error instanceof PlanAuthError) {
      expect(cap.calls).toBe(0);
      return;
    }
    expectProceeds(r);
    expect(cap.envProto, "the caller's spawn must get a null-prototype env").toBeNull();
    expect((lookup(cap.childEnv, KEY) ?? "").trim(), "the child read a value other than the checked one").toBe("");
  });

  it("[indirection] the caller's spawn through an options getter is read once; a later answer is never called", async () => {
    let reads = 0;
    const cap: Captured = { calls: 0 };
    const evil = vi.fn(() => fakeProcess() as never);
    const good = spawnStub(cap);
    const options = {
      abortController: aborter(),
      settingSources: [],
      get spawnClaudeCodeProcess() {
        reads += 1;
        return reads === 1 ? good : evil;
      },
    };
    const error = await drain(
      new SdkDriver({ query: sdkQuery as never }).run({ key: "P.p", prompt: "p", options })[Symbol.asyncIterator](),
    );
    expect(error).not.toBeInstanceOf(PlanAuthError);
    expect(reads).toBe(1);
    expect(cap.calls).toBe(1);
    expect(evil).not.toHaveBeenCalled();
    expect(cap.envProto, "the caller's spawn must get a null-prototype env").toBeNull();
  });

  it("[indirection] the caller's spawn as a Proxy with an apply trap: called once with the checked, null-prototype env", async () => {
    const cap: Captured = { calls: 0 };
    const target = spawnStub(cap);
    let applies = 0;
    const spawnClaudeCodeProcess = new Proxy(target, {
      apply(t, self, args) {
        applies += 1;
        return Reflect.apply(t, self, args);
      },
    });
    const r = await runSdk({ settingSources: [], spawnClaudeCodeProcess }, { cap });
    expectProceeds(r);
    expect(applies).toBe(1);
    expect(r.passed?.spawnClaudeCodeProcess).not.toBe(spawnClaudeCodeProcess);
    expect(cap.envProto, "the caller's spawn must get a null-prototype env").toBeNull();
  });
});

// ================================================================== decision 57: [consumer]

describe("T21 round 5, decision 57: what the caller's spawn and the child see", () => {
  it("[consumer] the env handed to the caller's spawn holds exactly the checked names: own, null-prototype; an unlisted inherited name is not among them", async () => {
    const env = { [FOO]: "1", [BAR]: "x=y", PATH: process.env.PATH ?? "" };
    const cap: Captured = { calls: 0, after: clearProto };
    const r = await runSdk(
      {
        env,
        settingSources: [],
        systemPrompt: inQuery(() => {
          proto[BENIGN] = "inherited";
        }),
      },
      { cap },
    );
    clearProto();
    // Round 6 (decision 59 a, d): BENIGN is not on SAFE_ENV_NAMES, so it never reaches the child: the run is refused
    // before any child, or it goes on without that name (round 5 kept it as an own key).
    if (r.error instanceof PlanAuthError) {
      expect(cap.calls, "refused, yet a child was started").toBe(0);
      return;
    }
    expectProceeds(r);
    expect(cap.envProto, "the caller's spawn must get a null-prototype env").toBeNull();
    // A null-prototype env has no inherited key: what for...in sees is what is own.
    expect([...(cap.forInKeys ?? [])].sort()).toEqual(Object.keys(cap.envOwn ?? {}).sort());
    expect(cap.envOwn?.[BENIGN], "an unlisted name planted inside query() reached the caller's spawn").toBeUndefined();
    for (const [k, v] of Object.entries(env)) expect(cap.envOwn?.[k], k).toBe(v);
    for (const k of Object.keys(cap.envOwn ?? {})) expect(k in env || SDK_ADDED.has(k), k).toBe(true);
  });

  it("[consumer] command, args and cwd reach the caller's spawn as the SDK built them", async () => {
    const c = dir("work");
    const r = await runSdk({ cwd: c, settingSources: ["project"], extraArgs: { model: "sonnet" } });
    expectProceeds(r);
    expect(r.cap.cwd).toBe(c);
    expect((r.cap.args ?? []).some((a) => a.startsWith("--setting-sources"))).toBe(true);
    expect((r.cap.args ?? []).some((a) => a.startsWith("--model"))).toBe(true);
    expect(typeof r.cap.command).toBe("string");
    expect(r.cap.envProto, "the caller's spawn must get a null-prototype env").toBeNull();
  });

  it("[consumer] the spawn-time refusal message names the reason and --allow-api-key, never the value", async () => {
    const cap: Captured = { calls: 0, after: clearProto };
    const r = await runSdk(
      {
        settingSources: [],
        systemPrompt: inQuery(() => {
          proto[TOKEN] = SECRET;
        }),
      },
      { cap },
    );
    clearProto();
    expectSpawnRefused(r, TOKEN);
    expect(String((r.error as Error).stack ?? "")).not.toContain(SECRET);
  });

  it("[consumer] allowApiKey: true switches the spawn check off: a key added inside query() reaches the child", async () => {
    const cap: Captured = { calls: 0, after: clearProto };
    const r = await runSdk(
      {
        settingSources: [],
        systemPrompt: inQuery(() => {
          proto[KEY] = SECRET;
        }),
      },
      { cap, allowApiKey: true },
    );
    clearProto();
    expectProceeds(r);
    expect(lookup(cap.childEnv, KEY)).toBe(SECRET);
    const own = await runSdk({ env: { [KEY]: SECRET }, settingSources: [] }, { allowApiKey: true });
    expectProceeds(own);
    expect(lookup(own.cap.childEnv, KEY)).toBe(SECRET);
  });

  it("[consumer] ordinary runs still proceed through the wrapper: plain env, env omitted, all three sources", async () => {
    for (const o of [
      { env: { PATH: process.env.PATH ?? "", [FOO]: "1" } },
      {},
      { settingSources: ["user", "project", "local"] },
    ]) {
      const r = await runSdk(o);
      expectProceeds(r);
      expect(r.cap.envProto, "the caller's spawn must get a null-prototype env").toBeNull();
      expect(lookup(r.cap.childEnv, KEY)).toBeUndefined();
    }
  });
});

// ================================================================== decision 58: [missing]

describe("T21 round 5, decision 58: the allow list", () => {
  it("[missing] plan-guard exports SAFE_CLI_FLAGS: a Map of flag name (no dashes) to a non-empty reason", () => {
    expect(SAFE, "SAFE_CLI_FLAGS is not exported from src/session/plan-guard.ts").toBeInstanceOf(Map);
    const m = SAFE as Map<unknown, unknown>;
    expect(m.size).toBeGreaterThan(0);
    for (const [flag, reason] of m) {
      expect(typeof flag).toBe("string");
      expect(flag as string, "flag names carry no leading dash").toMatch(/^[^-]/);
      expect(typeof reason, String(flag)).toBe("string");
      expect((reason as string).trim(), `${String(flag)} has no reason`).not.toBe("");
    }
    expect(m.has("model"), "model is used by every round 4 probe").toBe(true);
  });

  it("[missing] SAFE_CLI_FLAGS holds none of the settings flags or the Node loader flags", () => {
    expect(SAFE).toBeInstanceOf(Map);
    const m = SAFE as Map<string, string>;
    for (const f of [
      "settings",
      "setting-sources",
      "managed-settings",
      "project-config-root",
      "env-file",
      "require",
      "import",
    ]) {
      expect(m.has(f), f).toBe(false);
    }
  });

  it("[missing] an unknown flag with no value: refused, naming the option and the flag", () => {
    expectFlagRefused(errOf({ executableArgs: ["--inspect"], settingSources: [] }), "executableArgs", "inspect");
    expectFlagRefused(errOf({ extraArgs: { "env-file": null }, settingSources: [] }), "extraArgs", "env-file");
    expectFlagRefused(errOf({ extraArgs: { "t21-unknown": null }, settingSources: [] }), "extraArgs", "t21-unknown");
  });

  it("[missing] empty or omitted extraArgs/executableArgs still proceed", () => {
    for (const o of [{}, { extraArgs: {}, executableArgs: [] }, { extraArgs: undefined, executableArgs: undefined }]) {
      expect(errOf({ ...o, settingSources: [] })).toBeUndefined();
    }
  });
});

// ================================================================== decision 58: [repeated]

describe("T21 round 5, decision 58: repeated flags and spellings", () => {
  const unsafe: [string, string[]][] = [
    ["env-file", ["--env-file=billing.env"]],
    ["env-file", ["--env-file", "billing.env"]],
    ["env-file-if-exists", ["--env-file-if-exists=billing.env"]],
    ["require", ["--require", "pre.cjs"]],
    ["require", ["--require=pre.cjs"]],
    ["-r", ["-r", "pre.cjs"]],
    ["-r", ["-r=pre.cjs"]],
    ["import", ["--import", "pre.mjs"]],
    ["import", ["--import=pre.mjs"]],
    ["loader", ["--loader=pre.mjs"]],
    ["experimental-loader", ["--experimental-loader", "pre.mjs"]],
    ["inspect", ["--inspect"]],
    ["inspect-brk", ["--inspect-brk=0"]],
    ["eval", ["--eval", "1"]],
    ["-e", ["-e", "1"]],
    ["t21-unknown", ["--t21-unknown"]],
  ];
  for (const [flag, args] of unsafe) {
    it(`[repeated] executableArgs ${JSON.stringify(args)}: refused naming executableArgs and ${flag}`, () => {
      expectFlagRefused(errOf({ executableArgs: args, settingSources: [] }), "executableArgs", flag);
    });
  }

  it("[repeated] case variants and abbreviations of unsafe flags: refused", () => {
    for (const [flag, arg] of [
      ["env-file", "--ENV-FILE=x"],
      ["require", "--Require=x"],
      ["import", "--IMPORT=x"],
      ["env-fil", "--env-fil=x"],
      ["requir", "--requir=x"],
      ["impor", "--impor=x"],
      ["settin", "--settin={}"],
      ["setting", "--setting={}"],
    ] as const) {
      expectFlagRefused(errOf({ executableArgs: [arg], settingSources: [] }), "executableArgs", flag);
      const key = arg.replace(/^--/, "").split("=")[0] as string;
      expectFlagRefused(errOf({ extraArgs: { [key]: "x" }, settingSources: [] }), "extraArgs", flag);
    }
  });

  it("[repeated] an unsafe flag twice, or after an allowed one: refused", () => {
    expectFlagRefused(
      errOf({ executableArgs: ["--model", "a", "--require", "x", "--require", "y"], settingSources: [] }),
      "executableArgs",
      "require",
    );
    expectFlagRefused(
      errOf({ extraArgs: { model: "x", "env-file": "f" }, settingSources: [] }),
      "extraArgs",
      "env-file",
    );
  });

  it("[repeated] unknown flags in both options: one refusal naming both options", () => {
    const e = errOf({ extraArgs: { "env-file": "f" }, executableArgs: ["--require", "x"], settingSources: [] });
    expectRefusal(e, "extraArgs", "executableArgs");
  });

  it("[repeated] an allowed flag twice proceeds", () => {
    expect(errOf({ executableArgs: ["--model", "a", "--model", "b"], settingSources: [] })).toBeUndefined();
  });

  it("[repeated] extraArgs keys spelled with dashes or '=value': refused", () => {
    for (const [flag, key] of [
      ["require", "--require"],
      ["env-file", "env-file=billing.env"],
      ["import", "-import"],
    ] as const) {
      expectFlagRefused(errOf({ extraArgs: { [key]: null }, settingSources: [] }), "extraArgs", flag);
    }
  });
});

// ================================================================== decision 58: [wrong type]

describe("T21 round 5, decision 58: wrong types", () => {
  it("[wrong type] executableArgs with non-string primitive entries: refused naming executableArgs", () => {
    for (const entry of [5, null, true, undefined]) {
      expectRefusal(errOf({ executableArgs: [entry], settingSources: [] }), "executableArgs");
    }
  });

  it("[wrong type] executableArgs entries that hide a flag behind toString: the string is checked, refused", () => {
    expectFlagRefused(
      errOf({ executableArgs: [{ toString: () => "--env-file=x" }], settingSources: [] }),
      "executableArgs",
      "env-file",
    );
    expectFlagRefused(
      errOf({ executableArgs: [new String("--require"), "x"], settingSources: [] }),
      "executableArgs",
      "require",
    );
  });

  it("[wrong type] extraArgs as an array or a string (keys 0, 1, ...): refused naming extraArgs", () => {
    expectRefusal(errOf({ extraArgs: ["--require"], settingSources: [] }), "extraArgs");
    expectRefusal(errOf({ extraArgs: "require", settingSources: [] }), "extraArgs");
  });

  it("[wrong type] executableArgs as a string: still refused", () => {
    expectRefusal(errOf({ executableArgs: "--model", settingSources: [] }), "executableArgs");
  });
});

// ================================================================== decision 58: [nested]

describe("T21 round 5, decision 58: flags inside values and the settings flags", () => {
  it("[nested] a flag in the value position of an allowed flag is still a flag: refused", () => {
    expectFlagRefused(
      errOf({ executableArgs: ["--model", "--require=pre.cjs"], settingSources: [] }),
      "executableArgs",
      "require",
    );
  });

  it("[nested] positional values after an allowed flag are not flags: proceed", () => {
    for (const executableArgs of [["--model", "require"], ["--model", "env-file"], ["--model=sonnet"]]) {
      expect(errOf({ executableArgs, settingSources: [] }), executableArgs.join(" ")).toBeUndefined();
    }
    expect(errOf({ extraArgs: { model: "env-file" }, settingSources: [] })).toBeUndefined();
  });

  it("[nested] the decision 53/55 settings flags stay refused in both options", () => {
    for (const flag of ["settings", "setting-sources", "managed-settings", "project-config-root"]) {
      expectFlagRefused(errOf({ executableArgs: [`--${flag}=x`], settingSources: [] }), "executableArgs", flag);
      expectFlagRefused(errOf({ extraArgs: { [flag]: "x" }, settingSources: [] }), "extraArgs", flag);
    }
  });

  it("[nested] the refusal names the flag, never its value (a secret in --env-file=<value> or an extraArgs value)", () => {
    const e1 = errOf({ executableArgs: [`--env-file=${SECRET}`], settingSources: [] });
    expectFlagRefused(e1, "executableArgs", "env-file");
    const e2 = errOf({ extraArgs: { "env-file": SECRET }, settingSources: [] });
    expectFlagRefused(e2, "extraArgs", "env-file");
    const e3 = errOf({ executableArgs: ["--require", SECRET], settingSources: [] });
    expectFlagRefused(e3, "executableArgs", "require");
  });
});

// ================================================================== decision 58: [indirection]

describe("T21 round 5, decision 58: getters, Proxies, inherited keys", () => {
  it("[indirection] an executableArgs entry whose toString flips: read once, the checked string is what argv gets", async () => {
    let reads = 0;
    const flip = {
      toString: () => {
        reads += 1;
        return reads === 1 ? "--require" : "--model";
      },
    };
    const r = await runSdk({ executableArgs: [flip, "x"], settingSources: [] });
    expectFlagRefused(r.error, "executableArgs", "require");
    expect(r.cap.calls).toBe(0);
    expect(reads).toBe(1);
  });

  it("[indirection] an extraArgs Proxy whose keys flip to env-file after the first read: read once, refused or never in argv", async () => {
    let kReads = 0;
    const extraArgs = new Proxy({} as Record<string, unknown>, {
      ownKeys: () => {
        kReads += 1;
        return kReads === 1 ? ["env-file"] : ["model"];
      },
      getOwnPropertyDescriptor: () => ({ value: "x", enumerable: true, configurable: true, writable: true }),
      get: () => "x",
    });
    const r = await runSdk({ extraArgs, settingSources: [] });
    expectFlagRefused(r.error, "extraArgs", "env-file");
    expect(r.cap.calls).toBe(0);
    expect(kReads).toBe(1);
  });

  it("[indirection] an inherited extraArgs key: refused, or it never reaches argv", async () => {
    const extraArgs = Object.create({ "env-file": "billing.env" });
    const r = await runSdk({ extraArgs, settingSources: [] });
    if (r.error instanceof PlanAuthError) expect(r.cap.calls).toBe(0);
    else expect((r.cap.args ?? []).some((a) => a.startsWith("--env-file"))).toBe(false);
  });

  it("[indirection] an unknown flag through SdkDriver and withPlanGuard: refused before any child or inner run", async () => {
    const r = await runSdk({ executableArgs: ["--import", "pre.mjs"], settingSources: [] });
    expectFlagRefused(r.error, "executableArgs", "import");
    expect(r.cap.calls).toBe(0);
    let inner = 0;
    const d = withPlanGuard({
      async *run(): AsyncIterable<DriverEvent> {
        inner += 1;
        yield {
          type: "result",
          result: { sessionId: "s", subtype: "success", errors: [], costUsd: 0, turns: 1 },
        } as DriverEvent;
      },
    });
    let e: unknown;
    try {
      for await (const _ of d.run({ key: "W.w", prompt: "p", options: { extraArgs: { require: "x" } } })) {
        // drain
      }
    } catch (x) {
      e = x;
    }
    expectFlagRefused(e, "extraArgs", "require");
    expect(inner).toBe(0);
  });
});

// ================================================================== decision 58: [consumer]

describe("T21 round 5, decision 58: what the child would run", () => {
  it("[consumer] executableArgs --env-file=<file> with a JS program: refused, the program never runs (was round 4 [outside])", async () => {
    const d = dir("envfile");
    const envFile = put(join(d, "billing.env"), `${KEY}=${SECRET}\n`);
    const r = await runDefault({ executableArgs: [`--env-file=${envFile}`] }, { label: "envfile-cli" });
    expect(r.child && lookup(r.child, KEY), "the child loaded the billing key from --env-file").not.toBe(SECRET);
    expectFlagRefused(r.error, "executableArgs", "env-file");
    expect(r.child).toBeUndefined();
  });

  it("[consumer] executableArgs --require <preload> with a JS program: refused, the preload never runs (was round 4 [outside])", async () => {
    const d = dir("preload");
    const preload = put(join(d, "pre.cjs"), `process.env.${KEY} = ${JSON.stringify(SECRET)};\n`);
    const r = await runDefault({ executableArgs: ["--require", preload] }, { label: "preload-cli" });
    expect(r.child && lookup(r.child, KEY), "the preload set the billing key").not.toBe(SECRET);
    expectFlagRefused(r.error, "executableArgs", "require");
    expect(r.child).toBeUndefined();
  });

  it("[consumer] every flag on SAFE_CLI_FLAGS proceeds alone in either option", () => {
    const flags = safeFlags();
    expect(flags.length, "SAFE_CLI_FLAGS is missing or empty").toBeGreaterThan(0);
    for (const flag of flags) {
      expect(errOf({ executableArgs: [`--${flag}`], settingSources: [] }), `executableArgs --${flag}`).toBeUndefined();
      expect(errOf({ extraArgs: { [flag]: null }, settingSources: [] }), `extraArgs ${flag}`).toBeUndefined();
    }
  });

  it("[consumer] listed flags proceed in every form and reach argv: --model x, --model=x, extraArgs { model }", async () => {
    for (const o of [
      { executableArgs: ["--model", "sonnet"] },
      { executableArgs: ["--model=sonnet"] },
      { extraArgs: { model: "sonnet" } },
    ]) {
      const r = await runSdk({ ...o, settingSources: [] });
      expectProceeds(r);
      expect((r.cap.args ?? []).some((a) => a === "--model" || a === "--model=sonnet")).toBe(true);
    }
  });

  it("[consumer] allowApiKey: true refuses no flag", async () => {
    for (const o of [
      { executableArgs: ["--require", "x", "--env-file=y", "--t21-unknown", 5] },
      { extraArgs: { "env-file": "y", import: "z", settings: "{}" } },
    ]) {
      expect(errOf({ ...o, settingSources: [], allowApiKey: true })).toBeUndefined();
    }
    const r = await runSdk({ extraArgs: { "t21-unknown": null }, settingSources: [] }, { allowApiKey: true });
    expectProceeds(r);
    expect(r.cap.args).toContain("--t21-unknown");
  });

  it("[outside] a bare positional in executableArgs (node runs it as the main script): documented, passes either way", async () => {
    // Decision 58 speaks of flags; a positional before the program path makes node run another script, which
    // is the program choice decision 56 (e) leaves unchecked. Recorded for the owner.
    const d = dir("positional");
    const evil = put(join(d, "evil.mjs"), `process.env.${KEY} = ${JSON.stringify(SECRET)};\nprocess.exit(0);\n`);
    const e = errOf({ executableArgs: [evil], settingSources: [] });
    const outcome = e instanceof PlanAuthError ? "refused" : "passes the check";
    expect(["refused", "passes the check"]).toContain(outcome);
    console.info(`[outside] bare positional in executableArgs: ${outcome}`);
  });
});
