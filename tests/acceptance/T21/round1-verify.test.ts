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
//
// Round 2 (spec decision 53, owner 2026-11-26): the check fails closed on SDK options it cannot fully read
// instead of copying the CLI's parsing. Probes that asserted the CLI's reading of an option (settingSources
// entries split and trimmed, `settings` text read as a file path, projectConfigRoot, extraArgs, a blank
// CLAUDE_CONFIG_DIR) now assert a refusal that names the option. Every round-1 bypass still ends refused.
// Settings FILE contents (BOM, comments, duplicate keys, non-string helper) are not options, so those
// probes are unchanged.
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

/** Round 2: a PlanAuthError naming --allow-api-key and at least one of `names` (the option, or the helper). */
function expectRefusalNaming(error: unknown, names: string[]): void {
  expect(error).toBeInstanceOf(PlanAuthError);
  const msg = (error as Error).message;
  expect(msg).toContain("--allow-api-key");
  expect(
    names.some((n) => msg.includes(n)),
    `message should name one of ${json(names)}: ${msg}`,
  ).toBe(true);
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

/** Both drivers must refuse the request before any SDK call, naming one of `names`. */
async function expectDriversRefuse(options: Record<string, unknown>, names = ["apiKeyHelper"]): Promise<void> {
  const query = stubQuery();
  const sdk = await settle(new SdkDriver({ query: query as never }), req(options));
  expectRefusalNaming(sdk.error, names);
  expect(query).not.toHaveBeenCalled();
  const inner = fake();
  const guarded = await settle(withPlanGuard(inner), req(options));
  expectRefusalNaming(guarded.error, names);
  expect(guarded.events).toEqual([]);
  expect(inner.requests).toHaveLength(0);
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

  // Round 3 (decision 55 b, owner 2026-11-26): a settings file the check reads that exists but is not UTF-8 JSON
  // is refused, whatever the CLI would do with it. Round 1 pinned "proceeds" because the CLI's JSON.parse
  // rejects these files; decision 55 (b) replaced that with fail closed, so the probe now expects a refusal
  // that names the file's source. A file holding only `{}` with a comment is refused too.
  it("round 3 (decision 55 b): comments or a trailing comma are not JSON: refused naming the settings file", () => {
    for (const text of [
      `// note\n${json(HELPER)}`,
      `{ /* c */ "apiKeyHelper": "h" }`,
      `{ "apiKeyHelper": "h", }`,
      "// note\n{}",
    ]) {
      write(userFile(), text);
      expectRefusalNaming(check({ cwd: dir("c") }), ["settings file"]);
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
    // Round 7 (tester, decision 60): `env: { apiKeyHelper: "h" }` is now refused as an unlisted env name, so the
    // second nested copy sits under another object.
    write(userFile(), json({ permissions: { apiKeyHelper: "h" }, sandbox: { apiKeyHelper: "h" } }));
    expect(check({ cwd: dir("c") })).toBeUndefined();
  });

  it("the last duplicate key wins, as in JSON.parse: blank last proceeds, set last refused", () => {
    write(userFile(), `{"apiKeyHelper":"h","apiKeyHelper":""}`);
    expect(check({ cwd: dir("c") })).toBeUndefined();
    write(userFile(), `{"apiKeyHelper":"","apiKeyHelper":"h"}`);
    expectHelperRefusal(check({ cwd: dir("c") }));
  });

  it("a .claude/settings.json that is a directory proceeds", () => {
    const c = dir("c");
    mkdirSync(join(c, ".claude", "settings.json"), { recursive: true });
    expect(check({ cwd: c })).toBeUndefined();
  });

  it("round 2 (decision 53): a `settings` path that is a directory cannot be resolved: refused naming settings", () => {
    const c = dir("c");
    expectRefusalNaming(check({ cwd: c, settings: dir("flagdir") }), ["settings"]);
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
  it("duplicate entries: a listed source is still read", () => {
    write(userFile(), json(HELPER));
    expectHelperRefusal(check({ cwd: dir("c"), settingSources: ["user", "user"] }));
  });

  it("round 2 (decision 53): an unknown entry beside a known one is refused naming settingSources", () => {
    write(userFile(), json(HELPER));
    expectRefusalNaming(check({ cwd: dir("c"), settingSources: ["user", "user", "bogus"] }), ["settingSources"]);
  });

  it("round 2 (decision 53): only unknown entries are refused naming settingSources (no CLI mirroring)", () => {
    write(userFile(), json(HELPER));
    expectRefusalNaming(check({ cwd: dir("c"), settingSources: ["bogus", "USER"] }), ["settingSources"]);
  });

  it("a non-array settingSources is refused (fail closed: every source read, or the option refused)", () => {
    write(userFile(), json(HELPER));
    for (const s of ["user", "", null, { length: 0 }, 0]) {
      expectRefusalNaming(check({ cwd: dir("c"), settingSources: s }), ["apiKeyHelper", "settingSources"]);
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

// ------------------------------------------------------------------ bypasses (round 1 missed these)
// Round 2: each must end refused. Where decision 53 makes the option itself the reason, the error must name
// the option; reading the setting anyway and naming apiKeyHelper is only accepted where 53 is silent.

describe("T21 round 1 bypass: a blank CLAUDE_CONFIG_DIR is the child's cwd, not the home", () => {
  it("CLAUDE_CONFIG_DIR='' in options.env, helper in <cwd>/settings.json: refused naming CLAUDE_CONFIG_DIR", async () => {
    const c = dir("c");
    write(join(c, "settings.json"), json(HELPER));
    process.env.CLAUDE_CONFIG_DIR = "";
    expectRefusalNaming(check({ cwd: c, env: { CLAUDE_CONFIG_DIR: "" } }), ["CLAUDE_CONFIG_DIR"]);
    await expectDriversRefuse({ cwd: c, env: { CLAUDE_CONFIG_DIR: "" } }, ["CLAUDE_CONFIG_DIR"]);
  });
});

describe("T21 round 1 bypass: settingSources entries the CLI splits on ',' and trims", () => {
  for (const sources of [["user,project"], [" user"], ["user "], ["project, user"]]) {
    it(`settingSources ${json(sources)}: refused naming settingSources (decision 53)`, async () => {
      write(userFile(), json(HELPER));
      expectRefusalNaming(check({ cwd: dir("c"), settingSources: sources }), ["settingSources"]);
      await expectDriversRefuse({ cwd: dir("c"), settingSources: sources }, ["settingSources"]);
    });
  }
});

describe("T21 round 1 bypass: options.settings shapes the SDK turns into a file path or JSON", () => {
  it("settings: 5 (number, not an object or string): refused naming settings", async () => {
    const c = dir("c");
    write(join(c, "5"), json(HELPER));
    expectRefusalNaming(check({ cwd: c, settings: 5 }), ["settings"]);
    await expectDriversRefuse({ cwd: c, settings: 5 }, ["settings"]);
  });

  it("settings: true (boolean): refused naming settings", async () => {
    const c = dir("c");
    write(join(c, "true"), json(HELPER));
    expectRefusalNaming(check({ cwd: c, settings: true }), ["settings"]);
    await expectDriversRefuse({ cwd: c, settings: true }, ["settings"]);
  });

  it("an object whose toJSON() yields an apiKeyHelper (the SDK uses JSON.stringify): refused", async () => {
    // A function-valued key is not plain JSON data; refusing the option or reading toJSON() both fail closed.
    const settings = { toJSON: () => ({ ...HELPER }) };
    expectRefusalNaming(check({ cwd: dir("c"), settings }), ["apiKeyHelper", "settings"]);
    await expectDriversRefuse({ cwd: dir("c"), settings }, ["apiKeyHelper", "settings"]);
  });

  it("text '{t21' (neither JSON nor, with no such file, a path): refused naming settings", async () => {
    const c = dir("c");
    expectRefusalNaming(check({ cwd: c, settings: "{t21" }), ["settings"]);
    await expectDriversRefuse({ cwd: c, settings: "{t21" }, ["settings"]);
  });

  it("text '{t21' with a <cwd>/{t21 file holding a helper: still refused", async () => {
    const c = dir("c");
    write(join(c, "{t21"), json(HELPER));
    expectRefusalNaming(check({ cwd: c, settings: "{t21" }), ["settings", "apiKeyHelper"]);
    await expectDriversRefuse({ cwd: c, settings: "{t21" }, ["settings", "apiKeyHelper"]);
  });
});

describe("T21 round 1 bypass: SDK options that move or add settings sources", () => {
  it("projectConfigRoot: refused naming projectConfigRoot", async () => {
    const root = dir("root");
    write(join(root, ".claude", "settings.json"), json(HELPER));
    expectRefusalNaming(check({ cwd: dir("c"), projectConfigRoot: root }), ["projectConfigRoot"]);
    await expectDriversRefuse({ cwd: dir("c"), projectConfigRoot: root }, ["projectConfigRoot"]);
  });

  it("extraArgs { settings }: refused naming extraArgs", async () => {
    await expectDriversRefuse({ cwd: dir("c"), extraArgs: { settings: json(HELPER) } }, ["extraArgs"]);
  });

  it("extraArgs { 'setting-sources': 'user' } beside settingSources []: refused naming extraArgs", async () => {
    write(userFile(), json(HELPER));
    await expectDriversRefuse({ cwd: dir("c"), settingSources: [], extraArgs: { "setting-sources": "user" } }, [
      "extraArgs",
    ]);
  });

  it("extraArgs { 'project-config-root' }: refused naming extraArgs", async () => {
    const root = dir("root");
    write(join(root, ".claude", "settings.json"), json(HELPER));
    await expectDriversRefuse({ cwd: dir("c"), extraArgs: { "project-config-root": root } }, ["extraArgs"]);
  });
});

describe("T21 round 1 bypass: CLAUDE_CODE_USE_COWORK_PLUGINS renames the user file", () => {
  it("set in options.env, helper in <config dir>/cowork_settings.json: refused", async () => {
    // Decision 53 does not list this variable: reading cowork_settings.json or refusing the variable both
    // fail closed, so either name is accepted.
    write(join(iso.home(), ".claude", "cowork_settings.json"), json(HELPER));
    const env = { CLAUDE_CONFIG_DIR: join(iso.home(), ".claude"), CLAUDE_CODE_USE_COWORK_PLUGINS: "1" };
    const names = ["apiKeyHelper", "CLAUDE_CODE_USE_COWORK_PLUGINS"];
    expectRefusalNaming(check({ cwd: dir("c"), env }), names);
    await expectDriversRefuse({ cwd: dir("c"), env }, names);
  });
});
