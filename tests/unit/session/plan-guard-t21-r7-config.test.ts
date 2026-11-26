// T21 round 7 unit tests (developer): the `env` block of the CLI's config files (proposed 60 g, see
// `sdlc/v0/tasks/T21/plan.md`, round 7). Measured with the bundled CLI 2.1.331: it applies the `env` block of
// `.claude.json` (under the config dir, or under the home when no config dir is set) and of the legacy
// `.config.json` to its own env like a user settings block, also with no settings source (`--setting-sources=`);
// `ANTHROPIC_API_KEY` there makes `auth status` report `api_key`. The spawn check has read these files since
// round 6 for `primaryApiKey`; their block now goes through the same judge as a settings block.
// Never reads the real home, Program Files or registry: every env handed to the spawn check names a temp home,
// every check passes a temp cwd, and a stub managed-policy probe is installed for every test.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AssertPlanAuthOptions,
  assertPlanAuthOn,
  assertSpawnPlanAuthOn,
  type ManagedPolicyProbe,
  PlanAuthError,
  setManagedPolicyProbe,
} from "../../../src/session/plan-guard.js";

const KEY = "ANTHROPIC_API_KEY";
const HEADERS = "ANTHROPIC_CUSTOM_HEADERS";
const SECRET = "t21-r7-unit-config-secret";
const MARK = "t21-r7-unit-config-mark";
const VALUE = `x-api-key: ${SECRET} ${MARK}`;
const NOT_LISTED = "not on the list of env names known to be safe";
const TOUCHED = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", KEY, HEADERS];
const NONE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const SDK_ARGS = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"];
/** What SDK 0.3.331 passes as `this` for a session with no `extraArgs`, and no program path (the native CLI). */
const PLAIN = { sdkOptions: { extraArgs: {}, executableArgs: [] }, program: undefined };
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
let home = "";

function temp(label: string): string {
  const d = mkdtempSync(join(tmpdir(), `ultron-t21r7c-${label}-`));
  dirs.push(d);
  return d;
}

function put(file: string, content: unknown): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

/**
 * The spawn check's refusal for a request as SDK 0.3.331 builds it for ultron's own sessions (no settings source),
 * in the temp home and with `more` in the child's env; undefined when the request goes through.
 */
function spawnMsg(more: Record<string, string> = {}, platform: NodeJS.Platform = process.platform): string | undefined {
  const request = {
    command: "claude",
    args: [...SDK_ARGS, "--setting-sources="],
    cwd: temp("cwd"),
    env: { HOME: home, USERPROFILE: home, PATH: "/bin", ...more },
  };
  try {
    assertSpawnPlanAuthOn(platform, request, PLAIN);
    return undefined;
  } catch (e) {
    expect(e, String(e)).toBeInstanceOf(PlanAuthError);
    const message = (e as Error).message;
    expect(message).toContain("The Claude process was not started.");
    expect(message).toContain("--allow-api-key");
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain(MARK);
    return message;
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

describe("proposed 60 (g): the env block of a config file the spawn check reads follows the allow list", () => {
  it(".claude.json and the legacy .config.json under the child's config dir, with no settings source in use", () => {
    for (const name of [".claude.json", ".config.json"]) {
      const conf = temp("conf");
      const file = put(join(conf, name), { numStartups: 3, env: { [HEADERS]: VALUE } });
      const m = spawnMsg({ CLAUDE_CONFIG_DIR: conf });
      expect(m, name).toContain(`The env block of config file ${file} sets ${HEADERS}, which is ${NOT_LISTED}`);
    }
  });

  it("no config dir in the child's env: <home>/.claude.json and <home>/.claude/.config.json", () => {
    expect(spawnMsg()).toBeUndefined();
    const file = put(join(home, ".claude.json"), { env: { [HEADERS]: VALUE } });
    expect(spawnMsg()).toContain(`The env block of config file ${file} sets ${HEADERS},`);
    rmSync(file);
    const legacy = put(join(home, ".claude", ".config.json"), { env: { ANTHROPIC_BASE_URL: MARK } });
    expect(spawnMsg()).toContain(`The env block of config file ${legacy} sets ANTHROPIC_BASE_URL,`);
  });

  it("a billing name in the block keeps the billing text and names the file", () => {
    const conf = temp("conf");
    const file = put(join(conf, ".claude.json"), { env: { [KEY]: `${SECRET}${MARK}` } });
    const m = spawnMsg({ CLAUDE_CONFIG_DIR: conf });
    expect(m).toContain(`${KEY} (env in config file ${file}) is set, so this session would bill per call.`);
    expect(m).not.toContain(NOT_LISTED);
  });

  it("a block that moves the config is refused as in a settings source", () => {
    const conf = temp("conf");
    const file = put(join(conf, ".claude.json"), { env: { CLAUDE_CONFIG_DIR: join(temp("other"), MARK) } });
    expect(spawnMsg({ CLAUDE_CONFIG_DIR: conf })).toContain(
      `CLAUDE_CONFIG_DIR (env in config file ${file}: it moves where the child reads its config`,
    );
  });

  it("a key and a block in one file: both are named", () => {
    const conf = temp("conf");
    const file = put(join(conf, ".claude.json"), { primaryApiKey: SECRET, env: { [HEADERS]: VALUE } });
    const m = spawnMsg({ CLAUDE_CONFIG_DIR: conf });
    expect(m).toContain(`primaryApiKey (config file ${file})`);
    expect(m).toContain(`The env block of config file ${file} sets ${HEADERS},`);
  });

  it("win32 rules fold the name's case; a value that is not text counts as set", () => {
    const conf = temp("conf");
    put(join(conf, ".claude.json"), { env: { anthropic_custom_headers: [VALUE] } });
    expect(spawnMsg({ CLAUDE_CONFIG_DIR: conf }, "win32")).toContain("sets anthropic_custom_headers,");
  });

  // Round 8 (decision 61 b): the "blank values" row held " " and a tab, which count as set now; it holds "" only.
  it("what must still go ahead: no block, an empty one, listed names, empty values, an env that is no record", () => {
    for (const content of [
      { numStartups: 3 },
      { env: {} },
      { env: { TZ: "UTC", LANG: "C", PATH: "/bin" } },
      { env: { [HEADERS]: "", [KEY]: "", T21R7U_MADE_UP: "" } },
      { env: [[HEADERS, VALUE]] },
      { env: null },
      { projects: { "C:/x": { env: { [HEADERS]: VALUE } } } },
    ]) {
      const conf = temp("conf");
      put(join(conf, ".claude.json"), content);
      put(join(conf, ".config.json"), content);
      expect(spawnMsg({ CLAUDE_CONFIG_DIR: conf }), JSON.stringify(content)).toBeUndefined();
    }
  });

  it("the first check does not read the config files (round 6): the block is judged where the child starts", () => {
    put(join(home, ".claude", ".claude.json"), { env: { [HEADERS]: VALUE } });
    put(join(home, ".claude.json"), { env: { [HEADERS]: VALUE } });
    expect(() =>
      assertPlanAuthOn(process.platform, { settingSources: ["user"], cwd: temp("c") } as AssertPlanAuthOptions),
    ).not.toThrow();
  });
});
