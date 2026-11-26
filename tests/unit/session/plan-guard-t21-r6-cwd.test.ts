// T21 round 6 unit tests (developer): the child's cwd as Windows reads it. When Windows starts a process it cuts
// dots and blanks from the end of the cwd's last part, and one dot from the end of any part, while Node's fs
// reads every part as written. A check that reads `<cwd>/.claude/settings.json` as written would then read one
// folder and the child would load the settings of another (measured with the bundled CLI 2.1.331: a project
// `apiKeyHelper` under `<dir>` is used by a child started with cwd `<dir>.`). Such a cwd is refused under win32
// rules. The same holds for a config dir or home that is not drive-absolute (`rel.`, `\\x\\conf.`): the CLI lets
// Windows resolve it, and a part loses one dot at its end (measured: a key in `rel/.claude.json` was used for
// `CLAUDE_CONFIG_DIR=rel.`). Never reads the real home, Program Files or registry: HOME, USERPROFILE and
// CLAUDE_CONFIG_DIR point at a temp dir, every check passes a temp cwd, and a stub managed-policy probe is
// installed for every test.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as guard from "../../../src/session/plan-guard.js";
import {
  type AssertPlanAuthOptions,
  assertPlanAuthOn,
  type ManagedPolicyProbe,
  PlanAuthError,
  setManagedPolicyProbe,
} from "../../../src/session/plan-guard.js";

const TOUCHED = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR"];
const NONE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const HELPER = JSON.stringify({ apiKeyHelper: "echo t21-r6-cwd-not-a-key" });
const CONSOLE_KEY = JSON.stringify({ primaryApiKey: "t21-r6-cwd-not-a-key" });
const win = process.platform === "win32";
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
let home = "";

interface Context {
  sdkOptions?: unknown;
  program?: unknown;
}
const PLAIN: Context = { sdkOptions: { extraArgs: {}, executableArgs: [] }, program: undefined };
type SpawnCheck = (platform: NodeJS.Platform, request: unknown, context: Context) => Record<string, unknown>;
const spawnCheck = (guard as unknown as Record<string, unknown>).assertSpawnPlanAuthOn as SpawnCheck;

function temp(label: string): string {
  const d = mkdtempSync(join(tmpdir(), `ultron-t21r6cwd-${label}-`));
  dirs.push(d);
  return d;
}

function put(file: string, data: string): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
}

/** A temp cwd that holds a project settings file with an `apiKeyHelper`. */
function projectWithHelper(): string {
  const c = temp("cwd");
  put(join(c, ".claude", "settings.json"), HELPER);
  return c;
}

/** The first check's refusal message, or undefined when it passes. */
function msg(o: Record<string, unknown>, platform: NodeJS.Platform): string | undefined {
  try {
    assertPlanAuthOn(platform, o as AssertPlanAuthOptions);
    return undefined;
  } catch (e) {
    expect(e, String(e)).toBeInstanceOf(PlanAuthError);
    expect((e as Error).message).toContain("--allow-api-key");
    return (e as Error).message;
  }
}

/** The spawn check's refusal message for a child with this cwd and exactly this env (no settings source), or undefined. */
function spawnEnvMsg(cwd: string, env: Record<string, string>, platform: NodeJS.Platform): string | undefined {
  const request = {
    command: "claude",
    args: ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--setting-sources="],
    cwd,
    env: { PATH: "/bin", ...env },
  };
  try {
    spawnCheck(platform, request, PLAIN);
    return undefined;
  } catch (e) {
    expect(e, String(e)).toBeInstanceOf(PlanAuthError);
    expect((e as Error).message).toContain("--allow-api-key");
    return (e as Error).message;
  }
}

/** The spawn check's refusal message for a child with this cwd and these settings sources, or undefined. */
function spawnMsg(cwd: string, sources: string, platform: NodeJS.Platform): string | undefined {
  const request = {
    command: "claude",
    args: [
      "--output-format",
      "stream-json",
      "--verbose",
      "--input-format",
      "stream-json",
      `--setting-sources=${sources}`,
    ],
    cwd,
    env: { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), PATH: "/bin" },
  };
  try {
    spawnCheck(platform, request, PLAIN);
    return undefined;
  } catch (e) {
    expect(e, String(e)).toBeInstanceOf(PlanAuthError);
    expect((e as Error).message).toContain("--allow-api-key");
    return (e as Error).message;
  }
}

beforeEach(() => {
  for (const name of TOUCHED) saved.set(name, process.env[name]);
  home = temp("home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, ".claude");
  setManagedPolicyProbe(NONE);
});

afterEach(() => {
  setManagedPolicyProbe(undefined);
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Endings Windows cuts from the last part of a cwd when it starts a child (measured on Windows 11). */
const CUT_TAILS = [".", " ", "..", "...", ". .", " .", ".  "];

describe("round 6: what Windows does with a cwd that ends in a dot or a blank (the fact the rule rests on)", () => {
  it("a child started with cwd <dir>. or <dir><blank> runs in <dir>, while Node's fs reads the path as written", () => {
    if (!win) return; // POSIX starts a child in the folder exactly as written
    const c = temp("cwd");
    put(join(c, "here.txt"), "x");
    const script = "process.stdout.write(String(require('node:fs').existsSync('here.txt')))";
    for (const tail of CUT_TAILS) {
      const written = `${c}${tail}`;
      const child = spawnSync(process.execPath, ["-e", script], { cwd: written, encoding: "utf8", windowsHide: true });
      expect(child.stdout, `child with cwd ending in ${JSON.stringify(tail)}`).toBe("true");
      expect(existsSync(join(written, "here.txt")), `Node's fs, cwd ending in ${JSON.stringify(tail)}`).toBe(false);
    }
  }, 30_000);
});

describe("round 6: a cwd that Windows would cut is refused under win32 rules (first check)", () => {
  it.each(CUT_TAILS)(
    "the last part ends in %j: refused, naming cwd, though the project settings there hold a helper",
    (tail) => {
      const c = projectWithHelper();
      const m = msg({ cwd: `${c}${tail}`, settingSources: ["project"] }, "win32");
      expect(m).toMatch(/\bcwd\b/);
      expect(m).toContain("ends in a dot or a blank");
    },
  );

  it("refused with no settings source too: every relative path of the child resolves against its cwd", () => {
    const c = temp("cwd");
    expect(msg({ cwd: `${c}.`, settingSources: [] }, "win32")).toMatch(/\bcwd\b/);
    expect(msg({ cwd: `${c} `, settingSources: [] }, "win32")).toMatch(/\bcwd\b/);
  });

  it("a part in the middle that ends in a dot or a blank is refused", () => {
    const c = projectWithHelper();
    mkdirSync(join(c, "sub"), { recursive: true });
    expect(msg({ cwd: join(`${c}.`, "sub"), settingSources: [] }, "win32")).toMatch(/\bcwd\b/);
    expect(msg({ cwd: join(`${c} `, "sub"), settingSources: [] }, "win32")).toMatch(/\bcwd\b/);
  });

  it("a last part of only dots or blanks is refused", () => {
    const c = projectWithHelper();
    for (const part of [" ", "...", ". ", ".. "]) {
      expect(msg({ cwd: `${c}${sep}${part}`, settingSources: ["project"] }, "win32"), JSON.stringify(part)).toMatch(
        /\bcwd\b/,
      );
    }
  });

  it("refused also when a folder really named <dir>. exists beside <dir>", () => {
    // Both folders exist: <dir> (where Windows would start the child) and a folder really named <dir>. (which
    // Node can make and read, and which holds no settings). The session is refused for its cwd all the same.
    const c = projectWithHelper();
    mkdirSync(`${c}.`, { recursive: true });
    dirs.push(`${c}.`);
    expect(msg({ cwd: `${c}.`, settingSources: ["project"] }, "win32")).toMatch(/\bcwd\b/);
  });
});

describe("round 6: a cwd that Windows would cut is refused under win32 rules (spawn check)", () => {
  it.each(CUT_TAILS)("the last part ends in %j: the child is not started", (tail) => {
    const c = projectWithHelper();
    const m = spawnMsg(`${c}${tail}`, "project", "win32");
    expect(m).toContain("The Claude process was not started.");
    expect(m).toMatch(/\bcwd\b/);
    expect(m).toContain("ends in a dot or a blank");
  });

  it("refused for ultron's own sessions too (no settings source)", () => {
    const c = temp("cwd");
    expect(spawnMsg(`${c}.`, "", "win32")).toMatch(/\bcwd\b/);
  });

  it("a part in the middle that ends in a dot is refused", () => {
    const c = projectWithHelper();
    mkdirSync(join(c, "sub"), { recursive: true });
    expect(spawnMsg(join(`${c}.`, "sub"), "", "win32")).toMatch(/\bcwd\b/);
  });
});

describe("round 6: ordinary cwds are not refused for their spelling", () => {
  it("dots and blanks inside a part, a leading dot, a trailing separator and a trailing /. go ahead", () => {
    const root = temp("root");
    for (const name of ["my.project", "v1.2.3", ".hidden", "my project", "a .b", "...x"]) {
      const c = join(root, name);
      mkdirSync(c, { recursive: true });
      expect(msg({ cwd: c, settingSources: ["project"] }, "win32"), name).toBeUndefined();
      expect(spawnMsg(c, "project", "win32"), name).toBeUndefined();
    }
    const c = join(root, "my.project");
    expect(msg({ cwd: `${c}${sep}`, settingSources: ["project"] }, "win32")).toBeUndefined();
    expect(msg({ cwd: `${c}${sep}.`, settingSources: ["project"] }, "win32")).toBeUndefined();
    expect(spawnMsg(`${c}${sep}`, "project", "win32")).toBeUndefined();
  });

  it("a helper in such a folder is still found and refused as before", () => {
    const root = temp("root");
    const c = join(root, "my.project");
    put(join(c, ".claude", "settings.json"), HELPER);
    expect(msg({ cwd: c, settingSources: ["project"] }, "win32")).toContain("apiKeyHelper");
    expect(spawnMsg(c, "project", "win32")).toContain("apiKeyHelper");
  });

  it("a namespaced cwd (the \\\\?\\ prefix) is judged by its parts after the prefix", () => {
    if (!win) return; // a Windows spelling
    const c = temp("cwd");
    expect(msg({ cwd: `\\\\?\\${c}`, settingSources: [] }, "win32")).toBeUndefined();
    expect(msg({ cwd: `\\\\?\\${c}.`, settingSources: [] }, "win32")).toMatch(/\bcwd\b/);
  });

  it("under POSIX rules a cwd is read as written: a trailing dot names another folder, and nothing is refused", () => {
    const c = projectWithHelper();
    expect(msg({ cwd: `${c}.`, settingSources: ["project"] }, "linux")).toBeUndefined();
    expect(spawnMsg(`${c}.`, "project", "linux")).toBeUndefined();
  });
});

// ================================================================== a config dir or home Windows cuts for the child

describe("round 6: a config dir that ends a part in a dot or a blank is refused under win32 rules", () => {
  /** A temp cwd with a Console key in `<cwd>/k/.claude.json` and in `<cwd>/k/sub/.claude.json`. */
  function cwdWithKey(): string {
    const c = temp("cwd");
    put(join(c, "k", ".claude.json"), CONSOLE_KEY);
    put(join(c, "k", "sub", ".claude.json"), CONSOLE_KEY);
    return c;
  }
  const conf = (value: string): Record<string, string> => ({ HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: value });

  it.each(["k.", `.${sep}k.`, `k.${sep}sub`, `k${sep}sub.`, "k ", "k.. "])(
    "relative %j, the form the CLI lets Windows resolve: the child is not started, naming CLAUDE_CONFIG_DIR",
    (value) => {
      const m = spawnEnvMsg(cwdWithKey(), conf(value), "win32");
      expect(m).toContain("The Claude process was not started.");
      expect(m).toContain("CLAUDE_CONFIG_DIR");
      expect(m).toContain("ends in a dot or a blank");
    },
  );

  it("an absolute one is refused too, whatever folder really has that name", () => {
    const c = cwdWithKey();
    expect(spawnEnvMsg(c, conf(`${join(c, "k")}.`), "win32")).toContain("CLAUDE_CONFIG_DIR");
    expect(spawnEnvMsg(c, conf(join(`${join(c, "k")}.`, "sub")), "win32")).toContain("CLAUDE_CONFIG_DIR");
  });

  it("rooted with no drive letter, the form the fuzz found: refused", () => {
    if (!win) return; // a Windows spelling: on POSIX a leading separator is an absolute path
    const c = cwdWithKey();
    const rooted = join(c, "k").slice(2); // \Users\...\k on the drive of the cwd
    expect(spawnEnvMsg(c, conf(`${rooted}.`), "win32")).toContain("CLAUDE_CONFIG_DIR");
  });

  it("the first check refuses it as well", () => {
    const c = cwdWithKey();
    const m = msg({ cwd: c, settingSources: ["user"], env: conf("k.") }, "win32");
    expect(m).toContain("CLAUDE_CONFIG_DIR");
    expect(m).toContain("ends in a dot or a blank");
  });

  it("ordinary names go ahead: dots and blanks inside a part, a leading dot", () => {
    const c = temp("cwd");
    for (const value of ["my.conf", `v1.2${sep}conf dir`, ".claude", "...x"]) {
      mkdirSync(join(c, value), { recursive: true });
      expect(spawnEnvMsg(c, conf(value), "win32"), value).toBeUndefined();
    }
  });

  it("the key in the folder as written is still found", () => {
    const c = cwdWithKey();
    expect(spawnEnvMsg(c, conf("k"), "win32")).toContain("primaryApiKey");
    expect(spawnEnvMsg(c, conf(`k${sep}sub`), "win32")).toContain("primaryApiKey");
  });

  it("under POSIX rules the value is read as written: no such folder, nothing refused", () => {
    const c = cwdWithKey();
    expect(spawnEnvMsg(c, conf("k."), "linux")).toBeUndefined();
  });
});

describe("round 6: a home that ends a part in a dot or a blank is refused under win32 rules", () => {
  /** A temp cwd with a Console key in `<cwd>/h/.claude.json` (the home `h`, relative to the cwd). */
  function cwdWithHomeKey(): string {
    const c = temp("cwd");
    put(join(c, "h", ".claude.json"), CONSOLE_KEY);
    return c;
  }

  it.each(["h.", `.${sep}h.`, "h "])(
    "USERPROFILE and HOME %j with no config dir: the child is not started",
    (value) => {
      const m = spawnEnvMsg(cwdWithHomeKey(), { HOME: value, USERPROFILE: value }, "win32");
      expect(m).toContain("The Claude process was not started.");
      expect(m).toMatch(/\b(HOME|USERPROFILE)\b/);
      expect(m).toContain("ends in a dot or a blank");
    },
  );

  it("an absolute home with such a part is refused too", () => {
    const c = cwdWithHomeKey();
    const value = `${join(c, "h")}.`;
    expect(spawnEnvMsg(c, { HOME: value, USERPROFILE: value }, "win32")).toMatch(/\b(HOME|USERPROFILE)\b/);
  });

  it("the key under the home as written is still found, and an ordinary home goes ahead", () => {
    const c = cwdWithHomeKey();
    expect(spawnEnvMsg(c, { HOME: "h", USERPROFILE: "h" }, "win32")).toContain("primaryApiKey");
    mkdirSync(join(c, "my.home v1"), { recursive: true });
    expect(spawnEnvMsg(c, { HOME: "my.home v1", USERPROFILE: "my.home v1" }, "win32")).toBeUndefined();
  });

  it("under POSIX rules the value is read as written: nothing refused", () => {
    const c = cwdWithHomeKey();
    expect(spawnEnvMsg(c, { HOME: "h.", USERPROFILE: "h." }, "linux")).toBeUndefined();
  });
});
