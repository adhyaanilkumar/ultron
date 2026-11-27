// T33 tester VERIFY of round 2 (ecaf564): the version record (mergeVersions, runWarning, `result`, `unread`), the
// report notes, the live folder rule (env.ts liveTempRoot) and the parent-session variables (dropParentSessionVars).
// Independent tester; developers never edit this folder. Offline: fakes only (helpers.ts). Synthetic values only.
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BILLING_VARS } from "../../../src/session/plan-guard.js";
import { syntheticTranscript } from "../T40/helpers.js";
import {
  controlChars,
  emailsIn,
  type FakeMode,
  fakeCli,
  fakePrograms,
  fakeTranscripts,
  type LiveDeps,
  type LiveOutcome,
  type ProgramMode,
  REPO,
  SYN,
  smoke,
  tempRoot,
} from "./helpers.js";

const T = 60_000;
const ENV_MODULE = join(REPO, "tests", "live", "env.ts");
const RUN_MODULE = join(REPO, "tests", "live", "run.live.ts");

interface EnvModule {
  dropParentSessionVars(env: Record<string, string | undefined>): string[];
  liveTempRoot(
    repo: string,
    env: Record<string, string | undefined>,
  ): { dir: string; problem?: undefined } | { dir?: undefined; problem: string };
}

async function envModule(): Promise<EnvModule> {
  if (!existsSync(ENV_MODULE)) throw new Error(`not implemented: ${ENV_MODULE}`);
  return (await import(pathToFileURL(ENV_MODULE).href)) as EnvModule;
}

const VERSION = /^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/;

let root: string;
beforeEach(() => {
  root = tempRoot();
  vi.stubEnv("ULTRON_LIVE", "1");
  for (const n of BILLING_VARS) vi.stubEnv(n, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function deps(mode: FakeMode = {}, pmode: ProgramMode = {}, sdkVersion: string = SYN.sdk): LiveDeps {
  const cli = fakeCli(mode);
  const progs = fakePrograms(root, pmode);
  const tr = fakeTranscripts(() => syntheticTranscript({}));
  return {
    query: cli.query,
    exec: progs.exec,
    readTranscript: tr.read,
    programs: progs.programs,
    sdkVersion,
    tempRoot: join(root, "live"),
    versionsFile: join(root, "out", "versions.json"),
  };
}

function seed(d: LiveDeps, text: string): void {
  mkdirSync(join(root, "out"), { recursive: true });
  writeFileSync(d.versionsFile, text, "utf8");
}

function record(d: LiveDeps): Record<string, unknown> {
  return JSON.parse(readFileSync(d.versionsFile, "utf8")) as Record<string, unknown>;
}

function expectSaneRecord(r: Record<string, unknown>): void {
  for (const k of ["sdk", "cli", "bundledCli"]) {
    if (k in r) expect(String(r[k]), `${k} is a version`).toMatch(VERSION);
  }
  expect(["passed", "failed"]).toContain(r.result);
  if ("unread" in r) {
    expect(Array.isArray(r.unread)).toBe(true);
    const u = r.unread as unknown[];
    expect(new Set(u).size, "[repeated] each unread field once").toBe(u.length);
  }
}

function expectCleanReport(o: LiveOutcome, secrets: string[] = []): void {
  const lines = o.report.replace(/\n$/, "").split("\n");
  expect(lines.length).toBeLessThanOrEqual(25);
  for (const l of lines) expect(l.length).toBeLessThanOrEqual(120);
  expect(controlChars(o.report)).toEqual([]);
  expect(emailsIn(o.report)).toEqual([]);
  for (const s of secrets) expect(o.report, "never a secret value").not.toContain(s);
}

// ------------------------------------------------------------------ the version record, end to end

describe("T33 r2 versions.json through runLive", () => {
  it(
    "a pre-release version (2.1.332-beta) is recorded and shown as such",
    async () => {
      const d = deps(
        {},
        {
          version: (w) =>
            w === "installed" ? { code: 0, stdout: "2.1.332-beta (Claude Code)\n", stderr: "" } : undefined,
        },
      );
      const o = await (await smoke()).runLive(d);
      expect(record(d).cli).toBe("2.1.332-beta");
      expect(o.report).toContain("2.1.332-beta");
    },
    T,
  );

  for (const [label, text] of [
    ["not JSON", "{not json"],
    ["empty", ""],
    ["a list", "[1,2,3]"],
    ["numbers and objects as versions", JSON.stringify({ sdk: 0.3, cli: { v: "2.1.332" }, bundledCli: ["2.1.331"] })],
    ["unknown strings", JSON.stringify({ sdk: "unknown", cli: "unknown", bundledCli: "" })],
    ["a huge file", JSON.stringify({ sdk: "9".repeat(100_000), cli: "x".repeat(200_000) })],
  ] as const) {
    it(
      `[wrong type] a recorded file that is ${label}: no crash, the new record holds only versions, the report is clean`,
      async () => {
        const d = deps({}, { version: (w) => (w === "installed" ? { code: 1, stdout: "", stderr: "" } : undefined) });
        seed(d, text);
        const o = await (await smoke()).runLive(d);
        const r = record(d);
        expectSaneRecord(r);
        expect(r.unread).toEqual(["cli"]);
        expectCleanReport(o);
      },
      T,
    );
  }

  it(
    "[repeated] unread twice in a row: the last known version survives both runs, unread lists it once",
    async () => {
      const mode: ProgramMode = { version: (w) => (w === "installed" ? "throw" : undefined) };
      const d = deps({}, mode);
      seed(d, `${JSON.stringify({ sdk: SYN.sdk, cli: "2.1.332", bundledCli: SYN.bundled })}\n`);
      const m = await smoke();
      await m.runLive(d);
      const d2 = { ...deps({}, mode), versionsFile: d.versionsFile };
      await m.runLive(d2);
      const r = record(d);
      expect(r.cli).toBe("2.1.332");
      expect(r.unread).toEqual(["cli"]);
      expectSaneRecord(r);
    },
    T,
  );

  it(
    "the SDK version unreadable (deps.sdkVersion 'unknown'): the recorded SDK version is kept",
    async () => {
      const d = deps({}, {}, "unknown");
      seed(d, `${JSON.stringify({ sdk: "0.3.331", cli: SYN.installed, bundledCli: SYN.bundled })}\n`);
      await (await smoke()).runLive(d);
      expect(record(d).sdk).toBe("0.3.331");
      expect(record(d).unread).toEqual(["sdk"]);
    },
    T,
  );

  it(
    "result: passed for a passing run, failed for a failing one, and nothing unread when every version was read",
    async () => {
      const m = await smoke();
      const ok = deps();
      await m.runLive(ok);
      expect(record(ok).result).toBe("passed");
      expect("unread" in record(ok)).toBe(false);
      const bad = deps({ allError: true });
      await m.runLive(bad);
      expect(record(bad).result).toBe("failed");
    },
    T,
  );

  it(
    "a refused run never touches versions.json (byte for byte)",
    async () => {
      vi.stubEnv("ANTHROPIC_API_KEY", SYN.key);
      const d = deps();
      const before = `${JSON.stringify({ sdk: "0.3.331", cli: "2.1.332", bundledCli: "2.1.331", result: "passed" })}\n`;
      seed(d, before);
      const o = await (await smoke()).runLive(d);
      expect(o.calls).toBe(0);
      expect(readFileSync(d.versionsFile, "utf8")).toBe(before);
    },
    T,
  );
});

// ------------------------------------------------------------------ the plan login token

describe("T33 r2 the plan login token is kept, never shown", () => {
  const TOKEN = "sk-ant-oat01-ZZ-T33-SYNTHETIC-OAUTH-TOKEN";

  it(
    "CLAUDE_CODE_OAUTH_TOKEN set: not refused (plan login), and never in the report even when the CLI echoes it",
    async () => {
      vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", TOKEN);
      const d = deps({ allError: true, echoEnv: ["CLAUDE_CODE_OAUTH_TOKEN"] });
      const o = await (await smoke()).runLive(d);
      expect(o.calls, "a plan login token is not a billing variable").toBeGreaterThan(0);
      expectCleanReport(o, [TOKEN, "ZZ-T33-SYNTHETIC-OAUTH"]);
      expect(readFileSync(d.versionsFile, "utf8")).not.toContain(TOKEN);
    },
    T,
  );

  it("dropParentSessionVars: keeps the token and every billing variable in any casing, drops markers only", async () => {
    const { dropParentSessionVars } = await envModule();
    const env: Record<string, string | undefined> = {
      CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
      claude_code_use_bedrock: "1",
      Anthropic_Api_Key: SYN.key,
      CLAUDE_CODE_USE_VERTEX: "1",
      ANTHROPIC_AUTH_TOKEN: SYN.key,
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "zz",
      CLAUDE_CODE_ENTRYPOINT: "zz",
      PATH: "zz-path",
      ULTRON_LIVE: "1",
      CLAUDE_CONFIG_DIR: "zz-config",
    };
    const dropped = dropParentSessionVars(env);
    for (const k of [
      "CLAUDE_CODE_OAUTH_TOKEN",
      "claude_code_use_bedrock",
      "Anthropic_Api_Key",
      "CLAUDE_CODE_USE_VERTEX",
    ]) {
      expect(k in env, `${k} kept`).toBe(true);
    }
    for (const k of ["ANTHROPIC_AUTH_TOKEN", "PATH", "ULTRON_LIVE", "CLAUDE_CONFIG_DIR"])
      expect(k in env, k).toBe(true);
    expect(dropped.sort()).toEqual(["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID"]);
    expect(dropped.join(" "), "names only, never a value").not.toContain(TOKEN);
  });
});

// ------------------------------------------------------------------ the live folder

describe("T33 r2 the live folder: absolute, no white space, outside the repo, no echo of the path", () => {
  const outside = join(REPO, "..", "zz-t33-live-ok");

  it("an absolute folder without spaces outside the repo is used as given", async () => {
    const { liveTempRoot } = await envModule();
    const r = liveTempRoot(REPO, { ULTRON_LIVE_DIR: outside });
    expect(r.problem).toBeUndefined();
    expect(r.dir?.toLowerCase()).toBe(outside.toLowerCase());
  });

  for (const [label, value] of [
    ["a space", join(REPO, "..", "zz t33 live")],
    ["a tab", join(REPO, "..", "zz\tt33")],
    ["a no-break space", join(REPO, "..", `zz${String.fromCodePoint(0xa0)}t33`)],
    ["an ideographic space", join(REPO, "..", `zz${String.fromCodePoint(0x3000)}t33`)],
    ["a leading space", ` ${outside}`],
    ["a relative path", "zz-t33-live"],
    ["a dot-relative path", "./zz-t33-live"],
    ["the repo itself", REPO],
    ["a folder inside the repo", join(REPO, "tests", "zz-live")],
    ["the repo with .. inside", join(REPO, "tests", "..", "zz-live")],
    ["the repo in upper case (win32 names are case-insensitive)", join(REPO, "zz-live").toUpperCase()],
  ] as const) {
    it(`[wrong value] ${label}: refused, the REFUSED text names ULTRON_LIVE_DIR and never echoes the path`, async () => {
      if (label.includes("upper case") && process.platform !== "win32") return;
      const { liveTempRoot } = await envModule();
      const r = liveTempRoot(REPO, { ULTRON_LIVE_DIR: value });
      expect(r.dir, "no folder: no silent fallback").toBeUndefined();
      expect(r.problem).toMatch(/^REFUSED/);
      expect(r.problem).toContain("ULTRON_LIVE_DIR");
      expect(r.problem?.toLowerCase()).not.toContain(REPO.toLowerCase());
      expect(r.problem).not.toContain(value.trim());
    });
  }

  it("[indirection] a junction (symlink) that points into the repo: refused (the calls would land in the repo)", async () => {
    const { liveTempRoot } = await envModule();
    const link = join(REPO, "..", `zz-t33-link-${process.pid}`);
    try {
      symlinkSync(REPO, link, "junction");
    } catch {
      return; // no link possible on this machine: nothing to test
    }
    try {
      const r = liveTempRoot(REPO, { ULTRON_LIVE_DIR: join(link, "zz-live") });
      expect(r.dir, `the folder resolves into the repo: ${join(link, "zz-live")}`).toBeUndefined();
      expect(r.problem).toMatch(/^REFUSED/);
    } finally {
      unlinkSync(link); // removes the link only, never the repo
    }
  });

  it("[consumer] run.live.ts checks the folder before it starts any program, the SDK or runLive", () => {
    const src = readFileSync(RUN_MODULE, "utf8");
    const body = src.slice(src.indexOf("it("));
    const at = (needle: string) => body.indexOf(needle);
    expect(at("liveTempRoot(")).toBeGreaterThan(-1);
    for (const later of ['import("@anthropic-ai/claude-agent-sdk")', "runLive(", "dropParentSessionVars("]) {
      expect(at(later), later).toBeGreaterThan(at("liveTempRoot("));
    }
    expect(src, "the REFUSED text is printed as given (it names no path)").toContain("temp.problem");
  });
});
