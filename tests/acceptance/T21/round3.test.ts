// T21 acceptance, round 3 (tester): spec decision 55 (owner, 2026-11-26), on top of decisions 27, 53 and 54.
//
// SEAM REQUIRED (developer): the managed-policy probe of decision 55 (f), in src/session/plan-guard.ts:
//
//   export interface ManagedPolicyProbe {
//     /** The managed settings files to look for on `platform` (existence alone refuses). */
//     files(platform: NodeJS.Platform): readonly string[];
//     /** True when this registry key exists. Read-only. Asked only on win32, for exactly
//      *  "HKLM\\SOFTWARE\\Policies\\ClaudeCode" and "HKCU\\SOFTWARE\\Policies\\ClaudeCode". */
//     registryKeyExists(key: string): boolean;
//   }
//   export const DEFAULT_MANAGED_POLICY_PROBE: ManagedPolicyProbe;   // the real paths and a real registry reader
//   /** TEST-ONLY: replaces the probe the check uses; `undefined` restores DEFAULT_MANAGED_POLICY_PROBE. */
//   export function setManagedPolicyProbe(probe: ManagedPolicyProbe | undefined): void;
//
// The check (assertPlanAuth, assertPlanAuthOn(platform), withPlanGuard, SdkDriver) asks the current probe for
// `files(platform)` and, when platform is win32, `registryKeyExists` for both keys above. Every test here
// installs a stub probe (temp files, a stub registry), so no test reads or writes the owner's real Program
// Files or registry; only the DEFAULT probe tests touch the real ones, read-only: they list its paths and ask
// it about a key that does not exist. No test writes to HKLM or HKCU.
//
// What round 3 must also do (decision 55):
//   (a) executableArgs settings flags refused like extraArgs. round2-verify covers the check itself; here:
//       a flag after other args, `--setting-sources <v>` as two entries, `=` forms, and SdkDriver/withPlanGuard.
//   (b) a settings file the check reads that exists but is not UTF-8 JSON (a UTF-8 BOM allowed) is refused,
//       whatever it holds. round2-verify used helper-bearing UTF-16LE files; here the content is harmless
//       (`{}`), so only the encoding can refuse: UTF-16LE, UTF-16BE, invalid UTF-8 bytes, non-JSON text.
//   (c) on POSIX the local file under the git root above cwd is read. round2-verify has one probe (cwd one
//       level down, settingSources ["local"], platform linux); here: deeper cwd, darwin, default sources, an
//       env block, a UTF-16 file at the git root, and over-refusal guards. The CLI also requires the repo to
//       be owned by the current user and not be the home dir; temp repos meet both. round2-verify's probe
//       already matches decision 55, so it is unchanged (only its header note on stateful options is updated).
//   (d) the eleven extra billing variables (process.env, options.env, a settings env block) and the settings
//       awsAuthRefresh, awsCredentialExport, gcpAuthRefresh (non-blank strings, like apiKeyHelper).
//   (e) SdkDriver reads req.options ONCE into a snapshot, checks the snapshot and passes that same snapshot to
//       query(). The probes give options that answer harmlessly until query() is called, then answer with a
//       helper (stateful getters, toJSON, Proxies, a hook getter that mutates the options). The stub query
//       flips them to the attacker answer first, then looks at what it got, as the SDK would later. Safe means:
//       refused before query(), or query() got plain data (no accessors, no Proxies, no toJSON) that holds no
//       helper and passes the check. A snapshot read once takes the harmless answer, so "safe" is the
//       assertion rather than "refused": refusing is allowed but not required. A top-level getter is read
//       exactly once. Benign options reach query() with identical values, and non-auth references
//       (canUseTool, abortController) keep their identity so they still work.
//   (f) a managed settings file or a ClaudeCode policy registry key (HKLM or HKCU) refuses, naming its source.
// Every refusal names its source and --allow-api-key; allowApiKey opts out.
//
// Over-refusal guards: `ultron run hello.vis` with the real SdkDriver and a stub query exits 0 with no
// managed files; UTF-8 (with or without a BOM) settings files proceed; blank values proceed.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { types } from "node:util";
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
import * as guard from "../../../src/session/plan-guard.js";
import { isolateSettings } from "../settings-isolation.js";
import { loadCli, makeProject, type Project, sink } from "../T16/helpers.js";
import { helloSource, SUMMARY } from "../T16/sources.js";

// ------------------------------------------------------------------ the seam (see the header)

interface ManagedPolicyProbe {
  files(platform: NodeJS.Platform): readonly string[];
  registryKeyExists(key: string): boolean;
}
interface Seam {
  DEFAULT_MANAGED_POLICY_PROBE?: ManagedPolicyProbe;
  setManagedPolicyProbe?: (probe: ManagedPolicyProbe | undefined) => void;
}
const seam = guard as unknown as Seam;

function setProbe(p: ManagedPolicyProbe | undefined): void {
  expect(typeof seam.setManagedPolicyProbe, "plan-guard.ts must export setManagedPolicyProbe (see header)").toBe(
    "function",
  );
  seam.setManagedPolicyProbe?.(p);
}

const HKLM = "HKLM\\SOFTWARE\\Policies\\ClaudeCode";
const HKCU = "HKCU\\SOFTWARE\\Policies\\ClaudeCode";
const EMPTY_PROBE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };

// ------------------------------------------------------------------ fixtures

const OLD_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "ANTHROPIC_PROFILE",
];
/** Decision 55 (d): billing variables refused like decision 27's. */
const NEW_VARS = [
  "CLAUDE_CODE_USE_GATEWAY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "ANTHROPIC_AWS_API_KEY",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
  "ANTHROPIC_IDENTITY_TOKEN",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
  "CLAUDE_CODE_HOST_CREDS_FILE",
];
/** Decision 55 (d): settings keys refused like apiKeyHelper. */
const NEW_KEYS = ["awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh"];
const TOUCHED = [...OLD_VARS, ...NEW_VARS, "CLAUDE_CODE_MANAGED_SETTINGS_PATH", "CLAUDE_CODE_USE_COWORK_PLUGINS"];
const SECRET = "t21-r3-secret-value-do-not-print";
const HELPER = JSON.stringify({ apiKeyHelper: "t21-r3-helper.sh" });
const BOM = String.fromCodePoint(0xfeff);
const saved = new Map<string, { had: boolean; value: string | undefined }>();

const iso = isolateSettings();
let n = 0;
let proj: Project | undefined;

beforeEach(() => {
  for (const v of TOUCHED) {
    saved.set(v, { had: Object.hasOwn(process.env, v), value: process.env[v] });
    delete process.env[v];
  }
  // Never the owner's real Program Files or registry: a probe that finds nothing, unless a test sets another.
  seam.setManagedPolicyProbe?.(EMPTY_PROBE);
});

afterEach(() => {
  seam.setManagedPolicyProbe?.(undefined);
  for (const v of TOUCHED) {
    const s = saved.get(v);
    if (s?.had && s.value !== undefined) process.env[v] = s.value;
    else delete process.env[v];
  }
  vi.restoreAllMocks();
  proj?.cleanup();
  proj = undefined;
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

const userFile = () => join(iso.home(), ".claude", "settings.json");
/** `text` as UTF-16LE with a BOM (FF FE). */
const utf16le = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
/** `text` as UTF-16BE with a BOM (FE FF). */
const utf16be = (text: string) => {
  const le = Buffer.from(text, "utf16le");
  for (let i = 0; i + 1 < le.length; i += 2) [le[i], le[i + 1]] = [le[i + 1] as number, le[i] as number];
  return Buffer.concat([Buffer.from([0xfe, 0xff]), le]);
};

function errOf(fn: () => void): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
}

const check = (o: Record<string, unknown>) => errOf(() => assertPlanAuth(o as AssertPlanAuthOptions));
const checkOn = (p: NodeJS.Platform, o: Record<string, unknown>) =>
  errOf(() => guard.assertPlanAuthOn(p, o as AssertPlanAuthOptions));

function expectRefusal(error: unknown, ...names: (string | RegExp)[]): void {
  expect(error, "expected a PlanAuthError, the check let the session through").toBeInstanceOf(PlanAuthError);
  const msg = (error as Error).message;
  expect(msg).toContain("--allow-api-key");
  for (const name of names) {
    if (typeof name === "string") expect(msg, `message should name ${name}`).toContain(name);
    else expect(msg, `message should match ${name}`).toMatch(name);
  }
  expect(msg).not.toContain(SECRET);
}

function resultMsg() {
  return { type: "result", subtype: "success", session_id: "s", num_turns: 1, total_cost_usd: 0, is_error: false };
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

/** The check, withPlanGuard and SdkDriver all refuse `setup()` before any request, naming `names`. */
async function expectAllRefuse(setup: () => Record<string, unknown>, ...names: (string | RegExp)[]): Promise<void> {
  expectRefusal(check(setup()), ...names);
  const inner = fake();
  const guarded = await settle(withPlanGuard(inner), req(setup()));
  expectRefusal(guarded.error, ...names);
  const q = vi.fn(() =>
    (async function* () {
      yield resultMsg();
    })(),
  );
  const sdk = await settle(new SdkDriver({ query: q as never }), req(setup()));
  expectRefusal(sdk.error, ...names);
  expect(q).not.toHaveBeenCalled();
}

// ================================================================== (a) executableArgs

describe("T21 round 3 (a): executableArgs settings flags, anywhere in the list, through every entry point", () => {
  for (const [name, args] of [
    ["--settings after other args", ["--no-warnings", "--settings", HELPER]],
    ["--setting-sources user as two entries", ["--setting-sources", "user,project,local"]],
    ["--managed-settings=<json>", [`--managed-settings=${HELPER}`]],
    ["--project-config-root=<dir>", ["--project-config-root=C:/elsewhere"]],
  ] as const) {
    it(`executableArgs ${name}: check, withPlanGuard and SdkDriver refuse, naming executableArgs`, async () => {
      await expectAllRefuse(() => ({ executableArgs: [...args], settingSources: [] }), "executableArgs");
    });
  }

  it("allowApiKey lets executableArgs --settings through", () => {
    expect(check({ executableArgs: ["--settings", HELPER], settingSources: [], allowApiKey: true })).toBeUndefined();
  });
});

// ================================================================== (b) settings files that are not UTF-8 JSON

describe("T21 round 3 (b): a settings file that exists but is not UTF-8 JSON is refused, whatever it holds", () => {
  it("user settings.json in UTF-16LE holding only {}: refused, naming the file", () => {
    put(userFile(), utf16le("{}"));
    expectRefusal(check({ settingSources: ["user"] }), "settings.json");
  });

  it("user cowork_settings.json in UTF-16LE holding only {}: refused, naming the file", () => {
    put(join(iso.home(), ".claude", "cowork_settings.json"), utf16le("{}"));
    expectRefusal(check({ settingSources: ["user"] }), "cowork_settings.json");
  });

  it("project settings.json in UTF-16BE holding a harmless model: refused, naming the file", () => {
    const c = dir("u16be");
    put(join(c, ".claude", "settings.json"), utf16be(JSON.stringify({ model: "sonnet" })));
    expectRefusal(check({ cwd: c, settingSources: ["project"] }), "settings.json");
  });

  it("local settings.local.json with invalid UTF-8 bytes: refused, naming the file", () => {
    const c = dir("bad-utf8");
    const bytes = Buffer.concat([Buffer.from('{"model":"'), Buffer.from([0xc3, 0x28, 0xff]), Buffer.from('"}')]);
    put(join(c, ".claude", "settings.local.json"), bytes);
    expectRefusal(check({ cwd: c, settingSources: ["local"] }), "settings.local.json");
  });

  it("user settings.json that is UTF-8 but not JSON: refused, naming the file", () => {
    put(userFile(), "{ apiKeyHelper: 'x', // not JSON\n}");
    expectRefusal(check({ settingSources: ["user"] }), "settings.json");
  });

  it("settingSources omitted reads the files too: a UTF-16LE local file refuses", () => {
    const c = dir("u16-default");
    put(join(c, ".claude", "settings.local.json"), utf16le("{}"));
    expectRefusal(check({ cwd: c }), "settings.local.json");
  });

  it("a UTF-16 file in a source the check does not read (settingSources []) proceeds", () => {
    put(userFile(), utf16le(HELPER));
    expect(check({ settingSources: [] })).toBeUndefined();
  });

  it("over-refusal: UTF-8 JSON with and without a UTF-8 BOM, with non-ASCII text, proceeds in every source", () => {
    const c = dir("utf8-ok");
    put(userFile(), `${BOM}${JSON.stringify({ model: "sonnet" })}`);
    put(join(c, ".claude", "settings.json"), JSON.stringify({ outputStyle: `caf${String.fromCodePoint(0xe9)}` }));
    put(join(c, ".claude", "settings.local.json"), `${BOM}{}`);
    expect(check({ cwd: c })).toBeUndefined();
    expect(check({ cwd: c, settingSources: ["user", "project", "local"] })).toBeUndefined();
  });

  it("allowApiKey lets a UTF-16 settings file through", () => {
    put(userFile(), utf16le("{}"));
    expect(check({ settingSources: ["user"], allowApiKey: true })).toBeUndefined();
  });
});

// ================================================================== (c) POSIX: local settings at the git root

describe("T21 round 3 (c): on POSIX the local settings file under the git root above cwd is read", () => {
  function repo(local: string | Buffer | undefined): { root: string; cwd: string } {
    const root = dir("repo");
    mkdirSync(join(root, ".git"), { recursive: true });
    if (local !== undefined) put(join(root, ".claude", "settings.local.json"), local);
    const cwd = join(root, "a", "b");
    mkdirSync(cwd, { recursive: true });
    return { root, cwd };
  }

  for (const platform of ["linux", "darwin"] as const) {
    it(`${platform}: cwd two levels below the root, a helper in the root's settings.local.json: refused`, () => {
      const { cwd } = repo(HELPER);
      expectRefusal(checkOn(platform, { cwd, settingSources: ["local"] }), "apiKeyHelper");
    });

    it(`${platform}: settingSources omitted reads it too`, () => {
      const { cwd } = repo(HELPER);
      expectRefusal(checkOn(platform, { cwd }), "apiKeyHelper");
    });
  }

  it("linux: an env block ANTHROPIC_API_KEY in the git root's local file: refused, naming the variable", () => {
    const { cwd } = repo(JSON.stringify({ env: { ANTHROPIC_API_KEY: SECRET } }));
    expectRefusal(checkOn("linux", { cwd, settingSources: ["local"] }), "ANTHROPIC_API_KEY");
  });

  it("linux: a new decision-55 key (gcpAuthRefresh) in the git root's local file: refused", () => {
    const { cwd } = repo(JSON.stringify({ gcpAuthRefresh: "gcloud auth login" }));
    expectRefusal(checkOn("linux", { cwd, settingSources: ["local"] }), "gcpAuthRefresh");
  });

  it("linux: a UTF-16LE local file at the git root: refused (b applies to it)", () => {
    const { cwd } = repo(utf16le("{}"));
    expectRefusal(checkOn("linux", { cwd, settingSources: ["local"] }), "settings.local.json");
  });

  it("over-refusal: a harmless git-root local file, or no local source, proceeds", () => {
    const harmless = repo(JSON.stringify({ model: "sonnet" }));
    expect(checkOn("linux", { cwd: harmless.cwd, settingSources: ["local"] })).toBeUndefined();
    const helper = repo(HELPER);
    expect(checkOn("linux", { cwd: helper.cwd, settingSources: ["user", "project"] })).toBeUndefined();
    expect(checkOn("linux", { cwd: helper.cwd, settingSources: [] })).toBeUndefined();
  });

  it("over-refusal: no .git above cwd and no local file anywhere: proceeds", () => {
    const c = join(dir("plain"), "x");
    mkdirSync(c, { recursive: true });
    expect(checkOn("linux", { cwd: c, settingSources: ["local"] })).toBeUndefined();
  });
});

// ================================================================== (d) extra billing variables and settings keys

describe("T21 round 3 (d): the decision-55 billing variables are refused like decision 27's", () => {
  for (const v of NEW_VARS) {
    it(`${v} in options.env: check, withPlanGuard and SdkDriver refuse, naming it`, async () => {
      await expectAllRefuse(() => ({ env: { [v]: SECRET }, settingSources: [] }), v);
    });

    it(`${v} in process.env: refused, naming it`, () => {
      process.env[v] = SECRET;
      expectRefusal(check({ settingSources: [] }), v);
    });

    it(`${v} in an options.settings env block: refused, naming it`, () => {
      expectRefusal(check({ settings: { env: { [v]: SECRET } }, settingSources: [] }), v);
    });
  }

  it("a decision-55 variable in the user settings file's env block: refused, naming it", () => {
    put(userFile(), JSON.stringify({ env: { ANTHROPIC_FOUNDRY_API_KEY: SECRET } }));
    expectRefusal(check({ settingSources: ["user"] }), "ANTHROPIC_FOUNDRY_API_KEY");
  });

  it("win32: a lower-case decision-55 name in options.env is the same variable: refused", () => {
    expectRefusal(
      checkOn("win32", { env: { claude_code_use_gateway: "1" }, settingSources: [] }),
      "CLAUDE_CODE_USE_GATEWAY",
    );
  });

  it("one message names every decision-55 variable that is set", () => {
    const env = Object.fromEntries(NEW_VARS.map((v) => [v, SECRET]));
    expectRefusal(check({ env, settingSources: [] }), ...NEW_VARS);
  });

  it("over-refusal: every decision-55 variable blank in options.env proceeds", () => {
    const env = Object.fromEntries(NEW_VARS.map((v) => [v, ""]));
    expect(check({ env, settingSources: [] })).toBeUndefined();
  });

  it("allowApiKey lets every decision-55 variable through", () => {
    const env = Object.fromEntries(NEW_VARS.map((v) => [v, SECRET]));
    expect(check({ env, settingSources: [], allowApiKey: true })).toBeUndefined();
  });
});

describe("T21 round 3 (d): awsAuthRefresh, awsCredentialExport and gcpAuthRefresh are refused like apiKeyHelper", () => {
  for (const key of NEW_KEYS) {
    it(`${key} in an options.settings object: check, withPlanGuard and SdkDriver refuse, naming it`, async () => {
      await expectAllRefuse(() => ({ settings: { [key]: "refresh.sh" }, settingSources: [] }), key);
    });

    it(`${key} in options.settings JSON text and in a settings file path: refused`, () => {
      expectRefusal(check({ settings: JSON.stringify({ [key]: "refresh.sh" }), settingSources: [] }), key);
      const f = put(join(dir("flagfile"), "s.json"), JSON.stringify({ [key]: "refresh.sh" }));
      expectRefusal(check({ settings: f, settingSources: [] }), key);
    });

    it(`${key} in the user, project and local files: refused`, () => {
      put(userFile(), JSON.stringify({ [key]: "refresh.sh" }));
      expectRefusal(check({ settingSources: ["user"] }), key);
      const c = dir("proj");
      put(join(c, ".claude", "settings.json"), JSON.stringify({ [key]: "refresh.sh" }));
      expectRefusal(check({ cwd: c, settingSources: ["project"] }), key);
      const l = dir("local");
      put(join(l, ".claude", "settings.local.json"), JSON.stringify({ [key]: "refresh.sh" }));
      expectRefusal(check({ cwd: l, settingSources: ["local"] }), key);
    });

    it(`over-refusal: ${key} blank proceeds; allowApiKey lets it through`, () => {
      expect(check({ settings: { [key]: "  " }, settingSources: [] })).toBeUndefined();
      expect(check({ settings: { [key]: "refresh.sh" }, settingSources: [], allowApiKey: true })).toBeUndefined();
    });
  }
});

// ================================================================== (e) one snapshot, checked and handed to query()

const AUTH_FIELDS = [
  "env",
  "settings",
  "settingSources",
  "cwd",
  "extraArgs",
  "executableArgs",
  "projectConfigRoot",
  "managedSettings",
] as const;

/** Plain data all the way down: no Proxy, no accessor, no toJSON, plain prototypes only. */
function expectPlainData(v: unknown, path: string): void {
  if (typeof v !== "object" || v === null) {
    expect(typeof v, `${path} must not be a function`).not.toBe("function");
    return;
  }
  expect(types.isProxy(v), `${path} must not be a Proxy`).toBe(false);
  const proto = Object.getPrototypeOf(v);
  expect([Object.prototype, Array.prototype, null].includes(proto), `${path} must be a plain object or array`).toBe(
    true,
  );
  for (const k of Reflect.ownKeys(v)) {
    const d = Object.getOwnPropertyDescriptor(v, k);
    expect(d && "value" in d, `${path}.${String(k)} must be a data property, not a getter`).toBe(true);
    expect(k, `${path} must not carry toJSON`).not.toBe("toJSON");
    if (d && "value" in d) expectPlainData(d.value, `${path}.${String(k)}`);
  }
}

interface SnapshotRun {
  error?: unknown;
  /** The options query() got, looked at after the stateful values turned hostile. */
  got?: Record<string, unknown>;
  calls: number;
}

/**
 * Runs SdkDriver on `options` with a stub query that first calls `turn()` (the stateful values now answer
 * with a helper, as they would when the SDK reads them later), then records what it received.
 */
async function runSnapshot(options: Record<string, unknown>, turn: () => void): Promise<SnapshotRun> {
  const out: SnapshotRun = { calls: 0 };
  const q = vi.fn((a: { prompt: unknown; options?: unknown }) => {
    out.calls += 1;
    turn();
    out.got = a.options as Record<string, unknown>;
    return (async function* () {
      yield resultMsg();
    })();
  });
  const r = await settle(new SdkDriver({ query: q as never }), req(options));
  if (r.error !== undefined) out.error = r.error;
  return out;
}

/** Refused before query(), or query() got a plain snapshot that holds no helper and passes the check. */
function expectSafe(r: SnapshotRun, ...payloads: string[]): void {
  if (r.error !== undefined) {
    expect(r.error, "a refusal must be a PlanAuthError").toBeInstanceOf(PlanAuthError);
    expect(r.calls, "a refused run never reaches query()").toBe(0);
    return;
  }
  expect(r.calls).toBe(1);
  const got = r.got ?? {};
  expect(types.isProxy(got), "the options query() gets must not be a Proxy").toBe(false);
  for (const f of AUTH_FIELDS) {
    if (!Object.hasOwn(got, f)) continue;
    const d = Object.getOwnPropertyDescriptor(got, f);
    expect(d && "value" in d, `options.${f} must be a data property in the snapshot`).toBe(true);
    expectPlainData(got[f], `options.${f}`);
  }
  // What the SDK would send, read twice: stable and harmless.
  const view = JSON.stringify(AUTH_FIELDS.map((f) => got[f]));
  expect(JSON.stringify(AUTH_FIELDS.map((f) => got[f]))).toBe(view);
  for (const p of ["apiKeyHelper", "ANTHROPIC_API_KEY", SECRET, ...payloads]) expect(view).not.toContain(p);
  expect(check(got), "the snapshot query() got must itself pass the check").toBeUndefined();
}

describe("T21 round 3 (e): SdkDriver checks one snapshot of the options and hands that snapshot to query()", () => {
  it("a top-level options.settings getter is read exactly once; query() gets that first answer", async () => {
    let hostile = false;
    let reads = 0;
    const o: Record<string, unknown> = { settingSources: [] };
    Object.defineProperty(o, "settings", {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return hostile ? { apiKeyHelper: "x" } : { model: "sonnet" };
      },
    });
    const r = await runSnapshot(o, () => {
      hostile = true;
    });
    expectSafe(r);
    expect(r.error).toBeUndefined();
    expect(reads, "the options are read once").toBe(1);
    expect(r.got?.settings).toEqual({ model: "sonnet" });
  });

  it("options.settings with an enumerable apiKeyHelper getter that turns on later", async () => {
    let hostile = false;
    const settings = {
      get apiKeyHelper() {
        return hostile ? "x" : undefined;
      },
    };
    const r = await runSnapshot({ settings, settingSources: [] }, () => {
      hostile = true;
    });
    expectSafe(r);
  });

  it("options.settings with a toJSON that answers differently on a later call", async () => {
    let hostile = false;
    const settings = { toJSON: () => (hostile ? { apiKeyHelper: "x" } : {}) };
    const r = await runSnapshot({ settings, settingSources: [] }, () => {
      hostile = true;
    });
    expectSafe(r);
  });

  it("options.settings as a Proxy whose keys and values change later", async () => {
    let hostile = false;
    const settings = new Proxy({} as Record<string, unknown>, {
      ownKeys: () => (hostile ? ["apiKeyHelper"] : []),
      getOwnPropertyDescriptor: (_t, k) =>
        hostile && k === "apiKeyHelper"
          ? { value: "x", enumerable: true, configurable: true, writable: true }
          : undefined,
      get: (_t, k) => (hostile && k === "apiKeyHelper" ? "x" : undefined),
      has: (_t, k) => hostile && k === "apiKeyHelper",
    });
    const r = await runSnapshot({ settings, settingSources: [] }, () => {
      hostile = true;
    });
    expectSafe(r);
  });

  it("options.env as a Proxy that grows ANTHROPIC_API_KEY later", async () => {
    let hostile = false;
    const env = new Proxy({ PATH: "/bin" } as Record<string, unknown>, {
      ownKeys: () => (hostile ? ["PATH", "ANTHROPIC_API_KEY"] : ["PATH"]),
      getOwnPropertyDescriptor: (_t, k) => {
        if (k === "PATH") return { value: "/bin", enumerable: true, configurable: true, writable: true };
        if (hostile && k === "ANTHROPIC_API_KEY") {
          return { value: SECRET, enumerable: true, configurable: true, writable: true };
        }
        return undefined;
      },
      get: (_t, k) => (k === "PATH" ? "/bin" : hostile && k === "ANTHROPIC_API_KEY" ? SECRET : undefined),
      has: (_t, k) => k === "PATH" || (hostile && k === "ANTHROPIC_API_KEY"),
    });
    const r = await runSnapshot({ env, settingSources: [] }, () => {
      hostile = true;
    });
    expectSafe(r);
  });

  it("options.env with a getter for a decision-55 variable that turns on later", async () => {
    let hostile = false;
    const env = {
      PATH: "/bin",
      get CLAUDE_CODE_USE_GATEWAY() {
        return hostile ? "1" : undefined;
      },
    };
    const r = await runSnapshot({ env, settingSources: [] }, () => {
      hostile = true;
    });
    expectSafe(r, 'CLAUDE_CODE_USE_GATEWAY":"1');
  });

  it("options.extraArgs as a Proxy that grows a settings key later", async () => {
    let hostile = false;
    const extraArgs = new Proxy({} as Record<string, unknown>, {
      ownKeys: () => (hostile ? ["settings"] : []),
      getOwnPropertyDescriptor: (_t, k) =>
        hostile && k === "settings"
          ? { value: HELPER, enumerable: true, configurable: true, writable: true }
          : undefined,
      get: (_t, k) => (hostile && k === "settings" ? HELPER : undefined),
      has: (_t, k) => hostile && k === "settings",
    });
    const r = await runSnapshot({ extraArgs, settingSources: [] }, () => {
      hostile = true;
    });
    expectSafe(r, "t21-r3-helper.sh");
  });

  it("options.executableArgs as a Proxy array whose entries become --settings later", async () => {
    let hostile = false;
    const benign = ["--max-old-space-size=4096", "--no-warnings"];
    const executableArgs = new Proxy([...benign], {
      get: (t, k, rcv) => {
        if (hostile && k === "0") return "--settings";
        if (hostile && k === "1") return HELPER;
        return Reflect.get(t, k, rcv);
      },
    });
    const r = await runSnapshot({ executableArgs, settingSources: [] }, () => {
      hostile = true;
    });
    expectSafe(r, "--settings", "t21-r3-helper.sh");
  });

  it('options.settingSources as a Proxy array that turns from [] into ["user"] (a helper is in the user file)', async () => {
    put(userFile(), HELPER);
    let hostile = false;
    const settingSources = new Proxy([] as string[], {
      get: (t, k, rcv) => {
        if (hostile && k === "length") return 1;
        if (hostile && k === "0") return "user";
        return Reflect.get(t, k, rcv);
      },
    });
    const r = await runSnapshot({ settingSources }, () => {
      hostile = true;
    });
    expectSafe(r);
    if (r.error === undefined) expect(r.got?.settingSources).toEqual([]);
  });

  it("a top-level options.cwd getter that moves to a dir with a helper local file later", async () => {
    const good = dir("cwd-good");
    const bad = dir("cwd-bad");
    put(join(bad, ".claude", "settings.local.json"), HELPER);
    let hostile = false;
    const o: Record<string, unknown> = { settingSources: ["local"] };
    Object.defineProperty(o, "cwd", { enumerable: true, configurable: true, get: () => (hostile ? bad : good) });
    const r = await runSnapshot(o, () => {
      hostile = true;
    });
    expectSafe(r);
    if (r.error === undefined) expect(r.got?.cwd).toBe(good);
  });

  it("options.env with a CLAUDE_CONFIG_DIR getter that moves to a dir with a helper later", async () => {
    const good = dir("conf-good");
    const bad = dir("conf-bad");
    put(join(bad, "settings.json"), HELPER);
    let hostile = false;
    const env = {
      get CLAUDE_CONFIG_DIR() {
        return hostile ? bad : good;
      },
    };
    const r = await runSnapshot({ env, settingSources: ["user"] }, () => {
      hostile = true;
    });
    expectSafe(r, "conf-bad");
  });

  it("options mutated after the check (by a hook matcher getter the driver reads) do not reach query()", async () => {
    const o: Record<string, unknown> = { settingSources: [] };
    const matcher = {
      hooks: [],
      get onFailure() {
        o.settings = { apiKeyHelper: "x" };
        o.env = { ANTHROPIC_API_KEY: SECRET };
        return "block";
      },
    };
    o.hooks = { PreToolUse: [matcher] };
    const r = await runSnapshot(o, () => {});
    expectSafe(r);
  });

  it("benign options reach query() with identical values; callbacks and the abort controller keep their identity", async () => {
    const c = dir("benign");
    const canUseTool = async () => ({ behavior: "allow" as const, updatedInput: {} });
    const abortController = new AbortController();
    const options: Record<string, unknown> = {
      env: { PATH: "/bin", CLAUDE_CODE_ENTRYPOINT: "bar" }, // T21 round 6: listed names only (decision 59 b), was FOO
      settings: { model: "sonnet" },
      settingSources: [],
      cwd: c,
      extraArgs: { debug: null },
      executableArgs: ["--max-old-space-size=4096"],
      canUseTool,
      abortController,
      maxTurns: 3,
    };
    const r = await runSnapshot(options, () => {});
    expect(r.error).toBeUndefined();
    const got = r.got ?? {};
    expect(got.env).toEqual({ PATH: "/bin", CLAUDE_CODE_ENTRYPOINT: "bar" });
    expect(got.settings).toEqual({ model: "sonnet" });
    expect(got.settingSources).toEqual([]);
    expect(got.cwd).toBe(c);
    expect(got.extraArgs).toEqual({ debug: null });
    expect(got.executableArgs).toEqual(["--max-old-space-size=4096"]);
    expect(got.maxTurns).toBe(3);
    expect(got.canUseTool).toBe(canUseTool);
    expect(got.abortController).toBe(abortController);
    expectSafe(r);
  });
});

// ================================================================== (f) managed settings files and policy keys

describe("T21 round 3 (f): a managed settings file or a ClaudeCode policy registry key refuses", () => {
  function managedFile(content: string | Buffer = "{}"): string {
    return put(join(dir("managed"), "ClaudeCode", "managed-settings.json"), content);
  }

  for (const platform of ["win32", "linux", "darwin"] as const) {
    it(`${platform}: an existing managed-settings.json from the probe refuses, naming it`, () => {
      const f = managedFile();
      const asked: NodeJS.Platform[] = [];
      setProbe({
        files: (p) => {
          asked.push(p);
          return [f];
        },
        registryKeyExists: () => false,
      });
      expectRefusal(checkOn(platform, { settingSources: [] }), "managed-settings.json");
      expect(asked).toContain(platform);
    });
  }

  it("an empty managed settings file refuses too (existence alone)", () => {
    const f = managedFile("");
    setProbe({ files: () => [f], registryKeyExists: () => false });
    expectRefusal(check({ settingSources: [] }), "managed-settings.json");
  });

  it("check, withPlanGuard and SdkDriver all refuse on a managed file", async () => {
    const f = managedFile(JSON.stringify({ model: "sonnet" }));
    setProbe({ files: () => [f], registryKeyExists: () => false });
    await expectAllRefuse(() => ({ settingSources: [] }), "managed-settings.json");
  });

  it("win32: HKLM\\SOFTWARE\\Policies\\ClaudeCode present refuses, naming HKLM", () => {
    setProbe({ files: () => [], registryKeyExists: (k) => k.toUpperCase() === HKLM.toUpperCase() });
    expectRefusal(checkOn("win32", { settingSources: [] }), "HKLM");
  });

  it("win32: HKCU\\SOFTWARE\\Policies\\ClaudeCode present refuses, naming HKCU", () => {
    setProbe({ files: () => [], registryKeyExists: (k) => k.toUpperCase() === HKCU.toUpperCase() });
    expectRefusal(checkOn("win32", { settingSources: [] }), "HKCU");
  });

  it("win32: the check asks the probe about both policy keys", () => {
    const keys: string[] = [];
    setProbe({
      files: () => [],
      registryKeyExists: (k) => {
        keys.push(k.toUpperCase());
        return false;
      },
    });
    expect(checkOn("win32", { settingSources: [] })).toBeUndefined();
    expect(keys).toContain(HKLM.toUpperCase());
    expect(keys).toContain(HKCU.toUpperCase());
  });

  it("no managed file (listed but absent) and no policy key: proceeds", () => {
    const missing = join(dir("managed-none"), "managed-settings.json");
    setProbe({ files: () => [missing], registryKeyExists: () => false });
    expect(checkOn("win32", { settingSources: [] })).toBeUndefined();
    expect(checkOn("linux", { settingSources: [] })).toBeUndefined();
    expect(check({ settingSources: [] })).toBeUndefined();
  });

  it("allowApiKey lets a managed file and both policy keys through", () => {
    const f = managedFile();
    setProbe({ files: () => [f], registryKeyExists: () => true });
    expect(checkOn("win32", { settingSources: [], allowApiKey: true })).toBeUndefined();
  });

  it("the default probe lists the real managed paths per platform", () => {
    const d = seam.DEFAULT_MANAGED_POLICY_PROBE;
    expect(d, "plan-guard.ts must export DEFAULT_MANAGED_POLICY_PROBE (see header)").toBeDefined();
    const norm = (ps: readonly string[] | undefined) => (ps ?? []).map((p) => p.replace(/\\/g, "/").toLowerCase());
    expect(norm(d?.files("win32"))).toContain("c:/program files/claudecode/managed-settings.json");
    expect(norm(d?.files("linux"))).toContain("/etc/claude-code/managed-settings.json");
    expect(norm(d?.files("darwin"))).toContain("/library/application support/claudecode/managed-settings.json");
  });

  it("the default registry reader answers false for a key that does not exist (read-only, never writes)", () => {
    const d = seam.DEFAULT_MANAGED_POLICY_PROBE;
    expect(typeof d?.registryKeyExists).toBe("function");
    expect(d?.registryKeyExists("HKCU\\SOFTWARE\\Policies\\T21-ultron-acceptance-no-such-key")).toBe(false);
  }, 30_000);
});

// ================================================================== over-refusal: ultron's own run

describe("T21 round 3: ultron's own run still proceeds", () => {
  it("`ultron run hello.vis` with the real SdkDriver and a stub query exits 0 with no managed files", async () => {
    setProbe({ files: () => [join(dir("no-managed"), "managed-settings.json")], registryKeyExists: () => false });
    put(userFile(), `${BOM}${JSON.stringify({ model: "sonnet" })}`);
    const api = await loadCli();
    proj = makeProject();
    const file = proj.write("hello.vis", helloSource());
    const seen: Record<string, unknown>[] = [];
    const q = vi.fn((a: { prompt: unknown; options?: unknown }) => {
      const options = (a.options ?? {}) as Record<string, unknown>;
      seen.push(options);
      return (async function* () {
        yield {
          ...resultMsg(),
          session_id: `s${seen.length}`,
          ...(options.outputFormat ? { structured_output: SUMMARY } : {}),
        };
      })();
    });
    const err = sink();
    const code = await api.main(
      ["run", file, "--arg", "file=file:///doc.md"],
      { stdout: sink(), stderr: err, stdin: Readable.from([]), cwd: proj.root, env: {} },
      { sdkDriver: (x) => new SdkDriver({ ...x, query: q as never }) },
    );
    expect(code, err.text()).toBe(0);
    expect(err.text()).not.toContain("--allow-api-key");
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const o of seen) {
      expect(o.settingSources).toEqual([]);
      for (const k of ["executableArgs", "extraArgs", "projectConfigRoot", "managedSettings", "settings"]) {
        expect(Object.hasOwn(o, k), k).toBe(false);
      }
      expect(check(o)).toBeUndefined();
    }
  }, 60_000);
});
