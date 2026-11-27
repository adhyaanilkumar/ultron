// T33: the offline version warning. Reads tests/fixtures/live/versions.json (written by `npm run test:live`) and
// WARNS, never fails, when the installed SDK or its bundled CLI differ from the versions the live smoke test last
// ran against, or when that recorded run failed. The installed `claude` program is not started offline (no process
// in `npm test`); `npm run test:live` compares it. Round 2: the record merge, the parent-session variables and the
// live folder rule (all pure, in tests/live/versions.ts and tests/live/env.ts).
import { mkdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { billingVars } from "../../src/cli/setup.js";
import { BILLING_VARS } from "../../src/session/plan-guard.js";
import { dropParentSessionVars, LIVE_DIR_VAR, liveTempRoot, realPathOf } from "../live/env.js";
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

describe("T33 round 3: the live folder rule is checked on real paths", () => {
  const win = process.platform === "win32";
  // Next to the checkout, not in the system temp folder (whose real path may hold a space: the user folder).
  const base = join(REPO, "..", `zz-t33-unit-${process.pid}`);
  const repo = join(base, "repo");
  const other = join(base, "other");
  const spaced = join(base, "zz spaced");
  const plain = !/\s/.test(realpathSync.native(join(REPO, "..")));
  const made: string[] = [];

  function link(target: string, name: string): string | undefined {
    const at = join(base, name);
    try {
      symlinkSync(target, at, "junction");
    } catch {
      return undefined; // no link possible on this machine
    }
    made.push(at);
    return at;
  }

  beforeAll(() => {
    for (const d of [repo, other, spaced]) mkdirSync(d, { recursive: true });
  });
  afterAll(() => {
    for (const l of made) {
      try {
        unlinkSync(l); // the link only, never its target
      } catch {
        // already gone
      }
    }
    rmSync(base, { recursive: true, force: true });
  });

  it("realPathOf: an existing folder, a missing tail, and a link that does not resolve", () => {
    const real = realpathSync.native(base);
    expect(realPathOf(repo)).toBe(join(real, "repo"));
    expect(realPathOf(join(repo, "a", "b"))).toBe(join(real, "repo", "a", "b"));
    const dangling = link(join(base, "zz-missing"), "dangling");
    if (dangling !== undefined) {
      expect(realPathOf(dangling)).toBeUndefined();
      expect(realPathOf(join(dangling, "x"))).toBeUndefined();
      expect(liveTempRoot(repo, { [LIVE_DIR_VAR]: join(dangling, "x") }).problem).toMatch(/^REFUSED/);
    }
  });

  it("[indirection] a link to the repo, to a folder in it, or two links deep: refused as inside the repo", () => {
    const l1 = link(repo, "to-repo");
    if (l1 === undefined) return;
    mkdirSync(join(repo, "sub"), { recursive: true });
    const l2 = link(join(repo, "sub"), "to-sub");
    const l3 = link(l1, "to-link");
    for (const bad of [l1, join(l1, "zz"), join(l1, "zz", "deep"), l2, l2 && join(l2, "zz"), l3 && join(l3, "zz")]) {
      if (bad === undefined) continue;
      const r = liveTempRoot(repo, { [LIVE_DIR_VAR]: bad });
      expect(r.dir, bad).toBeUndefined();
      expect(r.problem, bad).toMatch(/^REFUSED/);
      if (plain) expect(r.problem, bad).toContain("inside the repo");
      expect(r.problem).not.toContain("zz-t33-unit");
    }
  });

  it("[indirection] the repo itself named through a link: a folder in the real repo is still refused", () => {
    const l = link(repo, "repo-alias");
    if (l === undefined) return;
    expect(liveTempRoot(l, { [LIVE_DIR_VAR]: join(repo, "zz") }).problem).toMatch(/^REFUSED/);
    expect(liveTempRoot(l, { [LIVE_DIR_VAR]: join(l, "zz") }).problem).toMatch(/^REFUSED/);
  });

  it("a link to a folder outside the repo is allowed, and the folder returned is the real one", () => {
    const l = link(other, "to-other");
    if (l === undefined || !plain) return;
    const r = liveTempRoot(repo, { [LIVE_DIR_VAR]: join(l, "zz") });
    expect(r.problem).toBeUndefined();
    expect(r.dir).toBe(join(realpathSync.native(other), "zz"));
  });

  it("[indirection] a link that hides a space: refused on the real path, the path is not shown", () => {
    const l = link(spaced, "nospace");
    if (l === undefined) return;
    const r = liveTempRoot(repo, { [LIVE_DIR_VAR]: join(l, "zz") });
    expect(r.dir).toBeUndefined();
    expect(r.problem).toContain("space");
    expect(r.problem).not.toContain("zz spaced");
  });

  it("win32: a short (8.3) name is judged by the long name behind it", () => {
    if (!win) return;
    const tmp = tmpdir();
    const real = realpathSync.native(tmp);
    if (/\s/.test(tmp) || real.toLowerCase() === tmp.toLowerCase()) return; // no short name here: nothing to test
    const r = liveTempRoot(repo, { [LIVE_DIR_VAR]: join(tmp, "zz-t33-live") });
    if (/\s/.test(real)) expect(r.problem).toContain("space");
    else expect(r.dir).toBe(join(real, "zz-t33-live"));
  });

  it("win32: other letter case, device and network paths, a trailing dot, a file stream: all refused", () => {
    if (!win) return;
    const real = realpathSync.native(repo);
    const B = String.fromCodePoint(0x5c);
    const unc = `${B}${B}localhost${B}${real[0]}$${real.slice(2)}`;
    for (const bad of [
      join(real.toUpperCase(), "zz"),
      join(real.toLowerCase(), "ZZ"),
      `${B}${B}?${B}${join(real, "zz")}`,
      `${B}${B}.${B}${join(real, "zz")}`,
      join(unc, "zz"),
      join(`${real}.`, "zz"),
      join(`${real}..`, "zz"),
      join(base, "other", "zz."),
      join(base, "other:zz"),
    ]) {
      const r = liveTempRoot(repo, { [LIVE_DIR_VAR]: bad });
      expect(r.dir, bad).toBeUndefined();
      expect(r.problem, bad).toMatch(/^REFUSED/);
    }
  });

  it("round 4 [wrong type]: a file, a path below a file (any depth), a link to a file: refused, path not shown", () => {
    const file = join(other, "zz-file.txt");
    writeFileSync(file, "x", "utf8");
    const bads: (string | undefined)[] = [file, join(file, "zz"), join(file, "a", "b", "zz")];
    try {
      const l = join(base, "to-file");
      symlinkSync(file, l, "file");
      made.push(l);
      bads.push(l, join(l, "zz"));
    } catch {
      // no file link possible on this machine
    }
    for (const bad of bads) {
      if (bad === undefined) continue;
      const r = liveTempRoot(repo, { [LIVE_DIR_VAR]: bad });
      expect(r.dir, bad).toBeUndefined();
      expect(r.problem, bad).toMatch(/^REFUSED/);
      expect(r.problem, bad).toContain(LIVE_DIR_VAR);
      expect(r.problem, bad).not.toContain("zz-file");
      expect(r.problem, bad).not.toContain("zz-t33-unit");
    }
  });

  it("round 4: an existing folder, a missing folder in it and a deeper missing one are still allowed", () => {
    if (!plain) return;
    const real = realpathSync.native(other);
    for (const ok of [other, join(other, "zz-new"), join(other, "zz-new", "deeper")]) {
      const r = liveTempRoot(repo, { [LIVE_DIR_VAR]: ok });
      expect(r.problem, ok).toBeUndefined();
      expect(r.dir, ok).toBe(join(real, ok.slice(other.length)));
    }
  });

  it("round 4 win32: a device name anywhere on the path (any case, with an extension) is refused", () => {
    if (!win) return;
    for (const name of ["NUL", "con", "Aux", "PRN", "COM1", "lpt9", "nul.txt", "CONOUT$"]) {
      for (const bad of [join(other, name), join(other, name, "zz"), join(other, "zz-new", name)]) {
        const r = liveTempRoot(repo, { [LIVE_DIR_VAR]: bad });
        expect(r.dir, bad).toBeUndefined();
        expect(r.problem, bad).toMatch(/^REFUSED/);
        expect(r.problem, bad).toContain(LIVE_DIR_VAR);
      }
    }
    // A name that only starts like a device is a plain folder name.
    if (plain) expect(liveTempRoot(repo, { [LIVE_DIR_VAR]: join(other, "console") }).problem).toBeUndefined();
  });
});
