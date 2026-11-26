// T21 round 6 unit tests (developer): spec decision 59 in `SdkDriver` and `spawn-guard.ts`, against the REAL SDK
// 0.3.331 `query()`. The child's env is built from listed names only, the option `hostSpawn` is refused and never
// called, the CLI's config file is read where the child starts, and Node's own spawn adds no name of its own.
// No real Claude process is started: `child_process.spawn` as `spawn-guard.ts` imports it is hooked (the SDK's own
// bundle is not transformed by Vitest, so its spawn is never hooked), except where a tiny JS program runs through
// `pathToClaudeCodeExecutable`. HOME, USERPROFILE and CLAUDE_CONFIG_DIR point at a temp dir, every run passes a
// temp cwd, and a stub managed-policy probe is installed for every test.
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as guard from "../../../src/session/plan-guard.js";
import { type ManagedPolicyProbe, PlanAuthError, setManagedPolicyProbe } from "../../../src/session/plan-guard.js";
import { SdkDriver } from "../../../src/session/sdk-driver.js";
import type { DriverEvent, SessionRequest } from "../../../src/session/types.js";

type SpawnFn = (command: string, args: string[], options: Record<string, unknown>) => unknown;

/** A hook on node:child_process `spawn` as the runtime's own spawn imports it; `fn` unset: the real spawn. */
const spawnHook = vi.hoisted(() => ({ fn: undefined as SpawnFn | undefined }));
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const realSpawn = real.spawn as unknown as SpawnFn;
  const spawn = (command: string, args: string[], options: Record<string, unknown>) =>
    (spawnHook.fn ?? realSpawn)(command, args, options);
  return { ...real, spawn, default: { ...real, spawn } };
});

const KEY = "ANTHROPIC_API_KEY";
const SECRET = "t21-r6-spawn-secret-value";
const MADE_UP = "T21R6S_MADE_UP";
const COVERAGE = "NODE_V8_COVERAGE";
const TOUCHED = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", KEY, MADE_UP, "BUN_OPTIONS", COVERAGE];
const PLANTED = [KEY, MADE_UP, "BUN_OPTIONS", "hostSpawn", "Path"];
const NONE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const win = process.platform === "win32";
const proto = Object.prototype as Record<string, unknown>;
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
const controllers: AbortController[] = [];
let home = "";

const SAFE = (guard as unknown as Record<string, unknown>).SAFE_ENV_NAMES as Map<string, string> | undefined;

/** True when SAFE_ENV_NAMES lists `name` as the child reads names (ASCII case folds on win32). */
function listed(name: string): boolean {
  const names = [...(SAFE?.keys() ?? [])];
  return win ? names.some((k) => k.toUpperCase() === name.toUpperCase()) : names.includes(name);
}

function temp(label: string): string {
  const d = mkdtempSync(join(tmpdir(), `ultron-t21r6s-${label}-`));
  dirs.push(d);
  return d;
}

function put(file: string, data: string): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
}

function unplant(): void {
  for (const k of PLANTED) delete proto[k];
}

beforeEach(() => {
  for (const v of TOUCHED) {
    saved.set(v, process.env[v]);
    delete process.env[v];
  }
  home = temp("home");
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, ".claude");
  setManagedPolicyProbe(NONE);
});

afterEach(() => {
  unplant();
  spawnHook.fn = undefined;
  for (const c of controllers.splice(0)) c.abort();
  setManagedPolicyProbe(undefined);
  for (const v of TOUCHED) {
    const s = saved.get(v);
    if (s === undefined) delete process.env[v];
    else process.env[v] = s;
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A stand-in child process with the streams and events the SDK and the runtime's spawn use; it ends by itself. */
function fakeChild(pid?: number) {
  const p = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid,
    killed: false,
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill(): boolean {
      if (p.exitCode !== null) return true;
      p.killed = true;
      p.exitCode = 0;
      p.stdout.end();
      p.stderr.end();
      p.emit("exit", 0, null);
      return true;
    },
  });
  setTimeout(() => p.kill(), 30);
  return p;
}

interface SpawnRequest {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, unknown>;
  signal?: unknown;
}

interface NodeCall {
  command: string;
  args: string[];
  options: Record<string, unknown>;
}

interface Run {
  error: unknown;
  /** How often the driver called query(). */
  queries: number;
}

const req = (options: Record<string, unknown>): SessionRequest => ({ key: "A.m", prompt: "p", options });

/** The env every explicit-env run starts from: listed names only, the temp home. */
function cleanEnv(more: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    ...(win ? { SYSTEMROOT: process.env.SYSTEMROOT ?? "C:\\Windows" } : {}),
    ...more,
  };
}

/** Options with a temp cwd and no settings source; `env` is the caller's to add. */
function base(): Record<string, unknown> {
  const abortController = new AbortController();
  controllers.push(abortController);
  return { abortController, cwd: temp("cwd"), settingSources: [] };
}

async function settle(it: AsyncIterable<DriverEvent>, ms = 3000): Promise<unknown> {
  const done = (async () => {
    try {
      for await (const _ of it) void _;
      return undefined;
    } catch (e) {
      return e;
    }
  })();
  return Promise.race([done, new Promise((r) => setTimeout(() => r("timeout"), ms))]);
}

/** SdkDriver over the real SDK query(), wrapped only to count its calls. */
async function runDriver(options: Record<string, unknown>, how: { allowApiKey?: boolean } = {}): Promise<Run> {
  const run: Run = { error: undefined, queries: 0 };
  const q = ((a: unknown) => {
    run.queries += 1;
    return sdkQuery(a as never);
  }) as never;
  const d = new SdkDriver({ query: q, allowApiKey: how.allowApiKey === true });
  run.error = await settle(d.run(req({ ...base(), ...options })));
  return run;
}

/** A caller spawn function that records each request and returns a stand-in child. */
function callerSpawn(seen: SpawnRequest[], after?: () => void) {
  return vi.fn((o: SpawnRequest) => {
    seen.push(o);
    after?.();
    return fakeChild() as never;
  });
}

/** Records the runtime's own calls of `child_process.spawn` and returns a stand-in child. */
function nodeSpawn(calls: NodeCall[], pid?: number): SpawnFn {
  return (command, args, options) => {
    calls.push({ command, args: [...args], options });
    return fakeChild(pid);
  };
}

/** A systemPrompt whose `append` getter, which the SDK reads inside query() after the first check, runs `fn`. */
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

describe("round 6, 59 (f): hostSpawn", () => {
  it("is refused before query(), naming it; neither it nor any spawn is called", async () => {
    const calls: NodeCall[] = [];
    spawnHook.fn = nodeSpawn(calls);
    for (const make of [() => vi.fn(() => fakeChild()), () => "x", () => 1, () => ({})]) {
      const hostSpawn = make();
      const r = await runDriver({ env: cleanEnv(), hostSpawn });
      expect(r.error, typeof hostSpawn).toBeInstanceOf(PlanAuthError);
      expect((r.error as Error).message).toContain("hostSpawn");
      expect(r.queries).toBe(0);
      if (typeof hostSpawn === "function") expect(hostSpawn).not.toHaveBeenCalled();
    }
    expect(calls).toHaveLength(0);
  });

  it("behind a getter on the options: read once, refused", async () => {
    let reads = 0;
    const hostSpawn = vi.fn(() => fakeChild());
    const options = { ...base(), env: cleanEnv() };
    Object.defineProperty(options, "hostSpawn", {
      enumerable: true,
      get: () => {
        reads += 1;
        return hostSpawn;
      },
    });
    const e = await settle(new SdkDriver({ query: sdkQuery as never }).run(req(options)));
    expect(e).toBeInstanceOf(PlanAuthError);
    expect(reads).toBe(1);
    expect(hostSpawn).not.toHaveBeenCalled();
  });

  it("planted on Object.prototype inside query(): never called; the runtime's own spawn starts the child", async () => {
    const calls: NodeCall[] = [];
    spawnHook.fn = nodeSpawn(calls);
    const planted = vi.fn(() => fakeChild());
    const r = await runDriver({
      env: cleanEnv(),
      systemPrompt: inQuery(() => {
        proto.hostSpawn = planted;
      }),
    });
    unplant();
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    expect(planted).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
  });

  it("undefined is not set: the session starts", async () => {
    const calls: NodeCall[] = [];
    spawnHook.fn = nodeSpawn(calls);
    const r = await runDriver({ env: cleanEnv(), hostSpawn: undefined });
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    expect(calls).toHaveLength(1);
  });

  it("allowApiKey: true: hostSpawn is the caller's; the SDK's own spawn calls it", async () => {
    const hostSpawn = vi.fn(() => fakeChild());
    const r = await runDriver({ env: cleanEnv(), hostSpawn }, { allowApiKey: true });
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    expect(hostSpawn).toHaveBeenCalledTimes(1);
  });
});

describe("round 6, 59 (a), (b), (d): only listed names reach the child", () => {
  it("an unlisted name in options.env is refused before query(), naming it", async () => {
    const seen: SpawnRequest[] = [];
    const mine = callerSpawn(seen);
    const r = await runDriver({ spawnClaudeCodeProcess: mine, env: cleanEnv({ [MADE_UP]: SECRET }) });
    expect(r.error).toBeInstanceOf(PlanAuthError);
    expect((r.error as Error).message).toContain(MADE_UP);
    expect((r.error as Error).message).not.toContain(SECRET);
    expect(r.queries).toBe(0);
    expect(mine).not.toHaveBeenCalled();
  });

  it("env omitted: query() gets the full copy of process.env, the caller's spawn only the listed names", async () => {
    process.env[MADE_UP] = "1";
    process.env.BUN_OPTIONS = "--smol";
    const seen: SpawnRequest[] = [];
    const r = await runDriver({ spawnClaudeCodeProcess: callerSpawn(seen) });
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    expect(seen).toHaveLength(1);
    const env = seen[0]?.env as Record<string, unknown>;
    expect(Object.getPrototypeOf(env)).toBeNull();
    expect(Object.isFrozen(env)).toBe(true);
    const keys: string[] = [];
    for (const k in env) keys.push(k);
    expect(keys.length).toBeGreaterThan(3);
    expect(keys.filter((k) => !listed(k))).toEqual([]);
    expect(keys.some((k) => k.toUpperCase() === "PATH")).toBe(true);
    for (const k of Reflect.ownKeys(env)) expect(typeof env[k as string]).toBe("string");
  });

  it("names planted on Object.prototype inside query() are left out; the session goes ahead", async () => {
    const seen: SpawnRequest[] = [];
    const r = await runDriver({
      spawnClaudeCodeProcess: callerSpawn(seen, unplant),
      env: cleanEnv(),
      systemPrompt: inQuery(() => {
        proto[MADE_UP] = "1";
        proto.BUN_OPTIONS = "--smol";
      }),
    });
    unplant();
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    const keys = Object.keys(seen[0]?.env ?? {});
    expect(keys).not.toContain(MADE_UP);
    expect(keys).not.toContain("BUN_OPTIONS");
    expect(keys.filter((k) => !listed(k))).toEqual([]);
  });

  it("a billing name planted on Object.prototype inside query() is refused, not left out", async () => {
    const seen: SpawnRequest[] = [];
    const mine = callerSpawn(seen, unplant);
    const r = await runDriver({
      spawnClaudeCodeProcess: mine,
      env: cleanEnv(),
      systemPrompt: inQuery(() => {
        proto[KEY] = SECRET;
      }),
    });
    unplant();
    expect(r.error).toBeInstanceOf(PlanAuthError);
    expect((r.error as Error).message).toContain(KEY);
    expect(mine).not.toHaveBeenCalled();
  });

  it("(h) a blank billing name in options.env: the session goes ahead and the child's env has no such name", async () => {
    const seen: SpawnRequest[] = [];
    const r = await runDriver({
      spawnClaudeCodeProcess: callerSpawn(seen),
      env: cleanEnv({ [KEY]: "", BUN: undefined }),
    });
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    expect(Object.keys(seen[0]?.env ?? {})).not.toContain(KEY);
  });

  it("win32: a second spelling of PATH planted inside query() does not replace the caller's", async () => {
    if (!win) return; // Windows env names only: other platforms keep both as different names
    const seen: SpawnRequest[] = [];
    const path = process.env.PATH ?? "";
    for (const [own, planted] of [
      ["PATH", "Path"],
      ["Path", "PATH"],
    ] as const) {
      seen.length = 0;
      const env = cleanEnv();
      delete env.PATH;
      env[own] = path;
      const r = await runDriver({
        spawnClaudeCodeProcess: callerSpawn(seen, unplant),
        env,
        systemPrompt: inQuery(() => {
          proto[planted] = "C:\\t21r6-planted";
        }),
      });
      unplant();
      expect(r.error, own).not.toBeInstanceOf(PlanAuthError);
      const got = seen[0]?.env ?? {};
      const spellings = Object.keys(got).filter((k) => k.toUpperCase() === "PATH");
      expect(spellings, own).toEqual([own]);
      expect(got[own], own).toBe(path);
    }
  });
});

describe("round 6: the runtime's own spawn", () => {
  it("hands Node a new, unfrozen, null-prototype env of the listed names, and blocks Node's own NODE_V8_COVERAGE copy", async () => {
    process.env[MADE_UP] = "1";
    process.env[COVERAGE] = temp("cov");
    const calls: NodeCall[] = [];
    spawnHook.fn = nodeSpawn(calls);
    const r = await runDriver({});
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    expect(calls).toHaveLength(1);
    const env = calls[0]?.options.env as Record<string, unknown>;
    expect(Object.getPrototypeOf(env)).toBeNull();
    expect(Object.isFrozen(env), "Node writes to the env it is given; a frozen one makes spawn throw").toBe(false);
    expect(Object.keys(env).filter((k) => !listed(k))).toEqual([]);
    // Node copies process.env.NODE_V8_COVERAGE into an env that has no own key of that name; an own key with no
    // value stops it, and a key that is not enumerable is not handed to the child.
    const block = Object.getOwnPropertyDescriptor(env, COVERAGE);
    expect(block).toBeDefined();
    expect(block?.value).toBeUndefined();
    expect(block?.enumerable).toBe(false);
  });

  it("a real child: no NODE_V8_COVERAGE and no unlisted inherited name, though both are set in this process", async () => {
    process.env[MADE_UP] = "1";
    process.env.BUN_OPTIONS = "--smol";
    process.env[COVERAGE] = temp("cov");
    const d = temp("cli");
    const out = join(d, "out.json");
    const program = put(
      join(d, "fake-cli.mjs"),
      [
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env));`,
        "process.exit(0);",
        "",
      ].join("\n"),
    );
    const r = await runDriver({ pathToClaudeCodeExecutable: program });
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    for (let i = 0; i < 80 && !existsSync(out); i++) await new Promise((res) => setTimeout(res, 50));
    expect(existsSync(out), `the program did not run: ${String(r.error)}`).toBe(true);
    const child = JSON.parse(readFileSync(out, "utf8")) as Record<string, string>;
    const names = Object.keys(child);
    expect(names).not.toContain(COVERAGE);
    expect(names).not.toContain(MADE_UP);
    expect(names).not.toContain("BUN_OPTIONS");
    // What is left is listed (a real Windows child also holds hidden per-drive names that start with '=').
    expect(names.filter((k) => !listed(k) && !k.startsWith("="))).toEqual([]);
    expect(names.some((k) => k.toUpperCase() === "PATH")).toBe(true);
  }, 15_000);

  it("onProcessSpawned still gets the pid", async () => {
    const calls: NodeCall[] = [];
    spawnHook.fn = nodeSpawn(calls, 4242);
    const onProcessSpawned = vi.fn();
    await runDriver({ env: cleanEnv(), onProcessSpawned });
    expect(onProcessSpawned).toHaveBeenCalledTimes(1);
    expect(onProcessSpawned.mock.calls[0]?.[0]).toBe(4242);
  });
});

describe("round 6, 59 (e): the CLI's config file is read where the child starts", () => {
  const key = JSON.stringify({ primaryApiKey: SECRET });

  it("a key written into the child's config dir inside query(): refused, no spawn", async () => {
    const seen: SpawnRequest[] = [];
    const mine = callerSpawn(seen);
    const conf = temp("conf");
    const r = await runDriver({
      spawnClaudeCodeProcess: mine,
      env: cleanEnv({ CLAUDE_CONFIG_DIR: conf }),
      systemPrompt: inQuery(() => {
        put(join(conf, ".claude.json"), key);
      }),
    });
    expect(r.error).toBeInstanceOf(PlanAuthError);
    expect((r.error as Error).message).toContain("primaryApiKey");
    expect((r.error as Error).message).not.toContain(SECRET);
    expect(r.queries).toBe(1);
    expect(mine).not.toHaveBeenCalled();
  });

  it("env omitted and no config dir in this process: the key in <home>/.claude.json is refused", async () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    put(join(home, ".claude.json"), key);
    const seen: SpawnRequest[] = [];
    const mine = callerSpawn(seen);
    const r = await runDriver({ spawnClaudeCodeProcess: mine });
    expect(r.error).toBeInstanceOf(PlanAuthError);
    expect((r.error as Error).message).toContain("primaryApiKey");
    expect(mine).not.toHaveBeenCalled();
  });

  it("sessionStore resume: a key written during store.load() is found in the SDK's claude-resume copy; the copy is deleted", async () => {
    const sessionId = randomUUID();
    const seen: SpawnRequest[] = [];
    const mine = callerSpawn(seen);
    const conf = temp("conf");
    const sessionStore = {
      append: async () => undefined,
      load: async () => {
        put(join(conf, ".claude.json"), key);
        return [{ type: "user", uuid: randomUUID(), session_id: sessionId, message: { role: "user", content: "hi" } }];
      },
    };
    const r = await runDriver({
      spawnClaudeCodeProcess: mine,
      env: cleanEnv({ CLAUDE_CONFIG_DIR: conf }),
      resume: sessionId,
      sessionStore,
    });
    expect(r.error).toBeInstanceOf(PlanAuthError);
    const message = (r.error as Error).message;
    expect(message).toContain("primaryApiKey");
    expect(mine).not.toHaveBeenCalled();
    const copy = /config file (.*claude-resume-[^\\/]+)[\\/]\.claude\.json/.exec(message)?.[1];
    expect(copy, message).toBeDefined();
    for (let i = 0; i < 40 && existsSync(copy as string); i++) await new Promise((res) => setTimeout(res, 50));
    expect(existsSync(copy as string), "the SDK's copy (it holds credentials) must not be left behind").toBe(false);
  });

  it("a clean config dir: the session goes ahead", async () => {
    const seen: SpawnRequest[] = [];
    const conf = temp("conf");
    put(join(conf, ".claude.json"), JSON.stringify({ numStartups: 2, primaryApiKey: "" }));
    const r = await runDriver({
      spawnClaudeCodeProcess: callerSpawn(seen),
      env: cleanEnv({ CLAUDE_CONFIG_DIR: conf }),
    });
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    expect(seen).toHaveLength(1);
  });
});
