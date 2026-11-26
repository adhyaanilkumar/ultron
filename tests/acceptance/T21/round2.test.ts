// T21 acceptance, round 2 (tester): spec decisions 53 and 54 (owner, 2026-11-26).
//
// Decision 53: the Max-plan check fails closed on SDK options it cannot fully read. Unless allowApiKey is
// true, it refuses a request whose options could make the child load settings the check did not read:
//   - `extraArgs` carrying a settings-related flag: settings, setting-sources, project-config-root,
//     managed-settings (any value, null included: the SDK turns null into a bare flag);
//   - `projectConfigRoot` (set at all);
//   - a `settings` value that is not a plain object or a string the check can resolve (a number, a boolean,
//     an array, a Map, a class instance, an object with a prototype other than Object.prototype; a string
//     that is neither JSON object text nor a path to a readable JSON file);
//   - `settingSources` entries other than exactly "user", "project" or "local";
//   - a blank CLAUDE_CONFIG_DIR in the effective child env.
// The error names the option (extraArgs, projectConfigRoot, settings, settingSources, CLAUDE_CONFIG_DIR) and
// --allow-api-key. These probes put NO apiKeyHelper anywhere: the option alone must refuse.
//
// Decision 54: an `env` block in any settings source the check reads (options.settings as object, JSON text
// or file; the user, project and local files) that sets ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or a
// decision-27 variable (non-blank) is refused, naming the variable and the source. Managed settings fail
// closed: the SDK `managedSettings` option, or CLAUDE_CODE_MANAGED_SETTINGS_PATH in the effective env
// (process.env or options.env), set at all (a blank value too) is refused, naming it.
//
// T19 name shapes for the env block: JSON keys are own keys of parsed data, so inherited keys cannot occur
// in a file, and JSON.stringify drops inherited keys of an inline object, so they never reach the child;
// neither is asserted. Case: on win32 the child's process.env is case-insensitive, so a lowercase or
// mixed-case key in the block sets the variable: refused under win32 rules. A key holding '=' cannot be set
// as an env name by the child itself; refusing it is optional and not asserted.
//
// Over-refusal guards: plain-object settings without a helper or auth env, JSON text, a readable file,
// settingSources exactly ["user","project","local"], [] or omitted, unrelated extraArgs, and every session
// ultron's own buildOptions makes all proceed.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

const AUTH_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "ANTHROPIC_PROFILE",
];
const MANAGED_PATH = "CLAUDE_CODE_MANAGED_SETTINGS_PATH";
const TOUCHED = [...AUTH_VARS, MANAGED_PATH, "CLAUDE_CODE_USE_COWORK_PLUGINS"];
const SECRET = "t21-r2-secret-value-do-not-print";
const saved = new Map<string, { had: boolean; value: string | undefined }>();

const iso = isolateSettings();
let n = 0;
let proj: Project | undefined;

beforeEach(() => {
  for (const v of TOUCHED) {
    saved.set(v, { had: Object.hasOwn(process.env, v), value: process.env[v] });
    delete process.env[v];
  }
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
});

/** A fresh empty dir under the isolated cwd. */
function dir(label: string): string {
  n += 1;
  const d = join(iso.cwd(), `${label}-${n}`);
  mkdirSync(d, { recursive: true });
  return d;
}

function write(file: string, text: string): string {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text, "utf8");
  return file;
}

const json = (v: unknown) => JSON.stringify(v);
const userFile = () => join(iso.home(), ".claude", "settings.json");

function errOf(fn: () => void): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
}

function check(o: Record<string, unknown>): unknown {
  return errOf(() => assertPlanAuth(o as AssertPlanAuthOptions));
}

function checkOn(platform: NodeJS.Platform, o: Record<string, unknown>): unknown {
  return errOf(() => assertPlanAuthOn(platform, o as AssertPlanAuthOptions));
}

/** A PlanAuthError naming every one of `names` and --allow-api-key, never printing SECRET. */
function expectRefusal(error: unknown, ...names: (string | RegExp)[]): void {
  expect(error).toBeInstanceOf(PlanAuthError);
  const msg = (error as Error).message;
  expect(msg).toContain("--allow-api-key");
  for (const name of names) {
    if (typeof name === "string") expect(msg, `message should name ${name}`).toContain(name);
    else expect(msg, `message should match ${name}`).toMatch(name);
  }
  expect(msg).not.toContain(SECRET);
  expect(String((error as Error).stack ?? "")).not.toContain(SECRET);
}

function stubQuery() {
  return vi.fn((_a: { prompt: unknown; options?: unknown }) =>
    (async function* () {
      yield { type: "result", subtype: "success", session_id: "s", num_turns: 1, total_cost_usd: 0, is_error: false };
    })(),
  );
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

const req = (options: Record<string, unknown>): SessionRequest => ({ key: "Hello.greet", prompt: "p", options });
const fake = () => new FakeDriver({ fixtures: { "Hello.greet": [[{ structured: { text: "hi" } }]] } });

/** check, withPlanGuard and SdkDriver all refuse `setup()` with zero requests, naming `names`. */
async function expectAllRefuse(setup: () => Record<string, unknown>, ...names: (string | RegExp)[]): Promise<void> {
  expectRefusal(check(setup()), ...names);
  const inner = fake();
  const guarded = await settle(withPlanGuard(inner), req(setup()));
  expectRefusal(guarded.error, ...names);
  expect(guarded.events).toEqual([]);
  expect(inner.requests).toHaveLength(0);
  const q = stubQuery();
  const sdk = await settle(new SdkDriver({ query: q as never }), req(setup()));
  expectRefusal(sdk.error, ...names);
  expect(q).not.toHaveBeenCalled();
}

/** check, withPlanGuard and SdkDriver all proceed with exactly one request. */
async function expectAllProceed(setup: () => Record<string, unknown>, allowApiKey?: true): Promise<void> {
  const flag = allowApiKey ? { allowApiKey } : {};
  expect(check({ ...setup(), ...flag })).toBeUndefined();
  const inner = fake();
  const guarded = await settle(withPlanGuard(inner, flag), req(setup()));
  expect(guarded.error).toBeUndefined();
  expect(inner.requests).toHaveLength(1);
  const q = stubQuery();
  const sdk = await settle(new SdkDriver({ query: q as never, ...flag }), req(setup()));
  expect(sdk.error).toBeUndefined();
  expect(q).toHaveBeenCalledTimes(1);
}

// ================================================================== decision 53: fail closed on options

interface OptionCase {
  name: string;
  /** The option the error must name. */
  option: string;
  setup: () => Record<string, unknown>;
}

class SettingsBox {
  model = "x";
}

const OPTION_CASES: OptionCase[] = [
  // extraArgs carrying a settings-related flag
  ...(
    [
      ["settings", "{}"],
      ["settings", null],
      ["setting-sources", "user"],
      ["setting-sources", ""],
      ["managed-settings", "{}"],
    ] as const
  ).map(([flag, value]) => ({
    name: `extraArgs { ${json(flag)}: ${json(value)} }`,
    option: "extraArgs",
    setup: () => ({ cwd: dir("c"), extraArgs: { [flag]: value } }),
  })),
  {
    name: 'extraArgs { "project-config-root": <empty dir> }',
    option: "extraArgs",
    setup: () => ({ cwd: dir("c"), extraArgs: { "project-config-root": dir("root") } }),
  },
  {
    name: "extraArgs { settings } beside settingSources []",
    option: "extraArgs",
    setup: () => ({ cwd: dir("c"), settingSources: [], extraArgs: { settings: "{}" } }),
  },
  // projectConfigRoot
  {
    name: "projectConfigRoot: an empty dir",
    option: "projectConfigRoot",
    setup: () => ({ cwd: dir("c"), projectConfigRoot: dir("root") }),
  },
  {
    name: "projectConfigRoot beside settingSources []",
    option: "projectConfigRoot",
    setup: () => ({ cwd: dir("c"), settingSources: [], projectConfigRoot: dir("root") }),
  },
  // settings values that are not a plain object
  ...(
    [
      ["5", () => 5],
      ["true", () => true],
      ["false", () => false],
      ["[] (array)", () => []],
      ["a Map", () => new Map([["model", "x"]])],
      ["a class instance", () => new SettingsBox()],
      ["an object with a non-Object prototype", () => Object.create({ model: "x" })],
    ] as const
  ).map(([label, value]) => ({
    name: `settings: ${label}`,
    option: "settings",
    setup: () => ({ cwd: dir("c"), settings: value() }),
  })),
  // settings strings the check cannot resolve
  {
    name: "settings: a path that does not exist",
    option: "settings",
    setup: () => ({ cwd: dir("c"), settings: join(dir("none"), "missing.json") }),
  },
  {
    name: "settings: a relative path that does not exist",
    option: "settings",
    setup: () => ({ cwd: dir("c"), settings: "missing-t21.json" }),
  },
  {
    name: "settings: a path that is a directory",
    option: "settings",
    setup: () => ({ cwd: dir("c"), settings: dir("flagdir") }),
  },
  {
    name: "settings: a file that is not JSON",
    option: "settings",
    setup: () => ({ cwd: dir("c"), settings: write(join(dir("f"), "bad.json"), "not json {") }),
  },
  {
    name: "settings: text '{t21' (not JSON, no such file)",
    option: "settings",
    setup: () => ({ cwd: dir("c"), settings: "{t21" }),
  },
  {
    name: "settings: text '{' (not JSON, no such file)",
    option: "settings",
    setup: () => ({ cwd: dir("c"), settings: "{" }),
  },
  // settingSources entries other than exactly user, project or local
  ...[["bogus"], ["USER"], ["User"], [" user"], ["user "], ["user,project"], [""], [1], ["user", "bogus"]].map(
    (sources) => ({
      name: `settingSources ${json(sources)}`,
      option: "settingSources",
      setup: () => ({ cwd: dir("c"), settingSources: sources }),
    }),
  ),
  // a blank CLAUDE_CONFIG_DIR
  ...["", "   ", "\t"].map((blank) => ({
    name: `CLAUDE_CONFIG_DIR ${json(blank)} in options.env`,
    option: "CLAUDE_CONFIG_DIR",
    setup: () => ({ cwd: dir("c"), env: { CLAUDE_CONFIG_DIR: blank } }),
  })),
  {
    name: 'CLAUDE_CONFIG_DIR "" in process.env, no options.env',
    option: "CLAUDE_CONFIG_DIR",
    setup: () => {
      process.env.CLAUDE_CONFIG_DIR = "";
      return { cwd: dir("c") };
    },
  },
];

describe("T21 round 2, decision 53: each option shape is refused naming the option, with no helper anywhere", () => {
  for (const c of OPTION_CASES) {
    it(`${c.name}: assertPlanAuth, withPlanGuard and SdkDriver refuse with zero requests`, async () => {
      await expectAllRefuse(c.setup, c.option);
    });

    it(`${c.name}: allowApiKey true proceeds`, async () => {
      await expectAllProceed(c.setup, true);
    });

    it(`${c.name}: allowApiKey truthy but not true is refused`, () => {
      expectRefusal(check({ ...c.setup(), allowApiKey: "true" }), c.option);
      expectRefusal(check({ ...c.setup(), allowApiKey: 1 }), c.option);
    });
  }
});

describe("T21 round 2, decision 53: what must still proceed (over-refusal guards)", () => {
  const cases: [string, () => Record<string, unknown>][] = [
    ["settings: a plain object without a helper", () => ({ cwd: dir("c"), settings: { model: "x" } })],
    ["settings: {}", () => ({ cwd: dir("c"), settings: {} })],
    ["settings: JSON object text", () => ({ cwd: dir("c"), settings: json({ model: "x" }) })],
    ["settings: JSON object text with spaces around", () => ({ cwd: dir("c"), settings: ` ${json({})} ` })],
    [
      "settings: an absolute path to a JSON file without a helper",
      () => ({ cwd: dir("c"), settings: write(join(dir("f"), "flag settings.json"), json({ model: "x" })) }),
    ],
    [
      "settings: a relative path (against cwd) to a JSON file without a helper",
      () => {
        const c = dir("c");
        write(join(c, "rel.json"), json({ model: "x" }));
        return { cwd: c, settings: "rel.json" };
      },
    ],
    ["settingSources omitted", () => ({ cwd: dir("c") })],
    ["settingSources []", () => ({ cwd: dir("c"), settingSources: [] })],
    [
      'settingSources ["user","project","local"]',
      () => ({ cwd: dir("c"), settingSources: ["user", "project", "local"] }),
    ],
    ['settingSources ["project"]', () => ({ cwd: dir("c"), settingSources: ["project"] })],
    ['settingSources ["local","user"]', () => ({ cwd: dir("c"), settingSources: ["local", "user"] })],
    [
      'settingSources ["user","user"] (duplicates of a valid entry)',
      () => ({ cwd: dir("c"), settingSources: ["user", "user"] }),
    ],
    ["extraArgs with no settings-related flag", () => ({ cwd: dir("c"), extraArgs: { "debug-to-stderr": null } })],
    ["extraArgs {}", () => ({ cwd: dir("c"), extraArgs: {} })],
    ["CLAUDE_CONFIG_DIR set to an empty dir", () => ({ cwd: dir("c"), env: { CLAUDE_CONFIG_DIR: dir("conf") } })],
    [
      "settings files present without a helper or auth env in user, project and local",
      () => {
        const c = dir("c");
        // Round 7 (tester, decision 60): a settings env block may set only names on SAFE_ENV_NAMES, so the
        // benign names here are listed ones (FOO and ANTHROPIC_MODEL before).
        write(userFile(), json({ model: "x", env: { TZ: "UTC" } }));
        write(join(c, ".claude", "settings.json"), json({ permissions: { allow: [] } }));
        write(join(c, ".claude", "settings.local.json"), json({ env: { LANG: "C" } }));
        return { cwd: c };
      },
    ],
  ];
  for (const [name, setup] of cases) {
    it(`${name}: proceeds with one request through withPlanGuard and SdkDriver`, async () => {
      await expectAllProceed(setup);
    });
  }
});

// ================================================================== decision 54: env block in settings

interface EnvSource {
  name: string;
  /** What the error must contain to name the source. */
  label: RegExp;
  /** Puts `env` into this source; returns the request's SDK options. */
  setup: (env: Record<string, unknown>, extra?: Record<string, unknown>) => Record<string, unknown>;
  /** True for user, project and local files, which settingSources [] does not load. */
  file: boolean;
}

const ENV_SOURCES: EnvSource[] = [
  {
    name: "options.settings object",
    label: /settings/,
    file: false,
    setup: (env, extra = {}) => ({ cwd: dir("c"), ...extra, settings: { env } }),
  },
  {
    name: "options.settings JSON text",
    label: /settings/,
    file: false,
    setup: (env, extra = {}) => ({ cwd: dir("c"), ...extra, settings: json({ env }) }),
  },
  {
    name: "options.settings file path",
    label: /settings/,
    file: false,
    setup: (env, extra = {}) => ({
      cwd: dir("c"),
      ...extra,
      settings: write(join(dir("f"), "flag settings.json"), json({ env })),
    }),
  },
  {
    name: "user settings file",
    label: /\buser\b/i,
    file: true,
    setup: (env, extra = {}) => {
      write(userFile(), json({ env }));
      return { cwd: dir("c"), ...extra };
    },
  },
  {
    name: "project settings file",
    label: /\bproject\b/i,
    file: true,
    setup: (env, extra = {}) => {
      const c = dir("c");
      write(join(c, ".claude", "settings.json"), json({ env }));
      return { cwd: c, ...extra };
    },
  },
  {
    name: "local settings file",
    label: /\blocal\b/i,
    file: true,
    setup: (env, extra = {}) => {
      const c = dir("c");
      write(join(c, ".claude", "settings.local.json"), json({ env }));
      return { cwd: c, ...extra };
    },
  },
];

describe("T21 round 2, decision 54: an env block that sets an auth variable is refused, naming it and the source", () => {
  for (const s of ENV_SOURCES) {
    for (const v of AUTH_VARS) {
      it(`${s.name}: env.${v}`, async () => {
        await expectAllRefuse(() => s.setup({ [v]: SECRET }), v, s.label);
        await expectAllProceed(() => s.setup({ [v]: SECRET }), true);
        expectRefusal(check({ ...s.setup({ [v]: SECRET }), allowApiKey: "true" }), v);
      });
    }

    if (s.file) {
      it(`${s.name}: listed explicitly in settingSources is refused`, () => {
        const only = s.name.split(" ")[0];
        expectRefusal(check(s.setup({ ANTHROPIC_API_KEY: SECRET }, { settingSources: [only] })), "ANTHROPIC_API_KEY");
      });

      it(`${s.name}: settingSources [] does not load it, so it proceeds`, async () => {
        await expectAllProceed(() => s.setup({ ANTHROPIC_API_KEY: SECRET }, { settingSources: [] }));
      });
    } else {
      it(`${s.name}: refused even with settingSources []`, () => {
        expectRefusal(check(s.setup({ ANTHROPIC_API_KEY: SECRET }, { settingSources: [] })), "ANTHROPIC_API_KEY");
      });
    }

    it(`${s.name}: every variable set at once is named in one error`, () => {
      const e = check(s.setup(Object.fromEntries(AUTH_VARS.map((v) => [v, SECRET]))));
      expectRefusal(e, ...AUTH_VARS);
    });

    // Round 8 (tester, decision 61 b): only "" is blank; whitespace-only counts as set (refused just below).
    it.each([""])(`${s.name}: blank %j for every variable proceeds`, async (blank) => {
      await expectAllProceed(() => s.setup(Object.fromEntries(AUTH_VARS.map((v) => [v, blank]))));
    });

    it.each(["   ", "\t\n"])(`${s.name}: decision 61 (b): whitespace-only %j for every variable is refused`, (ws) => {
      expectRefusal(check(s.setup(Object.fromEntries(AUTH_VARS.map((v) => [v, ws])))), ...AUTH_VARS);
    });

    it(`${s.name}: other env keys proceed`, async () => {
      // Round 7 (tester, decision 60): only listed names may be set in a settings env block, so "other env
      // keys" are listed ones now (FOO, ANTHROPIC_MODEL and DISABLE_TELEMETRY before; round7.test.ts refuses those).
      await expectAllProceed(() => s.setup({ TZ: "UTC", LANG: "C", TERM: "dumb" }));
    });

    it(`${s.name}: win32 rules, a lowercase or mixed-case key sets the variable: refused`, () => {
      for (const v of AUTH_VARS) {
        const lower = v.toLowerCase();
        const mixed = v.charAt(0) + v.slice(1).toLowerCase();
        expectRefusal(checkOn("win32", s.setup({ [lower]: SECRET })), v, s.label);
        expectRefusal(checkOn("win32", s.setup({ [mixed]: SECRET })), v, s.label);
      }
    });

    it(`${s.name}: win32 rules, a blank exact name does not hide a set case variant`, () => {
      for (const v of AUTH_VARS) {
        expectRefusal(checkOn("win32", s.setup({ [v]: "", [v.toLowerCase()]: SECRET })), v);
      }
    });

    it(`${s.name}: host rules, a lowercase key is refused exactly when the host is Windows`, () => {
      const e = check(s.setup({ anthropic_api_key: SECRET }));
      if (process.platform === "win32") expectRefusal(e, "ANTHROPIC_API_KEY");
      else expect(e).toBeUndefined();
    });
  }

  it("the same variable in two sources: both sources are named", () => {
    const c = dir("c");
    write(join(c, ".claude", "settings.local.json"), json({ env: { ANTHROPIC_PROFILE: SECRET } }));
    const e = check({ cwd: c, settings: { env: { ANTHROPIC_PROFILE: SECRET } } });
    expectRefusal(e, "ANTHROPIC_PROFILE", /\blocal\b/i, /settings/);
  });

  it("an env block beside an apiKeyHelper: both are named", () => {
    const e = check({ cwd: dir("c"), settings: { apiKeyHelper: "h.sh", env: { ANTHROPIC_AUTH_TOKEN: SECRET } } });
    expectRefusal(e, "ANTHROPIC_AUTH_TOKEN", "apiKeyHelper");
  });
});

// ================================================================== decision 54: managed settings

describe("T21 round 2, decision 54: the managedSettings option set at all is refused", () => {
  const values: [string, () => unknown][] = [
    ["{}", () => ({})],
    ["an object without a helper", () => ({ model: "x" })],
    ["an object with a blank helper", () => ({ apiKeyHelper: "" })],
    ["a path string", () => join(dir("m"), "managed-settings.json")],
    ["true", () => true],
  ];
  for (const [label, value] of values) {
    it(`managedSettings ${label}: refused naming managedSettings, zero requests`, async () => {
      await expectAllRefuse(() => ({ cwd: dir("c"), managedSettings: value() }), "managedSettings");
    });

    it(`managedSettings ${label}: allowApiKey true proceeds`, async () => {
      await expectAllProceed(() => ({ cwd: dir("c"), managedSettings: value() }), true);
    });
  }

  it("managedSettings beside settingSources []: still refused", () => {
    expectRefusal(check({ cwd: dir("c"), settingSources: [], managedSettings: {} }), "managedSettings");
  });
});

describe(`T21 round 2, decision 54: ${MANAGED_PATH} in the effective env, set at all, is refused`, () => {
  const values = [() => join(dir("m"), "managed-settings.json"), () => SECRET, () => "", () => "  "];

  it("in process.env (a path, any text, or blank): refused naming it, zero requests", async () => {
    for (const value of values) {
      await expectAllRefuse(() => {
        process.env[MANAGED_PATH] = value();
        return { cwd: dir("c") };
      }, MANAGED_PATH);
      delete process.env[MANAGED_PATH];
    }
  });

  it("in options.env (a path, any text, or blank): refused naming it, zero requests", async () => {
    for (const value of values) {
      await expectAllRefuse(() => ({ cwd: dir("c"), env: { [MANAGED_PATH]: value() } }), MANAGED_PATH);
    }
  });

  it("with settingSources []: still refused", () => {
    expectRefusal(check({ cwd: dir("c"), settingSources: [], env: { [MANAGED_PATH]: "x" } }), MANAGED_PATH);
  });

  it("T19 shapes in options.env: inherited, '=' in the name", () => {
    expectRefusal(check({ cwd: dir("c"), env: Object.create({ [MANAGED_PATH]: "x" }) }), MANAGED_PATH);
    expectRefusal(check({ cwd: dir("c"), env: Object.create(Object.create({ [MANAGED_PATH]: "x" })) }), MANAGED_PATH);
    expectRefusal(check({ cwd: dir("c"), env: { [`${MANAGED_PATH}=`]: "x" } }), MANAGED_PATH);
    expectRefusal(check({ cwd: dir("c"), env: { [`${MANAGED_PATH}=x`]: "" } }), MANAGED_PATH);
  });

  it("win32 rules: lowercase and mixed-case names are refused", () => {
    const lower = MANAGED_PATH.toLowerCase();
    const mixed = MANAGED_PATH.charAt(0) + MANAGED_PATH.slice(1).toLowerCase();
    expectRefusal(checkOn("win32", { cwd: dir("c"), env: { [lower]: "x" } }), MANAGED_PATH);
    expectRefusal(checkOn("win32", { cwd: dir("c"), env: { [mixed]: "" } }), MANAGED_PATH);
  });

  it("allowApiKey true proceeds with it in process.env and options.env", async () => {
    process.env[MANAGED_PATH] = "x";
    await expectAllProceed(() => ({ cwd: dir("c"), env: { [MANAGED_PATH]: "y" } }), true);
  });

  it("allowApiKey truthy but not true is refused", () => {
    expectRefusal(check({ cwd: dir("c"), env: { [MANAGED_PATH]: "x" }, allowApiKey: "true" }), MANAGED_PATH);
  });
});

// ================================================================== ultron's own sessions proceed

describe("T21 round 2: every session ultron's buildOptions makes proceeds through the real SdkDriver", () => {
  it("helpers and auth env blocks in user and project settings: `ultron run` exits 0 and every query's options pass the check", async () => {
    write(userFile(), json({ apiKeyHelper: "u.sh", env: { ANTHROPIC_API_KEY: SECRET } }));
    const api = await loadCli();
    proj = makeProject();
    proj.write(".claude/settings.json", json({ apiKeyHelper: "p.sh", env: { ANTHROPIC_AUTH_TOKEN: SECRET } }));
    proj.write(".claude/settings.local.json", json({ env: { CLAUDE_CODE_USE_BEDROCK: "1" } }));
    const file = proj.write("hello.vis", helloSource());
    const seen: Record<string, unknown>[] = [];
    const q = vi.fn((a: { prompt: unknown; options?: unknown }) => {
      const options = (a.options ?? {}) as Record<string, unknown>;
      seen.push(options);
      return (async function* () {
        yield {
          type: "result",
          subtype: "success",
          session_id: `s${seen.length}`,
          num_turns: 1,
          total_cost_usd: 0,
          is_error: false,
          ...(options.outputFormat ? { structured_output: SUMMARY } : {}),
        };
      })();
    });
    const out = sink();
    const err = sink();
    const code = await api.main(
      ["run", file, "--arg", "file=file:///doc.md"],
      { stdout: out, stderr: err, stdin: Readable.from([]), cwd: proj.root, env: {} },
      { sdkDriver: (x) => new SdkDriver({ ...x, query: q as never }) },
    );
    expect(code, err.text()).toBe(0);
    expect(err.text()).not.toContain("--allow-api-key");
    expect(q.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const o of seen) {
      expect(o.settingSources).toEqual([]);
      for (const k of ["extraArgs", "projectConfigRoot", "managedSettings", "settings"]) {
        expect(Object.hasOwn(o, k), k).toBe(false);
      }
      expect(check(o)).toBeUndefined();
    }
  }, 60_000);

  it("the same run with a RecordingDriver behind SessionManager's own check: exits 0", async () => {
    write(userFile(), json({ env: { ANTHROPIC_API_KEY: SECRET } }));
    const api = await loadCli();
    proj = makeProject();
    proj.write(".claude/settings.json", json({ env: { ANTHROPIC_PROFILE: SECRET } }));
    const file = proj.write("hello.vis", helloSource());
    const d = new RecordingDriver({ "Summarizer.init": [finish()], "Summarizer.summarize": [finish(SUMMARY)] });
    const err = sink();
    const code = await api.main(
      ["run", file, "--arg", "file=file:///doc.md"],
      { stdout: sink(), stderr: err, stdin: Readable.from([]), cwd: proj.root, env: {} },
      { sdkDriver: () => d },
    );
    expect(code, err.text()).toBe(0);
    expect(d.requests.length).toBeGreaterThan(0);
  }, 60_000);
});
