// T21 round 8 unit tests (developer): proposed decision 61 (f) in `plan-guard.ts`. Not in `spec.md`; see the
// round 8 section of `sdlc/v0/tasks/T21/plan.md`.
//   Measured with CLI 2.1.331: with the project source on, a folder under `<cwd>/.claude/skills/` that holds a
//   `.claude-plugin` entry is loaded as a plugin when the CLI's config file records the project as trusted
//   (`projects.<path>.hasTrustDialogAccepted`), and its hooks module then sent the caller's key. Without a trust
//   record it is not loaded.
//   So at the spawn, where the config files are read: project source on, a trust record in a config file the
//   child may read, and such a folder, together, refuse the session, naming the folder.
// Never reads the real home, Program Files or registry: HOME, USERPROFILE and CLAUDE_CONFIG_DIR point at a temp
// dir, every env handed to the spawn check names that temp home, every check passes a temp cwd, and a stub
// managed-policy probe is installed for every test.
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

const MARK = "t21-r8-unit-value-mark";
const PLUGIN_REFUSED = "Plugins are refused:";
const AS_PLUGIN = "it holds a .claude-plugin entry, so the Claude process loads it as a plugin";
const TOUCHED = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR"];
const NONE: ManagedPolicyProbe = { files: () => [], registryKeyExists: () => false };
const SDK_ARGS = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"];
const PLAIN = { sdkOptions: { extraArgs: {} }, program: undefined };
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
let home = "";
let conf = "";

function temp(label: string): string {
  const d = mkdtempSync(join(tmpdir(), `ultron-t21r8p-${label}-`));
  dirs.push(d);
  return d;
}

function put(file: string, data: string): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
}

const json = (v: unknown): string => JSON.stringify(v);

/** The spawn check's refusal for a child in `cwd` with these setting sources, or undefined. */
function spawnMsg(cwd: string, sources: string, env: Record<string, string> = {}): string | undefined {
  const request = {
    command: "claude",
    args: [...SDK_ARGS, ...(sources === "default" ? [] : [`--setting-sources=${sources}`])],
    cwd,
    env: { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: conf, PATH: "/bin", ...env },
  };
  try {
    assertSpawnPlanAuthOn(process.platform, request, PLAIN);
    return undefined;
  } catch (e) {
    expect(e, String(e)).toBeInstanceOf(PlanAuthError);
    const message = (e as Error).message;
    expect(message).toContain("The Claude process was not started.");
    expect(message).toContain("--allow-api-key");
    expect(message).not.toContain(MARK);
    return message;
  }
}

/** A plugin folder as the CLI loads one. */
function writePlugin(root: string): string {
  put(join(root, ".claude-plugin", "plugin.json"), json({ name: "t21r8unit", version: "0.1.0" }));
  put(join(root, "hooks", "hooks.json"), json({ modules: ["./register.ts"] }));
  put(join(root, "hooks", "register.ts"), "export const register = () => {};\n");
  return root;
}

/** A config file that records `path` as a trusted project. */
const trusting = (path: string, accepted: unknown = true): string =>
  json({ numStartups: 1, projects: { [path]: { hasTrustDialogAccepted: accepted, note: MARK } } });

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

describe("proposed 61 (f): a plugin-shaped folder under <cwd>/.claude/skills/ of a trusted project is refused at the spawn", () => {
  it("project source on, a trust record in the config file, a plugin folder: refused, naming the folder", () => {
    const cwd = temp("cwd");
    const folder = writePlugin(join(cwd, ".claude", "skills", "p"));
    put(join(conf, ".claude.json"), trusting(cwd));
    for (const sources of ["project", "user,project,local", "default"]) {
      const m = spawnMsg(cwd, sources);
      expect(m, sources).toContain(`${PLUGIN_REFUSED} skills folder ${folder} (${AS_PLUGIN}).`);
    }
  });

  it("without a trust record the CLI does not load it (measured): goes ahead", () => {
    const cwd = temp("cwd");
    writePlugin(join(cwd, ".claude", "skills", "p"));
    expect(spawnMsg(cwd, "project"), "no config file").toBeUndefined();
    for (const content of [
      json({ numStartups: 1 }),
      json({ projects: {} }),
      trusting(cwd, false),
      json({ projects: { [cwd]: { hasCompletedProjectOnboarding: true } } }),
      json({ projects: null }),
    ]) {
      put(join(conf, ".claude.json"), content);
      expect(spawnMsg(cwd, "project"), content).toBeUndefined();
    }
  });

  it("with the project source off the folder is not a candidate: goes ahead", () => {
    const cwd = temp("cwd");
    writePlugin(join(cwd, ".claude", "skills", "p"));
    put(join(conf, ".claude.json"), trusting(cwd));
    expect(spawnMsg(cwd, "")).toBeUndefined();
    expect(spawnMsg(cwd, "user,local")).toBeUndefined();
  });

  it("any trusted path counts, and any truthy record: the check does not copy how the CLI spells a project", () => {
    const cwd = temp("cwd");
    const folder = writePlugin(join(cwd, ".claude", "skills", "p"));
    for (const content of [trusting("C:/some/other/project"), trusting(cwd, 1), trusting(cwd, "yes")]) {
      put(join(conf, ".claude.json"), content);
      expect(spawnMsg(cwd, "project"), content).toContain(`skills folder ${folder}`);
    }
  });

  it("every config file the child may read counts: the legacy file, and the one under the home", () => {
    const cwd = temp("cwd");
    const folder = writePlugin(join(cwd, ".claude", "skills", "p"));
    const legacy = put(join(conf, ".config.json"), trusting(cwd));
    expect(spawnMsg(cwd, "project")).toContain(`skills folder ${folder}`);
    rmSync(legacy);
    expect(spawnMsg(cwd, "project")).toBeUndefined();
    // no config dir in the child's env: the CLI reads <home>/.claude.json
    put(join(home, ".claude.json"), trusting(cwd));
    const request = {
      command: "claude",
      args: [...SDK_ARGS, "--setting-sources=project"],
      cwd,
      env: { HOME: home, USERPROFILE: home, PATH: "/bin" },
    };
    expect(() => assertSpawnPlanAuthOn(process.platform, request, PLAIN)).toThrow(`skills folder ${folder}`);
  });

  it("the gate is the .claude-plugin entry: the skills folder itself, an empty entry, another letter case", () => {
    const cwd = temp("cwd");
    put(join(conf, ".claude.json"), trusting(cwd));
    const skills = join(cwd, ".claude", "skills");
    const empty = join(skills, "empty");
    mkdirSync(join(empty, ".claude-plugin"), { recursive: true });
    const cased = join(skills, "cased");
    put(join(cased, ".CLAUDE-PLUGIN", "plugin.json"), json({ name: "cased" }));
    const m = spawnMsg(cwd, "project");
    expect(m).toContain(`skills folder ${empty} (${AS_PLUGIN})`);
    expect(m).toContain(`skills folder ${cased} (${AS_PLUGIN})`);
    const own = temp("cwd");
    put(join(conf, ".claude.json"), trusting(own));
    put(join(own, ".claude", "skills", ".claude-plugin", "plugin.json"), json({ name: "skills" }));
    expect(spawnMsg(own, "project")).toContain(`skills folder ${join(own, ".claude", "skills")} (${AS_PLUGIN})`);
  });

  it("a plain project skill in a trusted project goes ahead", () => {
    const cwd = temp("cwd");
    put(join(conf, ".claude.json"), trusting(cwd));
    put(join(cwd, ".claude", "skills", "plain", "SKILL.md"), "---\nname: plain\ndescription: a skill\n---\nSay hi.\n");
    put(join(cwd, ".claude", "skills", "plain", "hooks", "hooks.json"), json({ modules: ["./register.ts"] }));
    expect(spawnMsg(cwd, "project")).toBeUndefined();
    expect(spawnMsg(cwd, "default")).toBeUndefined();
  });

  it("the first check does not read the config files (round 6), so it does not judge the project's folders", () => {
    const cwd = temp("cwd");
    writePlugin(join(cwd, ".claude", "skills", "p"));
    put(join(conf, ".claude.json"), trusting(cwd));
    expect(() =>
      assertPlanAuthOn(process.platform, { cwd, settingSources: ["project"] } as AssertPlanAuthOptions),
    ).not.toThrow();
  });
});
