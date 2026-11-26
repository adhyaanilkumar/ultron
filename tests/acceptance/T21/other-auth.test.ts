// T21 acceptance (tester): the Max-plan check also refuses other non-plan auth (spec decision 27).
//
// Env sources: CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_USE_VERTEX, CLAUDE_CODE_USE_FOUNDRY, ANTHROPIC_PROFILE.
// Same rules as T19's ANTHROPIC_AUTH_TOKEN: refused when non-blank in process.env or the session's options.env,
// including inherited keys, keys holding '=' (the child reads the name before the first '='), and on win32
// any case variant. "Non-blank" is literal: CLAUDE_CODE_USE_BEDROCK=0 is refused too (fail closed).
// Round 8 (tester, decision 61 b): only a missing name or "" counts as unset; whitespace-only counts as set.
//
// apiKeyHelper (tester's interpretation; the spec only says "an apiKeyHelper setting"):
// "configured" means a non-blank string `apiKeyHelper` in a settings source the SDK child (SDK 0.3.331) would
// load for this request, read from the request's SDK options:
//   1. `options.settings` (the `--settings` flag): an inline object, a JSON string, or a path to a JSON file;
//   2. `options.settingSources` (omitted = ["user", "project", "local"], as the SDK's default; [] = none):
//        user    -> <CLAUDE_CONFIG_DIR or homedir()/.claude>/settings.json, where CLAUDE_CONFIG_DIR may come
//                   from process.env or options.env (either counts, fail closed);
//        project -> <options.cwd or process.cwd()>/.claude/settings.json;
//        local   -> <options.cwd or process.cwd()>/.claude/settings.local.json.
// With `settingSources: []` (every ultron session, spec section 5.3) filesystem files are not loaded, so a
// helper there does not refuse. assertPlanAuth takes these as extra fields named like the SDK options:
// `assertPlanAuth({ allowApiKey, env, settings, settingSources, cwd })`; withPlanGuard and SdkDriver read them
// from `req.options`. The error names `apiKeyHelper` and --allow-api-key. Managed settings (system
// managed-settings.json, MDM) and a settings file's own `env` block are not covered here.
//
// allowApiKey opts out only when it is exactly `true`. Tests never touch the real ~/.claude: HOME, USERPROFILE
// and CLAUDE_CONFIG_DIR are pointed at a temp dir for every test.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentDriver,
  type AssertPlanAuthOptions,
  assertPlanAuth,
  type DriverEvent,
  FakeDriver,
  PlanAuthError,
  SdkDriver,
  type SessionRequest,
  withPlanGuard,
} from "../../../src/session/index.js";
import { assertPlanAuthOn } from "../../../src/session/plan-guard.js";
import { isolateSettings } from "../settings-isolation.js";
import { finish, loadCli, makeProject, type Project, RecordingDriver, sink } from "../T16/helpers.js";
import { helloSource, SUMMARY } from "../T16/sources.js";

const NEW_VARS = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "ANTHROPIC_PROFILE"];
const T19_VARS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
const HOME_VARS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR"];
const TOUCHED = [...NEW_VARS, ...T19_VARS, ...HOME_VARS];
const SECRET = "t21-secret-value-do-not-print";
const HELPER = "t21-helper-script.sh";
const HELPER_KEY = "apiKeyHelper";
const win = process.platform === "win32";

const original = new Map(TOUCHED.map((v) => [v, { had: Object.hasOwn(process.env, v), value: process.env[v] }]));
const saved = new Map<string, { had: boolean; value: string | undefined }>();
const tempDirs: string[] = [];
let home = "";
let proj: Project | undefined;

function temp(label: string): string {
  const d = mkdtempSync(join(tmpdir(), `ultron t21 ${label} `));
  tempDirs.push(d);
  return d;
}

// Never read the owner's real ~/.claude or the repo's .claude/ (the guard reads settings since T21).
isolateSettings();

beforeEach(() => {
  for (const v of TOUCHED) {
    saved.set(v, { had: Object.hasOwn(process.env, v), value: process.env[v] });
    delete process.env[v];
  }
  home = temp("home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
});

afterEach(() => {
  for (const v of TOUCHED) {
    const s = saved.get(v);
    if (s?.had && s.value !== undefined) process.env[v] = s.value;
    else delete process.env[v];
  }
  vi.restoreAllMocks();
  proj?.cleanup();
  proj = undefined;
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

afterAll(() => {
  for (const v of TOUCHED) {
    const o = original.get(v);
    expect(Object.hasOwn(process.env, v), v).toBe(o?.had ?? false);
    if (o?.had) expect(process.env[v]).toBe(o.value);
  }
});

function writeJson(file: string, value: unknown): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value), "utf8");
  return file;
}

function errOf(fn: () => void): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
}

/** assertPlanAuth with the T21 fields (settings, settingSources, cwd) named like the SDK options. */
function check(o: Record<string, unknown>): unknown {
  return errOf(() => assertPlanAuth(o as AssertPlanAuthOptions));
}

function expectRefusal(error: unknown, name: string): void {
  expect(error).toBeInstanceOf(PlanAuthError);
  const msg = (error as Error).message;
  expect(msg).toContain(name);
  expect(msg).toContain("--allow-api-key");
  expect(msg).not.toContain(SECRET);
  expect(String((error as Error).stack ?? "")).not.toContain(SECRET);
}

function req(options: Record<string, unknown> = {}): SessionRequest {
  return { key: "Hello.greet", prompt: "do the thing", options: { cwd: temp("cwd"), ...options } };
}

const fake = () => new FakeDriver({ fixtures: { "Hello.greet": [[{ structured: { text: "hi" } }]] } });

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

// ------------------------------------------------------------------ hygiene

describe("T21 hygiene: the real home is never read", () => {
  it("homedir() is the temp home and no auth variable is set", () => {
    expect(homedir()).toBe(home);
    for (const v of TOUCHED.filter((x) => x !== "HOME" && x !== "USERPROFILE")) {
      expect(Object.hasOwn(process.env, v), v).toBe(false);
    }
  });

  it("with nothing configured, assertPlanAuth, withPlanGuard and SdkDriver proceed", async () => {
    const cwd = temp("cwd");
    expect(check({ cwd })).toBeUndefined();
    expect(check({ cwd, settingSources: ["user", "project", "local"] })).toBeUndefined();
    const f = fake();
    expect((await settle(withPlanGuard(f), req())).error).toBeUndefined();
    expect(f.requests).toHaveLength(1);
    const q = stubQuery();
    expect((await settle(new SdkDriver({ query: q as never }), req())).error).toBeUndefined();
    expect(q).toHaveBeenCalledTimes(1);
  });
});

// ------------------------------------------------------------------ env sources

for (const VAR of NEW_VARS) {
  describe(`T21 ${VAR}: assertPlanAuth`, () => {
    it("non-blank in process.env: refused, naming it and --allow-api-key, value not printed", () => {
      process.env[VAR] = SECRET;
      expectRefusal(
        errOf(() => assertPlanAuth()),
        VAR,
      );
      expectRefusal(check({ cwd: temp("cwd") }), VAR);
    });

    it("non-blank in options.env: refused", () => {
      expectRefusal(
        errOf(() => assertPlanAuth({ env: { [VAR]: SECRET } })),
        VAR,
      );
    });

    it("value '1' and '0' are both non-blank: refused", () => {
      expectRefusal(
        errOf(() => assertPlanAuth({ env: { [VAR]: "1" } })),
        VAR,
      );
      expectRefusal(
        errOf(() => assertPlanAuth({ env: { [VAR]: "0" } })),
        VAR,
      );
    });

    it("inherited key in options.env (one and two prototypes up): refused", () => {
      expectRefusal(
        errOf(() => assertPlanAuth({ env: Object.create({ [VAR]: SECRET }) })),
        VAR,
      );
      expectRefusal(
        errOf(() => assertPlanAuth({ env: Object.create(Object.create({ [VAR]: SECRET })) })),
        VAR,
      );
    });

    it("a key holding '=' that the child reads as the variable: refused", () => {
      expectRefusal(
        errOf(() => assertPlanAuth({ env: { [`${VAR}=`]: SECRET } })),
        VAR,
      );
      expectRefusal(
        errOf(() => assertPlanAuth({ env: { [`${VAR}=${SECRET}`]: "" } })),
        VAR,
      );
    });

    it("win32 rules: lowercase and mixed-case keys refused, own and inherited", () => {
      const lower = VAR.toLowerCase();
      const mixed = VAR.charAt(0) + VAR.slice(1).toLowerCase();
      expectRefusal(
        errOf(() => assertPlanAuthOn("win32", { env: { [lower]: SECRET } })),
        VAR,
      );
      expectRefusal(
        errOf(() => assertPlanAuthOn("win32", { env: { [mixed]: SECRET } })),
        VAR,
      );
      expectRefusal(
        errOf(() => assertPlanAuthOn("win32", { env: Object.create({ [lower]: SECRET }) })),
        VAR,
      );
      expectRefusal(
        errOf(() => assertPlanAuthOn("win32", { env: { [`${lower}=`]: SECRET } })),
        VAR,
      );
    });

    it("win32 rules: a blank exact name does not hide a set case variant", () => {
      const e = errOf(() => assertPlanAuthOn("win32", { env: { [VAR]: "", [VAR.toLowerCase()]: SECRET } }));
      expectRefusal(e, VAR);
    });

    it("linux rules: a lowercase key is a different variable and proceeds", () => {
      expect(errOf(() => assertPlanAuthOn("linux", { env: { [VAR.toLowerCase()]: SECRET } }))).toBeUndefined();
    });

    it("host rules: a lowercase key in options.env is refused exactly when the host is Windows", () => {
      const e = errOf(() => assertPlanAuth({ env: { [VAR.toLowerCase()]: SECRET } }));
      if (win) expectRefusal(e, VAR);
      else expect(e).toBeUndefined();
    });

    // Round 8 (tester, decision 61 b): only "" is blank; whitespace-only moved to the refusal below.
    it.each([""])("blank %j proceeds in process.env and options.env", (blank) => {
      process.env[VAR] = blank;
      expect(errOf(() => assertPlanAuth({ env: { [VAR]: blank } }))).toBeUndefined();
      expect(errOf(() => assertPlanAuthOn("win32", { env: { [VAR.toLowerCase()]: blank } }))).toBeUndefined();
    });

    it.each(["   ", "\t\n"])(
      "decision 61 (b): whitespace-only %j counts as set, refused in process.env and options.env",
      (ws) => {
        process.env[VAR] = ws;
        expectRefusal(
          errOf(() => assertPlanAuth()),
          VAR,
        );
        delete process.env[VAR];
        expectRefusal(
          errOf(() => assertPlanAuth({ env: { [VAR]: ws } })),
          VAR,
        );
        expectRefusal(
          errOf(() => assertPlanAuthOn("win32", { env: { [VAR.toLowerCase()]: ws } })),
          VAR,
        );
      },
    );

    it("a blank in options.env does not hide a set value in process.env", () => {
      process.env[VAR] = SECRET;
      expectRefusal(
        errOf(() => assertPlanAuth({ env: { [VAR]: "" } })),
        VAR,
      );
    });

    it("allowApiKey: true proceeds with the variable in both places", () => {
      process.env[VAR] = SECRET;
      expect(errOf(() => assertPlanAuth({ allowApiKey: true, env: { [VAR]: SECRET } }))).toBeUndefined();
    });

    it.each([false, 1, "true", "yes", {}])("allowApiKey %j (not exactly true) is refused", (v) => {
      process.env[VAR] = SECRET;
      expectRefusal(
        errOf(() => assertPlanAuth({ allowApiKey: v as never })),
        VAR,
      );
    });
  });

  describe(`T21 ${VAR}: withPlanGuard sends zero requests`, () => {
    it("set in process.env", async () => {
      process.env[VAR] = SECRET;
      const f = fake();
      const r = await settle(withPlanGuard(f), req());
      expectRefusal(r.error, VAR);
      expect(r.events).toHaveLength(0);
      expect(f.requests).toHaveLength(0);
    });

    it("set in options.env (own, inherited, '=' in name)", async () => {
      for (const env of [{ [VAR]: SECRET }, Object.create({ [VAR]: SECRET }), { [`${VAR}=`]: SECRET }]) {
        const f = fake();
        const r = await settle(withPlanGuard(f), req({ env }));
        expectRefusal(r.error, VAR);
        expect(f.requests).toHaveLength(0);
      }
    });

    it("blank proceeds with one request", async () => {
      process.env[VAR] = ""; // round 8 (decision 61 b): was "  ", which now counts as set
      const f = fake();
      const r = await settle(withPlanGuard(f), req({ env: { [VAR]: "" } }));
      expect(r.error).toBeUndefined();
      expect(f.requests).toHaveLength(1);
    });

    it("allowApiKey: true proceeds; a truthy non-true value is refused", async () => {
      process.env[VAR] = SECRET;
      const ok = fake();
      expect((await settle(withPlanGuard(ok, { allowApiKey: true }), req())).error).toBeUndefined();
      expect(ok.requests).toHaveLength(1);
      const no = fake();
      expectRefusal((await settle(withPlanGuard(no, { allowApiKey: "true" as never }), req())).error, VAR);
      expect(no.requests).toHaveLength(0);
    });
  });

  describe(`T21 ${VAR}: SdkDriver never calls query()`, () => {
    it("set in process.env", async () => {
      process.env[VAR] = SECRET;
      const q = stubQuery();
      const r = await settle(new SdkDriver({ query: q as never }), req());
      expectRefusal(r.error, VAR);
      expect(q).not.toHaveBeenCalled();
    });

    it("set in options.env (own, inherited, '=' in name)", async () => {
      for (const env of [{ [VAR]: SECRET }, Object.create({ [VAR]: SECRET }), { [`${VAR}=${SECRET}`]: "" }]) {
        const q = stubQuery();
        const r = await settle(new SdkDriver({ query: q as never }), req({ env }));
        expectRefusal(r.error, VAR);
        expect(q).not.toHaveBeenCalled();
      }
    });

    it("blank proceeds and calls query() once", async () => {
      process.env[VAR] = "";
      const q = stubQuery();
      const r = await settle(new SdkDriver({ query: q as never }), req({ env: { [VAR]: "" } })); // round 8: was " "
      expect(r.error).toBeUndefined();
      expect(q).toHaveBeenCalledTimes(1);
    });

    it("allowApiKey: true proceeds; allowApiKey: 1 is refused", async () => {
      process.env[VAR] = SECRET;
      const ok = stubQuery();
      const r1 = await settle(
        new SdkDriver({ query: ok as never, allowApiKey: true }),
        req({ env: { [VAR]: SECRET } }),
      );
      expect(r1.error).toBeUndefined();
      expect(ok).toHaveBeenCalledTimes(1);
      const no = stubQuery();
      const r2 = await settle(new SdkDriver({ query: no as never, allowApiKey: 1 as never }), req());
      expectRefusal(r2.error, VAR);
      expect(no).not.toHaveBeenCalled();
    });
  });
}

describe("T21 several sources at once", () => {
  it("every set variable is named in one error", () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = SECRET;
    const e = errOf(() => assertPlanAuth({ env: { CLAUDE_CODE_USE_VERTEX: SECRET, ANTHROPIC_AUTH_TOKEN: SECRET } }));
    expectRefusal(e, "CLAUDE_CODE_USE_BEDROCK");
    expectRefusal(e, "CLAUDE_CODE_USE_VERTEX");
    expectRefusal(e, "ANTHROPIC_AUTH_TOKEN");
  });

  it("a T21 variable and an apiKeyHelper: both named", () => {
    const e = check({ env: { ANTHROPIC_PROFILE: SECRET }, settings: { [HELPER_KEY]: HELPER } });
    expectRefusal(e, "ANTHROPIC_PROFILE");
    expectRefusal(e, HELPER_KEY);
  });

  it("T19's ANTHROPIC_API_KEY message is unchanged when it is the only source", () => {
    process.env.ANTHROPIC_API_KEY = SECRET;
    const e = errOf(() => assertPlanAuth());
    expectRefusal(e, "ANTHROPIC_API_KEY");
    expect((e as Error).message).toContain("ANTHROPIC_API_KEY is set, so this session would bill per call.");
  });
});

// ------------------------------------------------------------------ apiKeyHelper sources

interface HelperCase {
  name: string;
  /** Sets the source up; returns the SDK options (without env vars set on process.env). */
  setup: () => Record<string, unknown>;
}

const helper = { [HELPER_KEY]: HELPER };

const HELPER_CASES: HelperCase[] = [
  { name: "options.settings inline object", setup: () => ({ cwd: temp("cwd"), settings: { ...helper } }) },
  { name: "options.settings JSON string", setup: () => ({ cwd: temp("cwd"), settings: JSON.stringify(helper) }) },
  {
    name: "options.settings path to a JSON file",
    setup: () => ({ cwd: temp("cwd"), settings: writeJson(join(temp("flag"), "flag settings.json"), helper) }),
  },
  {
    name: "user settings (homedir()/.claude/settings.json), settingSources omitted",
    setup: () => {
      writeJson(join(home, ".claude", "settings.json"), helper);
      return { cwd: temp("cwd") };
    },
  },
  {
    name: "user settings, settingSources ['user']",
    setup: () => {
      writeJson(join(home, ".claude", "settings.json"), helper);
      return { cwd: temp("cwd"), settingSources: ["user"] };
    },
  },
  {
    name: "user settings under CLAUDE_CONFIG_DIR from process.env",
    setup: () => {
      const dir = temp("config");
      process.env.CLAUDE_CONFIG_DIR = dir;
      writeJson(join(dir, "settings.json"), helper);
      return { cwd: temp("cwd") };
    },
  },
  {
    name: "user settings under CLAUDE_CONFIG_DIR from options.env",
    setup: () => {
      const dir = temp("config");
      writeJson(join(dir, "settings.json"), helper);
      return { cwd: temp("cwd"), env: { CLAUDE_CONFIG_DIR: dir } };
    },
  },
  {
    name: "project settings (<cwd>/.claude/settings.json), settingSources omitted",
    setup: () => {
      const cwd = temp("cwd");
      writeJson(join(cwd, ".claude", "settings.json"), helper);
      return { cwd };
    },
  },
  {
    name: "project settings, settingSources ['project']",
    setup: () => {
      const cwd = temp("cwd");
      writeJson(join(cwd, ".claude", "settings.json"), helper);
      return { cwd, settingSources: ["project"] };
    },
  },
  {
    name: "local settings (<cwd>/.claude/settings.local.json), settingSources omitted",
    setup: () => {
      const cwd = temp("cwd");
      writeJson(join(cwd, ".claude", "settings.local.json"), helper);
      return { cwd };
    },
  },
  {
    name: "local settings, settingSources ['local']",
    setup: () => {
      const cwd = temp("cwd");
      writeJson(join(cwd, ".claude", "settings.local.json"), helper);
      return { cwd, settingSources: ["local"] };
    },
  },
];

describe("T21 apiKeyHelper: each source is refused", () => {
  for (const c of HELPER_CASES) {
    it(`assertPlanAuth: ${c.name}`, () => {
      expectRefusal(check(c.setup()), HELPER_KEY);
    });

    it(`withPlanGuard, zero requests: ${c.name}`, async () => {
      const f = fake();
      const r = await settle(withPlanGuard(f), req(c.setup()));
      expectRefusal(r.error, HELPER_KEY);
      expect(r.events).toHaveLength(0);
      expect(f.requests).toHaveLength(0);
    });

    it(`SdkDriver, zero query() calls: ${c.name}`, async () => {
      const q = stubQuery();
      const r = await settle(new SdkDriver({ query: q as never }), req(c.setup()));
      expectRefusal(r.error, HELPER_KEY);
      expect(q).not.toHaveBeenCalled();
    });

    it(`allowApiKey: true proceeds: ${c.name}`, async () => {
      expect(check({ ...c.setup(), allowApiKey: true })).toBeUndefined();
      const q = stubQuery();
      const r = await settle(new SdkDriver({ query: q as never, allowApiKey: true }), req(c.setup()));
      expect(r.error).toBeUndefined();
      expect(q).toHaveBeenCalledTimes(1);
      const f = fake();
      expect((await settle(withPlanGuard(f, { allowApiKey: true }), req(c.setup()))).error).toBeUndefined();
      expect(f.requests).toHaveLength(1);
    });

    it(`allowApiKey truthy but not true is refused: ${c.name}`, async () => {
      expectRefusal(check({ ...c.setup(), allowApiKey: "true" }), HELPER_KEY);
      const q = stubQuery();
      const r = await settle(new SdkDriver({ query: q as never, allowApiKey: 1 as never }), req(c.setup()));
      expectRefusal(r.error, HELPER_KEY);
      expect(q).not.toHaveBeenCalled();
    });
  }
});

describe("T21 apiKeyHelper: blank or not loaded proceeds", () => {
  // Decision 61 (b) (owner, 2026-11-26): only "" is unset; white space is set. Measured by the round 8 tester
  // with CLI 2.1.331: a user settings `apiKeyHelper: "   "` makes `claude auth status` say `api_key_helper`, and
  // the child's model requests carry no plan bearer. So "   " moved from "proceeds" to the refusal below.
  it("a whitespace-only apiKeyHelper (three spaces) in a settings source is refused (decision 61 b)", async () => {
    const cwd = temp("cwd");
    const b = { [HELPER_KEY]: "   " };
    writeJson(join(cwd, ".claude", "settings.json"), b);
    expectRefusal(check({ cwd, settings: { ...b } }), HELPER_KEY);
    expectRefusal(check({ cwd, settings: JSON.stringify(b) }), HELPER_KEY);
    const q = stubQuery();
    const r = await settle(new SdkDriver({ query: q as never }), { key: "Hello.greet", prompt: "p", options: { cwd } });
    expectRefusal(r.error, HELPER_KEY);
    expect(q).not.toHaveBeenCalled();
  });

  it.each([""])("a blank apiKeyHelper %j in every source proceeds", async (blank) => {
    const cwd = temp("cwd");
    const b = { [HELPER_KEY]: blank };
    writeJson(join(home, ".claude", "settings.json"), b);
    writeJson(join(cwd, ".claude", "settings.json"), b);
    writeJson(join(cwd, ".claude", "settings.local.json"), b);
    expect(check({ cwd, settings: { ...b } })).toBeUndefined();
    expect(check({ cwd, settings: JSON.stringify(b) })).toBeUndefined();
    const q = stubQuery();
    const r = await settle(new SdkDriver({ query: q as never }), { key: "Hello.greet", prompt: "p", options: { cwd } });
    expect(r.error).toBeUndefined();
    expect(q).toHaveBeenCalledTimes(1);
  });

  it("settingSources: [] (every ultron session) does not load user, project or local files: proceeds", async () => {
    const cwd = temp("cwd");
    writeJson(join(home, ".claude", "settings.json"), helper);
    writeJson(join(cwd, ".claude", "settings.json"), helper);
    writeJson(join(cwd, ".claude", "settings.local.json"), helper);
    expect(check({ cwd, settingSources: [] })).toBeUndefined();
    const f = fake();
    const r = await settle(withPlanGuard(f), { key: "Hello.greet", prompt: "p", options: { cwd, settingSources: [] } });
    expect(r.error).toBeUndefined();
    expect(f.requests).toHaveLength(1);
  });

  it("settingSources: [] still refuses an apiKeyHelper in options.settings", () => {
    expectRefusal(check({ cwd: temp("cwd"), settingSources: [], settings: { ...helper } }), HELPER_KEY);
  });

  it("a source left out of settingSources is not read: ['project'] ignores user and local files", () => {
    const cwd = temp("cwd");
    writeJson(join(home, ".claude", "settings.json"), helper);
    writeJson(join(cwd, ".claude", "settings.local.json"), helper);
    expect(check({ cwd, settingSources: ["project"] })).toBeUndefined();
  });

  it("other settings keys without apiKeyHelper proceed", () => {
    const cwd = temp("cwd");
    writeJson(join(cwd, ".claude", "settings.json"), { model: "x", permissions: { allow: [] } });
    expect(check({ cwd, settings: { model: "y" } })).toBeUndefined();
  });
});

// ------------------------------------------------------------------ CLI exit path

describe("T21 the CLI `ultron run` (SessionManager, then SdkDriver)", () => {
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

  for (const VAR of NEW_VARS) {
    it(`${VAR} in process.env: exit 1 naming it, zero query() calls (real SdkDriver, stub query)`, async () => {
      process.env[VAR] = SECRET;
      const q = stubQuery();
      const r = await run([], (x) => new SdkDriver({ ...x, query: q as never }));
      expect(r.code).toBe(1);
      expect(r.err).toContain(VAR);
      expect(r.err).toContain("--allow-api-key");
      expect(r.err + r.out).not.toContain(SECRET);
      expect(q).not.toHaveBeenCalled();
    }, 60_000);

    it(`${VAR} in process.env: SessionManager refuses with a driver that has no guard of its own`, async () => {
      process.env[VAR] = SECRET;
      const d = hello();
      const r = await run([], () => d);
      expect(r.code).toBe(1);
      expect(r.err).toContain(VAR);
      expect(d.requests).toHaveLength(0);
    }, 60_000);
  }

  it("--allow-api-key with every T21 variable set: the run proceeds", async () => {
    for (const v of NEW_VARS) process.env[v] = SECRET;
    const d = hello();
    const r = await run(["--allow-api-key"], () => d);
    expect(r.code, r.err).toBe(0);
    expect(r.calls).toEqual([{ allowApiKey: true }]);
    expect(d.requests.length).toBeGreaterThan(0);
  }, 60_000);

  it("blank T21 variables: the run proceeds", async () => {
    for (const v of NEW_VARS) process.env[v] = ""; // round 8 (decision 61 b): was "  ", which now counts as set
    const d = hello();
    const r = await run([], () => d);
    expect(r.code, r.err).toBe(0);
    expect(d.requests.length).toBeGreaterThan(0);
  }, 60_000);

  it("an apiKeyHelper in the user's settings: proceeds, since ultron sessions use settingSources []", async () => {
    writeJson(join(home, ".claude", "settings.json"), helper);
    const d = hello();
    const r = await run([], () => d);
    expect(r.code, r.err).toBe(0);
    expect(d.requests.length).toBeGreaterThan(0);
  }, 60_000);
});
