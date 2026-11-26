// T21 round 7 unit tests (developer): spec decision 60 in `plan-guard.ts`. A settings `env` block follows the
// allow list of `options.env` (`SAFE_ENV_NAMES`): in every settings source the check reads, a name that is not
// on the list and has a value that is not blank refuses the session, naming the source and the name, never the
// value. Billing names keep their own text; the place names of round 6 stay refused set at all.
// Never reads the real home, Program Files or registry: HOME, USERPROFILE and CLAUDE_CONFIG_DIR point at a temp
// dir, every env handed to the spawn check names that temp home, every check passes a temp cwd, and a stub
// managed-policy probe is installed for every test.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  setManagedPolicyProbe,
  snapshotOptions,
  withPlanGuard,
} from "../../../src/session/plan-guard.js";
import type { AgentDriver, DriverEvent } from "../../../src/session/types.js";

const KEY = "ANTHROPIC_API_KEY";
const MANAGED = "CLAUDE_CODE_MANAGED_SETTINGS_PATH";
const HEADERS = "ANTHROPIC_CUSTOM_HEADERS";
const BASE_URL = "ANTHROPIC_BASE_URL";
const SECRET = "t21-r7-unit-secret-value";
const MARK = "t21-r7-unit-value-mark";
/** A value that would matter to the CLI; it holds both marks, so a message that shows a value is caught. */
const VALUE = `x-api-key: ${SECRET} ${MARK}`;
const NOT_LISTED = "not on the list of env names known to be safe";
const BILLS = "would bill per call";
const MOVES = "it moves where the child reads its config";
const DESCRIBED = "a name that is not plain printable text";
const TOUCHED = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", KEY, MANAGED, HEADERS, BASE_URL];
const NONE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const SDK_ARGS = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"];
/** What SDK 0.3.331 passes as `this` for a session with no `extraArgs`, and no program path (the native CLI). */
const PLAIN = { sdkOptions: { extraArgs: {}, executableArgs: [] }, program: undefined };
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
let home = "";

function temp(label: string): string {
  const d = mkdtempSync(join(tmpdir(), `ultron-t21r7-${label}-`));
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

/** The first check's refusal for a block in `options.settings`, or undefined. */
function blockMsg(env: unknown, platform: NodeJS.Platform = process.platform): string | undefined {
  return msg({ settings: { env } }, platform);
}

interface Request {
  args?: string[];
  cwd?: string;
  env?: Record<string, unknown>;
}

/** The spawn check's refusal for a request as SDK 0.3.331 builds it, in the temp home, or undefined. */
function spawnMsg(r: Request, platform: NodeJS.Platform = process.platform): string | undefined {
  const request = {
    command: "claude",
    args: [...SDK_ARGS, ...(r.args ?? ["--setting-sources="])],
    cwd: r.cwd ?? temp("cwd"),
    env: { HOME: home, USERPROFILE: home, PATH: "/bin", ...(r.env ?? {}) },
  };
  try {
    assertSpawnPlanAuthOn(platform, request, PLAIN);
    return undefined;
  } catch (e) {
    const message = refusal(e);
    expect(message).toContain("The Claude process was not started.");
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

// ================================================================== 60 (a): every source, both checks

describe("decision 60 (a): a name off the list in a settings env block is refused, naming source and name", () => {
  const dirty = { env: { [HEADERS]: VALUE } };

  it("options.settings as an object, as JSON text and as a file path", () => {
    const file = put(join(temp("flag"), "flag.json"), json(dirty));
    for (const settings of [dirty, json(dirty), file]) {
      const m = msg({ settings });
      expect(m).toContain(`The env block of options.settings sets ${HEADERS},`);
      expect(m).toContain(`${NOT_LISTED} for the Claude process (SAFE_ENV_NAMES)`);
      expect(m).not.toContain(BILLS);
    }
  });

  it("names that send the session elsewhere, load code or are made up: each is refused by name", () => {
    for (const name of [
      BASE_URL,
      "ANTHROPIC_UNIX_SOCKET",
      "HTTPS_PROXY",
      "NO_PROXY",
      "NODE_EXTRA_CA_CERTS",
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "BUN_OPTIONS",
      "NODE_OPTIONS",
      "LD_PRELOAD",
      "ANTHROPIC_MODEL",
      "DISABLE_TELEMETRY",
      "T21R7U_MADE_UP",
    ]) {
      expect(blockMsg({ [name]: MARK }), name).toContain(`sets ${name},`);
    }
  });

  it("the user, project and local settings files, when their source is in use", () => {
    const c = temp("c");
    const files = {
      user: put(join(home, ".claude", "settings.json"), json(dirty)),
      project: put(join(c, ".claude", "settings.json"), json(dirty)),
      local: put(join(c, ".claude", "settings.local.json"), json(dirty)),
    };
    for (const [source, file] of Object.entries(files)) {
      const m = msg({ settingSources: [source], cwd: c });
      expect(m, source).toContain(`The env block of ${source} settings ${file} sets ${HEADERS},`);
    }
    expect(msg({ settingSources: [], cwd: c }), "no source in use: no file is read").toBeUndefined();
  });

  it("the spawn check: --settings in the real argv, as JSON text and as a file path", () => {
    const file = put(join(temp("flag"), "flag.json"), json(dirty));
    for (const value of [json(dirty), file]) {
      for (const args of [
        ["--setting-sources=", "--settings", value],
        ["--setting-sources=", `--settings=${value}`],
      ]) {
        expect(spawnMsg({ args })).toContain(`The env block of the child's --settings sets ${HEADERS},`);
      }
    }
  });

  it("the spawn check: the user file under the child's config dir, and the project and local files under its cwd", () => {
    const conf = temp("conf");
    const cwd = temp("cwd");
    const user = put(join(conf, "settings.json"), json(dirty));
    const project = put(join(cwd, ".claude", "settings.json"), json(dirty));
    const local = put(join(cwd, ".claude", "settings.local.json"), json(dirty));
    const env = { CLAUDE_CONFIG_DIR: conf };
    const at = (sources: string) => spawnMsg({ env, cwd, args: [`--setting-sources=${sources}`] });
    expect(at("user")).toContain(`The env block of user settings ${user} sets ${HEADERS},`);
    expect(at("project")).toContain(`The env block of project settings ${project} sets ${HEADERS},`);
    expect(at("local")).toContain(`The env block of local settings ${local} sets ${HEADERS},`);
    expect(at(""), "no source in use: no file is read").toBeUndefined();
  });

  it("one refusal names every source with its names, each once", () => {
    const c = temp("c");
    const user = put(join(home, ".claude", "settings.json"), json({ env: { [BASE_URL]: MARK } }));
    const m = msg({
      settings: { env: { [HEADERS]: VALUE, HTTPS_PROXY: MARK } },
      settingSources: ["user"],
      cwd: c,
    });
    expect(m).toContain(
      `The env block of options.settings sets ${HEADERS} and HTTPS_PROXY, and the env block of user settings ${user} sets ${BASE_URL}, which are ${NOT_LISTED}`,
    );
    expect(m).toContain("and that process would apply them. Unset them to use your Claude plan");
    expect(m?.split(HEADERS).length, "the name once").toBe(2);
  });

  it("one name in one block: the message speaks of one", () => {
    expect(blockMsg({ [HEADERS]: VALUE })).toBe(
      `The env block of options.settings sets ${HEADERS}, which is ${NOT_LISTED} for the Claude process (SAFE_ENV_NAMES), and that process would apply it. Unset it to use your Claude plan, or pass --allow-api-key.`,
    );
  });

  it("the public check and withPlanGuard refuse it too; the inner driver never runs", async () => {
    const options = { settings: dirty, settingSources: [], cwd: temp("c") };
    expect(() => assertPlanAuth(options as AssertPlanAuthOptions)).toThrow(PlanAuthError);
    let ran = false;
    const inner: AgentDriver = {
      async *run(): AsyncIterable<DriverEvent> {
        ran = true;
        yield { type: "result", result: { sessionId: "s", subtype: "success", errors: [], costUsd: 0, turns: 1 } };
      },
    };
    const run = withPlanGuard(inner).run({ key: "k", prompt: "p", options });
    const caught = await run[Symbol.asyncIterator]()
      .next()
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(refusal(caught)).toContain(`sets ${HEADERS},`);
    expect(ran).toBe(false);
  });

  it("the snapshot of a driver that starts a child (SdkDriver's first check) is judged the same way", () => {
    const snapshot = snapshotOptions({ settings: dirty, settingSources: [], cwd: temp("c") }, { pinChild: true });
    let caught: unknown;
    try {
      assertSnapshotPlanAuthOn(process.platform, snapshot);
    } catch (e) {
      caught = e;
    }
    expect(refusal(caught)).toContain(`The env block of options.settings sets ${HEADERS},`);
  });

  it("allowApiKey: true switches the rule off", () => {
    expect(() =>
      assertPlanAuth({
        allowApiKey: true,
        settings: dirty,
        settingSources: [],
        cwd: temp("c"),
      } as AssertPlanAuthOptions),
    ).not.toThrow();
  });
});

// ================================================================== 60 (b): values

describe("decision 60 (b): a blank value counts as unset; any other value counts as set", () => {
  // Round 8 (decision 61 b): blank is the empty string alone. White space, which went ahead here, is refused.
  it("an empty string goes ahead, in the option and in a file; a string of white space does not", () => {
    const block = (value: string) => ({
      [HEADERS]: value,
      [BASE_URL]: value,
      T21R7U_MADE_UP: value,
      [KEY]: value,
      [MANAGED]: value,
    });
    expect(blockMsg(block("")), '""').toBeUndefined();
    put(join(home, ".claude", "settings.json"), json({ env: block("") }));
    expect(msg({ settingSources: ["user"] }), '""').toBeUndefined();
    for (const white of [" ", "\t\n"]) {
      const m = blockMsg(block(white));
      expect(m, json(white)).toContain(`sets ${HEADERS} and ${BASE_URL} and T21R7U_MADE_UP,`);
      expect(m, json(white)).toContain(`${KEY} (env in options.settings)`);
      expect(m, json(white)).toContain(`${MANAGED} (env in options.settings)`);
    }
  });

  it("a value that is not text counts as set: the CLI applies the text of a list, a number or a boolean", () => {
    for (const value of [[VALUE], 0, 7, true, false]) {
      expect(blockMsg({ [HEADERS]: value }), json(value)).toContain(`sets ${HEADERS},`);
    }
  });

  it("fail closed: an object, null, and a list whose text would be blank count as set too", () => {
    for (const value of [{ "x-api-key": SECRET }, null, [], [""], [[]]]) {
      expect(blockMsg({ [HEADERS]: value }), json(value)).toContain(`sets ${HEADERS},`);
      expect(msg({ settings: json({ env: { [HEADERS]: value } }) }), json(value)).toContain(`sets ${HEADERS},`);
    }
  });

  it("one name twice in JSON text: the last one counts, as for the CLI", () => {
    const setLast = `{"env":{"${HEADERS}":"","${HEADERS}":${json(VALUE)}}}`;
    const blankLast = `{"env":{"${HEADERS}":${json(VALUE)},"${HEADERS}":""}}`;
    expect(msg({ settings: setLast })).toContain(`sets ${HEADERS},`);
    expect(msg({ settings: blankLast })).toBeUndefined();
  });

  it("two `env` keys in JSON text: the last block counts, as for the CLI", () => {
    const dirtyLast = `{"env":{"TZ":"UTC"},"env":{"${HEADERS}":${json(VALUE)}}}`;
    const cleanLast = `{"env":{"${HEADERS}":${json(VALUE)}},"env":{"TZ":"UTC"}}`;
    expect(msg({ settings: dirtyLast })).toContain(`sets ${HEADERS},`);
    expect(msg({ settings: cleanLast })).toBeUndefined();
    put(join(home, ".claude", "settings.json"), dirtyLast);
    expect(msg({ settingSources: ["user"] })).toContain(`sets ${HEADERS},`);
  });
});

// ================================================================== 60 (c): billing names

describe("decision 60 (c): a billing name in a block keeps its own refusal text", () => {
  it("a billing name alone: the billing sentence, not the list sentence", () => {
    const m = blockMsg({ [KEY]: `${SECRET}${MARK}` });
    expect(m).toBe(
      `${KEY} (env in options.settings) is set, so this session ${BILLS}. Unset it to use your Claude plan, or pass --allow-api-key.`,
    );
  });

  it("a billing name and a name off the list in one block: both sentences, each name in its own", () => {
    const m = blockMsg({ [KEY]: `${SECRET}${MARK}`, [HEADERS]: VALUE });
    expect(m).toContain(`${KEY} (env in options.settings) is set, so this session ${BILLS}.`);
    expect(m).toContain(`The env block of options.settings sets ${HEADERS}, which is ${NOT_LISTED}`);
    expect(m).toContain("Unset them to use your Claude plan");
  });

  it("the managed-settings path (decision 54) in a block: the billing sentence when set, unset when blank", () => {
    const m = blockMsg({ [MANAGED]: join(temp("m"), MARK) });
    expect(m).toContain(`${MANAGED} (env in options.settings) is set, so this session ${BILLS}.`);
    expect(m).not.toContain(NOT_LISTED);
    expect(blockMsg({ [MANAGED]: "" })).toBeUndefined();
    const flag = `--settings=${json({ env: { [MANAGED]: "x" } })}`;
    expect(spawnMsg({ args: ["--setting-sources=", flag] })).toContain(`${MANAGED} (env in the child's --settings)`);
  });
});

// ================================================================== the name

describe("decision 60: how a block's name is matched", () => {
  it("win32 rules: a name off the list in lower or mixed case is refused, shown as the block wrote it", () => {
    for (const name of ["anthropic_custom_headers", "Anthropic_Base_Url", "https_proxy", "Node_Options"]) {
      expect(blockMsg({ [name]: MARK }, "win32"), name).toContain(`sets ${name},`);
    }
  });

  it("win32 rules: a listed name in any ASCII case goes ahead", () => {
    const env = { tz: "UTC", Lang: "C", Path: "/bin", systemroot: "C:\\Windows", temp: "t", Term: "dumb" };
    expect(blockMsg(env, "win32")).toBeUndefined();
  });

  it("linux rules: names match exactly, so a lower-case form of a listed name is off the list", () => {
    expect(blockMsg({ TZ: "UTC", LANG: "C" }, "linux")).toBeUndefined();
    expect(blockMsg({ tz: MARK }, "linux")).toContain("sets tz,");
  });

  it("win32 rules: a letter outside ASCII that JavaScript folds onto a listed name does not make it listed", () => {
    const longS = String.fromCodePoint(0x17f); // upper-cases to "S"
    const m = blockMsg({ [`${longS}YSTEMROOT`]: MARK, [`T${String.fromCodePoint(0xff3a)}`]: MARK }, "win32");
    expect(m).toContain(`sets ${DESCRIBED},`);
  });

  it("a key that holds '=' or is empty is never listed: refused when set, described and not shown", () => {
    for (const key of [`${HEADERS}=${SECRET}`, `TZ=${MARK}`, "=C:", ""]) {
      const m = blockMsg({ [key]: "x" });
      expect(m, json(key)).toContain(`The env block of options.settings sets ${DESCRIBED},`);
      expect(m, json(key)).not.toContain("TZ");
      expect(blockMsg({ [key]: "" }), `${json(key)} blank`).toBeUndefined();
    }
  });

  it("`__proto__` and `constructor` are names like any other, in JSON text and in a file", () => {
    for (const name of ["__proto__", "constructor"]) {
      const text = `{"env":{${json(name)}:${json(VALUE)}}}`;
      expect(msg({ settings: text }), name).toContain(`sets ${name},`);
      put(join(home, ".claude", "settings.json"), text);
      expect(msg({ settingSources: ["user"] }), name).toContain(`sets ${name},`);
    }
    const nested = `{"env":{"__proto__":{"${HEADERS}":${json(VALUE)}}}}`;
    expect(msg({ settings: nested }), "an object value counts as set").toContain("sets __proto__,");
  });

  it("a name longer than a refusal shows, or with a blank or a control character in it, is described", () => {
    const m = blockMsg({ [`T21R7U_${"X".repeat(80)}`]: MARK, "A B": MARK, [`A${String.fromCodePoint(7)}`]: MARK });
    expect(m).toContain(`sets ${DESCRIBED},`);
    expect(m).not.toContain("XXXX");
  });
});

// ================================================================== the place names of round 6

describe("decision 60 adds refusals only: round 6's rule for the names the config is found by stays", () => {
  it("a listed place name in a block is still refused, set at all, with round 6's text", () => {
    for (const name of ["CLAUDE_CONFIG_DIR", "HOME", "USERPROFILE"]) {
      for (const value of [join(temp("other"), MARK), "", " "]) {
        const m = blockMsg({ [name]: value });
        expect(m, `${name} ${json(value)}`).toContain(`${name} (env in options.settings: ${MOVES}`);
        expect(m, name).not.toContain(NOT_LISTED);
      }
    }
  });

  it("a place name off the list keeps round 6's text, blank too, and is not named a second time", () => {
    for (const name of ["APPDATA", "ANTHROPIC_CONFIG_DIR", "XDG_CONFIG_HOME"]) {
      for (const value of [join(temp("other"), MARK), ""]) {
        const m = blockMsg({ [name]: value });
        expect(m, `${name} ${json(value)}`).toContain(`${name} (env in options.settings: ${MOVES}`);
        expect(m, name).not.toContain(NOT_LISTED);
      }
    }
  });

  it("linux rules: a lower-case place name is another name, and no longer goes ahead", () => {
    const m = blockMsg({ claude_config_dir: join(temp("other"), MARK) }, "linux");
    expect(m).toContain("sets claude_config_dir,");
    expect(m).not.toContain(MOVES);
    expect(blockMsg({ claude_config_dir: "x" }, "win32")).toContain(
      `CLAUDE_CONFIG_DIR (env in options.settings: ${MOVES}`,
    );
  });
});

// ================================================================== over-refusal

describe("decision 60: what must still go ahead", () => {
  const plain = {
    model: "sonnet",
    permissions: { allow: ["Read"], deny: ["Bash"] },
    hooks: { PreToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "echo hi" }] }] },
  };
  const listed = { TZ: "UTC", LANG: "C", TERM: "dumb", PATH: "/bin", TEMP: "t", TMP: "t", TMPDIR: "t" };

  /** Both checks for `content` in the option (object, JSON text, file) and in the user, project and local files. */
  function everySource(content: Record<string, unknown>): (string | undefined)[] {
    const c = temp("c");
    const conf = temp("conf");
    const flag = put(join(temp("flag"), "flag.json"), json(content));
    put(join(conf, "settings.json"), json(content));
    put(join(c, ".claude", "settings.json"), json(content));
    put(join(c, ".claude", "settings.local.json"), json(content));
    const env = { CLAUDE_CONFIG_DIR: conf };
    return [
      msg({ settings: content }),
      msg({ settings: json(content) }),
      msg({ settings: flag }),
      msg({ settingSources: ["user", "project", "local"], cwd: c, env: { ...env, HOME: home, USERPROFILE: home } }),
      spawnMsg({ env, cwd: c, args: ["--setting-sources=user,project,local", "--settings", json(content)] }),
      spawnMsg({ env, cwd: c, args: ["--setting-sources=user,project,local", "--settings", flag] }),
    ];
  }

  it("settings with no env block, with an empty one, and with listed names only, in every source", () => {
    for (const content of [plain, { ...plain, env: {} }, { ...plain, env: listed }]) {
      expect(everySource(content), json(Object.keys(content))).toEqual(Array(6).fill(undefined));
    }
  });

  it("an `env` under another key (permissions.env) is not the CLI's block", () => {
    const content = {
      permissions: { allow: ["Read"], env: { [HEADERS]: VALUE } },
      sandbox: { env: { [KEY]: SECRET } },
    };
    expect(everySource(content)).toEqual(Array(6).fill(undefined));
  });

  it("an `env` that is not a record sets no name: not refused", () => {
    for (const env of [`${HEADERS}=${VALUE}`, [[HEADERS, VALUE]], [HEADERS], null, 7, true]) {
      expect(everySource({ env }), json(env)).toEqual(Array(6).fill(undefined));
    }
  });
});
