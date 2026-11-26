// T21 acceptance, round 3 verify (tester): probes of the developer's round-3 guard (decisions 27, 53, 54, 55).
//
// Ground truth, @anthropic-ai/claude-agent-sdk 0.3.331 (sdk.mjs, read 2026-11-26):
//   - query() copies `options.env` synchronously when it is called (`Pt = I ? {...I} : {...process.env}`), so the
//     child gets the env object's contents AT THE query() CALL, read through any getter, values kept as they are.
//   - Node's spawn hands the child `${value}` for every env value that is not undefined, so an object value with
//     a toString reaches the child as that string.
// Round 3 keeps a plain-string `options.env` BY IDENTITY in the snapshot (T19 round 4 needs query() to get the
// very env object it checked). Decision 55 (e) says the check reads one snapshot and query() gets that same
// snapshot, so whatever the env object holds when query() copies it must be what was checked. The probes
// below change the env object after the check and before query() copies it, through:
//   - the `await import("@anthropic-ai/claude-agent-sdk")` SdkDriver runs between the check and query() when no
//     query is injected (the production path): any code that runs while it waits can write to the env;
//   - a hooks getter (read by prepareFailClosedHooks after the check) that adds a value the re-check cannot see:
//     an object whose toJSON gives undefined (JSON.stringify drops it, so envText does not change and there is
//     no re-check) but whose toString gives the key; or an accessor that answers blank to the re-check's reads
//     and the key to query()'s.
// "Safe" means: refused before the child is spawned, or the child's env holds no billing variable.
//
// Every test installs a stub managed-policy probe (never the owner's Program Files or registry).
import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
} from "../../../src/session/index.js";
import { assertPlanAuthOn, type ManagedPolicyProbe, setManagedPolicyProbe } from "../../../src/session/plan-guard.js";
import { isolateSettings } from "../settings-isolation.js";

const TOUCHED = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_MANAGED_SETTINGS_PATH",
  "CLAUDE_CODE_USE_COWORK_PLUGINS",
];
const KEY = "ANTHROPIC_API_KEY";
const SECRET = "t21-r3v-secret-value-do-not-print";
const HELPER = JSON.stringify({ apiKeyHelper: "t21-r3v-helper.sh" });
const EMPTY_PROBE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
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

afterEach(() => {
  setManagedPolicyProbe(undefined);
  for (const v of TOUCHED) {
    const s = saved.get(v);
    if (s?.had && s.value !== undefined) process.env[v] = s.value;
    else delete process.env[v];
  }
  vi.restoreAllMocks();
});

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

/** What a real child process would read as `name`, given the env the SDK handed spawnClaudeCodeProcess. */
function realChildSees(env: Record<string, unknown>, name: string): string {
  const r = spawnSync(process.execPath, ["-e", `process.stdout.write(process.env[${JSON.stringify(name)}] ?? "")`], {
    env: env as NodeJS.ProcessEnv,
    encoding: "utf8",
    windowsHide: true,
  });
  return r.stdout;
}

interface Captured {
  env?: Record<string, unknown>;
}

/** A spawnClaudeCodeProcess stub that records the env the SDK builds, then ends the child's output. */
function spawnStub(cap: Captured) {
  return (o: { args: string[]; env: Record<string, unknown> }) => {
    cap.env = { ...o.env };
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

/** Drains `driver.run(req)` with a time cap; the stub child ends without a result, so an error is normal. */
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
  return Promise.race([done, new Promise((r) => setTimeout(() => r("timeout"), 1500))]);
}

const req = (options: Record<string, unknown>): SessionRequest => ({
  key: "Hello.greet",
  prompt: "p",
  options: { abortController: aborter(), ...options },
});

const controllers: AbortController[] = [];
/** Every SDK session a test starts is aborted after it, so no child stub or timer outlives the test. */
function aborter(): AbortController {
  const c = new AbortController();
  controllers.push(c);
  return c;
}
afterEach(() => {
  for (const c of controllers.splice(0)) c.abort();
});

/** Safe: refused with a PlanAuthError, or the child's env (as a real child reads it) holds no key. */
function expectSafe(error: unknown, cap: Captured): void {
  if (error instanceof PlanAuthError) return;
  const childKey = cap.env === undefined ? "" : realChildSees(cap.env, KEY);
  expect(childKey, `not refused (${String(error)}), and the child got ${KEY}`).toBe("");
}

// ================================================================== env kept by identity (decision 55 e)

describe("T21 round 3 verify: the env query() copies is the env the check read (decision 55 e)", () => {
  it("benign: SdkDriver with the real SDK query hands the child the checked env, and a stub probe proceeds", async () => {
    const cap: Captured = {};
    const env = { CLAUDE_CODE_ENTRYPOINT: "1" }; // T21 round 6: a listed name (decision 59 b), was T21_R3V_BENIGN
    const d: AgentDriver = new SdkDriver({ query: sdkQuery as never });
    const error = await drain(
      d.run(req({ env, settingSources: [], spawnClaudeCodeProcess: spawnStub(cap) }))[Symbol.asyncIterator](),
    );
    expect(error).not.toBeInstanceOf(PlanAuthError);
    expect(cap.env?.CLAUDE_CODE_ENTRYPOINT).toBe("1");
  });

  it("bypass: code that runs while SdkDriver awaits the SDK import writes the key into the checked env", async () => {
    const cap: Captured = {};
    const env: Record<string, string> = {};
    const d: AgentDriver = new SdkDriver(); // the production path: query() loaded lazily, after the check
    const it = d.run(req({ env, settingSources: [], spawnClaudeCodeProcess: spawnStub(cap) }))[Symbol.asyncIterator]();
    const first = it.next(); // runs the check, then waits on import()
    env[KEY] = SECRET; // any code that runs during that wait (another task, a timer, a callback)
    const error = await drain(it, first);
    expectSafe(error, cap);
  });

  it("bypass: a hooks getter adds a value whose toJSON is undefined, so the re-check never runs", async () => {
    const cap: Captured = {};
    const env: Record<string, unknown> = {};
    const hooks = {
      get PreToolUse() {
        env[KEY] = { toJSON: () => undefined, toString: () => SECRET };
        return [];
      },
    };
    const d: AgentDriver = new SdkDriver({ query: sdkQuery as never });
    const error = await drain(
      d.run(req({ env, hooks, settingSources: [], spawnClaudeCodeProcess: spawnStub(cap) }))[Symbol.asyncIterator](),
    );
    expectSafe(error, cap);
  });

  it("bypass: a hooks getter adds an accessor that answers blank to the re-check and the key to query()", async () => {
    const cap: Captured = {};
    const env: Record<string, unknown> = {};
    let reads = 0;
    const hooks = {
      get PreToolUse() {
        Object.defineProperty(env, KEY, {
          enumerable: true,
          configurable: true,
          get: () => {
            reads += 1;
            return reads <= 2 ? "" : SECRET; // envText, then the re-check's snapshot; query() is the third read
          },
        });
        return [];
      },
    };
    const d: AgentDriver = new SdkDriver({ query: sdkQuery as never });
    const error = await drain(
      d.run(req({ env, hooks, settingSources: [], spawnClaudeCodeProcess: spawnStub(cap) }))[Symbol.asyncIterator](),
    );
    expectSafe(error, cap);
  });

  it("covered: a hooks getter that writes a plain key into the env is re-checked and refused", async () => {
    const cap: Captured = {};
    const env: Record<string, unknown> = {};
    const hooks = {
      get PreToolUse() {
        env[KEY] = SECRET;
        return [];
      },
    };
    const d: AgentDriver = new SdkDriver({ query: sdkQuery as never });
    const error = await drain(
      d.run(req({ env, hooks, settingSources: [], spawnClaudeCodeProcess: spawnStub(cap) }))[Symbol.asyncIterator](),
    );
    expectRefusal(error, KEY);
    expect(cap.env).toBeUndefined();
  });
});

// ================================================================== settings files and git roots (decision 55 b, c)

describe("T21 round 3 verify: settings file encodings (decision 55 b)", () => {
  const userFile = () => join(iso.home(), ".claude", "settings.json");
  const cases: [string, Buffer][] = [
    ["overlong '{' (C1 BB)", Buffer.from([0xc1, 0xbb, 0x7d])],
    [
      "overlong '/' in a string (C0 AF)",
      Buffer.concat([Buffer.from('{"model":"a'), Buffer.from([0xc0, 0xaf, 0x22, 0x7d])]),
    ],
    [
      "CESU-8 lone surrogate (ED A0 80)",
      Buffer.concat([Buffer.from('{"model":"'), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from('"}')]),
    ],
    ["two BOMs", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]), Buffer.from("{}")])],
    ["NUL byte after JSON", Buffer.concat([Buffer.from("{}"), Buffer.from([0x00])])],
    ["empty file", Buffer.alloc(0)],
  ];
  for (const [label, bytes] of cases) {
    it(`${label}: refused naming the user settings file`, () => {
      put(userFile(), bytes);
      expectRefusal(errOf({ cwd: dir("c") }), "settings file");
    });
  }

  it("a JSON escape for a lone surrogate is valid UTF-8 JSON: proceeds", () => {
    const bs = String.fromCodePoint(0x5c); // a JSON escape, built so the source holds no escape text
    put(userFile(), `{"model":"${bs}${"u"}d800"}`);
    expect(errOf({ cwd: dir("c") })).toBeUndefined();
  });
});

describe("T21 round 3 verify: local settings under the git root on POSIX (decision 55 c)", () => {
  it("a `.git` FILE (a worktree) marks the root: the local file there is read (linux, darwin)", () => {
    const root = dir("wt");
    put(join(root, ".git"), "gitdir: /elsewhere/.git/worktrees/x\n");
    put(join(root, ".claude", "settings.local.json"), HELPER);
    const cwd = join(root, "a", "b");
    mkdirSync(cwd, { recursive: true });
    for (const p of ["linux", "darwin"] as const) {
      expectRefusal(errOf({ cwd, settingSources: ["local"] }, p), "apiKeyHelper");
    }
  });

  it("a cwd reached through a junction: the git root above the real path is read (linux)", () => {
    const root = dir("real");
    mkdirSync(join(root, ".git"));
    put(join(root, ".claude", "settings.local.json"), HELPER);
    const inner = join(root, "src");
    mkdirSync(inner);
    const link = join(dir("links"), "l");
    symlinkSync(inner, link, "junction");
    expectRefusal(errOf({ cwd: link, settingSources: ["local"] }, "linux"), "apiKeyHelper");
  });

  it("a UTF-16LE local file at the git root is refused (linux)", () => {
    const root = dir("u16");
    mkdirSync(join(root, ".git"));
    put(
      join(root, ".claude", "settings.local.json"),
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("{}", "utf16le")]),
    );
    const cwd = join(root, "x");
    mkdirSync(cwd);
    expectRefusal(errOf({ cwd, settingSources: ["local"] }, "linux"), "settings file");
  });

  it("over-refusal: a git repo with a UTF-8 local file and no auth proceeds (linux and win32)", () => {
    const root = dir("ok");
    mkdirSync(join(root, ".git"));
    put(join(root, ".claude", "settings.local.json"), JSON.stringify({ model: "sonnet" }));
    const cwd = join(root, "x");
    mkdirSync(cwd);
    expect(errOf({ cwd, settingSources: ["local"] }, "linux")).toBeUndefined();
    expect(errOf({ cwd, settingSources: ["local"] }, "win32")).toBeUndefined();
  });
});

// ================================================================== managed settings (decision 55 f)

describe("T21 round 3 verify: managed-settings.d contents (decision 55 f)", () => {
  it("a drop-in dir holding a helper file, an empty one, or a non-JSON one: refused naming the path", () => {
    for (const fill of [
      (d: string) => put(join(d, "10-auth.json"), HELPER),
      () => undefined,
      (d: string) => put(join(d, "x.txt"), "x"),
    ]) {
      const base = dir("managed");
      const drop = join(base, "managed-settings.d");
      mkdirSync(drop);
      fill(drop);
      setManagedPolicyProbe({
        files: () => [join(base, "managed-settings.json"), drop],
        registryKeyExists: () => false,
      });
      expectRefusal(errOf({ cwd: dir("c"), settingSources: [] }), "managed-settings.d");
    }
  });

  it("over-refusal: a stub probe whose paths do not exist and no registry key: proceeds on win32, linux, darwin", () => {
    const base = dir("none");
    setManagedPolicyProbe({
      files: () => [join(base, "managed-settings.json"), join(base, "managed-settings.d")],
      registryKeyExists: () => false,
    });
    for (const p of ["win32", "linux", "darwin"] as const) {
      expect(errOf({ cwd: dir("c"), settingSources: [] }, p), p).toBeUndefined();
    }
  });
});
