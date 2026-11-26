// T19 acceptance, round 4 (tester): probes against the round-4 `effectiveChildEnv` check.
// Ground truth is what a real child process sees: each "the child sees it" probe spawns `node -e` with the env
// (as the SDK's ProcessTransport does: SDK 0.3.331 `query()` copies `{...options.env}`, or `{...process.env}`
// when no env is given, and hands it to `child_process.spawn`). A guard may refuse more than the child sees
// (fail closed), never less.
import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentDriver,
  assertPlanAuth,
  type DriverEvent,
  FakeDriver,
  PlanAuthError,
  SdkDriver,
  type SessionRequest,
  withPlanGuard,
} from "../../../src/session/index.js";
import { isolateSettings } from "../settings-isolation.js";
import { finish, loadCli, makeProject, type Project, RecordingDriver, sink } from "../T16/helpers.js";
import { helloSource, SUMMARY } from "../T16/sources.js";

const TOKEN = "ANTHROPIC_AUTH_TOKEN";
const KEY = "ANTHROPIC_API_KEY";
const OAUTH = "CLAUDE_CODE_OAUTH_TOKEN";
const SECRET = "tok-T19-r4-secret";
const VARS = [TOKEN, KEY, OAUTH] as const;
/** T21 round 6 (tester, decision 59 b): a benign name the SDK adds itself, so it is on SAFE_ENV_NAMES (was FOO). */
const FOO = "CLAUDE_CODE_ENTRYPOINT";
const win = process.platform === "win32";
const saved = new Map<string, { had: boolean; value: string | undefined }>();
let proj: Project | undefined;

// Never read the owner's real ~/.claude or the repo's .claude/ (the guard reads settings since T21).
isolateSettings();

beforeEach(() => {
  for (const v of VARS) {
    saved.set(v, { had: Object.hasOwn(process.env, v), value: process.env[v] });
    delete process.env[v];
  }
});

afterEach(() => {
  for (const v of VARS) {
    const s = saved.get(v);
    if (s?.had && s.value !== undefined) process.env[v] = s.value;
    else delete process.env[v];
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  proj?.cleanup();
  proj = undefined;
});

function errOf(fn: () => void): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
}

function refused(env: unknown, allowApiKey?: boolean): boolean {
  const e = errOf(() => assertPlanAuth({ env, ...(allowApiKey !== undefined ? { allowApiKey } : {}) }));
  if (e === undefined) return false;
  expect(e).toBeInstanceOf(PlanAuthError);
  expect((e as Error).message).not.toContain(SECRET);
  return true;
}

/** What a real child process sees for TOKEN and KEY when spawned with `env` (Node's own env copy). */
function childSees(env: Record<string, unknown>): { token?: string; key?: string } {
  const base: Record<string, unknown> = { SystemRoot: process.env.SystemRoot ?? "", PATH: process.env.PATH ?? "" };
  for (const k in env) base[k] = env[k];
  const r = spawnSync(
    process.execPath,
    [
      "-e",
      "process.stdout.write(JSON.stringify({token: process.env.ANTHROPIC_AUTH_TOKEN, key: process.env.ANTHROPIC_API_KEY}))",
    ],
    { env: base as NodeJS.ProcessEnv, encoding: "utf8", windowsHide: true },
  );
  if (r.status !== 0) throw new Error(`child failed: ${r.stderr}`);
  return JSON.parse(r.stdout) as { token?: string; key?: string };
}

const seen = (s: { token?: string; key?: string }) => (s.token ?? "").trim() !== "" || (s.key ?? "").trim() !== "";

function req(options: Record<string, unknown> = {}): SessionRequest {
  return { key: "Hello.greet", prompt: "p", options };
}

async function settle(driver: AgentDriver, r: SessionRequest): Promise<{ events: DriverEvent[]; error?: unknown }> {
  const events: DriverEvent[] = [];
  try {
    for await (const e of driver.run(r)) events.push(e);
    return { events };
  } catch (error) {
    return { events, error };
  }
}

function stubQuery() {
  return vi.fn((_a: { prompt: unknown; options?: unknown }) =>
    (async function* () {
      yield { type: "result", subtype: "success", session_id: "s", num_turns: 1, total_cost_usd: 0, is_error: false };
    })(),
  );
}

const fake = () => new FakeDriver({ fixtures: { "Hello.greet": [[{ structured: { text: "hi" } }]] } });

describe("T19 round 4: a name containing '=' (Node writes name=value; the child splits at the first '=')", () => {
  it("evidence: options.env { 'ANTHROPIC_AUTH_TOKEN=': 'x' } gives the child ANTHROPIC_AUTH_TOKEN = '=x'", () => {
    expect(childSees({ [`${TOKEN}=`]: SECRET }).token).toBe(`=${SECRET}`);
    expect(childSees({ [`${KEY}=${SECRET}`]: "" }).key).toBe(`${SECRET}=`);
  });

  it("assertPlanAuth refuses options.env { 'ANTHROPIC_AUTH_TOKEN=': secret }", () => {
    expect(refused({ [`${TOKEN}=`]: SECRET })).toBe(true);
  });

  it("assertPlanAuth refuses options.env { 'ANTHROPIC_API_KEY=<secret>': '' } (blank value, set variable)", () => {
    expect(refused({ [`${KEY}=${SECRET}`]: "" })).toBe(true);
  });

  it("SdkDriver sends zero queries for options.env { 'ANTHROPIC_AUTH_TOKEN=': secret }", async () => {
    const q = stubQuery();
    const r = await settle(new SdkDriver({ query: q as never }), req({ env: { [`${TOKEN}=`]: SECRET } }));
    expect(r.error).toBeInstanceOf(PlanAuthError);
    expect(q).not.toHaveBeenCalled();
  });

  it("a '='-prefixed name is a different variable: the child does not see it (refusing it is optional)", () => {
    expect(seen(childSees({ [`=${TOKEN}`]: SECRET }))).toBe(false);
  });
});

describe("T19 round 4: inherited keys, getters, Proxy, symbols", () => {
  it("a key two prototypes up is refused (Node's for...in copies it)", () => {
    const env = Object.create(Object.create({ [TOKEN]: SECRET }));
    expect(childSees(env).token).toBe(SECRET);
    expect(refused(env)).toBe(true);
  });

  it.runIf(win)("Windows: an inherited lowercase key two prototypes up is refused", () => {
    expect(refused(Object.create(Object.create({ anthropic_api_key: SECRET })))).toBe(true);
  });

  it("an enumerable getter is refused; a non-enumerable own key is not seen by the child", () => {
    const g = {};
    Object.defineProperty(g, TOKEN, { get: () => SECRET, enumerable: true });
    expect(refused(g)).toBe(true);
    const hidden = {};
    Object.defineProperty(hidden, TOKEN, { value: SECRET, enumerable: false });
    expect(childSees(hidden).token).toBeUndefined();
  });

  it("a consistent Proxy that reports the token is refused", () => {
    const p = new Proxy(
      {},
      {
        ownKeys: () => [TOKEN],
        getOwnPropertyDescriptor: () => ({ value: SECRET, enumerable: true, configurable: true, writable: true }),
        get: (_t, k) => (k === TOKEN ? SECRET : undefined),
      },
    );
    expect(refused(p)).toBe(true);
  });

  it("symbol keys never reach a child and do not crash the check", () => {
    const env = { [Symbol(TOKEN)]: SECRET };
    expect(refused(env)).toBe(false);
    expect(seen(childSees(env as never))).toBe(false);
  });

  it("a function or array as options.env is enumerated too", () => {
    const fn = Object.assign(() => 0, { [TOKEN]: SECRET });
    expect(refused(fn)).toBe(true);
  });
});

describe("T19 round 4: options.env null, undefined or falsy falls back to process.env", () => {
  for (const env of [null, undefined, 0, "", false]) {
    it(`options.env = ${JSON.stringify(env) ?? "undefined"}: process.env token refused, none proceeds`, async () => {
      expect(refused(env)).toBe(false);
      process.env[TOKEN] = SECRET;
      expect(refused(env)).toBe(true);
      const q = stubQuery();
      const r = await settle(new SdkDriver({ query: q as never }), req({ env }));
      expect(r.error).toBeInstanceOf(PlanAuthError);
      expect(q).not.toHaveBeenCalled();
    });
  }
});

describe("T19 round 4: case, Unicode look-alikes and whitespace (refuse, or the child must not see it)", () => {
  const dotless = String.fromCodePoint(0x131);
  const dotted = String.fromCodePoint(0x130);
  const kelvin = String.fromCodePoint(0x212a);
  const fullA = String.fromCodePoint(0xff21);
  const names = [
    `ANTHROP${dotless}C_AUTH_TOKEN`,
    `anthrop${dotless}c_auth_token`,
    `ANTHROP${dotted}C_AUTH_TOKEN`,
    `ANTHROPIC_API_${kelvin}EY`,
    `anthropic_api_${kelvin}ey`,
    `${fullA}NTHROPIC_AUTH_TOKEN`,
    ` ${TOKEN}`,
    `${TOKEN} `,
    `${TOKEN}\t`,
    `${TOKEN}${String.fromCodePoint(0x200b)}`,
    "Anthropic_Auth_Token",
    "anthropic_api_key",
  ];
  for (const name of names) {
    it(`name ${JSON.stringify(name)}`, () => {
      if (!refused({ [name]: SECRET })) expect(seen(childSees({ [name]: SECRET })), name).toBe(false);
    });
  }

  // T21 round 8 (tester, decision 61 b): whitespace-only counts as SET now (was "counts as blank"); "" is the blank.
  it("values: surrounding whitespace still counts as set; whitespace-only counts as set (decision 61 b)", () => {
    expect(refused({ [TOKEN]: ` ${SECRET} ` })).toBe(true);
    expect(refused({ [TOKEN]: `\t${SECRET}\n` })).toBe(true);
    expect(refused({ [TOKEN]: " \t\r\n" })).toBe(true);
    expect(refused({ [TOKEN]: "" })).toBe(false);
    process.env[TOKEN] = "   ";
    expect(refused({ [KEY]: "" })).toBe(true);
    process.env[TOKEN] = "";
    expect(refused({ [KEY]: "" })).toBe(false);
  });

  it.runIf(win)("Windows: blank exact name plus non-blank case variant in the other source is refused", () => {
    process.env[TOKEN] = "";
    expect(refused({ anthropic_auth_token: SECRET })).toBe(true);
    delete process.env[TOKEN];
    process.env.anthropic_auth_token = SECRET;
    expect(refused({ [TOKEN]: "" })).toBe(true);
    delete process.env.anthropic_auth_token;
  });
});

describe("T19 round 4: the checked env is the env query() gets", () => {
  // Decision 56 (a), owner 2026-11-26: query() gets an equal frozen copy of options.env, never the caller's
  // object (this replaced the round-4 identity rule `expect(passed).toBe(env)`).
  it("SdkDriver hands query() an equal frozen copy of options.env, not the caller's object, nothing added", async () => {
    const env = { [FOO]: "1" };
    const q = stubQuery();
    const r = await settle(new SdkDriver({ query: q as never }), req({ env }));
    expect(r.error).toBeUndefined();
    expect(q).toHaveBeenCalledTimes(1);
    const passed = (q.mock.calls[0]?.[0]?.options as { env?: unknown } | undefined)?.env;
    expect(passed).toEqual(env);
    expect(Object.keys(passed as object)).toEqual([FOO]);
    expect(passed).not.toBe(env);
    expect(Object.isFrozen(passed)).toBe(true);
    expect(Object.keys(env)).toEqual([FOO]);
  });

  it("withPlanGuard checks req.options.env on every run, not a value cached from an earlier run", async () => {
    const d = withPlanGuard(fake());
    const env: Record<string, string> = {};
    expect((await settle(d, req({ env }))).error).toBeUndefined();
    env[TOKEN] = SECRET;
    expect((await settle(d, req({ env }))).error).toBeInstanceOf(PlanAuthError);
  });
});

// T21 round 8 (tester, decision 61 c): CLAUDE_CODE_OAUTH_TOKEN is allowed only by shape, a value that starts with
// the CLI's OAuth prefix `sk-ant-oat` (CLI 2.1.331 `isAnthropicOAuthToken`). SECRET has no such shape, so it is now
// refused; the "proceeds" cases use a fake OAuth-shaped value.
const OAUTH_SHAPED = "sk-ant-oat01-T19-r4-fake-not-a-token";

describe("T19 round 4: CLAUDE_CODE_OAUTH_TOKEN is plan auth (`claude setup-token`) and is not refused when OAuth-shaped", () => {
  it("in process.env or options.env, alone: proceeds", async () => {
    expect(refused({ [OAUTH]: OAUTH_SHAPED })).toBe(false);
    process.env[OAUTH] = OAUTH_SHAPED;
    expect(refused(undefined)).toBe(false);
    const q = stubQuery();
    expect(
      (await settle(new SdkDriver({ query: q as never }), req({ env: { [OAUTH]: OAUTH_SHAPED } }))).error,
    ).toBeUndefined();
    expect(q).toHaveBeenCalledTimes(1);
  });

  it("decision 61 (c): a value without the OAuth shape is refused in process.env and options.env, naming it", async () => {
    expect(refused({ [OAUTH]: SECRET })).toBe(true);
    expect(String((errOf(() => assertPlanAuth({ env: { [OAUTH]: SECRET } })) as Error)?.message)).toContain(OAUTH);
    process.env[OAUTH] = SECRET;
    expect(refused(undefined)).toBe(true);
    delete process.env[OAUTH];
    const q = stubQuery();
    const r = await settle(new SdkDriver({ query: q as never }), req({ env: { [OAUTH]: SECRET } }));
    expect(r.error).toBeInstanceOf(PlanAuthError);
    expect(q).not.toHaveBeenCalled();
  });

  it("next to ANTHROPIC_AUTH_TOKEN: still refused", () => {
    expect(refused({ [OAUTH]: SECRET, [TOKEN]: SECRET })).toBe(true);
  });
});

describe("T19 round 4: opt-out and blanks", () => {
  it("allowApiKey: true proceeds for every refused shape; truthy non-true values do not opt out", () => {
    const shapes: unknown[] = [
      { [TOKEN]: SECRET },
      { [`${TOKEN}=`]: SECRET },
      Object.create({ [TOKEN]: SECRET }),
      { [TOKEN]: null },
    ];
    for (const s of shapes) expect(refused(s, true)).toBe(false);
    for (const v of ["true", 1, {}]) {
      expect(errOf(() => assertPlanAuth({ env: { [TOKEN]: SECRET }, allowApiKey: v as never }))).toBeInstanceOf(
        PlanAuthError,
      );
    }
  });

  it("blank in both sources, several case variants and inherited: proceeds through every wrapper", async () => {
    process.env[TOKEN] = "";
    // T21 round 8 (decision 61 b): the inherited KEY was " ", which now counts as set; "" is the blank.
    const env = Object.assign(Object.create({ [KEY]: "" }), { [TOKEN]: "", [win ? "anthropic_auth_token" : "x"]: "" });
    expect(refused(env)).toBe(false);
    expect((await settle(withPlanGuard(fake()), req({ env }))).error).toBeUndefined();
    const q = stubQuery();
    expect((await settle(new SdkDriver({ query: q as never }), req({ env }))).error).toBeUndefined();
    expect(q).toHaveBeenCalledTimes(1);
  });
});

describe("T19 round 4: the CLI `ultron run` (SessionManager, then SdkDriver)", () => {
  async function run(argv: string[], sdkDriver: (x: { allowApiKey: boolean }) => AgentDriver) {
    const api = await loadCli();
    proj = makeProject();
    const file = proj.write("hello.vis", helloSource());
    const out = sink();
    const err = sink();
    const calls: { allowApiKey: boolean }[] = [];
    const code = await api.main(
      ["run", file, "--arg", "file=file:///doc.md", ...argv],
      { stdout: out, stderr: err, stdin: Readable.from([]), cwd: proj.root, env: {} },
      {
        sdkDriver: (x) => {
          calls.push(x);
          return sdkDriver(x);
        },
      },
    );
    return { code, out: out.text(), err: err.text(), calls };
  }
  const hello = () => new RecordingDriver({ "Summarizer.init": [finish()], "Summarizer.summarize": [finish(SUMMARY)] });

  it("token in process.env: exit 1 naming it, zero query() calls (real SdkDriver, stub query)", async () => {
    vi.stubEnv(TOKEN, SECRET);
    const q = stubQuery();
    const r = await run([], (x) => new SdkDriver({ ...x, query: q as never }));
    expect(r.code).toBe(1);
    expect(r.err).toContain(TOKEN);
    expect(r.err + r.out).not.toContain(SECRET);
    expect(q).not.toHaveBeenCalled();
  }, 60_000);

  it("token in process.env: SessionManager refuses even with a driver that has no guard of its own", async () => {
    vi.stubEnv(TOKEN, SECRET);
    const d = hello();
    const r = await run([], () => d);
    expect(r.code).toBe(1);
    expect(r.err).toContain(TOKEN);
    expect(d.requests).toHaveLength(0);
  }, 60_000);

  it.runIf(win)(
    "Windows: lowercase token in process.env: exit 1, zero requests",
    async () => {
      vi.stubEnv("anthropic_auth_token", SECRET);
      const d = hello();
      const r = await run([], () => d);
      expect(r.code).toBe(1);
      expect(d.requests).toHaveLength(0);
    },
    60_000,
  );

  it("--allow-api-key with the token set: the run proceeds", async () => {
    vi.stubEnv(TOKEN, SECRET);
    const d = hello();
    const r = await run(["--allow-api-key"], () => d);
    expect(r.code, r.err).toBe(0);
    expect(r.calls).toEqual([{ allowApiKey: true }]);
    expect(d.requests.length).toBeGreaterThan(0);
  }, 60_000);

  it("blank token: the run proceeds", async () => {
    vi.stubEnv(TOKEN, ""); // T21 round 8 (decision 61 b): was "  ", which now counts as set
    const d = hello();
    const r = await run([], () => d);
    expect(r.code, r.err).toBe(0);
  }, 60_000);
});
