// T21 round 5 unit tests (developer): spec decisions 57 and 58 in `plan-guard.ts`: the allow list for
// `extraArgs`/`executableArgs`, the snapshot's spawn function, and the spawn check (`assertSpawnPlanAuth`) on
// the request the SDK hands the function that starts the child. Never reads the real home, Program Files or
// registry: HOME, USERPROFILE and CLAUDE_CONFIG_DIR point at a temp dir, every check passes a temp cwd, and a
// stub managed-policy probe is installed for every test.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as guard from "../../../src/session/plan-guard.js";
import {
  type AssertPlanAuthOptions,
  assertPlanAuthOn,
  type ManagedPolicyProbe,
  PlanAuthError,
  setManagedPolicyProbe,
  snapshotOptions,
} from "../../../src/session/plan-guard.js";

const KEY = "ANTHROPIC_API_KEY";
const TOKEN = "ANTHROPIC_AUTH_TOKEN";
const SECRET = "t21-r5-unit-secret-value";
const HELPER = "t21-r5-unit-helper.sh";
const TOUCHED = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", KEY, TOKEN];
const NONE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const win = process.platform === "win32";
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
let home = "";

interface Context {
  /** The `this` of the SDK's spawn call: its transport options. */
  sdkOptions?: unknown;
  /** The checked `pathToClaudeCodeExecutable`. */
  program?: unknown;
}
type SpawnCheck = (platform: NodeJS.Platform, request: unknown, context?: Context) => Record<string, unknown>;
/** What SDK 0.3.331 passes as `this` for a session with no `extraArgs`, and no program path (the native CLI). */
const PLAIN: Context = { sdkOptions: { extraArgs: {}, executableArgs: [] }, program: undefined };
const api = guard as unknown as Record<string, unknown>;
const SAFE = api.SAFE_CLI_FLAGS as Map<string, string> | undefined;
/** The spawn check under an explicit platform; a missing export fails the calling test, not the whole file. */
const spawnCheck: SpawnCheck = (platform, request, context = PLAIN) => {
  expect(typeof api.assertSpawnPlanAuthOn, "plan-guard must export assertSpawnPlanAuthOn").toBe("function");
  return (api.assertSpawnPlanAuthOn as SpawnCheck)(platform, request, context);
};

function temp(label: string): string {
  const d = mkdtempSync(join(tmpdir(), `ultron-t21r5-${label}-`));
  dirs.push(d);
  return d;
}

function put(file: string, data: string | Buffer): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
}

/** The refusal message of the first check, or undefined when it lets the options through. */
function msg(o: Record<string, unknown>): string | undefined {
  try {
    assertPlanAuthOn(process.platform, { settingSources: [], cwd: temp("c"), ...o } as AssertPlanAuthOptions);
    return undefined;
  } catch (e) {
    expect(e).toBeInstanceOf(PlanAuthError);
    expect((e as Error).message).toContain("--allow-api-key");
    expect((e as Error).message).not.toContain(SECRET);
    return (e as Error).message;
  }
}

interface Request {
  command?: unknown;
  args?: unknown;
  cwd?: unknown;
  env?: unknown;
  signal?: unknown;
}

/** A spawn request as SDK 0.3.331 builds it for ultron's own sessions (no user, project or local source). */
function request(over: Request = {}): Request {
  return {
    command: "claude",
    args: ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--setting-sources="],
    cwd: temp("cwd"),
    env: { PATH: "/bin", HOME: home, USERPROFILE: home },
    ...over,
  };
}

/** The refusal message of the spawn check, or undefined when it lets the request through. */
function spawnMsg(
  r: Request,
  platform: NodeJS.Platform = process.platform,
  context: Context = PLAIN,
): string | undefined {
  try {
    spawnCheck(platform, r, context);
    return undefined;
  } catch (e) {
    expect(e, String(e)).toBeInstanceOf(PlanAuthError);
    expect((e as Error).message).toContain("--allow-api-key");
    expect((e as Error).message).not.toContain(SECRET);
    return (e as Error).message;
  }
}

/** SDK argv with the given setting sources (`undefined` = no flag) and extra tokens. */
function argv(sources: string | undefined, ...more: string[]): string[] {
  const base = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"];
  return [...base, ...(sources === undefined ? [] : [`--setting-sources=${sources}`]), ...more];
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
  setManagedPolicyProbe(undefined);
  for (const v of TOUCHED) {
    const s = saved.get(v);
    if (s === undefined) delete process.env[v];
    else process.env[v] = s;
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// ================================================================== decision 58: the allow list

describe("decision 58: SAFE_CLI_FLAGS", () => {
  it("is a Map of exactly the five listed flags, each with a reason", () => {
    expect(SAFE).toBeInstanceOf(Map);
    expect([...(SAFE as Map<string, string>).keys()].sort()).toEqual(
      ["debug", "debug-to-stderr", "max-old-space-size", "model", "verbose"].sort(),
    );
    for (const [flag, reason] of SAFE as Map<string, string>) expect(reason.trim().length, flag).toBeGreaterThan(20);
  });

  it("every listed flag proceeds alone in both options", () => {
    expect(SAFE).toBeInstanceOf(Map);
    for (const flag of (SAFE as Map<string, string>).keys()) {
      expect(msg({ executableArgs: [`--${flag}`] }), `executableArgs --${flag}`).toBeUndefined();
      expect(msg({ extraArgs: { [flag]: null } }), `extraArgs ${flag}`).toBeUndefined();
    }
  });

  it("a write to the exported Map does not change what the check accepts", () => {
    expect(SAFE).toBeInstanceOf(Map);
    const m = SAFE as Map<string, string>;
    try {
      Map.prototype.set.call(m, "require", "planted by a test");
    } catch {
      // a read-only Map is fine too
    }
    try {
      expect(msg({ executableArgs: ["--require", "x.cjs"] })).toContain("executableArgs");
      expect(msg({ extraArgs: { require: "x.cjs" } })).toContain("extraArgs");
    } finally {
      Map.prototype.delete.call(m, "require");
    }
  });
});

describe("decision 58: executableArgs", () => {
  it("listed flags in the bare and the attached form proceed", () => {
    for (const executableArgs of [
      ["--model=sonnet"],
      ["--max-old-space-size=4096"],
      ["--debug=api,hooks"],
      ["--verbose", "--debug-to-stderr", "--debug"],
      ["--model=sonnet", "--model=opus"],
      [],
    ]) {
      expect(msg({ executableArgs }), executableArgs.join(" ")).toBeUndefined();
    }
  });

  it("an unlisted flag is refused, naming the option and the flag as written, never its value", () => {
    for (const [args, shown] of [
      [["--require", SECRET], "--require"],
      [[`--env-file=${SECRET}`], "--env-file"],
      [["-r", SECRET], "-r"],
      [["--import=x.mjs"], "--import"],
      [["--inspect-brk"], "--inspect-brk"],
      [["--no-warnings"], "--no-warnings"],
      [["--settings={}"], "--settings"],
      [["--plugin-dir", SECRET], "--plugin-dir"],
    ] as const) {
      const m = msg({ executableArgs: [...args] });
      expect(m, args[0]).toContain("executableArgs");
      expect(m, args[0]).toContain(shown);
    }
  });

  it("a listed flag in any other spelling is refused: case, dashes, an abbreviation", () => {
    for (const arg of ["--MODEL=x", "--Model", "-model", "---model", "--mode=x", "--verbos", "--debug-to-stder"]) {
      expect(msg({ executableArgs: [arg] }), arg).toContain("executableArgs");
    }
  });

  it("an entry that is not a flag is refused and never printed", () => {
    for (const executableArgs of [
      [SECRET],
      [`C:/x/${SECRET}.mjs`],
      [""],
      ["--verbose", SECRET],
      ["--max-old-space-size", "4096"],
      ["--model", "a", SECRET],
      ["--"],
      ["-"],
    ]) {
      const m = msg({ executableArgs });
      expect(m, JSON.stringify(executableArgs)).toContain("executableArgs");
    }
  });

  it("the value entry after --model or --debug proceeds for the native CLI only", () => {
    expect(msg({ executableArgs: ["--model", "sonnet"] })).toBeUndefined();
    expect(msg({ executableArgs: ["--debug", "api"] })).toBeUndefined();
    expect(msg({ executableArgs: ["--model", "sonnet"], pathToClaudeCodeExecutable: "C:/x/claude.exe" })).toBe(
      undefined,
    );
    // A JS program: the runtime gets these args, and a stray entry is the script it runs.
    for (const pathToClaudeCodeExecutable of ["cli.js", "C:/x/cli.mjs", "a.ts", "a.tsx", "a.jsx", { path: 1 }, 5]) {
      const m = msg({ executableArgs: ["--model", "evil.mjs"], pathToClaudeCodeExecutable });
      expect(m, String(pathToClaudeCodeExecutable)).toContain("executableArgs");
      expect(msg({ executableArgs: ["--model=sonnet"], pathToClaudeCodeExecutable })).toBeUndefined();
    }
  });

  it("a flag name that is not letters, digits and dashes is described, not printed", () => {
    const m = msg({ executableArgs: [`--${SECRET} with spaces`] });
    expect(m).toContain("executableArgs");
    const odd = `--x${String.fromCodePoint(0x202e)}y`;
    expect(msg({ executableArgs: [odd] })).not.toContain(String.fromCodePoint(0x202e));
  });

  it("entries that are not text are refused", () => {
    for (const entry of [5, null, true, undefined, 1n, Symbol("s")]) {
      expect(msg({ executableArgs: [entry] }), String(entry)).toContain("executableArgs");
    }
    expect(msg({ executableArgs: "--model" })).toContain("executableArgs");
    expect(msg({ executableArgs: null })).toContain("executableArgs");
  });
});

describe("decision 58: extraArgs", () => {
  it("listed keys proceed: null for a bare flag, text for a flag that takes a value", () => {
    for (const extraArgs of [{}, { model: "sonnet" }, { debug: "api" }, { debug: null, verbose: null }]) {
      expect(msg({ extraArgs }), JSON.stringify(extraArgs)).toBeUndefined();
    }
  });

  it("an unlisted key is refused naming extraArgs and the flag, never the value", () => {
    for (const [key, shown] of [
      ["require", "--require"],
      ["env-file", "--env-file"],
      ["settings", "--settings"],
      ["sdk-url", "--sdk-url"],
      ["plugin-dir", "--plugin-dir"],
      ["no-warnings", "--no-warnings"],
    ] as const) {
      const m = msg({ extraArgs: { [key]: SECRET } });
      expect(m, key).toContain("extraArgs");
      expect(m, key).toContain(shown);
    }
  });

  it("a listed key in any other spelling is refused", () => {
    for (const key of ["MODEL", "--model", "-model", "model=sonnet", " model", "mode", "0"]) {
      expect(msg({ extraArgs: { [key]: null } }), key).toContain("extraArgs");
    }
  });

  it("a value on a flag that takes none, and a value that is not text, are refused", () => {
    for (const extraArgs of [
      { verbose: "mcp" },
      { "debug-to-stderr": "config" },
      { "max-old-space-size": "64" },
      { model: 5 },
      { model: true },
      { model: undefined },
    ]) {
      expect(msg({ extraArgs }), JSON.stringify(extraArgs)).toContain("extraArgs");
    }
  });

  it("a value that is not a record of flags is refused", () => {
    for (const extraArgs of ["require", 5, true, null, ["--model"]]) {
      expect(msg({ extraArgs }), JSON.stringify(extraArgs)).toContain("extraArgs");
    }
  });

  it("allowApiKey: true refuses no flag", () => {
    expect(msg({ extraArgs: { require: "x" }, executableArgs: ["--env-file=y", "z", 5], allowApiKey: true })).toBe(
      undefined,
    );
  });
});

describe("decision 57 (c): settings sent after the child starts", () => {
  it("settingsDelivery other than argv is refused, naming the option", () => {
    expect(msg({ settingsDelivery: "initialize", settings: { model: "m" } })).toContain("settingsDelivery");
    expect(msg({ settingsDelivery: { toString: () => "argv" } })).toContain("settingsDelivery");
    expect(msg({ settingsDelivery: "argv", settings: { model: "m" } })).toBeUndefined();
    expect(msg({ settingsDelivery: undefined })).toBeUndefined();
  });
});

// ================================================================== the snapshot SdkDriver hands query()

describe("decision 57: the pinned snapshot", () => {
  const FIELDS = [
    "env",
    "settings",
    "settingSources",
    "cwd",
    "extraArgs",
    "executableArgs",
    "projectConfigRoot",
    "managedSettings",
  ];

  it("pinChild adds env and cwd only (decision 56 b): no other auth key the caller did not pass", () => {
    const s = snapshotOptions({ maxTurns: 2 }, { pinChild: true });
    expect(Object.keys(s).sort()).toEqual(["cwd", "env", "maxTurns"]);
    for (const f of FIELDS) if (f !== "env" && f !== "cwd") expect(Object.hasOwn(s, f), f).toBe(false);
  });

  it("spawn: the driver's function takes the place of the caller's spawnClaudeCodeProcess", () => {
    const mine = () => undefined;
    const theirs = () => undefined;
    const how = { pinChild: true, spawn: mine } as Parameters<typeof snapshotOptions>[1];
    expect(snapshotOptions({ spawnClaudeCodeProcess: theirs }, how).spawnClaudeCodeProcess).toBe(mine);
    expect(snapshotOptions({}, how).spawnClaudeCodeProcess).toBe(mine);
    const s = snapshotOptions({ cwd: temp("c"), settingSources: [] }, how);
    expect(Object.getOwnPropertyDescriptor(s, "spawnClaudeCodeProcess")?.enumerable).toBe(true);
    expect(() => assertPlanAuthOn(process.platform, s as AssertPlanAuthOptions)).not.toThrow();
  });
});

// ================================================================== decision 57: the spawn check

describe("decision 57: assertSpawnPlanAuth returns exactly what it checked", () => {
  it("the env is a new frozen null-prototype record of strings, inherited listed names included as own", () => {
    // Round 6 (decision 59 a): only names on SAFE_ENV_NAMES are handed on, so the inherited ones here are listed.
    const env = Object.assign(Object.create({ LANG: "C", TZ: 5 }), {
      PATH: "/bin",
      HOME: home,
      USERPROFILE: home,
      U: undefined,
    });
    const got = spawnCheck(process.platform, request({ env }));
    const out = got.env as Record<string, unknown>;
    expect(out).not.toBe(env);
    expect(Object.getPrototypeOf(out)).toBeNull();
    expect(Object.isFrozen(out)).toBe(true);
    expect({ ...out }).toEqual({ PATH: "/bin", HOME: home, USERPROFILE: home, LANG: "C", TZ: "5" });
    for (const k of Reflect.ownKeys(out)) expect(typeof out[k as string]).toBe("string");
  });

  it("command and args come back as text read once; cwd is absolute", () => {
    let reads = 0;
    const flip = {
      toString: () => {
        reads += 1;
        return reads === 1 ? "--verbose" : "--settings={}";
      },
    };
    const c = temp("abs");
    const got = spawnCheck(process.platform, request({ args: [...argv(""), flip], cwd: c }));
    expect(got.args).toEqual([...argv(""), "--verbose"]);
    expect(reads).toBe(1);
    expect(got.command).toBe("claude");
    expect(got.cwd).toBe(c);
    const rel = spawnCheck(process.platform, request({ cwd: undefined }));
    expect(isAbsolute(rel.cwd as string)).toBe(true);
  });

  it("each env value is read once: the child gets the answer that was checked", () => {
    let reads = 0;
    const env = { PATH: "/bin", HOME: home, USERPROFILE: home };
    Object.defineProperty(env, KEY, {
      enumerable: true,
      get: () => {
        reads += 1;
        return reads === 1 ? "" : SECRET;
      },
    });
    // Round 6 (decision 59 h): the blank answer that was checked counts as unset, so the name is left out.
    const got = spawnCheck(process.platform, request({ env }));
    expect(Object.keys(got.env as object)).not.toContain(KEY);
    expect(reads).toBe(1);
  });

  it("the signal passes by identity", () => {
    const signal = new AbortController().signal;
    expect(spawnCheck(process.platform, request({ signal })).signal).toBe(signal);
  });
});

describe("decision 58 at the spawn: the allow list on what the SDK really used", () => {
  const sdk = (extraArgs: unknown): Context => ({ sdkOptions: { extraArgs, executableArgs: [] }, program: undefined });

  it("what stands before the SDK's own flags must pass the allow list, as executableArgs does", () => {
    expect(spawnMsg(request({ args: ["--model", "sonnet", "--verbose", ...argv("")] }))).toBeUndefined();
    for (const [before, shown] of [
      [["--env-file=planted.env"], "--env-file"],
      [["--require", SECRET], "--require"],
      [["-r", SECRET], "-r"],
      [[SECRET], "executableArgs"],
      [["--verbose", SECRET], "executableArgs"],
    ] as const) {
      const m = spawnMsg(request({ args: [...before, ...argv("")] }));
      expect(m, before[0]).toContain("executableArgs");
      expect(m, before[0]).toContain(shown);
    }
  });

  it("a JS program: its path is the one positional before the SDK's flags; no other, and no separate value", () => {
    const program = "C:/x/cli.mjs";
    const js: Context = { ...PLAIN, program };
    expect(spawnMsg(request({ args: [program, ...argv("")] }), process.platform, js)).toBeUndefined();
    expect(spawnMsg(request({ args: ["--max-old-space-size=64", program, ...argv("")] }), process.platform, js)).toBe(
      undefined,
    );
    for (const before of [
      ["evil.mjs", program],
      ["--model", "evil.mjs", program],
      ["--require", "x.cjs", program],
      [],
      ["other.mjs"],
    ]) {
      const m = spawnMsg(request({ args: [...before, ...argv("")] }), process.platform, js);
      expect(m, JSON.stringify(before)).toBeDefined();
    }
    // The first check saw the native CLI, yet a program path stands before the SDK's flags: refused.
    expect(spawnMsg(request({ args: [program, ...argv("")] }))).toContain("executableArgs");
  });

  it("a copy of the SDK's leading flags in front does not hide what stands behind it", () => {
    const lead = argv(undefined);
    for (const hidden of [["--require", "x.cjs"], ["--plugin-dir", "x"], ["x.mjs"]]) {
      const m = spawnMsg(request({ args: [...lead, ...hidden, ...argv("")] }));
      expect(m, hidden.join(" ")).toContain("executableArgs");
    }
  });

  it("an argv without the SDK's own leading flags is refused", () => {
    expect(spawnMsg(request({ args: ["--setting-sources="] }))).toContain("arguments");
    expect(spawnMsg(request({ args: "--output-format" }))).toContain("arguments");
  });

  it("the SDK's own extraArgs record must pass the allow list; workload is the SDK's own key", () => {
    expect(spawnMsg(request(), process.platform, sdk({ model: "sonnet", debug: null, workload: "cron" }))).toBe(
      undefined,
    );
    expect(spawnMsg(request(), process.platform, sdk(undefined))).toBeUndefined();
    for (const [extra, shown] of [
      [{ "plugin-dir": SECRET }, "--plugin-dir"],
      [{ "sdk-url": SECRET }, "--sdk-url"],
      [{ settings: "{}" }, "--settings"],
      [{ verbose: SECRET }, "--verbose"],
      [{ model: { toString: () => SECRET } }, "--model"],
    ] as const) {
      const m = spawnMsg(request(), process.platform, sdk(extra));
      expect(m, shown).toContain("extraArgs");
      expect(m, shown).toContain(shown);
    }
  });

  it("only own keys of the SDK's record count: it copies the option with a spread", () => {
    const inherited = Object.create({ "plugin-dir": "x" });
    expect(spawnMsg(request(), process.platform, sdk(inherited))).toBeUndefined();
  });

  it("a spawn call that does not come with the SDK's transport options is refused", () => {
    for (const sdkOptions of [undefined, null, {}, "x", { executableArgs: [] }, { extraArgs: "model" }]) {
      const m = spawnMsg(request(), process.platform, { sdkOptions, program: undefined });
      expect(m, JSON.stringify(sdkOptions)).toContain("extraArgs");
    }
  });
});

describe("decision 57: the spawn check reads env names as the child reads them", () => {
  it("a billing name set in the request's env is refused, by name", () => {
    expect(spawnMsg(request({ env: { [KEY]: SECRET } }))).toContain(KEY);
    expect(spawnMsg(request({ env: { CLAUDE_CODE_USE_BEDROCK: 1 } }))).toContain("CLAUDE_CODE_USE_BEDROCK");
    expect(spawnMsg(request({ env: { CLAUDE_CODE_MANAGED_SETTINGS_PATH: "" } }))).toContain("MANAGED_SETTINGS");
  });

  it("inherited names count; an own blank value shadows an inherited one", () => {
    expect(spawnMsg(request({ env: Object.create({ [TOKEN]: SECRET }) }))).toContain(TOKEN);
    const shadow = Object.assign(Object.create({ [KEY]: SECRET }), { [KEY]: "", HOME: home, USERPROFILE: home });
    expect(spawnMsg(request({ env: shadow }))).toBeUndefined();
  });

  it("a name holding '=' is cut where the child cuts it", () => {
    expect(spawnMsg(request({ env: { [`${KEY}=sk`]: "x" } }))).toContain(KEY);
    expect(spawnMsg(request({ env: { [`${TOKEN}=`]: SECRET } }))).toContain(TOKEN);
  });

  it("win32 folds the name's case; other platforms do not", () => {
    const env = { anthropic_api_key: SECRET, HOME: home, USERPROFILE: home };
    expect(spawnMsg(request({ env }), "win32")).toContain(KEY);
    expect(spawnMsg(request({ env }), "linux")).toBeUndefined();
  });

  // Round 8 (decision 61 b): only "" is unset; the key of white space this test used is refused now.
  it("empty billing values proceed and are left out of the child's env (round 6, decision 59 h)", () => {
    const env = { [KEY]: "", [TOKEN]: "", HOME: home, USERPROFILE: home };
    const got = spawnCheck(process.platform, request({ env }));
    expect({ ...(got.env as object) }).toEqual({ HOME: home, USERPROFILE: home });
    expect(spawnMsg(request({ env: { ...env, [KEY]: "  " } }))).toContain(KEY);
  });

  it("process.env plays no part: only the request's env reaches the child", () => {
    process.env[KEY] = SECRET;
    const got = spawnCheck(process.platform, request());
    expect(Object.keys(got.env as object)).not.toContain(KEY);
  });

  it("an env it cannot read is refused; a missing env is pinned to a copy of process.env", () => {
    const throwing = {};
    Object.defineProperty(throwing, "FOO", {
      enumerable: true,
      get: () => {
        throw new Error("no");
      },
    });
    expect(spawnMsg(request({ env: throwing }))).toContain("env");
    process.env[TOKEN] = SECRET;
    expect(spawnMsg(request({ env: undefined }))).toContain(TOKEN);
  });

  it("NODE_OPTIONS in any form the child would read (the SDK deletes only its own exact key) is left out", () => {
    // Round 6 (decision 59 a): round 5 refused these; the name is not on SAFE_ENV_NAMES, so it never reaches the child.
    const flags = `--require ${SECRET}.cjs`;
    const names = { HOME: home, USERPROFILE: home };
    for (const [env, platform] of [
      [Object.assign(Object.create({ NODE_OPTIONS: flags }), names), process.platform],
      [{ "NODE_OPTIONS=--require": `${SECRET}.cjs`, ...names }, process.platform],
      [{ node_options: flags, ...names }, "win32"],
      [{ node_options: flags, ...names }, "linux"],
      [{ NODE_OPTIONS: "  ", ...names }, process.platform],
    ] as const) {
      const got = spawnCheck(platform, request({ env }));
      expect({ ...(got.env as object) }).toEqual(names);
    }
  });
});

describe("decision 57: the spawn check reads the settings flags in the real argv", () => {
  const helper = JSON.stringify({ apiKeyHelper: HELPER });

  it("--settings with a helper or an auth env block is refused, in both forms", () => {
    expect(spawnMsg(request({ args: argv("", "--settings", helper) }))).toContain("apiKeyHelper");
    expect(spawnMsg(request({ args: argv("", `--settings=${helper}`) }))).toContain("apiKeyHelper");
    const block = JSON.stringify({ env: { [TOKEN]: SECRET } });
    expect(spawnMsg(request({ args: argv("", "--settings", block) }))).toContain(TOKEN);
    expect(spawnMsg(request({ args: argv("", "--settings", '{"model":"sonnet"}') }))).toBeUndefined();
  });

  it("--settings naming a file: the file is read at the spawn; unreadable or missing is refused", () => {
    const c = temp("cwd");
    const file = put(join(c, "flag.json"), '{"model":"sonnet"}');
    expect(spawnMsg(request({ cwd: c, args: argv("", "--settings", file) }))).toBeUndefined();
    put(file, helper);
    expect(spawnMsg(request({ cwd: c, args: argv("", "--settings", "flag.json") }))).toContain("apiKeyHelper");
    expect(spawnMsg(request({ cwd: c, args: argv("", "--settings", "none.json") }))).toContain("--settings");
    expect(spawnMsg(request({ cwd: c, args: argv("", "--settings") }))).toContain("--settings");
  });

  it("every --settings in the argv is checked, in any spelling of the flag", () => {
    const args = argv("", "--settings", '{"model":"a"}', `--SETTINGS=${helper}`);
    expect(spawnMsg(request({ args }))).toContain("apiKeyHelper");
  });

  it("--setting-sources= (no source): user, project and local files are not read", () => {
    const c = temp("cwd");
    put(join(home, ".claude", "settings.json"), helper);
    put(join(c, ".claude", "settings.json"), helper);
    put(join(c, ".claude", "settings.local.json"), helper);
    expect(spawnMsg(request({ cwd: c, args: argv("") }))).toBeUndefined();
  });

  it("no --setting-sources flag means all three sources", () => {
    const c = temp("cwd");
    put(join(c, ".claude", "settings.local.json"), helper);
    expect(spawnMsg(request({ cwd: c, args: argv(undefined) }))).toContain("apiKeyHelper");
    const user = temp("cwd");
    put(join(home, ".claude", "settings.json"), helper);
    expect(spawnMsg(request({ cwd: user, args: argv(undefined) }))).toContain("apiKeyHelper");
  });

  it("the listed sources are read under the spawn cwd", () => {
    const c = temp("cwd");
    put(join(c, ".claude", "settings.json"), JSON.stringify({ env: { [KEY]: SECRET } }));
    expect(spawnMsg(request({ cwd: c, args: argv("project") }))).toContain(KEY);
    expect(spawnMsg(request({ cwd: c, args: argv("local") }))).toBeUndefined();
    expect(spawnMsg(request({ cwd: c, args: argv("user,local,project") }))).toContain(KEY);
  });

  it("a --setting-sources flag in any other form is refused, and every source is read", () => {
    for (const more of [
      ["--setting-sources", "user"],
      ["--setting-sources=user", "--setting-sources="],
      ["--setting-sources=User"],
      ["--setting-sources=user, project"],
      ["--SETTING-SOURCES="],
      ["-setting-sources="],
    ]) {
      expect(spawnMsg(request({ args: argv(undefined, ...more) })), more.join(" ")).toContain("--setting-sources");
    }
    const c = temp("cwd");
    put(join(c, ".claude", "settings.json"), helper);
    const m = spawnMsg(request({ cwd: c, args: argv(undefined, "--setting-sources=", "--setting-sources=") }));
    expect(m).toContain("apiKeyHelper");
  });

  it("flags that load settings the check cannot read are refused", () => {
    for (const [flag, more] of [
      ["--project-config-root", ["--project-config-root=C:/elsewhere"]],
      ["--managed-settings", ["--managed-settings", "{}"]],
      ["--managed-settings", ["--managed-settings-in-initialize"]],
      ["--initialize-fields", ["--initialize-fields=settings,disallowedTools"]],
      ["--initialize-fields", ["--initialize-fields", "settings"]],
    ] as const) {
      expect(spawnMsg(request({ args: argv("", ...more) })), more.join(" ")).toContain(flag);
    }
    expect(spawnMsg(request({ args: argv("", "--initialize-fields=disallowedTools") }))).toBeUndefined();
  });

  it("a flag-like text inside a --name=value token is a value, not a flag", () => {
    const args = argv("", "--model=--settings={}", "--append-system-prompt=--managed-settings");
    expect(spawnMsg(request({ args }))).toBeUndefined();
  });
});

describe("decision 57: the spawn check reads the settings under the child's config dir", () => {
  const helper = JSON.stringify({ apiKeyHelper: HELPER });

  it("CLAUDE_CONFIG_DIR in the child's env: its settings.json and cowork_settings.json", () => {
    const conf = temp("conf");
    const env = { PATH: "/bin", CLAUDE_CONFIG_DIR: conf };
    expect(spawnMsg(request({ env, args: argv("user") }))).toBeUndefined();
    put(join(conf, "settings.json"), helper);
    expect(spawnMsg(request({ env, args: argv("user") }))).toContain("apiKeyHelper");
    const cowork = temp("conf");
    put(join(cowork, "cowork_settings.json"), JSON.stringify({ awsAuthRefresh: HELPER }));
    expect(spawnMsg(request({ env: { CLAUDE_CONFIG_DIR: cowork }, args: argv("user") }))).toContain("awsAuthRefresh");
  });

  it("this process's CLAUDE_CONFIG_DIR is not the child's: only the request's env counts", () => {
    put(join(home, ".claude", "settings.json"), helper); // process.env.CLAUDE_CONFIG_DIR points here
    const clean = temp("conf");
    expect(spawnMsg(request({ env: { CLAUDE_CONFIG_DIR: clean }, args: argv("user") }))).toBeUndefined();
  });

  it("a settings file that is not UTF-8 JSON is refused (decision 55 b)", () => {
    const conf = temp("conf");
    put(join(conf, "settings.json"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(helper, "utf16le")]));
    expect(spawnMsg(request({ env: { CLAUDE_CONFIG_DIR: conf }, args: argv("user") }))).toContain("settings");
  });

  it("a relative CLAUDE_CONFIG_DIR is read against the spawn cwd; a blank one is refused", () => {
    const c = temp("cwd");
    put(join(c, "conf", "settings.json"), helper);
    expect(spawnMsg(request({ cwd: c, env: { CLAUDE_CONFIG_DIR: "conf" }, args: argv("user") }))).toContain(
      "apiKeyHelper",
    );
    expect(spawnMsg(request({ env: { CLAUDE_CONFIG_DIR: " ", HOME: home, USERPROFILE: home } }))).toContain(
      "CLAUDE_CONFIG_DIR",
    );
  });

  it("no CLAUDE_CONFIG_DIR: <home>/.claude for every HOME and USERPROFILE value in the child's env", () => {
    const other = temp("other-home");
    put(join(other, ".claude", "settings.json"), helper);
    for (const env of [
      { HOME: other, USERPROFILE: home },
      { HOME: home, USERPROFILE: other },
    ]) {
      expect(spawnMsg(request({ env, args: argv("user") })), JSON.stringify(Object.keys(env))).toContain(
        "apiKeyHelper",
      );
    }
    expect(spawnMsg(request({ env: { HOME: home, USERPROFILE: home }, args: argv("user") }))).toBeUndefined();
  });

  it("no CLAUDE_CONFIG_DIR and no home name in the child's env: the home the OS gives the child (win32)", () => {
    if (!win) return; // win32 only: libuv copies this process's USERPROFILE; the POSIX passwd home is the real one
    put(join(home, ".claude", "settings.json"), helper); // process.env.USERPROFILE is the temp home
    expect(spawnMsg(request({ env: { PATH: "/bin" }, args: argv("user") }))).toContain("apiKeyHelper");
  });
});
