// T21 round 6 unit tests (developer): spec decision 59 in `plan-guard.ts`. The child's env is an allow list
// (`SAFE_ENV_NAMES`): for the driver that starts a child, the first check refuses an unlisted name the caller
// wrote in `options.env`; every first check refuses the option `hostSpawn`; the spawn check builds the child's
// env from listed names only, and reads the CLI's config files
// (`.claude.json`, the legacy `.config.json`) and the Anthropic profile store where the child would. Never reads
// the real home, Program Files or registry: HOME, USERPROFILE and CLAUDE_CONFIG_DIR point at a temp dir, every
// env handed to the spawn check names that temp home (a child with no home name falls back to the account's
// real one), every check passes a temp cwd, and a stub managed-policy probe is installed for every test.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as guard from "../../../src/session/plan-guard.js";
import {
  type AssertPlanAuthOptions,
  assertPlanAuthOn,
  assertSnapshotPlanAuth,
  type ManagedPolicyProbe,
  PLAN_AUTH_VARS,
  PlanAuthError,
  setManagedPolicyProbe,
  snapshotOptions,
} from "../../../src/session/plan-guard.js";

const KEY = "ANTHROPIC_API_KEY";
const TOKEN = "ANTHROPIC_AUTH_TOKEN";
const MANAGED = "CLAUDE_CODE_MANAGED_SETTINGS_PATH";
const SECRET = "t21-r6-unit-secret-value";
const MARK = "t21-r6-unit-value-mark";
const MADE_UP = "T21R6U_MADE_UP";
const TOUCHED = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", KEY, TOKEN, MADE_UP, "BUN_OPTIONS"];
const NONE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const win = process.platform === "win32";
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
let home = "";

const api = guard as unknown as Record<string, unknown>;
const SAFE = api.SAFE_ENV_NAMES as Map<string, string> | undefined;

interface Context {
  sdkOptions?: unknown;
  program?: unknown;
}
/** What SDK 0.3.331 passes as `this` for a session with no `extraArgs`, and no program path (the native CLI). */
const PLAIN: Context = { sdkOptions: { extraArgs: {}, executableArgs: [] }, program: undefined };
type SpawnCheck = (platform: NodeJS.Platform, request: unknown, context: Context) => Record<string, unknown>;
const spawnCheck = api.assertSpawnPlanAuthOn as SpawnCheck;

function temp(label: string): string {
  const d = mkdtempSync(join(tmpdir(), `ultron-t21r6-${label}-`));
  dirs.push(d);
  return d;
}

function put(file: string, data: string | Buffer): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
}

/** The refusal message of the first check for exactly this options object, or undefined when it passes. */
function msgOf(o: object, platform: NodeJS.Platform = process.platform): string | undefined {
  try {
    assertPlanAuthOn(platform, o as AssertPlanAuthOptions);
    return undefined;
  } catch (e) {
    expect(e, String(e)).toBeInstanceOf(PlanAuthError);
    expect((e as Error).message).toContain("--allow-api-key");
    expect((e as Error).message).not.toContain(SECRET);
    expect((e as Error).message).not.toContain(MARK);
    return (e as Error).message;
  }
}

/** The same for plain options, with no settings source and a temp cwd. */
function msg(o: Record<string, unknown>, platform: NodeJS.Platform = process.platform): string | undefined {
  return msgOf({ settingSources: [], cwd: temp("c"), ...o }, platform);
}

type SnapshotCheck = (platform: NodeJS.Platform, snapshot: Readonly<Record<string, unknown>>) => void;

/**
 * The refusal message of the first check as SdkDriver runs it: on the snapshot of a driver that starts a child
 * (`pinChild`), where decision 59 (b) applies. Undefined when it passes.
 */
function driverMsg(o: Record<string, unknown>, platform: NodeJS.Platform = process.platform): string | undefined {
  const snapshot = snapshotOptions({ settingSources: [], cwd: temp("c"), ...o }, { pinChild: true });
  try {
    expect(typeof api.assertSnapshotPlanAuthOn, "plan-guard must export assertSnapshotPlanAuthOn").toBe("function");
    (api.assertSnapshotPlanAuthOn as SnapshotCheck)(platform, snapshot);
    return undefined;
  } catch (e) {
    expect(e, String(e)).toBeInstanceOf(PlanAuthError);
    expect((e as Error).message).toContain("--allow-api-key");
    expect((e as Error).message).not.toContain(SECRET);
    expect((e as Error).message).not.toContain(MARK);
    return (e as Error).message;
  }
}

/** Options with no settings source and a temp cwd, set on `o` itself (keeps getters, hidden and inherited keys). */
function bare<T extends object>(o: T): T {
  return Object.assign(o, { settingSources: [], cwd: temp("c") });
}

interface Request {
  command?: unknown;
  args?: unknown;
  cwd?: unknown;
  env?: unknown;
  signal?: unknown;
}

/** An env for the spawn check that names the temp home under both names, plus `more`. */
function inHome(more: Record<string, unknown> = {}): Record<string, unknown> {
  return { HOME: home, USERPROFILE: home, ...more };
}

/** A spawn request as SDK 0.3.331 builds it for ultron's own sessions (no user, project or local source). */
function request(over: Request = {}): Request {
  return {
    command: "claude",
    args: ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--setting-sources="],
    cwd: temp("cwd"),
    env: inHome({ PATH: "/bin" }),
    ...over,
  };
}

/** The spawn check's refusal message, or undefined when it lets the request through. */
function spawnMsg(r: Request, platform: NodeJS.Platform = process.platform): string | undefined {
  try {
    spawnCheck(platform, r, PLAIN);
    return undefined;
  } catch (e) {
    expect(e, String(e)).toBeInstanceOf(PlanAuthError);
    expect((e as Error).message).toContain("--allow-api-key");
    expect((e as Error).message).not.toContain(SECRET);
    expect((e as Error).message).not.toContain(MARK);
    return (e as Error).message;
  }
}

/** The env the spawn check hands on for `env`, as a plain record. */
function childEnv(env: unknown, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const got = spawnCheck(platform, request({ env }), PLAIN).env as Record<string, string>;
  expect(Object.getPrototypeOf(got)).toBeNull();
  expect(Object.isFrozen(got)).toBe(true);
  return { ...got };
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

// ================================================================== 59 (a): the list

describe("decision 59 (a): SAFE_ENV_NAMES", () => {
  it("is a Map of plain env names, each with a reason", () => {
    expect(SAFE).toBeInstanceOf(Map);
    expect((SAFE as Map<string, string>).size).toBeGreaterThan(10);
    for (const [name, reason] of SAFE as Map<string, string>) {
      expect(name, name).toMatch(/^[A-Z][A-Z0-9_]*$/);
      expect(typeof reason === "string" && reason.trim().length > 20, `the reason for ${name}`).toBe(true);
    }
  });

  it("holds what a session needs, the SDK's own names and the plan login", () => {
    const names = new Set((SAFE as Map<string, string>).keys());
    for (const name of [
      "PATH",
      "HOME",
      "USERPROFILE",
      "SYSTEMROOT",
      "TEMP",
      "CLAUDE_CONFIG_DIR",
      "CLAUDE_SECURESTORAGE_CONFIG_DIR",
      "CLAUDE_CODE_ENTRYPOINT",
      "CLAUDE_AGENT_SDK_VERSION",
      "CLAUDE_CODE_SDK_READS_SESSION_STATE",
      "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING",
      "BUN_ENABLE_CRASH_REPORTING",
      "CLAUDE_CODE_OAUTH_TOKEN",
    ]) {
      expect(names.has(name), name).toBe(true);
    }
    // Every name libuv gives a Windows child whatever its env block says is listed: the child gets them anyway.
    for (const name of [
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
    ]) {
      expect(names.has(name), `libuv name ${name}`).toBe(true);
    }
  });

  it("holds no billing name and no name that loads code, settings, auth or another endpoint", () => {
    const upper = new Set([...(SAFE as Map<string, string>).keys()].map((k) => k.toUpperCase()));
    for (const name of [
      ...PLAN_AUTH_VARS,
      MANAGED,
      "BUN_OPTIONS",
      "NODE_OPTIONS",
      "NODE_PATH",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_CUSTOM_HEADERS",
      "ANTHROPIC_CONFIG_DIR",
      "CLAUDE_CODE_REMOTE_SETTINGS_PATH",
      "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
      "CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH",
      "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH",
      "APPDATA",
      "XDG_CONFIG_HOME",
      "HTTPS_PROXY",
      "NODE_EXTRA_CA_CERTS",
      "SSL_CERT_FILE",
      "NODE_V8_COVERAGE",
      "DEBUG",
    ]) {
      expect(upper.has(name.toUpperCase()), name).toBe(false);
    }
  });

  it("a write to the exported Map changes nothing: enforcement reads a private copy", () => {
    const m = SAFE as Map<string, string>;
    let added = false;
    try {
      m.set(MADE_UP, "planted");
      added = true;
    } catch {
      // a Map that refuses writes is fine too
    }
    try {
      expect(driverMsg({ env: { [MADE_UP]: "1" } })).toContain(MADE_UP);
      expect(childEnv(inHome({ [MADE_UP]: "1" }))).toEqual(inHome());
    } finally {
      if (added) m.delete(MADE_UP);
    }
  });
});

// ================================================================== 59 (b): the first check

describe("decision 59 (b): the driver that starts a child refuses an unlisted name the caller wrote in options.env", () => {
  it("a made-up name, a runtime option name and an endpoint name are each refused by name, never by value", () => {
    for (const name of [MADE_UP, "BUN_OPTIONS", "NODE_OPTIONS", "LD_PRELOAD", "ANTHROPIC_BASE_URL", "APPDATA"]) {
      const m = driverMsg({ env: { PATH: "/bin", [name]: MARK } });
      expect(m, name).toContain(name);
    }
  });

  it("one message names every unlisted name", () => {
    const m = driverMsg({ env: { PATH: "/bin", [MADE_UP]: MARK, BUN_OPTIONS: MARK, HTTPS_PROXY: MARK } });
    for (const name of [MADE_UP, "BUN_OPTIONS", "HTTPS_PROXY"]) expect(m).toContain(name);
  });

  it("listed names only: proceeds", () => {
    const env = { PATH: "/bin", HOME: home, USERPROFILE: home, CLAUDE_CODE_ENTRYPOINT: "x", LANG: "C", TZ: "UTC" };
    expect(driverMsg({ env })).toBeUndefined();
    expect(driverMsg({ env: {} })).toBeUndefined();
  });

  it("the name is judged as the child reads it: cut at the first '='", () => {
    expect(driverMsg({ env: { [`BUN_OPTIONS=--preload=./${MARK}.js`]: "x" } })).toContain("BUN_OPTIONS");
    expect(driverMsg({ env: { [`${MADE_UP}=${MARK}`]: "x" } })).toContain(MADE_UP);
    expect(driverMsg({ env: { "PATH=/bin": "x" } })).toBeUndefined();
  });

  it("win32 folds ASCII case; other platforms do not", () => {
    expect(driverMsg({ env: { Path: "/bin", SystemRoot: "C:\\Windows", userProfile: home } }, "win32")).toBeUndefined();
    expect(driverMsg({ env: { Path: "/bin" } }, "linux")).toContain("Path");
    expect(driverMsg({ env: { bun_options: MARK } }, "win32")).toContain("bun_options");
    expect(driverMsg({ env: { bun_options: MARK } }, "linux")).toContain("bun_options");
  });

  it("win32: a name with a letter outside ASCII is never a listed name, though JavaScript folds it onto one", () => {
    const dotless = `CLAUDE_CONF${String.fromCodePoint(0x131)}G_DIR`; // dotless i
    const longS = `U${String.fromCodePoint(0x17f)}ERPROFILE`; // long s
    expect(dotless.toUpperCase()).toBe("CLAUDE_CONFIG_DIR");
    expect(longS.toUpperCase()).toBe("USERPROFILE");
    for (const name of [dotless, longS]) {
      const m = driverMsg({ env: { [name]: MARK } }, "win32");
      expect(m, name).toBeDefined();
      expect(m, "a name outside printable ASCII is described, not shown").not.toContain(name);
    }
  });

  it("own and inherited keys, getters, Proxies and values that are not text all count as written", () => {
    expect(driverMsg({ env: Object.create({ [MADE_UP]: MARK }) })).toContain(MADE_UP);
    const getter = { PATH: "/bin" };
    Object.defineProperty(getter, MADE_UP, { enumerable: true, get: () => MARK });
    expect(driverMsg({ env: getter })).toContain(MADE_UP);
    expect(driverMsg({ env: new Proxy({ PATH: "/bin", [MADE_UP]: MARK }, {}) })).toContain(MADE_UP);
    expect(driverMsg({ env: { [MADE_UP]: 7 } })).toContain(MADE_UP);
    expect(driverMsg({ env: { [MADE_UP]: { toString: () => MARK } } })).toContain(MADE_UP);
  });

  // Round 8 (decision 61 b): only "" is unset; a made-up name of white space is refused (was "goes ahead").
  it("an empty value counts as unset, as for billing names; undefined is not written at all", () => {
    expect(driverMsg({ env: { [MADE_UP]: "" } })).toBeUndefined();
    expect(driverMsg({ env: { [MADE_UP]: "  " } })).toContain(MADE_UP);
    expect(driverMsg({ env: { [MADE_UP]: undefined } })).toBeUndefined();
    expect(driverMsg({ env: { [MADE_UP]: " x " } })).toContain(MADE_UP);
  });

  it("a name that is not plain printable ASCII, or is very long, is described, not shown", () => {
    for (const name of [`A${String.fromCodePoint(10)}B`, "A B", `A${String.fromCodePoint(0xff1d)}`, "x".repeat(300)]) {
      const m = driverMsg({ env: { [name]: "1" } });
      expect(m, JSON.stringify(name.slice(0, 12))).toBeDefined();
      expect(m).not.toContain(name);
    }
  });

  it("nameless keys (empty, or starting with '=') are not refused", () => {
    expect(driverMsg({ env: { "=": SECRET } })).toBeUndefined();
    expect(driverMsg({ env: { "==": SECRET } })).toBeUndefined();
    expect(driverMsg({ env: { [`=${TOKEN}`]: SECRET } })).toBeUndefined();
    expect(driverMsg({ env: { "": SECRET } })).toBeUndefined();
  });

  it("names inherited from process.env are not refused: the pinned env is the full copy, filtered at the spawn", () => {
    process.env[MADE_UP] = "1";
    process.env.BUN_OPTIONS = "--smol";
    expect(driverMsg({})).toBeUndefined();
    expect(driverMsg({ env: { PATH: "/bin" } })).toBeUndefined();
    const pinned = snapshotOptions({ settingSources: [], cwd: temp("c") }, { pinChild: true });
    expect(Object.keys(pinned.env as object)).toContain(MADE_UP);
    expect(() => assertSnapshotPlanAuth(pinned)).not.toThrow();
  });

  it("a caller-given env in a pinned snapshot is still the caller's: refused", () => {
    const s = snapshotOptions({ settingSources: [], cwd: temp("c"), env: { [MADE_UP]: "1" } }, { pinChild: true });
    expect(() => assertSnapshotPlanAuth(s)).toThrow(PlanAuthError);
  });

  it("assertPlanAuth and withPlanGuard start no child: they refuse billing names, not unlisted ones", () => {
    // Nothing is left out of an env there, so nothing is silent for the caller (the reason for 59 b); the older
    // acceptance tests pin that a name which is not a billing name on the platform goes ahead.
    expect(msg({ env: { [MADE_UP]: "1" } })).toBeUndefined();
    expect(msg({ env: { claude_code_use_bedrock: "1" } }, "linux")).toBeUndefined();
    const plain = snapshotOptions({ settingSources: [], cwd: temp("c"), env: { [MADE_UP]: "1" } });
    expect(() => assertSnapshotPlanAuth(plain)).not.toThrow();
  });
});

describe("decision 59 (c), (h): billing names at the first check", () => {
  it("a billing name set in options.env or process.env is refused, with the old message", () => {
    expect(msg({ env: { [KEY]: SECRET } })).toBe(
      `${KEY} is set, so this session would bill per call. Unset it to use your Claude plan, or pass --allow-api-key.`,
    );
    process.env[TOKEN] = SECRET;
    expect(msg({ env: { PATH: "/bin" } })).toContain(TOKEN);
  });

  // Round 8 (decision 61 b): "blank" in 59 (h) is the empty string alone; white space is refused.
  it('(h) a billing name set to "" in options.env counts as unset: proceeds', () => {
    expect(msg({ env: { [KEY]: "", [TOKEN]: "", CLAUDE_CODE_USE_BEDROCK: "" } })).toBeUndefined();
    expect(msg({ env: { [KEY]: "", [TOKEN]: "  " } })).toContain(`${TOKEN} is set`);
  });

  it("a billing name and an unlisted name together: the driver's one message names both", () => {
    const m = driverMsg({ env: { [KEY]: SECRET, [MADE_UP]: MARK } });
    expect(m).toContain(KEY);
    expect(m).toContain(MADE_UP);
  });

  it("the managed settings path keeps decision 54: set at all, blank too, is refused", () => {
    expect(msg({ env: { [MANAGED]: "" } })).toContain(MANAGED);
  });
});

// ================================================================== 59 (f): hostSpawn

describe("decision 59 (f): the SDK option hostSpawn is refused", () => {
  it("a function, any other value, a getter, an inherited and a non-enumerable one", () => {
    for (const hostSpawn of [() => undefined, "x", 1, {}, false, 0, ""]) {
      expect(msg({ hostSpawn }), typeof hostSpawn).toContain("hostSpawn");
    }
    const getter = {};
    Object.defineProperty(getter, "hostSpawn", { enumerable: true, get: () => () => undefined });
    expect(msgOf(bare(getter))).toContain("hostSpawn");
    expect(msgOf(bare(Object.create({ hostSpawn: () => undefined })))).toContain("hostSpawn");
    const hidden = {};
    Object.defineProperty(hidden, "hostSpawn", { enumerable: false, value: () => undefined });
    expect(msgOf(bare(hidden))).toContain("hostSpawn");
  });

  it("a hostSpawn whose read throws is refused as unreadable", () => {
    const o = {};
    Object.defineProperty(o, "hostSpawn", {
      enumerable: true,
      get: () => {
        throw new Error(SECRET);
      },
    });
    expect(msgOf(bare(o))).toContain("hostSpawn");
  });

  it("undefined and null are not set: proceeds", () => {
    expect(msg({ hostSpawn: undefined })).toBeUndefined();
    expect(msg({ hostSpawn: null })).toBeUndefined();
    expect(msg({})).toBeUndefined();
  });

  it("allowApiKey: true: not refused", () => {
    const o = { allowApiKey: true, hostSpawn: () => undefined, settingSources: [] };
    expect(() => assertPlanAuthOn(process.platform, o as AssertPlanAuthOptions)).not.toThrow();
  });
});

// ================================================================== 59 (a), (d): the child's env at the spawn

describe("decision 59 (a), (d): the spawn check builds the child's env from listed names only", () => {
  it("unlisted names are left out, own and inherited alike; listed ones pass as written", () => {
    const env = Object.assign(Object.create({ INHERITED: "i", LANG: "C" }), {
      PATH: "/bin",
      HOME: home,
      USERPROFILE: home,
      [MADE_UP]: MARK,
      BUN_OPTIONS: "--smol",
      NODE_OPTIONS: "--require x.cjs",
      U: undefined,
    });
    expect(childEnv(env)).toEqual(inHome({ PATH: "/bin", LANG: "C" }));
  });

  it("every value is text, read once", () => {
    let reads = 0;
    const env = inHome({ CLAUDE_CODE_ENTRYPOINT: 5 });
    Object.defineProperty(env, "TZ", {
      enumerable: true,
      get: () => {
        reads += 1;
        return reads === 1 ? "UTC" : "Asia/Kolkata";
      },
    });
    expect(childEnv(env)).toEqual(inHome({ CLAUDE_CODE_ENTRYPOINT: "5", TZ: "UTC" }));
    expect(reads).toBe(1);
  });

  it("a key with '=' is handed on under the name the child reads, with the value the child reads", () => {
    expect(childEnv(inHome({ "PATH=/bin": "x" }))).toEqual(inHome({ PATH: "/bin=x" }));
    expect(childEnv(inHome({ "BUN_OPTIONS=--smol": "x" }))).toEqual(inHome());
  });

  it("nameless keys are left out", () => {
    expect(childEnv(inHome({ "=": "a", "==": "b", "=C:": "C:\\x", "": "c" }))).toEqual(inHome());
  });

  it("win32: listed names in any ASCII case pass under the name as written; other platforms need the exact name", () => {
    const mixed = { Path: "/bin", SystemRoot: "C:\\Windows", userprofile: home, Home: home };
    expect(childEnv(mixed, "win32")).toEqual(mixed);
    expect(childEnv(inHome({ Path: "/bin" }), "linux")).toEqual(inHome());
  });

  it("win32: two spellings of one name give one entry; an own key wins over an inherited one, then sort order", () => {
    expect(childEnv(inHome({ Path: "b", PATH: "a" }), "win32")).toEqual(inHome({ PATH: "a" }));
    expect(childEnv(inHome({ PATH: "a", Path: "b" }), "win32")).toEqual(inHome({ PATH: "a" }));
    const planted = Object.assign(Object.create({ PATH: "planted" }), inHome({ Path: "mine" }));
    expect(childEnv(planted, "win32")).toEqual(inHome({ Path: "mine" }));
    expect(childEnv(inHome({ PATH: "a", Path: "b" }), "linux")).toEqual(inHome({ PATH: "a" }));
  });

  it("win32: a name with a letter outside ASCII is left out", () => {
    const kelvin = `LOGNAM${String.fromCodePoint(0x212a)}`; // not a listed name in any fold
    const dotless = `CLAUDE_CODE_ENTRYPO${String.fromCodePoint(0x131)}NT`; // JavaScript folds it onto a listed name
    expect(dotless.toUpperCase()).toBe("CLAUDE_CODE_ENTRYPOINT");
    expect(childEnv(inHome({ [kelvin]: "x", [dotless]: "y" }), "win32")).toEqual(inHome());
  });

  it("no env object: the names of process.env, filtered", () => {
    process.env[MADE_UP] = "1";
    const got = spawnCheck(process.platform, request({ env: undefined }), PLAIN).env as Record<string, string>;
    expect(Object.keys(got)).not.toContain(MADE_UP);
    expect(got.HOME ?? got.USERPROFILE).toBe(home);
  });
});

describe("decision 59 (c), (h) at the spawn: billing names", () => {
  it("a billing name set anywhere in the SDK's env object is refused, by name: own, inherited, any case, behind '='", () => {
    expect(spawnMsg(request({ env: inHome({ [KEY]: SECRET }) }))).toContain(KEY);
    expect(spawnMsg(request({ env: Object.assign(Object.create({ [TOKEN]: SECRET }), inHome()) }))).toContain(TOKEN);
    expect(spawnMsg(request({ env: inHome({ [`${KEY}=sk`]: "x" }) }))).toContain(KEY);
    expect(spawnMsg(request({ env: inHome({ anthropic_api_key: SECRET }) }), "win32")).toContain(KEY);
    expect(spawnMsg(request({ env: inHome({ anthropic_api_key: SECRET }) }), "linux")).toBeUndefined();
    expect(spawnMsg(request({ env: inHome({ [MANAGED]: "" }) }))).toContain(MANAGED);
  });

  it("win32: the wide fold stays for billing names (a letter JavaScript folds onto ASCII)", () => {
    const dotless = `ANTHROP${String.fromCodePoint(0x131)}C_API_KEY`;
    expect(dotless.toUpperCase()).toBe(KEY);
    expect(spawnMsg(request({ env: inHome({ [dotless]: SECRET }) }), "win32")).toContain(KEY);
  });

  // Round 8 (decision 61 b): the key of white space this test used is refused now; "" is the blank that is left out.
  it("(h) an empty billing name is left out of the child's env; an own empty one shadows an inherited key", () => {
    expect(childEnv(inHome({ [KEY]: "", [TOKEN]: "" }))).toEqual(inHome());
    expect(spawnMsg(request({ env: inHome({ [KEY]: "  " }) }))).toContain(`${KEY} is set`);
    const shadow = Object.assign(Object.create({ [KEY]: SECRET }), inHome({ [KEY]: "" }));
    expect(childEnv(shadow)).toEqual(inHome());
  });

  it("process.env plays no part: only the request's env reaches the child", () => {
    process.env[KEY] = SECRET;
    expect(Object.keys(spawnCheck(process.platform, request(), PLAIN).env as object)).not.toContain(KEY);
  });
});

// ================================================================== 59 (e), (i): the config files

describe("decision 59 (e), (i): primaryApiKey in the CLI's config files, read where the child reads them", () => {
  const key = JSON.stringify({ primaryApiKey: SECRET });
  const inConf = (conf: string) => inHome({ PATH: "/bin", CLAUDE_CONFIG_DIR: conf });

  it("<config dir>/.claude.json and the legacy <config dir>/.config.json", () => {
    for (const file of [".claude.json", ".config.json"]) {
      const conf = temp("conf");
      expect(spawnMsg(request({ env: inConf(conf) }))).toBeUndefined();
      put(join(conf, file), key);
      const m = spawnMsg(request({ env: inConf(conf) }));
      expect(m, file).toContain("primaryApiKey");
      expect(m, file).toContain(file);
    }
  });

  it("with a config dir in the child's env the home files are not the child's", () => {
    put(join(home, ".claude.json"), key);
    put(join(home, ".claude", ".config.json"), key);
    expect(spawnMsg(request({ env: inConf(temp("conf")) }))).toBeUndefined();
  });

  it("no config dir in the child's env: <home>/.claude.json and <home>/.claude/.config.json", () => {
    expect(spawnMsg(request())).toBeUndefined();
    put(join(home, ".claude.json"), key);
    expect(spawnMsg(request())).toContain("primaryApiKey");
    const other = temp("home2");
    put(join(other, ".claude", ".config.json"), key);
    expect(spawnMsg(request({ env: { PATH: "/bin", HOME: other, USERPROFILE: other } }))).toContain("primaryApiKey");
  });

  it("this process's CLAUDE_CONFIG_DIR is not the child's: only the request's env counts", () => {
    put(join(home, ".claude", ".claude.json"), key); // process.env.CLAUDE_CONFIG_DIR points here
    expect(spawnMsg(request())).toBeUndefined();
  });

  it("places the CLI does not read are not read: <home>/.claude/.claude.json, <home>/.config.json, backups", () => {
    put(join(home, ".claude", ".claude.json"), key);
    put(join(home, ".config.json"), key);
    put(join(home, ".claude", "backups", ".claude.json.backup.1700000000000"), key);
    put(join(home, ".claude.json.backup"), key);
    expect(spawnMsg(request())).toBeUndefined();
  });

  it("every home the child can resolve: HOME and USERPROFILE values; with neither, the home the OS gives (win32)", () => {
    const other = temp("home2");
    put(join(other, ".claude.json"), key);
    expect(spawnMsg(request({ env: { PATH: "/bin", HOME: other, USERPROFILE: home } }))).toContain("primaryApiKey");
    expect(spawnMsg(request({ env: { PATH: "/bin", HOME: home, USERPROFILE: other } }))).toContain("primaryApiKey");
    if (!win) return; // POSIX: with no HOME the child takes the passwd home, the account's real one
    put(join(home, ".claude.json"), key); // process.env.USERPROFILE is the temp home, which libuv hands the child
    expect(spawnMsg(request({ env: { PATH: "/bin" } }))).toContain("primaryApiKey");
  });

  it("a relative config dir is read against the spawn cwd", () => {
    const c = temp("cwd");
    put(join(c, "rel", ".claude.json"), key);
    expect(spawnMsg(request({ cwd: c, env: inConf("rel") }))).toContain("primaryApiKey");
  });

  it("a config dir under another spelling is read too (win32), and one planted beside the caller's own", () => {
    const conf = temp("conf");
    put(join(conf, ".claude.json"), key);
    expect(spawnMsg(request({ env: inHome({ claude_config_dir: conf }) }), "win32")).toContain("primaryApiKey");
    const planted = Object.assign(Object.create({ claude_config_dir: conf }), inConf(temp("clean")));
    expect(spawnMsg(request({ env: planted }), "win32"), "every candidate value is read").toContain("primaryApiKey");
  });

  it("(i) any value but a missing key or '' is refused: text, whitespace, numbers, true, objects, arrays, null, false", () => {
    for (const value of [SECRET, "  ", 12345, 0, true, false, null, { a: 1 }, ["k"]]) {
      const conf = temp("conf");
      put(join(conf, ".claude.json"), JSON.stringify({ primaryApiKey: value }));
      expect(spawnMsg(request({ env: inConf(conf) })), JSON.stringify(value)).toContain("primaryApiKey");
    }
  });

  it("no key, an empty key, a nested key, an empty file and JSON that is not an object go ahead", () => {
    for (const content of [
      "{}",
      JSON.stringify({ numStartups: 3, primaryApiKey: "", projects: {} }),
      JSON.stringify({ projects: { x: { primaryApiKey: SECRET } }, oauthAccount: { primaryApiKey: SECRET } }),
      "",
      "  \n",
      "[]",
      '"text"',
      "7",
      "null",
    ]) {
      const conf = temp("conf");
      put(join(conf, ".claude.json"), content);
      put(join(conf, ".config.json"), content);
      expect(spawnMsg(request({ env: inConf(conf) })), JSON.stringify(content)).toBeUndefined();
    }
  });

  it("a key written twice: the last one counts, as in the CLI; a UTF-8 BOM is read", () => {
    const conf = temp("conf");
    put(join(conf, ".claude.json"), `{"primaryApiKey":"","primaryApiKey":"${SECRET}"}`);
    expect(spawnMsg(request({ env: inConf(conf) }))).toContain("primaryApiKey");
    put(join(conf, ".claude.json"), `{"primaryApiKey":"${SECRET}","primaryApiKey":""}`);
    expect(spawnMsg(request({ env: inConf(conf) }))).toBeUndefined();
    put(join(conf, ".claude.json"), `${String.fromCodePoint(0xfeff)}${key}`);
    expect(spawnMsg(request({ env: inConf(conf) }))).toContain("primaryApiKey");
  });

  it("a file the check cannot parse is refused, naming the file: UTF-16, a trailing comma, comments, NUL bytes", () => {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(key, "utf16le")]);
    for (const [label, content] of [
      ["UTF-16LE", utf16],
      ["trailing comma", `{"primaryApiKey":"${SECRET}",}`],
      ["comment", `// c\n${key}`],
      ["NUL", `${String.fromCodePoint(0)}${key}`],
      ["two objects", `${key}${key}`],
    ] as const) {
      for (const file of [".claude.json", ".config.json"]) {
        const conf = temp("conf");
        put(join(conf, file), content);
        const m = spawnMsg(request({ env: inConf(conf) }));
        expect(m, `${label} ${file}`).toContain(file);
        expect(m, `${label} ${file}`).toContain("not UTF-8 JSON");
      }
    }
  }, 20_000);

  it("a config file that is a directory is no file", () => {
    const conf = temp("conf");
    mkdirSync(join(conf, ".config.json"), { recursive: true });
    mkdirSync(join(conf, ".claude.json"), { recursive: true });
    expect(spawnMsg(request({ env: inConf(conf) }))).toBeUndefined();
  });

  it("the first check does not read the config files (the spawn check knows the child's env)", () => {
    put(join(home, ".claude.json"), key);
    put(join(home, ".claude", ".claude.json"), key);
    expect(msg({})).toBeUndefined();
    expect(msg({ env: { PATH: "/bin", HOME: home, USERPROFILE: home } })).toBeUndefined();
  });
});

// ================================================================== proposed 59 (j), (k), (l)

describe("proposed 59 (j): a profile sign-in in the Anthropic profile store under the child's home", () => {
  const oidc = JSON.stringify({ authentication: { type: "oidc_federation" }, organization_id: "org" });

  it("configs/default.json or an active_config entry, in the Windows or the POSIX place: refused, naming the folder", () => {
    for (const store of [
      ["AppData", "Roaming", "Anthropic"],
      [".config", "anthropic"],
    ]) {
      for (const entry of [["configs", "default.json"], ["active_config"]]) {
        const h = temp("home");
        const dir = join(h, ...store);
        put(join(dir, ...entry), entry.length === 1 ? "work\n" : oidc);
        const m = spawnMsg(request({ env: { PATH: "/bin", HOME: h, USERPROFILE: h } }));
        expect(m, `${store.join("/")} ${entry.join("/")}`).toContain("profile");
        expect(m, `${store.join("/")} ${entry.join("/")}`).toContain(dir);
      }
    }
  });

  it("an empty store, or a profile that only ANTHROPIC_PROFILE could name, goes ahead", () => {
    const dir = join(home, "AppData", "Roaming", "Anthropic");
    mkdirSync(join(dir, "configs"), { recursive: true });
    mkdirSync(join(dir, "credentials"), { recursive: true });
    expect(spawnMsg(request())).toBeUndefined();
    put(join(dir, "configs", "work.json"), oidc);
    expect(spawnMsg(request())).toBeUndefined();
  });

  it("the store is looked for under every home of the child, also with a config dir set", () => {
    const other = temp("home2");
    put(join(other, ".config", "anthropic", "configs", "default.json"), oidc);
    const env = { PATH: "/bin", HOME: other, USERPROFILE: home, CLAUDE_CONFIG_DIR: temp("conf") };
    expect(spawnMsg(request({ env }))).toContain("profile");
  });
});

describe("proposed 59 (k), (l): homes and config dirs the child may resolve another way (win32)", () => {
  it("(k) a drive-relative config dir or home is refused", () => {
    expect(spawnMsg(request({ env: inHome({ CLAUDE_CONFIG_DIR: "D:cfg" }) }), "win32")).toContain("CLAUDE_CONFIG_DIR");
    expect(spawnMsg(request({ env: { PATH: "/bin", HOME: home, USERPROFILE: "C:home" } }), "win32")).toContain(
      "USERPROFILE",
    );
    expect(spawnMsg(request({ env: { PATH: "/bin", HOME: "z:h", USERPROFILE: home } }), "win32")).toContain("HOME");
    // Other platforms have no drives, and a drive followed by a slash is an ordinary absolute path. Both are
    // read as folders; the names here resolve under the temp cwd on every host.
    const c = temp("cwd");
    const drive = win ? c.slice(0, 2) : "C:";
    expect(spawnMsg(request({ cwd: c, env: inHome({ CLAUDE_CONFIG_DIR: `${drive}cfg` }) }), "linux")).toBeUndefined();
    expect(spawnMsg(request({ cwd: c, env: inHome({ CLAUDE_CONFIG_DIR: `${drive}cfg` }) }), "win32")).toContain(
      "CLAUDE_CONFIG_DIR",
    );
    expect(spawnMsg(request({ cwd: c, env: inHome({ CLAUDE_CONFIG_DIR: join(c, "none") }) }), "win32")).toBeUndefined();
  });

  it("(k) a drive-relative --settings path is refused, in the option and in the argv", () => {
    const c = temp("cwd");
    put(join(c, "s.json"), "{}");
    const drive = win ? c.slice(0, 2) : "C:";
    expect(msgOf({ settingSources: [], cwd: c, settings: "s.json" }, "win32")).toBeUndefined();
    expect(msgOf({ settingSources: [], cwd: c, settings: `${drive}s.json` }, "win32")).toContain("settings");
    const args = [
      ...["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--setting-sources="],
      `--settings=${drive}s.json`,
    ];
    expect(spawnMsg(request({ cwd: c, args }), "win32")).toContain("--settings");
  });

  it("(l) a USERPROFILE too short for Windows to take as a home is refused", () => {
    for (const short of ["h", "C:"]) {
      expect(spawnMsg(request({ env: { PATH: "/bin", HOME: home, USERPROFILE: short } }), "win32"), short).toContain(
        "USERPROFILE",
      );
    }
    expect(spawnMsg(request({ env: { PATH: "/bin", HOME: "h", USERPROFILE: home } }), "win32")).toBeUndefined();
    expect(spawnMsg(request({ env: { PATH: "/bin", HOME: home, USERPROFILE: "h" } }), "linux")).toBeUndefined();
  });
});

// ================================================================== the spelling of the config home

describe("round 6: the CLI spells its config home in Unicode form NFC, so the check reads both spellings", () => {
  const key = JSON.stringify({ primaryApiKey: SECRET });
  const composed = `t21-${String.fromCodePoint(0xe9)}`; // e with acute as one code point (NFC)
  const decomposed = `t21-e${String.fromCodePoint(0x301)}`; // e, then a combining acute (NFD)

  /**
   * Two folders whose names differ only in Unicode form; undefined where the file system takes them as one
   * (then there is nothing to tell apart, and nothing to test).
   */
  function twins(): { nfc: string; nfd: string } | undefined {
    const root = temp("spell");
    const nfc = join(root, composed);
    const nfd = join(root, decomposed);
    mkdirSync(nfc);
    if (existsSync(nfd)) return undefined;
    mkdirSync(nfd);
    return { nfc, nfd };
  }

  it("the two names are one name to the CLI and two folders to the file system", () => {
    expect(composed).not.toBe(decomposed);
    expect(decomposed.normalize("NFC")).toBe(composed);
  });

  it("a config dir named in the other spelling: the legacy config file in the NFC-named folder is read", () => {
    const t = twins();
    if (t === undefined) return;
    const env = inHome({ PATH: "/bin", CLAUDE_CONFIG_DIR: t.nfd });
    expect(spawnMsg(request({ env }))).toBeUndefined();
    put(join(t.nfc, ".config.json"), key);
    expect(spawnMsg(request({ env }))).toContain("primaryApiKey");
  });

  it("a config dir named in the other spelling: the user settings in the NFC-named folder are read", () => {
    const t = twins();
    if (t === undefined) return;
    put(join(t.nfc, "settings.json"), JSON.stringify({ apiKeyHelper: "t21-r6-helper.sh" }));
    const args = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"];
    const env = inHome({ PATH: "/bin", CLAUDE_CONFIG_DIR: t.nfd });
    expect(spawnMsg(request({ env, args: [...args, "--setting-sources=user"] }))).toContain("apiKeyHelper");
    expect(spawnMsg(request({ env, args: [...args, "--setting-sources="] }))).toBeUndefined();
    // The first check reads the user settings by the same places.
    expect(msg({ settingSources: ["user"], env: { CLAUDE_CONFIG_DIR: t.nfd } })).toContain("apiKeyHelper");
  });

  it("a home named in the other spelling: the legacy config file under the NFC-named home is read", () => {
    const t = twins();
    if (t === undefined) return;
    const env = { PATH: "/bin", HOME: t.nfd, USERPROFILE: t.nfd };
    expect(spawnMsg(request({ env }))).toBeUndefined();
    put(join(t.nfc, ".claude", ".config.json"), key);
    expect(spawnMsg(request({ env }))).toContain("primaryApiKey");
  });
});

// ================================================================== settings env blocks that move the config

describe("round 6: a settings env block may not move where the child reads its config (proposed 59 m)", () => {
  const SDK_ARGS = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"];

  it("options.settings with an env block that sets the config dir, a home or a profile store name: refused, naming it", () => {
    for (const name of [
      "CLAUDE_CONFIG_DIR",
      "HOME",
      "USERPROFILE",
      "ANTHROPIC_CONFIG_DIR",
      "APPDATA",
      "XDG_CONFIG_HOME",
    ]) {
      const m = msg({ settings: { env: { [name]: join(temp("other"), MARK) } } });
      expect(m, name).toContain(name);
      expect(m, name).toContain("env in options.settings");
    }
  });

  it("set at all counts: a blank value too (the CLI then takes its cwd as the config home)", () => {
    expect(msg({ settings: { env: { CLAUDE_CONFIG_DIR: "" } } })).toContain("CLAUDE_CONFIG_DIR");
    expect(msg({ settings: JSON.stringify({ env: { CLAUDE_CONFIG_DIR: null } }) })).toContain("CLAUDE_CONFIG_DIR");
  });

  it("win32 folds the name's case; other platforms do not", () => {
    const settings = { env: { claude_config_dir: temp("other") } };
    expect(msg({ settings }, "win32")).toContain("CLAUDE_CONFIG_DIR");
    // Round 7 (decision 60): under linux rules the lower-case key is another name, which is not on SAFE_ENV_NAMES,
    // so it no longer goes ahead; it is refused as an unlisted name, not as a name that moves the config.
    const linux = msg({ settings }, "linux");
    expect(linux).toContain("sets claude_config_dir,");
    expect(linux).not.toContain("it moves where the child reads its config");
  });

  it("a user settings file with such a block is refused when the user source is read, by both checks", () => {
    put(join(home, ".claude", "settings.json"), JSON.stringify({ env: { CLAUDE_CONFIG_DIR: temp("other") } }));
    expect(msg({ settingSources: ["user"] })).toContain("CLAUDE_CONFIG_DIR");
    expect(msg({ settingSources: [] })).toBeUndefined();
    const env = inHome({ PATH: "/bin", CLAUDE_CONFIG_DIR: join(home, ".claude") });
    expect(spawnMsg(request({ env, args: [...SDK_ARGS, "--setting-sources=user"] }))).toContain("CLAUDE_CONFIG_DIR");
    expect(spawnMsg(request({ env, args: [...SDK_ARGS, "--setting-sources="] }))).toBeUndefined();
  });

  it("the --settings value in the child's argv is judged the same way", () => {
    const flag = `--settings=${JSON.stringify({ env: { ANTHROPIC_CONFIG_DIR: "x" } })}`;
    expect(spawnMsg(request({ args: [...SDK_ARGS, "--setting-sources=", flag] }))).toContain("ANTHROPIC_CONFIG_DIR");
  });

  // Round 7 (decision 60) replaces "other names in an env block still go ahead (decision 54 is a list of billing
  // names)": only listed names go ahead now. The names this test let through before are refused by name.
  it("other listed names in an env block go ahead; a name off the list no longer does (decision 60)", () => {
    expect(msg({ settings: { env: { PATH: "/bin", TEMP: "t" } } })).toBeUndefined();
    for (const name of ["FOO", "ANTHROPIC_MODEL", "DISABLE_TELEMETRY"]) {
      expect(msg({ settings: { env: { [name]: "1", PATH: "/bin" } } }), name).toContain(`sets ${name},`);
    }
  });
});

// ================================================================== what the check itself rests on

describe("round 6: the lists the check reads cannot be changed by code in the process", () => {
  it("PLAN_AUTH_VARS is frozen: it cannot be emptied, and the check still refuses its names", () => {
    expect(Object.isFrozen(PLAN_AUTH_VARS)).toBe(true);
    const list = PLAN_AUTH_VARS as string[];
    expect(() => {
      list.length = 0;
    }).toThrow(TypeError);
    expect(() => list.splice(0)).toThrow(TypeError);
    expect(PLAN_AUTH_VARS).toContain(KEY);
    expect(msg({ env: { [KEY]: SECRET } })).toContain(KEY);
    expect(msg({ settings: { env: { [TOKEN]: SECRET } } })).toContain(TOKEN);
  });
});

describe("round 6: a settings or config file that is not a regular file", () => {
  /** A named pipe at `path`; false where the host cannot make one (Windows). Reading one blocks until it is written. */
  function fifo(path: string): boolean {
    if (win) return false;
    mkdirSync(dirname(path), { recursive: true });
    return spawnSync("mkfifo", [path]).status === 0;
  }

  it("a pipe in the place of .claude.json is refused, not read (reading it would block the check for ever)", () => {
    const conf = temp("conf");
    if (!fifo(join(conf, ".claude.json"))) return; // POSIX only: Windows has no pipe a folder can hold
    const m = spawnMsg(request({ env: inHome({ PATH: "/bin", CLAUDE_CONFIG_DIR: conf }) }));
    expect(m).toContain(".claude.json");
    expect(m).toContain("not UTF-8 JSON");
  }, 10_000);

  it("a pipe in the place of a settings file is refused, not read", () => {
    const c = temp("cwd");
    if (!fifo(join(c, ".claude", "settings.json"))) return; // POSIX only
    expect(msg({ cwd: c, settingSources: ["project"] })).toContain("settings.json");
  }, 10_000);

  it("a folder in the place of a file is still no file", () => {
    const c = temp("cwd");
    mkdirSync(join(c, ".claude", "settings.json"), { recursive: true });
    expect(msg({ cwd: c, settingSources: ["project"] })).toBeUndefined();
  });
});
