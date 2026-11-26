// T21 round 3 unit tests (developer): spec decision 55. Never reads the real home, Program Files or registry:
// HOME, USERPROFILE and CLAUDE_CONFIG_DIR point at a temp dir, every check passes a temp cwd, and a stub
// managed-policy probe is installed for every test.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { types } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AssertPlanAuthOptions,
  assertPlanAuth,
  assertPlanAuthOn,
  DEFAULT_MANAGED_POLICY_PROBE,
  type ManagedPolicyProbe,
  PLAN_AUTH_VARS,
  PlanAuthError,
  setManagedPolicyProbe,
  snapshotOptions,
} from "../../../src/session/plan-guard.js";
import { SdkDriver } from "../../../src/session/sdk-driver.js";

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
const TOUCHED = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", ...NEW_VARS];
const SECRET = "t21-r3-unit-secret";
const NONE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
let home = "";

function temp(label: string): string {
  const d = mkdtempSync(join(tmpdir(), `ultron-t21r3-${label}-`));
  dirs.push(d);
  return d;
}

function put(file: string, data: string | Buffer): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
}

const utf16le = (t: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(t, "utf16le")]);

function msg(o: Record<string, unknown>, platform?: NodeJS.Platform): string | undefined {
  try {
    if (platform) assertPlanAuthOn(platform, o as AssertPlanAuthOptions);
    else assertPlanAuth(o as AssertPlanAuthOptions);
    return undefined;
  } catch (e) {
    expect(e).toBeInstanceOf(PlanAuthError);
    expect((e as Error).message).toContain("--allow-api-key");
    expect((e as Error).message).not.toContain(SECRET);
    return (e as Error).message;
  }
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

describe("decision 55 (a): executableArgs", () => {
  it.each([
    [["--settings", "{}"]],
    [["--no-warnings", "--setting-sources=user"]],
    [["--MANAGED-SETTINGS"]],
    [["-project-config-root", "x"]],
  ])("%j is refused naming executableArgs", (args) => {
    expect(msg({ cwd: temp("c"), settingSources: [], executableArgs: args })).toContain("executableArgs");
  });

  it("unrelated entries proceed; a value that is not a list of strings is refused", () => {
    expect(msg({ cwd: temp("c"), settingSources: [], executableArgs: ["--max-old-space-size=4096"] })).toBeUndefined();
    expect(msg({ cwd: temp("c"), settingSources: [], executableArgs: "--settings" })).toContain("executableArgs");
  });
});

describe("decision 55 (b): settings files must be UTF-8 JSON", () => {
  it("UTF-16LE, invalid UTF-8 and non-JSON files are refused, naming the file", () => {
    const c = temp("c");
    put(join(c, ".claude", "settings.json"), utf16le("{}"));
    expect(msg({ cwd: c, settingSources: ["project"] })).toContain("settings.json");
    put(join(c, ".claude", "settings.local.json"), Buffer.from([0x7b, 0xc3, 0x28, 0x7d]));
    expect(msg({ cwd: c, settingSources: ["local"] })).toContain("settings.local.json");
    put(join(home, ".claude", "settings.json"), "{ not json");
    expect(msg({ cwd: temp("c"), settingSources: ["user"] })).toContain("settings.json");
  });

  it("UTF-8 with or without a BOM, and missing files, proceed", () => {
    const c = temp("c");
    put(join(c, ".claude", "settings.json"), `${String.fromCodePoint(0xfeff)}{"model":"sonnet"}`);
    put(join(c, ".claude", "settings.local.json"), "{}");
    expect(msg({ cwd: c })).toBeUndefined();
  });
});

describe("decision 55 (c): POSIX reads settings.local.json under the git root", () => {
  function repo(): { root: string; cwd: string } {
    const root = temp("repo");
    mkdirSync(join(root, ".git"));
    put(join(root, ".claude", "settings.local.json"), JSON.stringify({ apiKeyHelper: "h.sh" }));
    const cwd = join(root, "x", "y");
    mkdirSync(cwd, { recursive: true });
    return { root, cwd };
  }

  it("linux and darwin refuse; win32 does not read the git root", () => {
    const { cwd } = repo();
    expect(msg({ cwd, settingSources: ["local"] }, "linux")).toContain("apiKeyHelper");
    expect(msg({ cwd, settingSources: ["local"] }, "darwin")).toContain("apiKeyHelper");
    expect(msg({ cwd, settingSources: ["local"] }, "win32")).toBeUndefined();
  });

  it("a .git file (worktree) marks the root too", () => {
    const root = temp("wt");
    put(join(root, ".git"), "gitdir: elsewhere");
    put(join(root, ".claude", "settings.local.json"), JSON.stringify({ gcpAuthRefresh: "g" }));
    const cwd = join(root, "sub");
    mkdirSync(cwd);
    expect(msg({ cwd, settingSources: ["local"] }, "linux")).toContain("gcpAuthRefresh");
  });
});

describe("decision 55 (d): more billing variables and helper settings", () => {
  it("PLAN_AUTH_VARS holds decision 27's names and the eleven decision 55 names", () => {
    expect(PLAN_AUTH_VARS).toEqual([
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "ANTHROPIC_PROFILE",
      ...NEW_VARS,
    ]);
  });

  it.each(NEW_VARS)("%s in options.env and in a settings env block is refused", (v) => {
    expect(msg({ cwd: temp("c"), settingSources: [], env: { [v]: SECRET } })).toContain(v);
    expect(msg({ cwd: temp("c"), settingSources: [], settings: { env: { [v]: SECRET } } })).toContain(v);
  });

  it.each(["awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh"])("%s is refused like apiKeyHelper", (k) => {
    expect(msg({ cwd: temp("c"), settingSources: [], settings: { [k]: "x.sh" } })).toContain(k);
    expect(msg({ cwd: temp("c"), settingSources: [], settings: { [k]: " " } })).toBeUndefined();
  });
});

describe("decision 55 (e): snapshotOptions", () => {
  it("reads each top-level value once and keeps non-auth values by identity", () => {
    let reads = 0;
    const canUseTool = () => undefined;
    const hooks = { PreToolUse: [] };
    const o: Record<string, unknown> = { canUseTool, hooks, maxTurns: 2 };
    Object.defineProperty(o, "settings", {
      enumerable: true,
      get() {
        reads += 1;
        return { model: "m" };
      },
    });
    const s = snapshotOptions(o);
    expect(reads).toBe(1);
    expect(s.settings).toEqual({ model: "m" });
    expect(s.canUseTool).toBe(canUseTool);
    expect(s.hooks).toBe(hooks);
    expect(s.maxTurns).toBe(2);
  });

  it("turns Proxies, getters and toJSON in auth fields into plain data", () => {
    const env = new Proxy({ PATH: "/bin" }, {});
    const settings = {
      toJSON: () => ({ model: "m" }),
    };
    const extraArgs = {
      get debug() {
        return null;
      },
    };
    const executableArgs = new Proxy(["--no-warnings"], {});
    const settingSources = new Proxy([] as string[], {});
    const s = snapshotOptions({ env, settings, extraArgs, executableArgs, settingSources });
    for (const k of ["env", "settings", "extraArgs", "executableArgs", "settingSources"]) {
      expect(types.isProxy(s[k]), k).toBe(false);
      for (const d of Object.values(Object.getOwnPropertyDescriptors(s[k] as object))) expect("value" in d).toBe(true);
    }
    expect(s).toMatchObject({
      env: { PATH: "/bin" },
      settings: { model: "m" },
      extraArgs: { debug: null },
      executableArgs: ["--no-warnings"],
      settingSources: [],
    });
  });

  it("a settings value it cannot copy is refused by the check", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(msg({ cwd: temp("c"), settingSources: [], ...snapshotOptions({ settings: cyclic }) })).toContain("settings");
  });
});

describe("decision 55 (e): SdkDriver", () => {
  it("a plain env kept by identity and changed by a hook getter is checked again and refused", async () => {
    const env: Record<string, string> = { PATH: "/bin" };
    const matcher = {
      hooks: [],
      get onFailure() {
        env.ANTHROPIC_API_KEY = SECRET;
        return "block";
      },
    };
    const query = vi.fn();
    const run = new SdkDriver({ query: query as never }).run({
      key: "A.m",
      prompt: "p",
      options: { env, settingSources: [], cwd: temp("c"), hooks: { PreToolUse: [matcher] } },
    });
    await expect(
      (async () => {
        for await (const _ of run) void _;
      })(),
    ).rejects.toBeInstanceOf(PlanAuthError);
    expect(query).not.toHaveBeenCalled();
  });

  it("a settings.json that is a directory is not a file: proceeds", () => {
    const c = temp("c");
    mkdirSync(join(c, ".claude", "settings.json"), { recursive: true });
    expect(msg({ cwd: c, settingSources: ["project"] })).toBeUndefined();
  });
});

describe("decision 55 (f): managed policy probe", () => {
  it("an existing file from the probe refuses, naming it; an absent one proceeds", () => {
    const f = put(join(temp("m"), "managed-settings.json"), "");
    setManagedPolicyProbe({ files: () => [f], registryKeyExists: () => false });
    expect(msg({ cwd: temp("c"), settingSources: [] }, "linux")).toContain(f);
    setManagedPolicyProbe({ files: () => [join(temp("m"), "none.json")], registryKeyExists: () => false });
    expect(msg({ cwd: temp("c"), settingSources: [] }, "linux")).toBeUndefined();
  });

  it("registry keys are asked only on win32, and a present key refuses, naming it", () => {
    const asked: string[] = [];
    setManagedPolicyProbe({
      files: () => [],
      registryKeyExists: (k) => {
        asked.push(k);
        return k.startsWith("HKCU");
      },
    });
    expect(msg({ cwd: temp("c"), settingSources: [] }, "linux")).toBeUndefined();
    expect(asked).toEqual([]);
    expect(msg({ cwd: temp("c"), settingSources: [] }, "win32")).toContain("HKCU\\SOFTWARE\\Policies\\ClaudeCode");
    expect(asked).toEqual(["HKLM\\SOFTWARE\\Policies\\ClaudeCode", "HKCU\\SOFTWARE\\Policies\\ClaudeCode"]);
  });

  it("the default probe lists the documented managed files", () => {
    expect(DEFAULT_MANAGED_POLICY_PROBE.files("win32")).toContain("C:/Program Files/ClaudeCode/managed-settings.json");
    expect(DEFAULT_MANAGED_POLICY_PROBE.files("linux")).toContain("/etc/claude-code/managed-settings.json");
    expect(DEFAULT_MANAGED_POLICY_PROBE.files("darwin")).toContain(
      "/Library/Application Support/ClaudeCode/managed-settings.json",
    );
  });
});
