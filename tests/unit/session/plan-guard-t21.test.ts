// T21 unit tests (developer): other non-plan auth. Never reads the real home: HOME, USERPROFILE and
// CLAUDE_CONFIG_DIR point at a temp dir, and every check passes a temp cwd.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDriver } from "../../../src/session/fake-driver.js";
import {
  type AssertPlanAuthOptions,
  assertPlanAuth,
  assertPlanAuthOn,
  PlanAuthError,
  withPlanGuard,
} from "../../../src/session/plan-guard.js";
import { SdkDriver } from "../../../src/session/sdk-driver.js";

const VARS = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "ANTHROPIC_PROFILE"];
const TOUCHED = [...VARS, "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR"];
const SECRET = "t21-unit-secret";
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
let home = "";

function temp(label: string): string {
  const d = mkdtempSync(join(tmpdir(), `ultron-t21u-${label}-`));
  dirs.push(d);
  return d;
}

function writeJson(file: string, value: unknown): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), "utf8");
  return file;
}

function err(o: AssertPlanAuthOptions & Record<string, unknown>): Error | undefined {
  try {
    assertPlanAuth(o);
    return undefined;
  } catch (e) {
    expect(e).toBeInstanceOf(PlanAuthError);
    return e as Error;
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
});

afterEach(() => {
  for (const v of TOUCHED) {
    const s = saved.get(v);
    if (s === undefined) delete process.env[v];
    else process.env[v] = s;
  }
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("T21 env vars", () => {
  it("homedir() is the temp home", () => {
    expect(homedir()).toBe(home);
  });

  it.each(VARS)("%s set in options.env is refused, named with --allow-api-key", (v) => {
    const e = err({ cwd: temp("cwd"), env: { [v]: SECRET } });
    expect(e?.message).toContain(v);
    expect(e?.message).toContain("--allow-api-key");
    expect(e?.message).not.toContain(SECRET);
  });

  it.each(VARS)("%s on win32 rules is case-insensitive", (v) => {
    expect(() => assertPlanAuthOn("win32", { cwd: temp("cwd"), env: { [v.toLowerCase()]: "1" } })).toThrow(v);
  });

  it("'0' counts as set", () => {
    expect(err({ cwd: temp("cwd"), env: { CLAUDE_CODE_USE_VERTEX: "0" } })?.message).toContain(
      "CLAUDE_CODE_USE_VERTEX",
    );
  });

  it("env-only message keeps T19's format", () => {
    expect(err({ cwd: temp("cwd"), env: { ANTHROPIC_API_KEY: SECRET } })?.message).toBe(
      "ANTHROPIC_API_KEY is set, so this session would bill per call. Unset it to use your Claude plan, or pass --allow-api-key.",
    );
    expect(err({ cwd: temp("cwd"), env: { ANTHROPIC_PROFILE: "p", CLAUDE_CODE_USE_BEDROCK: "1" } })?.message).toBe(
      "CLAUDE_CODE_USE_BEDROCK and ANTHROPIC_PROFILE are set, so this session would bill per call. Unset them to use your Claude plan, or pass --allow-api-key.",
    );
  });
});

describe("T21 apiKeyHelper", () => {
  const helper = { apiKeyHelper: "helper.sh" };

  it("options.settings object, JSON string (with spaces) and file path (relative to cwd) refuse", () => {
    const cwd = temp("cwd");
    expect(err({ cwd, settingSources: [], settings: helper })?.message).toContain("apiKeyHelper (options.settings)");
    expect(err({ cwd, settingSources: [], settings: `  ${JSON.stringify(helper)}` })?.message).toContain(
      "apiKeyHelper",
    );
    writeJson(join(cwd, "flags", "s.json"), helper);
    expect(err({ cwd, settingSources: [], settings: join("flags", "s.json") })?.message).toContain("apiKeyHelper");
  });

  it("a settings file with a BOM is still read", () => {
    const cwd = temp("cwd");
    writeJson(join(cwd, ".claude", "settings.json"), String.fromCodePoint(0xfeff) + JSON.stringify(helper));
    expect(err({ cwd, settingSources: ["project"] })?.message).toContain("apiKeyHelper (project settings");
  });

  it("user, project and local files are each named in one error, with the env vars first", () => {
    const cwd = temp("cwd");
    writeJson(join(home, ".claude", "settings.json"), helper);
    writeJson(join(cwd, ".claude", "settings.json"), helper);
    writeJson(join(cwd, ".claude", "settings.local.json"), helper);
    const m = err({ cwd, env: { ANTHROPIC_PROFILE: "p" } })?.message ?? "";
    expect(m.indexOf("ANTHROPIC_PROFILE")).toBe(0);
    expect(m).toContain("apiKeyHelper (user settings");
    expect(m).toContain("apiKeyHelper (project settings");
    expect(m).toContain("apiKeyHelper (local settings");
    expect(m).toContain("--allow-api-key");
    expect(m).not.toContain("helper.sh");
  });

  it("CLAUDE_CONFIG_DIR replaces the home dir; a blank one is refused (decision 53)", () => {
    const cwd = temp("cwd");
    const conf = temp("conf");
    writeJson(join(home, ".claude", "settings.json"), helper);
    expect(err({ cwd, settingSources: ["user"], env: { CLAUDE_CONFIG_DIR: conf } })).toBeUndefined();
    expect(err({ cwd, settingSources: ["user"], env: { CLAUDE_CONFIG_DIR: " " } })?.message).toContain(
      "CLAUDE_CONFIG_DIR",
    );
  });

  it("HOME or USERPROFILE in options.env is a home the child may use", () => {
    const cwd = temp("cwd");
    const other = temp("other-home");
    writeJson(join(other, ".claude", "settings.json"), helper);
    expect(err({ cwd, settingSources: ["user"], env: { USERPROFILE: other } })?.message).toContain("apiKeyHelper");
    expect(err({ cwd, settingSources: ["user"], env: { HOME: other } })?.message).toContain("apiKeyHelper");
  });

  it("settingSources not an array is refused (decision 53), and all three files are still read", () => {
    const cwd = temp("cwd");
    writeJson(join(cwd, ".claude", "settings.local.json"), helper);
    const m = err({ cwd, settingSources: "none" })?.message;
    expect(m).toContain("settingSources");
    expect(m).toContain("apiKeyHelper");
  });

  // Round 8 (decision 61 b): a helper of white space is a helper to the CLI (measured) and is refused; only ""
  // and a value that is not text go ahead.
  it("empty and non-string helpers and missing settings FILES proceed; an invalid JSON file is refused (decision 55)", () => {
    const cwd = temp("cwd");
    writeJson(join(cwd, ".claude", "settings.local.json"), { apiKeyHelper: 5 });
    expect(err({ cwd })).toBeUndefined();
    writeJson(join(cwd, ".claude", "settings.json"), "{ not json");
    expect(err({ cwd })?.message).toContain("settings.json");
    rmSync(join(cwd, ".claude", "settings.json"));
    expect(err({ cwd, settings: { apiKeyHelper: "" } })).toBeUndefined();
    expect(err({ cwd, settings: { apiKeyHelper: "  " } })?.message).toContain("apiKeyHelper (options.settings)");
  });

  it("an options.settings value the check cannot read is refused naming settings (decision 53)", () => {
    const cwd = temp("cwd");
    for (const settings of ["{ bad", join(cwd, "missing.json"), null, ""]) {
      expect(err({ cwd, settings })?.message, String(settings)).toContain("settings");
    }
  });

  it("a getter that throws in options.settings is refused naming settings", () => {
    const settings = Object.defineProperty({}, "apiKeyHelper", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    expect(err({ cwd: temp("cwd"), settingSources: [], settings })?.message).toContain("settings");
  });

  it("cwd omitted uses process.cwd()", () => {
    const cwd = temp("cwd");
    writeJson(join(cwd, ".claude", "settings.json"), helper);
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    expect(err({ settingSources: ["project"] })?.message).toContain("apiKeyHelper");
  });

  it("allowApiKey: true opts out", () => {
    expect(err({ cwd: temp("cwd"), settings: helper, allowApiKey: true })).toBeUndefined();
  });

  it("withPlanGuard and SdkDriver read settings, settingSources and cwd from req.options", async () => {
    const cwd = temp("cwd");
    writeJson(join(cwd, ".claude", "settings.json"), helper);
    const query = vi.fn();
    const fake = new FakeDriver({ fixtures: {} });
    for (const d of [withPlanGuard(fake), new SdkDriver({ query: query as never })]) {
      for (const options of [{ cwd }, { cwd: temp("cwd2"), settingSources: [], settings: helper }]) {
        const run = async () => {
          for await (const _ of d.run({ key: "A.b", prompt: "p", options })) {
            // drain
          }
        };
        await expect(run()).rejects.toBeInstanceOf(PlanAuthError);
      }
    }
    expect(query).not.toHaveBeenCalled();
    expect(fake.requests).toHaveLength(0);
  });
});
