// T21 round 2 unit tests (developer): spec decisions 53 (fail closed on options) and 54 (settings env
// blocks, managed settings). Never reads the real home: HOME, USERPROFILE and CLAUDE_CONFIG_DIR point at a
// temp dir, and every check passes a temp cwd.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AssertPlanAuthOptions,
  assertPlanAuth,
  assertPlanAuthOn,
  PlanAuthError,
  sdkAuthOptions,
} from "../../../src/session/plan-guard.js";

const MANAGED = "CLAUDE_CODE_MANAGED_SETTINGS_PATH";
const TOUCHED = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", MANAGED];
const SECRET = "t21-r2-unit-secret";
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
let home = "";

function temp(label: string): string {
  const d = mkdtempSync(join(tmpdir(), `ultron-t21r2-${label}-`));
  dirs.push(d);
  return d;
}

function writeJson(file: string, value: unknown): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value), "utf8");
  return file;
}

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
});

afterEach(() => {
  for (const v of TOUCHED) {
    const s = saved.get(v);
    if (s === undefined) delete process.env[v];
    else process.env[v] = s;
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("decision 53: options the check cannot read are refused, naming the option", () => {
  it.each(["settings", "--settings", "setting-sources", "project-config-root", "managed-settings", "settings=x"])(
    "extraArgs %s",
    (flag) => {
      expect(msg({ cwd: temp("c"), extraArgs: { [flag]: null } })).toContain("extraArgs");
    },
  );

  it("unrelated extraArgs proceed", () => {
    expect(msg({ cwd: temp("c"), extraArgs: { "debug-to-stderr": null } })).toBeUndefined();
  });

  it("projectConfigRoot set at all", () => {
    expect(msg({ cwd: temp("c"), projectConfigRoot: temp("r") })).toContain("projectConfigRoot");
  });

  it.each([
    ["number", 5],
    ["array", []],
    ["Map", new Map()],
    ["class instance", new (class Box {})()],
    ["toJSON giving an array", { toJSON: () => [] }],
  ])("settings %s", (_label, settings) => {
    expect(msg({ cwd: temp("c"), settings })).toMatch(/settings/);
  });

  it("settings with a null prototype is a plain object and proceeds", () => {
    expect(msg({ cwd: temp("c"), settings: Object.assign(Object.create(null), { model: "x" }) })).toBeUndefined();
  });

  it("settings toJSON giving a helper is read as the SDK sends it", () => {
    expect(msg({ cwd: temp("c"), settings: { toJSON: () => ({ apiKeyHelper: "h" }) } })).toContain("apiKeyHelper");
  });

  it("settings text that is neither JSON nor a readable JSON object file", () => {
    const c = temp("c");
    writeJson(join(c, "arr.json"), [1]);
    for (const s of ["{x", "nope.json", "arr.json", c]) expect(msg({ cwd: c, settings: s }), s).toContain("settings");
  });

  it("settingSources with a sparse hole or a bad entry is refused; valid entries proceed", () => {
    const c = temp("c");
    // biome-ignore lint/suspicious/noSparseArray: the hole is the probe
    expect(msg({ cwd: c, settingSources: ["user", , "local"] })).toContain("settingSources");
    expect(msg({ cwd: c, settingSources: ["project", "x"] })).toContain("settingSources");
    expect(msg({ cwd: c, settingSources: ["local", "project", "user"] })).toBeUndefined();
  });

  it("a blank CLAUDE_CONFIG_DIR in process.env or options.env (win32: any case)", () => {
    expect(msg({ cwd: temp("c"), env: { CLAUDE_CONFIG_DIR: " " } })).toContain("CLAUDE_CONFIG_DIR");
    expect(msg({ cwd: temp("c"), env: { claude_config_dir: "" } }, "win32")).toContain("CLAUDE_CONFIG_DIR");
    process.env.CLAUDE_CONFIG_DIR = "";
    expect(msg({ cwd: temp("c") })).toContain("CLAUDE_CONFIG_DIR");
  });

  it("one error names every reason", () => {
    const m = msg({
      cwd: temp("c"),
      env: { ANTHROPIC_API_KEY: SECRET },
      projectConfigRoot: "r",
      settingSources: ["bogus"],
      extraArgs: { settings: "{}" },
    });
    for (const n of ["ANTHROPIC_API_KEY", "projectConfigRoot", "settingSources", "extraArgs"]) expect(m).toContain(n);
  });

  it("allowApiKey true skips every reason", () => {
    expect(msg({ cwd: temp("c"), projectConfigRoot: "r", managedSettings: {}, allowApiKey: true })).toBeUndefined();
  });
});

describe("decision 54: env blocks and managed settings", () => {
  it("an env block in each source is named with the variable and the source", () => {
    const c = temp("c");
    writeJson(join(home, ".claude", "settings.json"), { env: { ANTHROPIC_PROFILE: SECRET } });
    writeJson(join(c, ".claude", "settings.json"), { env: { CLAUDE_CODE_USE_VERTEX: "1" } });
    writeJson(join(c, ".claude", "settings.local.json"), { env: { ANTHROPIC_AUTH_TOKEN: SECRET } });
    const m = msg({ cwd: c, settings: { env: { ANTHROPIC_API_KEY: SECRET } } }) ?? "";
    expect(m).toMatch(/ANTHROPIC_API_KEY \(env in options\.settings\)/);
    expect(m).toMatch(/ANTHROPIC_PROFILE \(env in user settings /);
    expect(m).toMatch(/CLAUDE_CODE_USE_VERTEX \(env in project settings /);
    expect(m).toMatch(/ANTHROPIC_AUTH_TOKEN \(env in local settings /);
  });

  // Round 7 (decision 60) replaces "blank values and other keys proceed": only listed names may be set in a
  // block. `FOO` is `TZ` now, and under linux rules the lower-case key, which is another name than the billing
  // one, no longer goes ahead: it is refused as a name off the list, not as the billing name.
  // Round 8 (decision 61 b): "blank" is the empty string alone; a billing name of white space is refused.
  it("empty values and other listed keys proceed; case folds only under win32", () => {
    const c = temp("c");
    expect(msg({ cwd: c, settings: { env: { ANTHROPIC_API_KEY: "", TZ: "UTC" } } })).toBeUndefined();
    expect(msg({ cwd: c, settings: { env: { ANTHROPIC_API_KEY: " ", TZ: "UTC" } } })).toContain(
      "ANTHROPIC_API_KEY (env in options.settings) is set, so this session would bill per call",
    );
    const linux = msg({ cwd: c, settings: { env: { anthropic_api_key: SECRET } } }, "linux");
    expect(linux).toContain("sets anthropic_api_key,");
    expect(linux).not.toContain("would bill per call");
    expect(msg({ cwd: c, settings: { env: { anthropic_api_key: SECRET } } }, "win32")).toContain(
      "ANTHROPIC_API_KEY (env in options.settings) is set, so this session would bill per call",
    );
  });

  it("a cowork_settings.json user file is read too", () => {
    writeJson(join(home, ".claude", "cowork_settings.json"), { apiKeyHelper: "h" });
    expect(msg({ cwd: temp("c") })).toContain("apiKeyHelper");
  });

  it("managedSettings set at all, and the managed path env var even blank", () => {
    expect(msg({ cwd: temp("c"), managedSettings: {} })).toContain("managedSettings");
    expect(msg({ cwd: temp("c"), env: { [MANAGED]: "" } })).toContain(MANAGED);
    expect(msg({ cwd: temp("c"), env: { [MANAGED]: undefined } })).toBeUndefined();
    process.env[MANAGED] = "";
    expect(msg({ cwd: temp("c") })).toContain(MANAGED);
  });
});

describe("sdkAuthOptions", () => {
  it("picks the new option fields by name", () => {
    const o = { extraArgs: {}, projectConfigRoot: "r", managedSettings: {}, model: "m" };
    expect(sdkAuthOptions(o)).toMatchObject({ extraArgs: {}, projectConfigRoot: "r", managedSettings: {} });
    expect(sdkAuthOptions(o)).not.toHaveProperty("model");
  });
});
