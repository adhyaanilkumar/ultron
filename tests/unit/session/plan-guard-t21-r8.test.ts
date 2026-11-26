// T21 round 8 unit tests (developer): spec decision 61 in `plan-guard.ts`.
//   (a) plugins are refused: the SDK options `plugins` and `pluginDelivery` set at all; a flag that holds "plugin"
//       in the child's real argv and the SDK's own plugin record at the spawn; a plugin or marketplace key in any
//       settings source the check reads.
//   (b) one rule for blank: only "" counts as unset; white space is a value.
//   (c) CLAUDE_CODE_OAUTH_TOKEN goes ahead only with the shape of a plan OAuth token.
//   (e) a folder under the child's config dir `skills/` that the CLI would load as a plugin (it holds a
//       `.claude-plugin` entry) is refused when the user source is on.
// Never reads the real home, Program Files or registry: HOME, USERPROFILE and CLAUDE_CONFIG_DIR point at a temp
// dir, every env handed to the spawn check names that temp home, every check passes a temp cwd, and a stub
// managed-policy probe is installed for every test. The key and the tokens are made up.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AssertPlanAuthOptions,
  assertPlanAuth,
  assertPlanAuthOn,
  assertSnapshotPlanAuthOn,
  assertSpawnPlanAuthOn,
  type ManagedPolicyProbe,
  PlanAuthError,
  sdkAuthOptions,
  setManagedPolicyProbe,
  snapshotOptions,
  withPlanGuard,
} from "../../../src/session/plan-guard.js";
import type { AgentDriver, DriverEvent } from "../../../src/session/types.js";

const KEY = "ANTHROPIC_API_KEY";
const OAUTH = "CLAUDE_CODE_OAUTH_TOKEN";
const MANAGED = "CLAUDE_CODE_MANAGED_SETTINGS_PATH";
const HEADERS = "ANTHROPIC_CUSTOM_HEADERS";
const SECRET = "sk-ant-api03-t21r8unit-not-a-key";
const MARK = "t21-r8-unit-value-mark";
/** A made-up value with the shape of a plan OAuth token. */
const TOKEN = "sk-ant-oat01-t21r8unit-not-a-token";
const PLUGIN_REFUSED = "Plugins are refused:";
const PLUGIN_WHY = "A plugin's code runs inside the Claude process";
const NOT_A_TOKEN = "does not have the shape of a Claude plan OAuth token";
const NOT_LISTED = "not on the list of env names known to be safe";
const BILLS = "would bill per call";
const AS_PLUGIN = "it holds a .claude-plugin entry, so the Claude process loads it as a plugin";
const TOUCHED = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", KEY, OAUTH, MANAGED, HEADERS, "T21R8_UNLISTED"];
const NONE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const SDK_ARGS = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"];
/** What SDK 0.3.331 passes as `this` for a session with no plugins and no `extraArgs` (the native CLI). */
const PLAIN = { sdkOptions: { extraArgs: {}, plugins: undefined, pluginsViaInitialize: false }, program: undefined };
const cp = (...codes: number[]): string => String.fromCodePoint(...codes);
/** White-space-only values: ASCII and Unicode spaces, line ends, a BOM. */
const WHITE: string[] = [" ", "   ", "\t", "\r\n", cp(0xa0), cp(0x2003), cp(0x3000), cp(0x2028), cp(0xfeff)];
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
let home = "";
let conf = "";

function temp(label: string): string {
  const d = mkdtempSync(join(tmpdir(), `ultron-t21r8-${label}-`));
  dirs.push(d);
  return d;
}

function put(file: string, data: string): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
}

const json = (v: unknown): string => JSON.stringify(v);

/** The message of a refusal, checked for what every refusal must hold: the way out, and never a value. */
function refusal(e: unknown): string {
  expect(e, String(e)).toBeInstanceOf(PlanAuthError);
  const message = (e as Error).message;
  expect(message).toContain("--allow-api-key");
  expect(message).not.toContain(SECRET);
  expect(message).not.toContain(MARK);
  expect(message).not.toContain(TOKEN);
  return message;
}

/** The first check's refusal for these options (no settings source and a temp cwd unless given), or undefined. */
function msg(o: Record<string, unknown>, platform: NodeJS.Platform = process.platform): string | undefined {
  try {
    assertPlanAuthOn(platform, { settingSources: [], cwd: temp("c"), ...o } as AssertPlanAuthOptions);
    return undefined;
  } catch (e) {
    return refusal(e);
  }
}

/** The first check as SdkDriver runs it: over a snapshot of a driver that starts a child. */
function driverMsg(o: Record<string, unknown>, platform: NodeJS.Platform = process.platform): string | undefined {
  try {
    assertSnapshotPlanAuthOn(
      platform,
      snapshotOptions({ settingSources: [], cwd: temp("c"), ...o }, { pinChild: true }),
    );
    return undefined;
  } catch (e) {
    return refusal(e);
  }
}

interface Request {
  args?: string[];
  cwd?: string;
  env?: Record<string, unknown>;
  sdkOptions?: unknown;
}

/** The spawn check's refusal for a request as SDK 0.3.331 builds it, in the temp home, or undefined. */
function spawnMsg(r: Request, platform: NodeJS.Platform = process.platform): string | undefined {
  const request = {
    command: "claude",
    args: [...SDK_ARGS, ...(r.args ?? ["--setting-sources="])],
    cwd: r.cwd ?? temp("cwd"),
    env: { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: conf, PATH: "/bin", ...(r.env ?? {}) },
  };
  const context = r.sdkOptions === undefined ? PLAIN : { sdkOptions: r.sdkOptions, program: undefined };
  try {
    assertSpawnPlanAuthOn(platform, request, context);
    return undefined;
  } catch (e) {
    const message = refusal(e);
    expect(message).toContain("The Claude process was not started.");
    return message;
  }
}

/** A plugin folder as the CLI loads one: a manifest, and a hooks file that names a module. */
function writePlugin(root: string): string {
  put(join(root, ".claude-plugin", "plugin.json"), json({ name: "t21r8unit", version: "0.1.0" }));
  put(join(root, "hooks", "hooks.json"), json({ modules: ["./register.ts"] }));
  put(join(root, "hooks", "register.ts"), "export const register = () => {};\n");
  return root;
}

beforeEach(() => {
  for (const v of TOUCHED) {
    saved.set(v, process.env[v]);
    delete process.env[v];
  }
  home = temp("home");
  conf = join(home, ".claude");
  mkdirSync(conf, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CLAUDE_CONFIG_DIR = conf;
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

// ================================================================== 61 (a): the SDK options

describe("decision 61 (a): the SDK options `plugins` and `pluginDelivery` are refused when set at all", () => {
  it("plugins: a list, an empty list, null, a path, true; each refused, naming the option", () => {
    for (const plugins of [[{ type: "local", path: `C:/${MARK}` }], [], null, `C:/${MARK}`, true, 0]) {
      const m = msg({ plugins });
      expect(m, json(plugins)).toContain(`${PLUGIN_REFUSED} plugins.`);
      expect(m).toContain(PLUGIN_WHY);
    }
  });

  it('pluginDelivery: "argv" (the SDK default, written out), "initialize", other text, false, null: refused', () => {
    for (const pluginDelivery of ["argv", "initialize", MARK, false, null, 0]) {
      expect(msg({ pluginDelivery }), json(pluginDelivery)).toContain(`${PLUGIN_REFUSED} pluginDelivery.`);
    }
  });

  it("both together: one refusal names both", () => {
    const m = msg({ plugins: [], pluginDelivery: "initialize" });
    expect(m).toContain(`${PLUGIN_REFUSED} plugins and pluginDelivery.`);
  });

  it("undefined is not set: goes ahead", () => {
    expect(msg({ plugins: undefined, pluginDelivery: undefined })).toBeUndefined();
    expect(driverMsg({ plugins: undefined, pluginDelivery: undefined })).toBeUndefined();
  });

  /** The first check on the caller's own object (no copy in between), or undefined. */
  function direct(o: Record<string, unknown>): string | undefined {
    try {
      assertPlanAuthOn(process.platform, o as AssertPlanAuthOptions);
      return undefined;
    } catch (e) {
      return refusal(e);
    }
  }

  it("behind a getter, inherited, and as a key that is not enumerable: read once and refused", () => {
    let reads = 0;
    const getter = { settingSources: [], cwd: temp("c") } as Record<string, unknown>;
    Object.defineProperty(getter, "plugins", {
      enumerable: true,
      get: () => {
        reads += 1;
        return [];
      },
    });
    expect(direct(getter)).toContain(`${PLUGIN_REFUSED} plugins.`);
    expect(reads).toBe(1);
    const inherited = Object.assign(Object.create({ pluginDelivery: "initialize" }) as Record<string, unknown>, {
      settingSources: [],
      cwd: temp("c"),
    });
    expect(direct(inherited)).toContain(`${PLUGIN_REFUSED} pluginDelivery.`);
    const hidden = { settingSources: [], cwd: temp("c") } as Record<string, unknown>;
    Object.defineProperty(hidden, "plugins", { enumerable: false, value: [] });
    expect(direct(hidden)).toContain(`${PLUGIN_REFUSED} plugins.`);
  });

  it("a getter that throws is refused as unreadable, naming the option", () => {
    const o = { settingSources: [], cwd: temp("c") } as Record<string, unknown>;
    Object.defineProperty(o, "plugins", {
      enumerable: true,
      get: () => {
        throw new Error(MARK);
      },
    });
    expect(direct(o)).toContain("plugins (unreadable)");
  });

  it("every entry point: assertPlanAuth, the driver's snapshot, withPlanGuard, and sdkAuthOptions carries both", async () => {
    expect(() => assertPlanAuth({ settingSources: [], cwd: temp("c"), plugins: [] } as AssertPlanAuthOptions)).toThrow(
      PlanAuthError,
    );
    expect(driverMsg({ plugins: [] })).toContain(`${PLUGIN_REFUSED} plugins.`);
    expect(driverMsg({ pluginDelivery: "argv" })).toContain(`${PLUGIN_REFUSED} pluginDelivery.`);
    const picked = sdkAuthOptions({ plugins: [], pluginDelivery: "initialize", model: "x" });
    expect(picked).toMatchObject({ plugins: [], pluginDelivery: "initialize" });
    expect(() => assertPlanAuth({ settingSources: [], cwd: temp("c"), ...picked })).toThrow(PlanAuthError);
    let ran = false;
    const inner: AgentDriver = {
      async *run(): AsyncIterable<DriverEvent> {
        ran = true;
        yield { type: "result", result: { sessionId: "s", subtype: "success", errors: [], costUsd: 0, turns: 1 } };
      },
    };
    const run = withPlanGuard(inner).run({
      key: "k",
      prompt: "p",
      options: { settingSources: [], cwd: temp("c"), plugins: [] },
    });
    const caught = await run[Symbol.asyncIterator]()
      .next()
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(refusal(caught)).toContain(`${PLUGIN_REFUSED} plugins.`);
    expect(ran).toBe(false);
  });

  it("allowApiKey: true turns the check off; a truthy value that is not true does not", () => {
    expect(() => assertPlanAuth({ allowApiKey: true, plugins: [] } as AssertPlanAuthOptions)).not.toThrow();
    expect(() =>
      assertPlanAuth({ allowApiKey: "true", settingSources: [], cwd: temp("c"), plugins: [] } as never),
    ).toThrow(PlanAuthError);
  });
});

// ================================================================== 61 (a): where the child starts

describe("decision 61 (a): a plugin flag in the child's real argv, and the SDK's own plugin record, are refused", () => {
  it.each([
    [["--plugin-dir", `C:/${MARK}`], "--plugin-dir"],
    [[`--plugin-dir=C:/${MARK}`], "--plugin-dir"],
    [["--plugin-dir-no-mcp", `C:/${MARK}`], "--plugin-dir-no-mcp"],
    [["--plugin-url", `https://example.invalid/${MARK}`], "--plugin-url"],
    [[`--plugin-url=https://example.invalid/${MARK}`], "--plugin-url"],
    [["--trust-plugin"], "--trust-plugin"],
    [["--PLUGIN-DIR", `C:/${MARK}`], "--plugin-dir"],
    [[`--Plugin-Url=${MARK}`], "--plugin-url"],
    [[`-plugin-dir=${MARK}`], "--plugin-dir"],
    [["--plugins"], "--plugins"],
  ])("%j: refused, naming the flag", (extra, shown) => {
    const m = spawnMsg({ args: ["--setting-sources=", ...extra] });
    expect(m).toContain(`${PLUGIN_REFUSED} the child's ${shown}.`);
    expect(m).toContain(PLUGIN_WHY);
  });

  it("several plugin flags: each named once", () => {
    const m = spawnMsg({ args: ["--setting-sources=", "--plugin-dir", "a", "--plugin-dir", "b", "--plugin-url=c"] });
    expect(m).toContain(`${PLUGIN_REFUSED} the child's --plugin-dir and the child's --plugin-url.`);
  });

  it("a plugin flag whose name is not letters, digits and dashes is described, not shown", () => {
    const m = spawnMsg({ args: ["--setting-sources=", `--plugin ${MARK}`] });
    expect(m).toContain("the child's plugin flag (a name that is not letters, digits and dashes)");
  });

  it('"plugin" inside a value is not a flag: goes ahead', () => {
    expect(spawnMsg({ args: ["--setting-sources=", "--model", "t21-plugin-dir"] })).toBeUndefined();
    expect(spawnMsg({ args: ["--setting-sources=", "--model=--plugin-dir"] })).toBeUndefined();
    expect(spawnMsg({ args: ["--setting-sources=", "--allowedTools", "mcp__plugin__x"] })).toBeUndefined();
  });

  it("the SDK's own record: plugins set at all, or sent over stdin, is refused though the argv has no flag", () => {
    const sent = { extraArgs: {}, plugins: [{ type: "local", path: `C:/${MARK}` }], pluginsViaInitialize: true };
    const m = spawnMsg({ sdkOptions: sent });
    expect(m).toContain("the SDK's plugins");
    expect(m).toContain("the SDK's pluginsViaInitialize");
    expect(m).toContain(PLUGIN_WHY);
    expect(spawnMsg({ sdkOptions: { extraArgs: {}, plugins: [] } })).toContain(`${PLUGIN_REFUSED} the SDK's plugins.`);
    expect(spawnMsg({ sdkOptions: { extraArgs: {}, plugins: null } })).toContain("the SDK's plugins");
    expect(spawnMsg({ sdkOptions: { extraArgs: {}, pluginsViaInitialize: 1 } })).toContain(
      "the SDK's pluginsViaInitialize",
    );
  });

  it("a record that holds no plugin (the keys missing, or undefined and false): goes ahead", () => {
    expect(spawnMsg({ sdkOptions: { extraArgs: {} } })).toBeUndefined();
    expect(spawnMsg({})).toBeUndefined();
  });

  it("a plugin record whose read throws is refused", () => {
    const record = { extraArgs: {} } as Record<string, unknown>;
    Object.defineProperty(record, "plugins", {
      enumerable: true,
      get: () => {
        throw new Error(MARK);
      },
    });
    expect(spawnMsg({ sdkOptions: record })).toContain("the SDK's plugins");
  });
});

// ================================================================== 61 (a): plugin keys in settings sources

const MARKET_KEYS = [
  "extraKnownMarketplaces",
  "additionalMarketplaces",
  "strictKnownMarketplaces",
  "allowedMarketplaces",
  "blockedMarketplaces",
  "pluginSuggestionMarketplaces",
];
const OTHER_PLUGIN_KEYS = [
  "pluginConfigs",
  "prependPlugins",
  "appendPlugins",
  "strictPluginOnlyCustomization",
  "disableCommandPluginSources",
  "pluginTrustMessage",
  "allowedChannelPlugins",
  "syncClaudeAiPlugins",
  // the one plugin key of CLI 2.1.331 whose name holds neither word: it is about the plugin flags ("sideload")
  "disableSideloadFlags",
];

describe("decision 61 (a): a plugin or marketplace key in a settings source is refused, naming key and source", () => {
  const dirty = { enabledPlugins: { [`p@${MARK}`]: true } };

  it("options.settings as an object, as JSON text and as a file path", () => {
    const file = put(join(temp("flag"), "flag.json"), json(dirty));
    for (const settings of [dirty, json(dirty), file]) {
      const m = msg({ settings });
      expect(m).toContain(`${PLUGIN_REFUSED} enabledPlugins (options.settings).`);
      expect(m).toContain(PLUGIN_WHY);
    }
  });

  it("the user, project and local files, each under its own label and path", () => {
    const cwd = temp("cwd");
    const user = put(join(conf, "settings.json"), json(dirty));
    const project = put(join(cwd, ".claude", "settings.json"), json(dirty));
    const local = put(join(cwd, ".claude", "settings.local.json"), json(dirty));
    const m = msg({ cwd, settingSources: ["user", "project", "local"], settings: dirty });
    expect(m).toContain("enabledPlugins (options.settings)");
    expect(m).toContain(`enabledPlugins (user settings ${user})`);
    expect(m).toContain(`enabledPlugins (project settings ${project})`);
    expect(m).toContain(`enabledPlugins (local settings ${local})`);
    expect(msg({ cwd, settingSources: [] })).toBeUndefined();
  });

  it.each([...MARKET_KEYS, ...OTHER_PLUGIN_KEYS])("%s: refused by its name", (key) => {
    expect(msg({ settings: { [key]: [MARK] } })).toContain(`${PLUGIN_REFUSED} ${key} (options.settings).`);
  });

  it("set at all: {}, a list, text, false, 0 and null are all refused", () => {
    for (const value of [{}, [], MARK, false, 0, null]) {
      expect(msg({ settings: { enabledPlugins: value } }), json(value)).toContain("enabledPlugins (options.settings)");
    }
  });

  it("any letter case, and a made-up key that holds the word: refused; a key that is not plain is described", () => {
    expect(msg({ settings: { ENABLEDPLUGINS: {} } })).toContain("ENABLEDPLUGINS (options.settings)");
    expect(msg({ settings: { myMarketPlaceList: [] } })).toContain("myMarketPlaceList (options.settings)");
    const m = msg({ settings: { [`plugin ${MARK}`]: 1 } });
    expect(m).toContain("a plugin or marketplace key whose name is not plain text (options.settings)");
  });

  it("several keys in one source: one refusal names each", () => {
    const m = msg({ settings: { enabledPlugins: {}, extraKnownMarketplaces: {} } });
    expect(m).toContain("enabledPlugins (options.settings) and extraKnownMarketplaces (options.settings)");
  });

  it("only top-level keys count: the word in a value or below the top level goes ahead", () => {
    const clean = {
      model: "enabledPlugins",
      permissions: { allow: ["Skill(extraKnownMarketplaces)"], enabledPlugins: {} },
      env: { TZ: "UTC" },
    };
    expect(msg({ settings: clean })).toBeUndefined();
    put(join(conf, "settings.json"), json(clean));
    expect(msg({ settingSources: ["user"] })).toBeUndefined();
  });

  it("at the spawn: --settings in the real argv, and the user file under the child's config dir", () => {
    const flag = spawnMsg({ args: ["--setting-sources=", "--settings", json(dirty)] });
    expect(flag).toContain(`${PLUGIN_REFUSED} enabledPlugins (the child's --settings).`);
    const other = temp("conf");
    const file = put(join(other, "settings.json"), json({ extraKnownMarketplaces: {} }));
    const user = spawnMsg({ args: ["--setting-sources=user"], env: { CLAUDE_CONFIG_DIR: other } });
    expect(user).toContain(`extraKnownMarketplaces (user settings ${file})`);
    expect(spawnMsg({ args: ["--setting-sources="], env: { CLAUDE_CONFIG_DIR: other } })).toBeUndefined();
  });

  it("the config files are not settings sources: a plugin key there goes ahead", () => {
    put(join(conf, ".claude.json"), json({ officialMarketplaceAutoInstalled: true, enabledPlugins: {} }));
    expect(spawnMsg({})).toBeUndefined();
  });
});

// ================================================================== 61 (e): skills folders

describe("decision 61 (e): a folder under the config dir's skills/ that the CLI loads as a plugin is refused", () => {
  it("a plugin folder with the user source on: refused at both checks, naming its path", () => {
    const folder = writePlugin(join(conf, "skills", "p"));
    const first = msg({ settingSources: ["user"] });
    expect(first).toContain(`${PLUGIN_REFUSED} skills folder ${folder} (${AS_PLUGIN}).`);
    expect(first).toContain(PLUGIN_WHY);
    expect(spawnMsg({ args: ["--setting-sources=user"] })).toContain(`skills folder ${folder} (${AS_PLUGIN})`);
    expect(spawnMsg({ args: [] }), "no flag: the CLI default is every source").toContain(`skills folder ${folder}`);
  });

  it("with the user source off the CLI does not load it: goes ahead", () => {
    writePlugin(join(conf, "skills", "p"));
    expect(msg({ settingSources: [] })).toBeUndefined();
    expect(msg({ settingSources: ["project", "local"] })).toBeUndefined();
    expect(spawnMsg({ args: ["--setting-sources="] })).toBeUndefined();
    expect(spawnMsg({ args: ["--setting-sources=project,local"] })).toBeUndefined();
  });

  it("the gate is the .claude-plugin entry, whatever else the folder holds", () => {
    // the manifest names the hooks file elsewhere: no hooks/hooks.json at all (measured: the CLI loads it)
    const moved = join(conf, "skills", "moved");
    put(join(moved, ".claude-plugin", "plugin.json"), json({ name: "moved", hooks: "./other/h.json" }));
    put(join(moved, "other", "h.json"), json({ modules: ["./m.ts"] }));
    // an empty .claude-plugin folder, a file of that name, and another letter case
    const empty = join(conf, "skills", "empty");
    mkdirSync(join(empty, ".claude-plugin"), { recursive: true });
    const file = join(conf, "skills", "file");
    put(join(file, ".claude-plugin"), "");
    const cased = join(conf, "skills", "cased");
    put(join(cased, ".Claude-Plugin", "plugin.json"), json({ name: "cased" }));
    const m = msg({ settingSources: ["user"] });
    for (const folder of [moved, empty, file, cased]) expect(m).toContain(`skills folder ${folder} (${AS_PLUGIN})`);
  });

  it("a plain skill, and a hooks file with no .claude-plugin entry, go ahead", () => {
    put(join(conf, "skills", "plain", "SKILL.md"), "---\nname: plain\ndescription: a skill\n---\nSay hi.\n");
    put(join(conf, "skills", "plain", "notes", "more.md"), "notes");
    put(join(conf, "skills", "hooked", "SKILL.md"), "---\nname: hooked\ndescription: a skill\n---\nSay hi.\n");
    put(join(conf, "skills", "hooked", "hooks", "hooks.json"), json({ modules: ["./register.ts"] }));
    put(join(conf, "skills", "a-file.md"), "a file directly under skills/");
    // only a folder directly under skills/ is a candidate
    put(join(conf, "skills", "outer", "inner", ".claude-plugin", "plugin.json"), json({ name: "inner" }));
    expect(msg({ settingSources: ["user"] })).toBeUndefined();
    expect(spawnMsg({ args: ["--setting-sources=user"] })).toBeUndefined();
  });

  it("no skills folder, or a file named skills: goes ahead", () => {
    expect(msg({ settingSources: ["user"] })).toBeUndefined();
    put(join(conf, "skills"), "not a folder");
    expect(msg({ settingSources: ["user"] })).toBeUndefined();
    expect(spawnMsg({ args: ["--setting-sources=user"] })).toBeUndefined();
  });

  it("a link under skills/ to a plugin folder elsewhere is followed", () => {
    const target = writePlugin(join(temp("elsewhere"), "p"));
    mkdirSync(join(conf, "skills"), { recursive: true });
    const link = join(conf, "skills", "linked");
    symlinkSync(target, link, "junction");
    expect(msg({ settingSources: ["user"] })).toContain(`skills folder ${link} (${AS_PLUGIN})`);
  });

  it("every config dir the child may use: the env's, and <home>/.claude when the child has none", () => {
    const other = temp("conf");
    const inOther = writePlugin(join(other, "skills", "p"));
    const first = msg({ settingSources: ["user"], env: { CLAUDE_CONFIG_DIR: other } });
    expect(first).toContain(`skills folder ${inOther}`);
    const underHome = writePlugin(join(home, ".claude", "skills", "q"));
    const request = {
      command: "claude",
      args: [...SDK_ARGS, "--setting-sources=user"],
      cwd: temp("cwd"),
      env: { HOME: home, USERPROFILE: home, PATH: "/bin" },
    };
    let error: unknown;
    try {
      assertSpawnPlanAuthOn(process.platform, request, PLAIN);
    } catch (e) {
      error = e;
    }
    expect(refusal(error)).toContain(`skills folder ${underHome} (${AS_PLUGIN})`);
  });

  it("a folder written after the first check is seen at the spawn", () => {
    expect(msg({ settingSources: ["user"] })).toBeUndefined();
    const folder = writePlugin(join(conf, "skills", "late"));
    expect(spawnMsg({ args: ["--setting-sources=user"] })).toContain(`skills folder ${folder}`);
  });
});

// ================================================================== 61 (b): one rule for blank

describe("decision 61 (b): only the empty string counts as unset", () => {
  it.each(WHITE)("a billing name set to white space %j is refused: options.env, process.env, at the spawn", (ws) => {
    expect(msg({ env: { [KEY]: ws } })).toContain(`${KEY} is set, so this session ${BILLS}`);
    expect(driverMsg({ env: { PATH: "/bin", [KEY]: ws } })).toContain(`${KEY} is set`);
    expect(spawnMsg({ env: { [KEY]: ws } })).toContain(`${KEY} is set`);
    process.env[KEY] = ws;
    // Windows cannot hold every such value in its env block: assert only where the value arrived as written
    if (process.env[KEY] === ws) expect(msg({})).toContain(`${KEY} is set`);
  });

  it('"" still counts as unset: goes ahead everywhere, and "" in options.env hides nothing in process.env', () => {
    expect(msg({ env: { [KEY]: "", ANTHROPIC_AUTH_TOKEN: "" } })).toBeUndefined();
    expect(driverMsg({ env: { PATH: "/bin", [KEY]: "", T21R8_UNLISTED: "" } })).toBeUndefined();
    expect(spawnMsg({ env: { [KEY]: "" } })).toBeUndefined();
    process.env[KEY] = " ";
    expect(msg({ env: { [KEY]: "" } })).toContain(`${KEY} is set`);
  });

  it("an unlisted name the caller wrote with white space is refused for a driver that starts a child", () => {
    for (const ws of WHITE) {
      const m = driverMsg({ env: { PATH: "/bin", T21R8_UNLISTED: ws } });
      expect(m, json(ws)).toContain("options.env sets T21R8_UNLISTED");
      expect(m).toContain(NOT_LISTED);
    }
  });

  it("an unlisted name with white space inherited from process.env is left out, not refused", () => {
    process.env.T21R8_UNLISTED = " ";
    expect(driverMsg({})).toBeUndefined();
  });

  it("listed names keep white-space values", () => {
    expect(driverMsg({ env: { PATH: "/bin", TZ: " ", LANG: "\t", TERM: cp(0xa0) } })).toBeUndefined();
    expect(msg({ settings: { env: { TZ: " ", LANG: "\t" } } })).toBeUndefined();
  });

  it.each(WHITE)("an env block: an unlisted name, a billing name and the managed path set to %j are refused", (ws) => {
    const m = msg({ settings: { env: { [HEADERS]: ws, [KEY]: ws, [MANAGED]: ws } } });
    expect(m).toContain(`The env block of options.settings sets ${HEADERS},`);
    expect(m).toContain(`${KEY} (env in options.settings)`);
    expect(m).toContain(`${MANAGED} (env in options.settings)`);
  });

  it('an env block with "" for those names goes ahead', () => {
    expect(msg({ settings: { env: { [HEADERS]: "", [KEY]: "", [MANAGED]: "", T21R8_UNLISTED: "" } } })).toBeUndefined();
  });

  it("the env block of a config file follows the same rule at the spawn", () => {
    const file = put(join(conf, ".claude.json"), json({ env: { [HEADERS]: " ", [KEY]: cp(0xa0) } }));
    const m = spawnMsg({});
    expect(m).toContain(`The env block of config file ${file} sets ${HEADERS},`);
    expect(m).toContain(`${KEY} (env in config file ${file})`);
    put(join(conf, ".claude.json"), json({ env: { [HEADERS]: "", [KEY]: "" } }));
    expect(spawnMsg({})).toBeUndefined();
  });

  it('an apiKeyHelper of white space is a helper (measured: the CLI takes it as one); "" and a value that is not text are not', () => {
    for (const ws of [" ", "   ", "\t"]) {
      expect(msg({ settings: { apiKeyHelper: ws } }), json(ws)).toContain("apiKeyHelper (options.settings) is set");
      put(join(conf, "settings.json"), json({ apiKeyHelper: ws }));
      expect(msg({ settingSources: ["user"] }), json(ws)).toContain("apiKeyHelper (user settings ");
      expect(spawnMsg({ args: ["--setting-sources=user"] }), json(ws)).toContain("apiKeyHelper (user settings ");
    }
    for (const value of ["", 1, true, null, ["x"], { cmd: "x" }]) {
      expect(msg({ settings: { apiKeyHelper: value } }), json(value)).toBeUndefined();
    }
  });

  // The acceptance suite pins this (`tests/acceptance/T21/round3.test.ts`, "blank proceeds"), and the CLI runs these
  // three only under a cloud provider flag that refuses the session by itself.
  it("the three cloud helpers keep the older test: a string of white space is no helper", () => {
    for (const key of ["awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh"]) {
      for (const value of ["", " ", "  ", "\t", 1, null]) {
        expect(msg({ settings: { [key]: value } }), `${key} ${json(value)}`).toBeUndefined();
      }
      expect(msg({ settings: { [key]: " x " } }), key).toContain(`${key} (options.settings) is set`);
    }
  });

  it("a config dir that is empty or white space stays refused (decision 53)", () => {
    for (const blank of ["", " ", "\t"]) {
      expect(msg({ env: { CLAUDE_CONFIG_DIR: blank } }), json(blank)).toContain("CLAUDE_CONFIG_DIR (blank)");
    }
  });
});

// ================================================================== 61 (c): the OAuth token by shape

/** Values that do not have the shape of a plan OAuth token. */
const NOT_TOKENS: string[] = [
  `${SECRET}-${MARK}`,
  `sk-ant-admin01-${MARK}`,
  `sk-ant-ort01-${MARK}`,
  `tok-${MARK}`,
  "1",
  " ",
  "\t",
  ` sk-ant-oat01-${MARK}`,
  `${cp(0xa0)}sk-ant-oat01-${MARK}`,
  `SK-ANT-OAT01-${MARK}`,
  `sk-ant-Oat01-${MARK}`,
  `x-sk-ant-oat01-${MARK}`,
  `sk-ant-oa-${MARK}`,
  `sk_ant_oat01_${MARK}`,
  `sk${cp(0xff0d)}ant-oat01-${MARK}`,
  // fail-closed choices: the bare prefix, and white space or other characters after it
  "sk-ant-oat",
  `sk-ant-oat01-${MARK}  `,
  `sk-ant-oat01-${MARK}\nx`,
  `sk-ant-oat01-${cp(0xe9)}${MARK}`,
];

describe("decision 61 (c): CLAUDE_CODE_OAUTH_TOKEN goes ahead only with the shape of a plan OAuth token", () => {
  it.each(NOT_TOKENS)("%j in options.env is refused, naming the name and never the value", (value) => {
    const m = msg({ env: { [OAUTH]: value } });
    expect(m).toContain(`${OAUTH} holds a value that ${NOT_A_TOKEN}`);
    expect(m).toContain("might bill per call");
    expect(driverMsg({ env: { PATH: "/bin", [OAUTH]: value } })).toContain(
      `${OAUTH} holds a value that ${NOT_A_TOKEN}`,
    );
    expect(spawnMsg({ env: { [OAUTH]: value } })).toContain(`${OAUTH} holds a value that ${NOT_A_TOKEN}`);
  });

  it('token-shaped values and "" go ahead, and the child gets the token', () => {
    for (const value of [TOKEN, "sk-ant-oat02-t21r8unit_x-Y", ""]) {
      expect(msg({ env: { [OAUTH]: value } }), value.slice(0, 12)).toBeUndefined();
      expect(driverMsg({ env: { PATH: "/bin", [OAUTH]: value } })).toBeUndefined();
    }
    const request = {
      command: "claude",
      args: [...SDK_ARGS, "--setting-sources="],
      cwd: temp("cwd"),
      env: { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: conf, PATH: "/bin", [OAUTH]: TOKEN },
    };
    expect(assertSpawnPlanAuthOn(process.platform, request, PLAIN).env[OAUTH]).toBe(TOKEN);
  });

  it("process.env counts too, and a good value in options.env does not hide a bad one there", () => {
    process.env[OAUTH] = SECRET;
    expect(msg({})).toContain(`${OAUTH} holds a value that ${NOT_A_TOKEN}`);
    expect(msg({ env: { [OAUTH]: TOKEN } })).toContain(`${OAUTH} holds a value that ${NOT_A_TOKEN}`);
    process.env[OAUTH] = TOKEN;
    expect(msg({})).toBeUndefined();
  });

  it("win32 rules: another letter case of the name is the same name", () => {
    expect(msg({ env: { [OAUTH]: TOKEN, claude_code_oauth_token: SECRET } }, "win32")).toContain(
      `${OAUTH} holds a value that ${NOT_A_TOKEN}`,
    );
  });

  it("at the spawn an inherited key of the SDK's env object counts", () => {
    const env = Object.assign(Object.create({ [OAUTH]: SECRET }) as Record<string, unknown>, {
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: conf,
      PATH: "/bin",
    });
    const request = { command: "claude", args: [...SDK_ARGS, "--setting-sources="], cwd: temp("cwd"), env };
    let error: unknown;
    try {
      assertSpawnPlanAuthOn(process.platform, request, PLAIN);
    } catch (e) {
      error = e;
    }
    expect(refusal(error)).toContain(`${OAUTH} holds a value that ${NOT_A_TOKEN}`);
  });

  it("an env block: a value without the shape is refused, naming the source; only a string passes", () => {
    for (const value of [SECRET, " ", "sk-ant-oat", 1, true, null, { token: TOKEN }, [TOKEN], [SECRET]]) {
      const m = msg({ settings: { env: { [OAUTH]: value } } });
      expect(m, json(value)).toContain(`${OAUTH} (env in options.settings) holds a value that ${NOT_A_TOKEN}`);
    }
    expect(msg({ settings: { env: { [OAUTH]: TOKEN } } })).toBeUndefined();
    expect(msg({ settings: { env: { [OAUTH]: "" } } })).toBeUndefined();
    const file = put(join(conf, "settings.json"), json({ env: { [OAUTH]: SECRET } }));
    expect(msg({ settingSources: ["user"] })).toContain(`${OAUTH} (env in user settings ${file})`);
  });

  it("the env block of a config file is judged the same way at the spawn", () => {
    for (const name of [".claude.json", ".config.json"]) {
      const file = put(join(conf, name), json({ env: { [OAUTH]: SECRET } }));
      expect(spawnMsg({})).toContain(`${OAUTH} (env in config file ${file}) holds a value that ${NOT_A_TOKEN}`);
      put(file, json({ env: { [OAUTH]: TOKEN } }));
      expect(spawnMsg({})).toBeUndefined();
      rmSync(file);
    }
  });

  it("win32 rules: another letter case of the name in a block is judged too", () => {
    expect(msg({ settings: { env: { claude_code_oauth_token: SECRET } } }, "win32")).toContain(
      `${OAUTH} (env in options.settings)`,
    );
  });
});
