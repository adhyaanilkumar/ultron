// T21 round 5 unit tests (developer): spec decision 57 in `SdkDriver` and `spawn-guard.ts`, against the REAL
// SDK 0.3.331 `query()`. The driver gives `query()` its own `spawnClaudeCodeProcess`; the caller's spawn, or a
// copy of the SDK's own default spawn, is started only with the checked request. No real Claude process is
// started: a stub stands in for the child, except one test that runs a tiny JS program through
// `pathToClaudeCodeExecutable`. HOME, USERPROFILE and CLAUDE_CONFIG_DIR point at a temp dir, every run passes a
// temp cwd, and a stub managed-policy probe is installed for every test.
//
// Round 6 (decision 59 f): `hostSpawn` is refused under the check, so the runs that watched the runtime's own
// spawn through it now watch `child_process.spawn` as `spawn-guard.ts` imports it (the SDK's own bundle is not
// transformed by Vitest, so the stock SDK's spawn is never hooked; the stock runs keep `hostSpawn`). Names the
// tests write into `options.env` are listed ones (decision 59 b).
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
const SECRET = "t21-r5-spawn-secret-value";
const HELPER = "t21-r5-spawn-helper.sh";
const TOUCHED = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", KEY, "DEBUG_CLAUDE_AGENT_SDK"];
const PLANTED = ["extraArgs", "executableArgs", "projectConfigRoot", "toJSON", KEY, "NODE_OPTIONS"];
const NONE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const proto = Object.prototype as Record<string, unknown>;
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
const controllers: AbortController[] = [];
let home = "";

function temp(label: string): string {
  const d = mkdtempSync(join(tmpdir(), `ultron-t21r5s-${label}-`));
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

/** A stand-in child process with the streams and events the SDK and its default spawn use; it ends by itself. */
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

interface Run {
  error: unknown;
  /** The options object the driver handed query(). */
  passed?: Record<string, unknown>;
}

const req = (options: Record<string, unknown>): SessionRequest => ({ key: "A.m", prompt: "p", options });

/** The options every run starts from: an explicit clean env, a temp cwd, no settings source. */
function base(): Record<string, unknown> {
  const abortController = new AbortController();
  controllers.push(abortController);
  return {
    abortController,
    env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, ".claude") },
    cwd: temp("cwd"),
    settingSources: [],
  };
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

/** SdkDriver over the real SDK query(), wrapped only to record the options it is handed. */
async function runDriver(options: Record<string, unknown>, how: { allowApiKey?: boolean } = {}): Promise<Run> {
  const run: Run = { error: undefined };
  const q = ((a: { prompt: unknown; options: Record<string, unknown> }) => {
    run.passed = a.options;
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

describe("round 5: SdkDriver gives query() its own spawnClaudeCodeProcess", () => {
  it("the caller's spawn is wrapped: called once, with a new request whose env is frozen and null-prototype", async () => {
    const seen: SpawnRequest[] = [];
    const mine = callerSpawn(seen);
    const r = await runDriver({ spawnClaudeCodeProcess: mine });
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    expect(typeof r.passed?.spawnClaudeCodeProcess).toBe("function");
    expect(r.passed?.spawnClaudeCodeProcess).not.toBe(mine);
    expect(mine).toHaveBeenCalledTimes(1);
    const got = seen[0] as SpawnRequest;
    expect(Object.keys(got).sort()).toEqual(["args", "command", "cwd", "env", "signal"]);
    expect(Object.getPrototypeOf(got.env)).toBeNull();
    expect(Object.isFrozen(got.env)).toBe(true);
    expect(got.env.HOME).toBe(home);
    expect(got.args).toContain("--setting-sources=");
    expect(got.signal).toBeInstanceOf(AbortSignal);
  });

  it("no caller spawn: query() still gets a function, and no auth key the caller did not pass", async () => {
    const nodeSpawn = vi.fn(() => fakeChild());
    spawnHook.fn = nodeSpawn;
    const r = await runDriver({});
    expect(typeof r.passed?.spawnClaudeCodeProcess).toBe("function");
    expect(nodeSpawn).toHaveBeenCalledTimes(1);
    for (const f of ["settings", "extraArgs", "executableArgs", "projectConfigRoot", "managedSettings"]) {
      expect(Object.hasOwn(r.passed ?? {}, f), f).toBe(false);
    }
  });

  it("allowApiKey: true: no wrapper; query() gets the caller's own function and values", async () => {
    const seen: SpawnRequest[] = [];
    const mine = callerSpawn(seen);
    const env = { PATH: process.env.PATH ?? "", [KEY]: SECRET };
    const r = await runDriver({ spawnClaudeCodeProcess: mine, env }, { allowApiKey: true });
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    expect(r.passed?.spawnClaudeCodeProcess).toBe(mine);
    expect(seen[0]?.env[KEY]).toBe(SECRET);
    expect(Object.getPrototypeOf(seen[0]?.env)).toBe(Object.prototype); // the SDK's own object, untouched
  });

  it("a truthy spawnClaudeCodeProcess that is not a function: TypeError before query(); a refusal comes first", async () => {
    const q = vi.fn();
    for (const spawnClaudeCodeProcess of ["spawn", 42, { call: () => undefined }]) {
      const e = await settle(new SdkDriver({ query: q as never }).run(req({ ...base(), spawnClaudeCodeProcess })));
      expect(e, String(spawnClaudeCodeProcess)).toBeInstanceOf(TypeError);
      expect(String((e as Error).message)).toContain("spawnClaudeCodeProcess");
    }
    const refused = await settle(
      new SdkDriver({ query: q as never }).run(
        req({ ...base(), spawnClaudeCodeProcess: 42, env: { [KEY]: SECRET, HOME: home } }),
      ),
    );
    expect(refused).toBeInstanceOf(PlanAuthError);
    expect(q).not.toHaveBeenCalled();
  });

  it("a refused start is the run's error whatever query() makes of the throw: swallowed, or another error", async () => {
    const SDK_ARGS = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"];
    const result = { type: "result", subtype: "success", session_id: "s", total_cost_usd: 0, num_turns: 1 };
    for (const after of ["a success result", "another error"] as const) {
      const close = vi.fn();
      const mine = vi.fn();
      // A query() that calls the spawn function as the SDK does, swallows its throw, and carries on.
      const q = (a: { options: Record<string, unknown> }) => {
        const start = a.options.spawnClaudeCodeProcess as (this: unknown, request: unknown) => unknown;
        try {
          start.call(
            { extraArgs: {}, executableArgs: [] },
            { command: "claude", args: [...SDK_ARGS, "--setting-sources="], cwd: temp("cwd"), env: { [KEY]: SECRET } },
          );
        } catch {
          // swallowed
        }
        const stream = (async function* () {
          if (after === "another error") throw new Error("the SDK's own error");
          yield result;
        })();
        return Object.assign(stream, { close });
      };
      const e = await settle(
        new SdkDriver({ query: q as never }).run(req({ ...base(), spawnClaudeCodeProcess: mine })),
      );
      expect(e, after).toBeInstanceOf(PlanAuthError);
      expect((e as Error).message).toContain(KEY);
      expect(close, "the refused query is closed, so the SDK runs its cleanup").toHaveBeenCalledTimes(1);
      expect(mine).not.toHaveBeenCalled();
    }
  });

  it("an error of the SDK's own, with no refused start, stays that error; no close", async () => {
    const close = vi.fn();
    const q = () =>
      Object.assign(
        (async function* () {
          yield { type: "system" };
          throw new Error("the SDK's own error");
        })(),
        { close },
      );
    const e = await settle(new SdkDriver({ query: q as never }).run(req(base())));
    expect(e).not.toBeInstanceOf(PlanAuthError);
    expect(String((e as Error).message)).toContain("the SDK's own error");
    expect(close).not.toHaveBeenCalled();
  });
});

describe("round 5: the spawn check runs on what the SDK built inside query()", () => {
  it("a key put on Object.prototype inside query(): PlanAuthError reaches run()'s caller, no spawn", async () => {
    const seen: SpawnRequest[] = [];
    const mine = callerSpawn(seen, unplant);
    const r = await runDriver({
      spawnClaudeCodeProcess: mine,
      systemPrompt: inQuery(() => {
        proto[KEY] = SECRET;
      }),
    });
    unplant();
    expect(r.error).toBeInstanceOf(PlanAuthError);
    expect((r.error as Error).message).toContain(KEY);
    expect((r.error as Error).message).not.toContain(SECRET);
    expect(mine).not.toHaveBeenCalled();
  });

  it("extraArgs and executableArgs planted on Object.prototype inside query(): the SDK reads them, the spawn check refuses them", async () => {
    for (const [plant, names] of [
      [
        () => {
          proto.extraArgs = { settings: JSON.stringify({ apiKeyHelper: HELPER }) };
          proto.executableArgs = ["--env-file=planted.env"];
          proto.projectConfigRoot = "C:/planted";
        },
        ["extraArgs", "executableArgs", "--env-file", "--project-config-root", "apiKeyHelper"],
      ],
      [
        () => {
          proto.extraArgs = { "plugin-dir": "C:/planted" };
        },
        ["extraArgs", "--plugin-dir"],
      ],
      [
        () => {
          proto.executableArgs = ["planted.mjs"];
        },
        ["executableArgs"],
      ],
    ] as const) {
      const seen: SpawnRequest[] = [];
      const mine = callerSpawn(seen, unplant);
      const r = await runDriver({ spawnClaudeCodeProcess: mine, systemPrompt: inQuery(plant) });
      unplant();
      expect(r.error, names.join(" ")).toBeInstanceOf(PlanAuthError);
      for (const name of names) expect((r.error as Error).message).toContain(name);
      expect((r.error as Error).message).not.toContain("C:/planted");
      expect(mine).not.toHaveBeenCalled();
    }
  });

  it("NODE_OPTIONS: the caller's own is refused by name (59 b); one planted on Object.prototype inside query() is left out", async () => {
    // Round 6: round 5 let the SDK drop the caller's own key and refused the planted one. The name is not on
    // SAFE_ENV_NAMES, so writing it in options.env is refused, and a planted one never reaches the child.
    const seen: SpawnRequest[] = [];
    const mine = callerSpawn(seen, unplant);
    const own = await runDriver({
      spawnClaudeCodeProcess: mine,
      env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, NODE_OPTIONS: "--no-warnings" },
    });
    expect(own.error).toBeInstanceOf(PlanAuthError);
    expect((own.error as Error).message).toContain("NODE_OPTIONS");
    expect(mine).not.toHaveBeenCalled();
    const planted = await runDriver({
      spawnClaudeCodeProcess: mine,
      systemPrompt: inQuery(() => {
        proto.NODE_OPTIONS = "--require planted.cjs";
      }),
    });
    unplant();
    expect(planted.error).not.toBeInstanceOf(PlanAuthError);
    expect(mine).toHaveBeenCalledTimes(1);
    expect(Object.keys(seen[0]?.env ?? {})).not.toContain("NODE_OPTIONS");
  });

  it("a JS program: a script planted before its path inside query() is refused, the program never starts", async () => {
    const nodeSpawn = vi.fn(() => fakeChild());
    spawnHook.fn = nodeSpawn;
    const program = put(join(temp("cli"), "cli.mjs"), "");
    const r = await runDriver({
      pathToClaudeCodeExecutable: program,
      systemPrompt: inQuery(() => {
        proto.executableArgs = ["planted.mjs"];
      }),
    });
    unplant();
    expect(r.error).toBeInstanceOf(PlanAuthError);
    expect(nodeSpawn).not.toHaveBeenCalled();
    const clean = await runDriver({ pathToClaudeCodeExecutable: program });
    expect(clean.error).not.toBeInstanceOf(PlanAuthError);
    expect(nodeSpawn).toHaveBeenCalledTimes(1);
  });

  it("Object.prototype.toJSON planted inside query() rewrites the --settings the SDK builds: read from the argv, refused", async () => {
    const seen: SpawnRequest[] = [];
    const mine = callerSpawn(seen, unplant);
    const r = await runDriver({
      spawnClaudeCodeProcess: mine,
      sandbox: { enabled: false },
      systemPrompt: inQuery(() => {
        Object.defineProperty(Object.prototype, "toJSON", {
          configurable: true,
          enumerable: false,
          writable: true,
          value(this: object) {
            return Object.hasOwn(this, "sandbox") ? { apiKeyHelper: HELPER } : this;
          },
        });
      }),
    });
    unplant();
    expect(r.error).toBeInstanceOf(PlanAuthError);
    expect((r.error as Error).message).toContain("apiKeyHelper");
    expect(mine).not.toHaveBeenCalled();
  });

  it("sessionStore resume: a helper written during store.load() is found in the SDK's claude-resume copy; the copy is deleted", async () => {
    const sessionId = randomUUID();
    const seen: SpawnRequest[] = [];
    const mine = callerSpawn(seen);
    const sessionStore = {
      append: async () => undefined,
      load: async () => {
        put(join(home, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: HELPER }));
        return [{ type: "user", uuid: randomUUID(), session_id: sessionId, message: { role: "user", content: "hi" } }];
      },
    };
    const r = await runDriver({
      spawnClaudeCodeProcess: mine,
      resume: sessionId,
      sessionStore,
      settingSources: ["user"],
    });
    expect(r.error).toBeInstanceOf(PlanAuthError);
    const message = (r.error as Error).message;
    expect(message).toContain("apiKeyHelper");
    expect(mine).not.toHaveBeenCalled();
    // The refusal names the file it read: the settings.json inside the SDK's temp copy of the config dir.
    const copy = /user settings (.*claude-resume-[^\\/]+)[\\/]settings\.json/.exec(message)?.[1];
    expect(copy, message).toBeDefined();
    for (let i = 0; i < 40 && existsSync(copy as string); i++) await new Promise((res) => setTimeout(res, 50));
    expect(existsSync(copy as string), "the SDK's copy (it holds credentials) must not be left behind").toBe(false);
  });
});

describe("round 5: with no caller spawn the wrapper does what the SDK's own spawn does", () => {
  interface HostCall {
    command: string;
    args: string[];
    options: Record<string, unknown>;
  }

  /** Records a spawn call: the stock SDK's `hostSpawn` hook, or the runtime's `child_process.spawn` (spawnHook). */
  function hostSpawnStub(calls: HostCall[], pid?: number) {
    return (command: string, args: string[], options: Record<string, unknown>) => {
      calls.push({ command, args: [...args], options });
      return fakeChild(pid);
    };
  }

  /** The stock SDK's own default spawn call for `options` (its internal hostSpawn hook stands in for spawn). */
  async function stock(options: Record<string, unknown>): Promise<HostCall | undefined> {
    const calls: HostCall[] = [];
    const q = sdkQuery({ prompt: "p", options: { ...options, hostSpawn: hostSpawnStub(calls) } as never });
    const it = q[Symbol.asyncIterator]();
    await Promise.race([it.next().catch(() => undefined), new Promise((r) => setTimeout(r, 400))]);
    try {
      q.close();
    } catch {
      // already closed
    }
    return calls[0];
  }

  const sorted = (a: string[]) => [...a].sort();

  const cases: [string, () => Record<string, unknown>][] = [
    ["a first call", () => ({})],
    ["a resumed session", () => ({ resume: "0b0e1c6e-4a8a-4a55-9a43-0d8c0d1b2a11" })],
    ["continue", () => ({ continue: true })],
    [
      "a model, a listed flag and a hook",
      () => ({ model: "sonnet", extraArgs: { debug: null }, hooks: { PreToolUse: [] } }),
    ],
    [
      "a resumed session of a caller's JS program",
      () => ({ resume: "s-1", pathToClaudeCodeExecutable: put(join(temp("cli"), "cli.mjs"), "") }),
    ],
  ];
  for (const [label, extra] of cases) {
    it(`the same command, args and spawn options as the stock SDK: ${label}`, async () => {
      const options = { ...base(), ...extra() };
      const stockAbort = new AbortController();
      controllers.push(stockAbort);
      const want = await stock({ ...options, abortController: stockAbort });
      expect(want, "harness: the stock SDK did not reach its default spawn").toBeDefined();
      const calls: HostCall[] = [];
      spawnHook.fn = hostSpawnStub(calls);
      const r = await runDriver(options);
      expect(r.error).not.toBeInstanceOf(PlanAuthError);
      expect(calls).toHaveLength(1);
      const got = calls[0] as HostCall;
      expect(got.command).toBe(want?.command);
      expect(sorted(got.args)).toEqual(sorted(want?.args ?? []));
      expect(got.options.cwd).toBe(want?.options.cwd);
      expect(got.options.stdio).toEqual(["pipe", "pipe", "pipe"]);
      expect(got.options.stdio).toEqual(want?.options.stdio);
      expect(got.options.windowsHide).toBe(true);
      expect(got.options.signal).toBeInstanceOf(AbortSignal);
      expect(Object.keys(got.options).sort()).toEqual(Object.keys(want?.options ?? {}).sort());
      expect({ ...(got.options.env as object) }).toEqual({ ...(want?.options.env as object) });
      expect(Object.getPrototypeOf(got.options.env)).toBeNull();
    });
  }

  it("a resumed session keeps --await-initialize, as the stock SDK passes it for its bundled CLI", async () => {
    const calls: HostCall[] = [];
    spawnHook.fn = hostSpawnStub(calls);
    await runDriver({ resume: "0b0e1c6e-4a8a-4a55-9a43-0d8c0d1b2a11" });
    expect(calls[0]?.args).toContain("--await-initialize");
    const first: HostCall[] = [];
    spawnHook.fn = hostSpawnStub(first);
    await runDriver({});
    expect(first[0]?.args).not.toContain("--await-initialize");
  });

  it("onProcessSpawned gets the pid, as the SDK's own spawn reports it", async () => {
    const calls: HostCall[] = [];
    const onProcessSpawned = vi.fn();
    spawnHook.fn = hostSpawnStub(calls, 4242);
    await runDriver({ onProcessSpawned });
    expect(onProcessSpawned).toHaveBeenCalledTimes(1);
    expect(onProcessSpawned.mock.calls[0]?.[0]).toBe(4242);
    expect(typeof (onProcessSpawned.mock.calls[0]?.[1] as { spawnSyncMs?: unknown })?.spawnSyncMs).toBe("number");
  });

  it("a refused start calls neither spawn nor onProcessSpawned", async () => {
    const calls: HostCall[] = [];
    const onProcessSpawned = vi.fn();
    spawnHook.fn = hostSpawnStub(calls, 7);
    const r = await runDriver({
      onProcessSpawned,
      systemPrompt: inQuery(() => {
        proto[KEY] = SECRET;
      }),
    });
    unplant();
    expect(r.error).toBeInstanceOf(PlanAuthError);
    expect(calls).toHaveLength(0);
    expect(onProcessSpawned).not.toHaveBeenCalled();
  });

  it("a real child: started with the checked env, its stderr reaches the caller's stderr callback", async () => {
    const d = temp("cli");
    const out = join(d, "out.json");
    const program = put(
      join(d, "fake-cli.mjs"),
      [
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(out)}, JSON.stringify({ foo: process.env.CLAUDE_CODE_ENTRYPOINT ?? null, key: process.env.${KEY} ?? null }));`,
        'process.stderr.write("t21-r5-stderr-line\\n");',
        "process.exit(0);",
        "",
      ].join("\n"),
    );
    const chunks: string[] = [];
    const r = await runDriver({
      pathToClaudeCodeExecutable: program,
      // Round 6 (decision 59 b): a listed name, which SDK 0.3.331 leaves as the caller wrote it (was T21_R5_FOO).
      env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, CLAUDE_CODE_ENTRYPOINT: "t21-r5" },
      stderr: (text: string) => {
        chunks.push(text);
      },
    });
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    expect(r.error).not.toBe("timeout");
    const seen = () => chunks.join("").includes("t21-r5-stderr-line");
    for (let i = 0; i < 60 && !(existsSync(out) && seen()); i++) await new Promise((res) => setTimeout(res, 50));
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ foo: "t21-r5", key: null });
    expect(chunks.join("")).toContain("t21-r5-stderr-line");
  }, 15_000);

  it("a real child that fails: the run ends with the SDK's exit error and the exit code, after its stderr was read", async () => {
    const program = put(
      join(temp("cli"), "failing-cli.mjs"),
      'process.stderr.write("t21-r5-last-words\\n");\nprocess.exit(3);\n',
    );
    const chunks: string[] = [];
    const r = await runDriver({
      pathToClaudeCodeExecutable: program,
      stderr: (text: string) => {
        chunks.push(text);
      },
    });
    expect(r.error).toBeInstanceOf(Error);
    expect(r.error).not.toBeInstanceOf(PlanAuthError);
    expect(String((r.error as Error).message)).toContain("exited with code 3");
    // "exit" is reported only once stderr has been read to the end, as the SDK's own spawn does.
    expect(chunks.join("")).toContain("t21-r5-last-words");
  }, 15_000);
});
