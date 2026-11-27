// T33: the offline version warning. Reads tests/fixtures/live/versions.json (written by `npm run test:live`) and
// WARNS, never fails, when the installed SDK or its bundled CLI differ from the versions the live smoke test last
// ran against, or when that recorded run failed. The installed `claude` program is not started offline (no process
// in `npm test`); `npm run test:live` compares it. Round 2: the record merge, the parent-session variables and the
// live folder rule (all pure, in tests/live/versions.ts and tests/live/env.ts).
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { billingVars } from "../../src/cli/setup.js";
import { BILLING_VARS } from "../../src/session/plan-guard.js";
import { dropParentSessionVars, LIVE_DIR_VAR, liveTempRoot } from "../live/env.js";
import { capOf, MAX_LIVE_CALLS } from "../live/smoke.js";
import {
  isVersion,
  mergeVersions,
  REPO,
  readRecorded,
  runWarning,
  sdkVersions,
  VERSIONS_FILE,
  versionWarnings,
} from "../live/versions.js";

describe("T33 versions.json", () => {
  it("warns (does not fail) when the installed SDK or bundled CLI differ from the recorded versions.json", () => {
    const recorded = readRecorded(VERSIONS_FILE);
    const { sdk, bundledCli } = sdkVersions();
    const cli =
      typeof recorded === "object" && recorded !== null && typeof (recorded as { cli?: unknown }).cli === "string"
        ? (recorded as { cli: string }).cli
        : "unknown";
    const warnings = versionWarnings(recorded, { sdk, cli, bundledCli });
    const run = runWarning(recorded);
    for (const w of run === undefined ? warnings : [...warnings, run]) console.warn(`T33 live versions: ${w}`);
    expect(Array.isArray(warnings)).toBe(true);
  });

  it("names both versions in a warning and ignores extra fields", () => {
    const now = { sdk: "1.0.0", cli: "2.0.0", bundledCli: "2.0.1" };
    expect(versionWarnings({ ...now, recorded: "2031-01-02" }, now)).toEqual([]);
    const [w] = versionWarnings({ ...now, bundledCli: "1.9.9" }, now);
    expect(w).toContain("1.9.9");
    expect(w).toContain("2.0.1");
    expect(versionWarnings(undefined, now)).toHaveLength(1);
  });
});

describe("T33 the call cap", () => {
  it("maxCalls only lowers the cap of 8", () => {
    expect(MAX_LIVE_CALLS).toBe(8);
    expect(capOf(undefined)).toBe(8);
    expect(capOf(3)).toBe(3);
    expect(capOf(0)).toBe(0);
    for (const v of [8, 9, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, "3", null, {}]) expect(capOf(v)).toBe(8);
  });
});

describe("T33 round 2: a version that could not be read never replaces a recorded one", () => {
  const good = { sdk: "0.3.331", cli: "2.1.332", bundledCli: "2.1.331" };
  const FIELDS = ["sdk", "cli", "bundledCli"] as const;

  it("isVersion: a version, never unknown, blank, long or not text", () => {
    for (const v of ["1.2.3", "2.1.332", "0.3.331-beta.1", "1.2.3+build"]) expect(isVersion(v), v).toBe(true);
    for (const v of ["unknown", "", "1.2", "v1.2.3", " 1.2.3", "1.2.3 (Claude Code)", `1.2.3${"9".repeat(40)}`]) {
      expect(isVersion(v), v).toBe(false);
    }
    for (const v of [undefined, null, 5, ["1.2.3"], {}]) expect(isVersion(v)).toBe(false);
  });

  for (const f of FIELDS) {
    it(`${f} unread: the recorded ${f} is kept and the field is listed as unread`, () => {
      const m = mergeVersions(good, { sdk: "9.9.1", cli: "9.9.2", bundledCli: "9.9.3", [f]: "unknown" });
      expect(m.unread).toEqual([f]);
      expect(m.record[f]).toBe(good[f]);
      for (const other of FIELDS.filter((x) => x !== f)) {
        expect(m.record[other], `${other} was read: recorded`).toMatch(/^9\.9\./);
      }
    });
  }

  it("[repeated] all three unread: the whole record is kept", () => {
    const m = mergeVersions(good, { sdk: "unknown", cli: "", bundledCli: "Claude Code" });
    expect(m.record).toEqual(good);
    expect(m.unread).toEqual([...FIELDS]);
  });

  for (const previous of [undefined, null, "garbage", [], {}, { cli: "unknown" }, { cli: 5 }, { cli: ["2.1.332"] }]) {
    it(`[missing, wrong type] unread with the record ${JSON.stringify(previous)}: the field is left out`, () => {
      const m = mergeVersions(previous, { ...good, cli: "unknown" });
      expect("cli" in m.record).toBe(false);
      expect(m.record.sdk).toBe(good.sdk);
      expect(JSON.stringify(m.record)).not.toContain("unknown");
    });
  }

  it("all read: the new versions replace the record, nothing unread", () => {
    const now = { sdk: "1.0.0", cli: "2.0.0", bundledCli: "2.0.1" };
    expect(mergeVersions(good, now)).toEqual({ record: now, unread: [] });
  });

  it("runWarning: a failed or incomplete recorded run warns; a clean or old record does not", () => {
    expect(runWarning({ ...good, result: "failed" })).toContain("failed");
    expect(runWarning({ ...good, result: "passed", unread: ["cli"] })).toContain("version");
    expect(runWarning({ ...good, result: "passed" })).toBeUndefined();
    expect(runWarning(good)).toBeUndefined();
    for (const bad of [undefined, null, "x", [], { unread: "cli" }, { unread: [] }]) {
      expect(runWarning(bad)).toBeUndefined();
    }
  });
});

describe("T33 round 2: the parent session's variables", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("drops the session markers, keeps the plan login token, the git-bash path and every billing variable", () => {
    const env: Record<string, string | undefined> = {
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_CODE_SSE_PORT: "1234",
      claude_code_session_id: "zz",
      CLAUDE_CODE_OAUTH_TOKEN: "zz-t33-token",
      CLAUDE_CODE_GIT_BASH_PATH: "zz-bash",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_VERTEX: "0",
      ANTHROPIC_API_KEY: "zz-key",
      CLAUDE_CONFIG_DIR: "zz-config",
      PATH: "zz-path",
    };
    const dropped = dropParentSessionVars(env);
    expect(dropped.sort()).toEqual(
      ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT", "claude_code_session_id"].sort(),
    );
    expect(Object.keys(env).sort()).toEqual(
      [
        "ANTHROPIC_API_KEY",
        "CLAUDE_CODE_GIT_BASH_PATH",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CONFIG_DIR",
        "PATH",
      ].sort(),
    );
  });

  it("[casing] a lower-case token name is kept too; [repeated] a second pass drops nothing", () => {
    const env: Record<string, string | undefined> = { claude_code_oauth_token: "zz", ClaudeCode: "1" };
    expect(dropParentSessionVars(env)).toEqual(["ClaudeCode"]);
    expect(dropParentSessionVars(env)).toEqual([]);
    expect(env).toEqual({ claude_code_oauth_token: "zz" });
  });

  it("the billing check allows the plan login token: it is not a billing variable", () => {
    for (const n of BILLING_VARS) vi.stubEnv(n, "");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "zz-t33-token");
    expect(BILLING_VARS.map((n) => n.toUpperCase())).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(billingVars(undefined, process.platform, "sdk")).toEqual({ set: [], unclear: [] });
  });
});

describe("T33 round 2: the live folder has no spaces", () => {
  const win = process.platform === "win32";
  const base = win ? "C:\\zz" : "/zz";
  const repo = join(base, "ultron");
  const spaced = join(base, "Zz Owner Name", "ultron");

  it("the default is next to the repo; a blank override is no override", () => {
    expect(liveTempRoot(repo, {})).toEqual({ dir: join(base, ".ultron-live") });
    expect(liveTempRoot(repo, { [LIVE_DIR_VAR]: "  " })).toEqual({ dir: join(base, ".ultron-live") });
  });

  it("this checkout's own default folder follows the rule (refused only when its path has a space)", () => {
    const r = liveTempRoot(REPO, {});
    if (/\s/.test(join(REPO, ".."))) expect(r.problem).toBeDefined();
    else expect(r.dir).toBeDefined();
  });

  it("a repo under a path with a space: refused, names the variable, never the path", () => {
    const r = liveTempRoot(spaced, {});
    expect(r.dir).toBeUndefined();
    expect(r.problem).toContain("REFUSED");
    expect(r.problem).toContain(LIVE_DIR_VAR);
    expect(r.problem).not.toContain("Zz Owner Name");
  });

  it("the override rescues a spaced repo; a space or a tab in the override is refused", () => {
    const ok = join(base, "live");
    expect(liveTempRoot(spaced, { [LIVE_DIR_VAR]: ok })).toEqual({ dir: ok });
    for (const bad of [join(base, "my live"), join(base, `my${String.fromCodePoint(9)}live`)]) {
      const r = liveTempRoot(repo, { [LIVE_DIR_VAR]: bad });
      expect(r.dir, bad).toBeUndefined();
      expect(r.problem).toContain("REFUSED");
      expect(r.problem).not.toContain("my");
    }
  });

  it("[wrong type] a relative override, or one inside the repo (or the repo itself), is refused", () => {
    for (const bad of ["live", "../live", repo, join(repo, "tmp"), `${repo}/a/../b`]) {
      expect(liveTempRoot(repo, { [LIVE_DIR_VAR]: bad }).problem, bad).toContain("REFUSED");
    }
    if (win) expect(liveTempRoot(repo, { [LIVE_DIR_VAR]: join(repo.toUpperCase(), "tmp") }).problem).toBeDefined();
  });
});
