// T21 round 4 unit tests (developer): the value checked and the value handed to query() is one inert,
// runtime-built, frozen snapshot (decision 55 e; proposed decision 56). Never reads the real home, Program
// Files or registry: HOME, USERPROFILE and CLAUDE_CONFIG_DIR point at a temp dir, every check passes a temp
// cwd, and a stub managed-policy probe is installed for every test.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { types } from "node:util";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AssertPlanAuthOptions,
  assertPlanAuth,
  type ManagedPolicyProbe,
  PlanAuthError,
  setManagedPolicyProbe,
  snapshotOptions,
  withPlanGuard,
} from "../../../src/session/plan-guard.js";
import { SdkDriver } from "../../../src/session/sdk-driver.js";
import type { AgentDriver, DriverEvent, SessionRequest } from "../../../src/session/types.js";

const KEY = "ANTHROPIC_API_KEY";
const TOUCHED = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", KEY, "T21_R4_MARK"];
const SECRET = "t21-r4-unit-secret";
const NONE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];

function temp(label: string): string {
  const d = mkdtempSync(join(tmpdir(), `ultron-t21r4-${label}-`));
  dirs.push(d);
  return d;
}

beforeEach(() => {
  for (const v of TOUCHED) {
    saved.set(v, process.env[v]);
    delete process.env[v];
  }
  const home = temp("home");
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, ".claude");
  setManagedPolicyProbe(NONE);
});

afterEach(() => {
  setManagedPolicyProbe(undefined);
  for (const v of TOUCHED) {
    const s = saved.get(v);
    if (s === undefined) delete process.env[v];
    else process.env[v] = s;
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** True when `v` is inert data: primitives, or frozen non-Proxy arrays/null-prototype records of data properties. */
function inert(v: unknown): boolean {
  if (typeof v === "function") return false;
  if (typeof v !== "object" || v === null) return true;
  if (types.isProxy(v) || !Object.isFrozen(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (Array.isArray(v) ? proto !== Array.prototype : proto !== null) return false;
  for (const key of Reflect.ownKeys(v)) {
    const d = Object.getOwnPropertyDescriptor(v, key);
    if (d === undefined || !("value" in d) || !inert(d.value)) return false;
  }
  return true;
}

const AUTH = ["env", "settings", "settingSources", "cwd", "extraArgs", "executableArgs"];

type Got = { prompt: unknown; options: Record<string, unknown> };

/** A stub query that records its argument and ends with one success result. */
function stubQuery(seen: Got[], onCall?: () => void) {
  return vi.fn((a: Got) => {
    onCall?.();
    seen.push(a);
    return (async function* () {
      yield { type: "result", subtype: "success", session_id: "s", total_cost_usd: 0, num_turns: 1 };
    })();
  });
}

async function settle(d: AgentDriver, req: SessionRequest): Promise<unknown> {
  try {
    for await (const _ of d.run(req)) void _;
    return undefined;
  } catch (e) {
    return e;
  }
}

const req = (options: Record<string, unknown>): SessionRequest => ({ key: "A.m", prompt: "p", options });

describe("round 4: snapshotOptions builds inert data", () => {
  it("a plain env is copied, never kept by identity, and later caller writes do not show", () => {
    const env: Record<string, string> = { PATH: "/bin" };
    const s = snapshotOptions({ env });
    expect(s.env).not.toBe(env);
    expect(s.env).toEqual({ PATH: "/bin" });
    env[KEY] = SECRET;
    expect(s.env).toEqual({ PATH: "/bin" });
  });

  it("the snapshot and every auth field in it are frozen, null-prototype, accessor-free data", () => {
    const settings = { model: "m", permissions: { allow: ["Read"] } };
    const o = {
      env: Object.assign(Object.create({ INHERITED: "1" }), { PATH: "/bin" }),
      settings,
      settingSources: ["user"],
      cwd: "c",
      extraArgs: { debug: null },
      executableArgs: ["--no-warnings"],
      maxTurns: 2,
    };
    const s = snapshotOptions(o);
    expect(Object.isFrozen(s)).toBe(true);
    expect(Object.getPrototypeOf(s)).toBeNull();
    for (const k of AUTH) expect(inert(s[k]), k).toBe(true);
    expect(s.env).toEqual({ PATH: "/bin", INHERITED: "1" });
    expect(s.settings).toEqual(settings);
    expect(s.settings).not.toBe(settings);
    settings.permissions.allow.push("Bash");
    expect(s.settings).toEqual({ model: "m", permissions: { allow: ["Read"] } });
  });

  it("env values become the string the child reads, once: toString wins, toJSON plays no part", () => {
    let reads = 0;
    const env = {
      A: { toJSON: () => undefined, toString: () => "a" },
      get B() {
        reads += 1;
        return reads === 1 ? "first" : "later";
      },
      N: 5,
      U: undefined,
    };
    const s = snapshotOptions({ env });
    expect(s.env).toEqual({ A: "a", B: "first", N: "5" });
    expect(reads).toBe(1);
    expect(inert(s.env)).toBe(true);
  });

  it("a snapshot of a snapshot is the same object", () => {
    const s = snapshotOptions({ env: { PATH: "/bin" }, settingSources: [] });
    expect(snapshotOptions(s)).toBe(s);
  });

  it("pinChild: an omitted env becomes a frozen copy of process.env taken now", () => {
    process.env.T21_R4_MARK = "before";
    const s = snapshotOptions({ settingSources: [] }, { pinChild: true });
    process.env.T21_R4_MARK = "after";
    process.env[KEY] = SECRET;
    const env = s.env as Record<string, string>;
    expect(inert(env)).toBe(true);
    expect(env.T21_R4_MARK).toBe("before");
    expect(KEY in env).toBe(false);
  });

  it("pinChild keeps a given env and does not add process.env to it", () => {
    process.env.T21_R4_MARK = "x";
    const s = snapshotOptions({ env: { PATH: "/bin" } }, { pinChild: true });
    expect(s.env).toEqual({ PATH: "/bin" });
  });

  it("pinChild: cwd becomes the absolute path the check resolves, so a later chdir cannot move it", () => {
    const here = process.cwd();
    expect(snapshotOptions({}, { pinChild: true }).cwd).toBe(here);
    expect(snapshotOptions({ cwd: "  " }, { pinChild: true }).cwd).toBe(here);
    expect(snapshotOptions({ cwd: "sub" }, { pinChild: true }).cwd).toBe(resolve("sub"));
    const abs = temp("abs");
    expect(snapshotOptions({ cwd: abs }, { pinChild: true }).cwd).toBe(abs);
    expect(Object.hasOwn(snapshotOptions({}), "cwd")).toBe(false);
  });

  it("unchecked: one frozen top-level copy that keeps the caller's values", () => {
    const managedSettings = { model: "m" };
    const env = { PATH: "/bin" };
    const s = snapshotOptions({ managedSettings, env }, { unchecked: true, pinChild: true });
    expect(Object.isFrozen(s)).toBe(true);
    expect(s.managedSettings).toBe(managedSettings);
    expect(s.env).toBe(env);
  });

  it("an unchecked snapshot is not trusted by a later check", () => {
    const env: Record<string, unknown> = {};
    const s = snapshotOptions({ env, settingSources: [], cwd: temp("c") }, { unchecked: true });
    env[KEY] = SECRET;
    expect(() => assertPlanAuth(s as AssertPlanAuthOptions)).toThrow(PlanAuthError);
  });
});

describe("round 4: SdkDriver hands query() the checked snapshot", () => {
  it("query() gets inert auth fields, an equal env that is not the caller's object, and non-auth identity", async () => {
    const seen: Got[] = [];
    // Round 6 (decision 59 b): SdkDriver refuses an unlisted name written in options.env, so this one is listed.
    const env = { LANG: "1" };
    const canUseTool = async () => ({ behavior: "allow" as const, updatedInput: {} });
    const options = { env, settings: { model: "m" }, settingSources: [], cwd: temp("c"), canUseTool };
    expect(await settle(new SdkDriver({ query: stubQuery(seen) as never }), req(options))).toBeUndefined();
    const got = seen[0]?.options ?? {};
    expect(Object.isFrozen(got)).toBe(true);
    for (const k of AUTH) expect(inert(got[k]), k).toBe(true);
    expect(got.env).toEqual({ LANG: "1" });
    expect(got.env).not.toBe(env);
    expect(got.canUseTool).toBe(canUseTool);
    expect(() => assertPlanAuth(got as AssertPlanAuthOptions)).not.toThrow();
  });

  it("env omitted: query() gets a pinned copy of process.env, so a later process.env write cannot reach it", async () => {
    const seen: Got[] = [];
    process.env.T21_R4_MARK = "pinned";
    const q = stubQuery(seen, () => {
      process.env[KEY] = SECRET; // as late as possible: inside query(), where the SDK would read process.env
    });
    const error = await settle(new SdkDriver({ query: q as never }), req({ settingSources: [], cwd: temp("c") }));
    expect(error).toBeUndefined();
    const env = seen[0]?.options.env as Record<string, string>;
    expect(inert(env)).toBe(true);
    expect(env.T21_R4_MARK).toBe("pinned");
    expect(KEY in env).toBe(false);
  });

  it("writes to the caller's env after run() starts never show in what query() got", async () => {
    const seen: Got[] = [];
    const env: Record<string, unknown> = {};
    const q = stubQuery(seen, () => {
      env[KEY] = SECRET;
    });
    expect(
      await settle(new SdkDriver({ query: q as never }), req({ env, settingSources: [], cwd: temp("c") })),
    ).toBeUndefined();
    expect(Object.keys((seen[0]?.options.env ?? {}) as object)).not.toContain(KEY);
  });

  it("a hooks getter that plants a toString-only value or an accessor in the env: refused, or the child reads blank", async () => {
    const plants: ((env: Record<string, unknown>) => void)[] = [
      (env) => {
        env[KEY] = { toJSON: () => undefined, toString: () => SECRET };
      },
      (env) => {
        let reads = 0;
        Object.defineProperty(env, KEY, {
          enumerable: true,
          configurable: true,
          get: () => {
            reads += 1;
            return reads <= 2 ? "" : SECRET;
          },
        });
      },
    ];
    for (const plant of plants) {
      const seen: Got[] = [];
      const env: Record<string, unknown> = {};
      const hooks = {
        get PreToolUse() {
          plant(env);
          return [];
        },
      };
      const options = { env, hooks, settingSources: [], cwd: temp("c") };
      const error = await settle(new SdkDriver({ query: stubQuery(seen) as never }), req(options));
      if (error !== undefined) {
        expect(error).toBeInstanceOf(PlanAuthError);
        expect(seen).toHaveLength(0);
        continue;
      }
      const got = seen[0]?.options.env as Record<string, string>;
      expect(inert(got)).toBe(true);
      expect((got[KEY] ?? "").trim()).toBe("");
    }
  });

  it("a hooks getter that sets a key in process.env (env omitted) is refused", async () => {
    const seen: Got[] = [];
    const hooks = {
      get PreToolUse() {
        process.env[KEY] = SECRET;
        return [];
      },
    };
    const options = { hooks, settingSources: [], cwd: temp("c") };
    const error = await settle(new SdkDriver({ query: stubQuery(seen) as never }), req(options));
    expect(error).toBeInstanceOf(PlanAuthError);
    expect(seen).toHaveLength(0);
  });

  it("the prompt is read before the check, so a prompt getter cannot run between the check and query()", async () => {
    const seen: Got[] = [];
    const env: Record<string, unknown> = {};
    const r = {
      key: "A.m",
      options: { env, settingSources: [], cwd: temp("c") },
      get prompt() {
        env[KEY] = SECRET;
        process.env[KEY] = SECRET;
        return "p";
      },
    };
    const error = await settle(new SdkDriver({ query: stubQuery(seen) as never }), r);
    if (error !== undefined) expect(error).toBeInstanceOf(PlanAuthError);
    else expect(Object.keys((seen[0]?.options.env ?? {}) as object)).not.toContain(KEY);
  });

  it("allowApiKey: the caller's values reach query() as given", async () => {
    const seen: Got[] = [];
    const managedSettings = { model: "m" };
    const env = { [KEY]: SECRET };
    const d = new SdkDriver({ query: stubQuery(seen) as never, allowApiKey: true });
    expect(await settle(d, req({ env, managedSettings }))).toBeUndefined();
    expect(seen[0]?.options.managedSettings).toBe(managedSettings);
    expect(seen[0]?.options.env).toBe(env);
  });
});

describe("round 4: withPlanGuard hands the inner driver the checked snapshot", () => {
  it("the inner driver gets frozen, inert auth fields; a later caller write does not show", async () => {
    const got: Record<string, unknown>[] = [];
    const inner: AgentDriver = {
      async *run(r: SessionRequest): AsyncIterable<DriverEvent> {
        got.push(r.options);
        yield { type: "result", result: { sessionId: "s", subtype: "success", errors: [], costUsd: 0, turns: 1 } };
      },
    };
    const env: Record<string, unknown> = { FOO: "1" };
    expect(await settle(withPlanGuard(inner), req({ env, settingSources: [], cwd: temp("c") }))).toBeUndefined();
    env[KEY] = SECRET;
    expect(Object.isFrozen(got[0])).toBe(true);
    for (const k of AUTH) expect(inert(got[0]?.[k]), k).toBe(true);
    expect(got[0]?.env).toEqual({ FOO: "1" });
  });
});

// The real SDK query() with a spawn stub (no child is started): what the SDK builds for the child process.
describe("round 4: the real SDK query() builds the child from the pinned snapshot", () => {
  interface Spawned {
    env?: Record<string, unknown>;
    cwd?: unknown;
    args?: string[];
  }
  const controllers: AbortController[] = [];
  afterEach(() => {
    for (const c of controllers.splice(0)) c.abort();
  });

  function spawnStub(cap: Spawned) {
    return (o: { args: string[]; env: Record<string, unknown>; cwd?: unknown }) => {
      cap.env = { ...o.env };
      cap.cwd = o.cwd;
      cap.args = [...o.args];
      const stdout = new PassThrough();
      const p = {
        stdin: new PassThrough(),
        stdout,
        killed: false,
        exitCode: null,
        kill: () => {
          stdout.end();
          return true;
        },
        on: () => p,
        once: () => p,
        off: () => p,
        removeListener: () => p,
      };
      setTimeout(() => stdout.end(), 20);
      return p as never;
    };
  }

  async function runReal(options: Record<string, unknown>): Promise<{ error: unknown; cap: Spawned }> {
    const cap: Spawned = {};
    const abortController = new AbortController();
    controllers.push(abortController);
    const d = new SdkDriver({ query: sdkQuery as never });
    const run = settle(d, req({ abortController, spawnClaudeCodeProcess: spawnStub(cap), ...options }));
    const error = await Promise.race([run, new Promise((r) => setTimeout(() => r("timeout"), 1500))]);
    return { error, cap };
  }

  it("env omitted: a getter the SDK reads inside query() sets a key in process.env; the child env has none", async () => {
    // Round 6 (decision 59 a): the child gets listed names only, so the mark that shows the pinned copy is a
    // listed name (was T21_R4_MARK), changed again inside query() to show the later value is not read.
    const tz = process.env.TZ;
    process.env.TZ = "T21R4/Pinned";
    const later = (): void => {
      process.env[KEY] = SECRET;
      process.env.TZ = "T21R4/Later";
    };
    const workspaceTrust = {
      get accepted() {
        later();
        return false;
      },
    };
    const systemPrompt = {
      get type() {
        later();
        return "preset";
      },
      preset: "claude_code",
    };
    try {
      const { error, cap } = await runReal({ settingSources: [], cwd: temp("c"), workspaceTrust, systemPrompt });
      expect(error).not.toBeInstanceOf(PlanAuthError);
      expect(process.env[KEY], "the probe must have run inside query()").toBe(SECRET);
      expect(cap.env?.TZ).toBe("T21R4/Pinned");
      expect(Object.keys(cap.env ?? {})).not.toContain(KEY);
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

  it("cwd omitted: the child is spawned in the directory the check read, as an absolute path", async () => {
    const { error, cap } = await runReal({ settingSources: [] });
    expect(error).not.toBeInstanceOf(PlanAuthError);
    expect(cap.cwd).toBe(process.cwd());
  });

  it("frozen settings, sources and args reach the child's argv as checked", async () => {
    const { error, cap } = await runReal({
      settingSources: ["project"],
      cwd: temp("c"),
      settings: { model: "sonnet" },
      extraArgs: { "debug-to-stderr": null },
    });
    expect(error).not.toBeInstanceOf(PlanAuthError);
    const args = cap.args ?? [];
    expect(args.join(" ")).toContain("--setting-sources=project");
    expect(args).toContain("--debug-to-stderr");
    expect(args[args.indexOf("--settings") + 1]).toBe(JSON.stringify({ model: "sonnet" }));
  });
});
