// T21 acceptance, round 1 (tester): probes of the developer's apiKeyHelper and env checks.
//
// Ground truth is what @anthropic-ai/claude-agent-sdk 0.3.331 hands its child, read from the installed
// sdk.mjs and claude.exe (2026-11-26) and from the argv the SDK builds (captured offline with a
// `spawnClaudeCodeProcess` stub):
//   - SDK: `extraArgs` entries become `--<key> <String(value)>` flags, and `options.settings` is put into the
//     same map, so `settings: 5` gives `--settings 5`; an object goes through JSON.stringify (toJSON applies).
//     `projectConfigRoot` gives `--project-config-root=<dir>`; `settingSources` gives
//     `--setting-sources=<entries joined by ','>`.
//   - CLI: `--settings` is inline JSON only when the trimmed text starts with '{' AND ends with '}', else a
//     file path (relative to the child's cwd). `--setting-sources` is split on ',' and each part trimmed.
//     Settings files are read with JSON.parse after a leading BOM is dropped (no comments, no trailing
//     commas), and `apiKeyHelper` must be a string or the file does not load.
//   - CLI: the user settings dir is `(process.env.CLAUDE_CONFIG_DIR ?? homedir()/.claude)`, then
//     path.resolve: a blank CLAUDE_CONFIG_DIR is NOT a fallback to the home; it resolves to the child's cwd.
//     The user file is `cowork_settings.json` instead of `settings.json` when CLAUDE_CODE_USE_COWORK_PLUGINS
//     is set. Project settings come from `projectConfigRoot` when given, else cwd.
// A guard may refuse more than the child loads (fail closed), never less. Probes that the round-1 code
// misses are in the "bypass" describes; the rest pin behaviour that is already right.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

const AUTH_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "ANTHROPIC_PROFILE",
  "CLAUDE_CODE_USE_COWORK_PLUGINS",
];
const HELPER = { apiKeyHelper: "t21-r1-helper.sh" };
const saved = new Map<string, { had: boolean; value: string | undefined }>();

const iso = isolateSettings();
let n = 0;

beforeEach(() => {
  for (const v of AUTH_VARS) {
    saved.set(v, { had: Object.hasOwn(process.env, v), value: process.env[v] });
    delete process.env[v];
  }
});

afterEach(() => {
  for (const v of AUTH_VARS) {
    const s = saved.get(v);
    if (s?.had && s.value !== undefined) process.env[v] = s.value;
    else delete process.env[v];
  }
  vi.restoreAllMocks();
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

function expectHelperRefusal(error: unknown): void {
  expect(error).toBeInstanceOf(PlanAuthError);
  expect((error as Error).message).toContain("apiKeyHelper");
  expect((error as Error).message).toContain("--allow-api-key");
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

/** Both drivers must refuse the request before any SDK call. */
async function expectDriversRefuse(options: Record<string, unknown>): Promise<void> {
  const query = stubQuery();
  const sdk = await settle(new SdkDriver({ query: query as never }), req(options));
  expectHelperRefusal(sdk.error);
  expect(query).not.toHaveBeenCalled();
  const inner = fake();
  const guarded = await settle(withPlanGuard(inner), req(options));
  expectHelperRefusal(guarded.error);
  expect(guarded.events).toEqual([]);
}

// ------------------------------------------------------------------ already right

describe("T21 round 1: file formats the CLI loads, and ones it does not", () => {
  it("a settings file starting with a BOM still loads (CLI drops it): user, project and local refused", () => {
    const bom = String.fromCodePoint(0xfeff);
    write(userFile(), bom + json(HELPER));
    expectHelperRefusal(check({ cwd: dir("c"), settingSources: ["user"] }));
    const p = dir("p");
    write(join(p, ".claude", "settings.json"), bom + json(HELPER));
    expectHelperRefusal(check({ cwd: p, settingSources: ["project"] }));
    const l = dir("l");
    write(join(l, ".claude", "settings.local.json"), bom + json(HELPER));
    expectHelperRefusal(check({ cwd: l, settingSources: ["local"] }));
  });

  it("whitespace around the JSON still loads: refused", () => {
    write(userFile(), `\n\t ${json(HELPER)} \n`);
    expectHelperRefusal(check({ cwd: dir("c") }));
  });

  it("comments or a trailing comma: the CLI's JSON.parse rejects the file, so it proceeds", () => {
    for (const text of [`// note\n${json(HELPER)}`, `{ /* c */ "apiKeyHelper": "h" }`, `{ "apiKeyHelper": "h", }`]) {
      write(userFile(), text);
      expect(check({ cwd: dir("c") }), text).toBeUndefined();
    }
  });

  it("a non-string apiKeyHelper (number, true, object, array) fails the CLI schema: proceeds", () => {
    for (const v of [1, true, { cmd: "h" }, ["h"]]) {
      write(userFile(), json({ apiKeyHelper: v }));
      expect(check({ cwd: dir("c") }), json(v)).toBeUndefined();
      expect(check({ cwd: dir("c"), settings: { apiKeyHelper: v } }), json(v)).toBeUndefined();
    }
  });

  it("a nested apiKeyHelper is not the setting: proceeds", () => {
    write(userFile(), json({ permissions: { apiKeyHelper: "h" }, env: { apiKeyHelper: "h" } }));
    expect(check({ cwd: dir("c") })).toBeUndefined();
  });

  it("the last duplicate key wins, as in JSON.parse: blank last proceeds, set last refused", () => {
    write(userFile(), `{"apiKeyHelper":"h","apiKeyHelper":""}`);
    expect(check({ cwd: dir("c") })).toBeUndefined();
    write(userFile(), `{"apiKeyHelper":"","apiKeyHelper":"h"}`);
    expectHelperRefusal(check({ cwd: dir("c") }));
  });

  it("a settings path that is a directory, or a .claude/settings.json that is a directory, proceeds", () => {
    const c = dir("c");
    mkdirSync(join(c, ".claude", "settings.json"), { recursive: true });
    expect(check({ cwd: c, settings: dir("flagdir") })).toBeUndefined();
    expect(check({ cwd: c })).toBeUndefined();
  });

  it("a .claude dir reached through a junction or symlink is read: refused", () => {
    const real = dir("real");
    write(join(real, "settings.json"), json(HELPER));
    const c = dir("c");
    symlinkSync(real, join(c, ".claude"), "junction");
    expectHelperRefusal(check({ cwd: c, settingSources: ["project"] }));
  });
});

describe("T21 round 1: CLAUDE_CONFIG_DIR and homes", () => {
  it("CLAUDE_CONFIG_DIR set: only that dir is the user dir (helper there refused)", () => {
    const conf = dir("conf");
    write(join(conf, "settings.json"), json(HELPER));
    expectHelperRefusal(check({ cwd: dir("c"), env: { CLAUDE_CONFIG_DIR: conf } }));
  });

  it("CLAUDE_CONFIG_DIR in process.env and another in options.env: a helper under either is refused", () => {
    const a = dir("a");
    const b = dir("b");
    process.env.CLAUDE_CONFIG_DIR = a;
    write(join(b, "settings.json"), json(HELPER));
    expectHelperRefusal(check({ cwd: dir("c"), env: { CLAUDE_CONFIG_DIR: b } }));
  });

  it("a relative CLAUDE_CONFIG_DIR resolves against the session cwd: refused", () => {
    const c = dir("c");
    write(join(c, "rel-conf", "settings.json"), json(HELPER));
    expectHelperRefusal(check({ cwd: c, env: { CLAUDE_CONFIG_DIR: "rel-conf" } }));
  });

  it("HOME or USERPROFILE from options.env is a home the child may use: refused", () => {
    const h = dir("h");
    write(join(h, ".claude", "settings.json"), json(HELPER));
    delete process.env.CLAUDE_CONFIG_DIR;
    expectHelperRefusal(check({ cwd: dir("c"), env: { HOME: h } }));
    expectHelperRefusal(check({ cwd: dir("c"), env: { USERPROFILE: h } }));
  });

  it("a relative options.cwd resolves against process.cwd(): refused", () => {
    const c = dir("relcwd");
    write(join(c, ".claude", "settings.json"), json(HELPER));
    const rel = c.slice(iso.cwd().length + 1);
    expectHelperRefusal(check({ cwd: rel }));
  });
});

describe("T21 round 1: settingSources shapes", () => {
  it("unknown and duplicate entries: a listed source is still read", () => {
    write(userFile(), json(HELPER));
    expectHelperRefusal(check({ cwd: dir("c"), settingSources: ["user", "user", "bogus"] }));
  });

  it("only unknown entries (the CLI refuses to start): proceeds", () => {
    write(userFile(), json(HELPER));
    expect(check({ cwd: dir("c"), settingSources: ["bogus", "USER"] })).toBeUndefined();
  });

  it("a non-array settingSources counts as every source (fail closed): refused", () => {
    write(userFile(), json(HELPER));
    for (const s of ["user", "", null, { length: 0 }, 0]) {
      expectHelperRefusal(check({ cwd: dir("c"), settingSources: s }));
    }
  });
});

describe("T21 round 1: env names for the four variables", () => {
  it("win32 rules: a case variant holding '=' that the child reads as the variable is refused", () => {
    for (const v of [
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "ANTHROPIC_PROFILE",
    ]) {
      const env = { [`${v.toLowerCase()}=x`]: "1" };
      const e = errOf(() => assertPlanAuthOn("win32", { env }));
      expect(e, v).toBeInstanceOf(PlanAuthError);
      expect((e as Error).message, v).toContain(v);
    }
  });

  it("linux rules: a lowercase name holding '=' is another variable and proceeds", () => {
    for (const v of ["CLAUDE_CODE_USE_BEDROCK", "ANTHROPIC_PROFILE"]) {
      expect(
        errOf(() => assertPlanAuthOn("linux", { env: { [`${v.toLowerCase()}=x`]: "1" } })),
        v,
      ).toBeUndefined();
    }
  });
});

// ------------------------------------------------------------------ bypasses (round 1 misses these)

describe("T21 round 1 bypass: a blank CLAUDE_CONFIG_DIR is the child's cwd, not the home", () => {
  it("CLAUDE_CONFIG_DIR='' in options.env, helper in <cwd>/settings.json: refused", async () => {
    const c = dir("c");
    write(join(c, "settings.json"), json(HELPER));
    process.env.CLAUDE_CONFIG_DIR = "";
    expectHelperRefusal(check({ cwd: c, env: { CLAUDE_CONFIG_DIR: "" } }));
    await expectDriversRefuse({ cwd: c, env: { CLAUDE_CONFIG_DIR: "" } });
  });
});

describe("T21 round 1 bypass: settingSources entries the CLI splits on ',' and trims", () => {
  for (const sources of [["user,project"], [" user"], ["user "], ["project, user"]]) {
    it(`settingSources ${json(sources)} loads the user file: refused`, async () => {
      write(userFile(), json(HELPER));
      expectHelperRefusal(check({ cwd: dir("c"), settingSources: sources }));
      await expectDriversRefuse({ cwd: dir("c"), settingSources: sources });
    });
  }
});

describe("T21 round 1 bypass: options.settings shapes the SDK turns into a file path or JSON", () => {
  it("settings: 5 (number) becomes `--settings 5`, the file <cwd>/5: refused", async () => {
    const c = dir("c");
    write(join(c, "5"), json(HELPER));
    expectHelperRefusal(check({ cwd: c, settings: 5 }));
    await expectDriversRefuse({ cwd: c, settings: 5 });
  });

  it("settings: true becomes `--settings true`, the file <cwd>/true: refused", async () => {
    const c = dir("c");
    write(join(c, "true"), json(HELPER));
    expectHelperRefusal(check({ cwd: c, settings: true }));
    await expectDriversRefuse({ cwd: c, settings: true });
  });

  it("an object whose toJSON() yields an apiKeyHelper (the SDK uses JSON.stringify): refused", async () => {
    const settings = { toJSON: () => ({ ...HELPER }) };
    expectHelperRefusal(check({ cwd: dir("c"), settings }));
    await expectDriversRefuse({ cwd: dir("c"), settings });
  });

  it("text starting with '{' but not ending with '}' is a file path to the CLI: refused", async () => {
    const c = dir("c");
    write(join(c, "{t21"), json(HELPER));
    expectHelperRefusal(check({ cwd: c, settings: "{t21" }));
    await expectDriversRefuse({ cwd: c, settings: "{t21" });
  });
});

describe("T21 round 1 bypass: SDK options that move or add settings sources", () => {
  it("projectConfigRoot: project settings come from there, not cwd: refused", async () => {
    const root = dir("root");
    write(join(root, ".claude", "settings.json"), json(HELPER));
    await expectDriversRefuse({ cwd: dir("c"), projectConfigRoot: root });
  });

  it("extraArgs { settings } becomes `--settings`: refused", async () => {
    await expectDriversRefuse({ cwd: dir("c"), extraArgs: { settings: json(HELPER) } });
  });

  it("extraArgs { 'setting-sources': 'user' } overrides settingSources []: refused", async () => {
    write(userFile(), json(HELPER));
    await expectDriversRefuse({ cwd: dir("c"), settingSources: [], extraArgs: { "setting-sources": "user" } });
  });

  it("extraArgs { 'project-config-root' }: refused", async () => {
    const root = dir("root");
    write(join(root, ".claude", "settings.json"), json(HELPER));
    await expectDriversRefuse({ cwd: dir("c"), extraArgs: { "project-config-root": root } });
  });
});

describe("T21 round 1 bypass: CLAUDE_CODE_USE_COWORK_PLUGINS renames the user file", () => {
  it("set in options.env, helper in <config dir>/cowork_settings.json: refused", async () => {
    write(join(iso.home(), ".claude", "cowork_settings.json"), json(HELPER));
    const env = { CLAUDE_CONFIG_DIR: join(iso.home(), ".claude"), CLAUDE_CODE_USE_COWORK_PLUGINS: "1" };
    expectHelperRefusal(check({ cwd: dir("c"), env }));
    await expectDriversRefuse({ cwd: dir("c"), env });
  });
});
