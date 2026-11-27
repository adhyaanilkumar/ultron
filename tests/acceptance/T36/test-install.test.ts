// T36 criterion 2: `npm run test:install` (scripts/test-install.mjs). Offline: a fake npm and a fake installed
// ultron (helpers.ts fakeWorld) pin the script's own rules: the steps, the shims, the prefix, the opt-in, the
// billing refusal, the report. The contract is in the header of helpers.ts. Written by the independent tester
// before any T36 code exists; developers never edit tests/acceptance/T36/.
//
// The real end-to-end run (npm pack, npm install from the public registry, the installed CLI) is at the bottom and
// runs only with ULTRON_TEST_INSTALL=1 (it needs the network and minutes); without it the test returns early.
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BILLING_VARS } from "../../../src/session/plan-guard.js";
import {
  type Call,
  type FakeMode,
  fakeWorld,
  freshDir,
  IS_WIN,
  inside,
  installModule,
  killAll,
  PKG_VERSION,
  REPO,
  runProc,
  SCRIPT,
  STEP_IDS,
  stepLines,
  tmpGroup,
} from "./helpers.js";

/** This file's own temp folder: install-guide.test.ts may run at the same time with its own. */
const GROUP = "test-install";
const OFFLINE_IDS = STEP_IDS.filter((s) => s !== "live-hello");
const SYN_KEY = "sk-ant-zz-t36-FAKE-KEY-000000";
const SYN_TOKEN = "zz-t36-jira-token-0000";

async function go(
  o: {
    platform?: NodeJS.Platform;
    env?: Record<string, string | undefined>;
    mode?: FakeMode;
    tempRoot?: string;
    argv?: string[];
  } = {},
) {
  const m = await installModule();
  const tempRoot = o.tempRoot ?? freshDir("ti", GROUP);
  const w = fakeWorld({
    tempRoot,
    ...(o.platform ? { platform: o.platform } : {}),
    ...(o.env ? { env: o.env } : {}),
    ...(o.mode ? { mode: o.mode } : {}),
  });
  const out = await m.testInstall(w.deps, o.argv ?? []);
  return { ...w, out, tempRoot };
}

const status = (out: { steps: { id: string; status: string }[] }, id: string) =>
  out.steps.find((s) => s.id === id)?.status;
const ultronCalls = (calls: Call[]) => calls.filter((c) => c.kind === "ultron");

afterAll(() => {
  killAll();
  rmSync(tmpGroup(GROUP), { recursive: true, force: true, maxRetries: 5 });
});

describe("T36 c2 the offline run: pack, install, then the installed ultron", () => {
  it("[missing] the module exists and exports testInstall", async () => {
    const m = await installModule();
    expect(typeof m.testInstall).toBe("function");
  });

  it("[consumer] all offline steps pass, in order, exit 0; live-hello is SKIP", async () => {
    const { out } = await go();
    expect(out.exitCode, out.report).toBe(0);
    expect(out.steps.map((s) => s.id)).toEqual([...STEP_IDS]);
    for (const id of OFFLINE_IDS) expect(status(out, id), id).toBe("pass");
    expect(status(out, "live-hello")).toBe("skip");
    for (const id of STEP_IDS) expect(stepLines(out.report, id).length, `one report line for ${id}`).toBe(1);
    expect(stepLines(out.report, "live-hello")[0]).toMatch(/^\s*SKIP/);
  });

  it("[nested] pack runs WITH scripts (prepack builds dist and checks the list) and --json", async () => {
    const { calls } = await go();
    const pack = calls.filter((c) => c.kind === "npm-pack");
    expect(pack.length).toBe(1);
    expect(pack[0]?.words).toContain("--json");
    expect(pack[0]?.words).not.toContain("--ignore-scripts");
    expect(pack[0]?.words.some((w) => /^--ignore-scripts=/.test(w))).toBe(false);
  });

  it("[nested] install takes the packed tarball into an empty prefix inside the temp root, with no space in its real path", async () => {
    const { calls, prefixes, tempRoot } = await go();
    const inst = calls.filter((c) => c.kind === "npm-install");
    expect(inst.length).toBe(1);
    expect(
      inst[0]?.words.some((w) => w.endsWith(".tgz")),
      "installs the .tgz",
    ).toBe(true);
    expect(prefixes.length).toBe(1);
    const p = prefixes[0] ?? "";
    expect(inside(tempRoot, p), `${p} inside ${tempRoot}`).toBe(true);
    expect(realpathSync.native(p)).not.toMatch(/ /);
  });

  it("[indirection] every ultron call goes to the installed package, never a bare `ultron` from PATH", async () => {
    const { calls, prefixes } = await go();
    const bare = calls.filter(
      (c) =>
        /^ultron(\.cmd|\.ps1)?$/i.test(c.file) ||
        (/cmd(\.exe)?$/i.test(c.file) && /(^|[\s"])ultron(\.cmd)?[\s"]/i.test(c.args.join(" "))),
    );
    expect(
      bare.map((c) => c.line),
      "a bare ultron would be whatever is first on PATH",
    ).toEqual([]);
    const u = ultronCalls(calls);
    expect(u.length).toBeGreaterThanOrEqual(3);
    for (const c of u)
      expect(inside(prefixes[0] ?? "", c.line) || c.words.some((w) => inside(prefixes[0] ?? "", w))).toBe(true);
  });

  it("[indirection] on win32 at least one ultron call goes through npm's .cmd shim in the prefix", async () => {
    const { calls } = await go({ platform: "win32" });
    const viaShim = ultronCalls(calls).filter((c) => c.words.some((w) => /ultron\.cmd$/i.test(w)));
    expect(
      viaShim.length,
      ultronCalls(calls)
        .map((c) => c.line)
        .join("\n"),
    ).toBeGreaterThan(0);
  });

  it("[indirection] on POSIX at least one ultron call goes through the bin link (not a .cmd, not node + bin.js)", async () => {
    const { calls, out } = await go({ platform: "linux" });
    expect(out.exitCode, out.report).toBe(0);
    const viaLink = ultronCalls(calls).filter(
      (c) => basename(c.file) === "ultron" || c.words.some((w) => /[\\/]ultron$/.test(w)),
    );
    expect(
      viaLink.length,
      ultronCalls(calls)
        .map((c) => c.line)
        .join("\n"),
    ).toBeGreaterThan(0);
    expect(ultronCalls(calls).some((c) => c.words.some((w) => /\.cmd$/i.test(w)))).toBe(false);
  });

  it("[consumer] the ultron calls run in a project folder inside the temp root, not in the checkout", async () => {
    const { calls, tempRoot } = await go();
    for (const c of ultronCalls(calls)) {
      expect(inside(tempRoot, c.cwd), c.cwd).toBe(true);
      const inRepoProper = inside(REPO, c.cwd) && !inside(join(REPO, "node_modules"), c.cwd);
      expect(inRepoProper, c.cwd).toBe(false);
    }
  });

  it("[nested] version, check of hello.ult, and an offline SDLC run with the shipped pass fixtures", async () => {
    const { calls } = await go();
    const u = ultronCalls(calls);
    expect(u.some((c) => c.words.includes("--version"))).toBe(true);
    expect(u.some((c) => c.words.includes("check") && c.words.some((w) => /hello\.ult$/.test(w)))).toBe(true);
    const run = u.find((c) => c.words.includes("run") && c.words.some((w) => /sdlc\.ult$/.test(w)));
    expect(run, "run of the SDLC example").toBeDefined();
    const w = run?.words ?? [];
    expect(w[w.indexOf("--driver") + 1]).toBe("fake");
    expect(w[w.indexOf("--fixtures") + 1] ?? "").toMatch(/fixtures[\\/]pass$/);
    expect(
      u.some((c) => c.words.includes("run") && !c.words.includes("--driver")),
      "no live run offline",
    ).toBe(false);
  });
});

describe("T36 c2 [wrong type] failing steps are reported, and the exit code says so", () => {
  it("[wrong type] the installed ultron prints another version: version FAILs, exit != 0", async () => {
    const { out } = await go({ mode: { version: "9.9.9" } });
    expect(status(out, "version")).toBe("fail");
    expect(out.exitCode).not.toBe(0);
    expect(stepLines(out.report, "version")[0]).toMatch(/^\s*FAIL/);
    expect(PKG_VERSION).not.toBe("9.9.9");
  });

  it("[wrong type] check exits 2: check FAILs, exit != 0", async () => {
    const { out } = await go({ mode: { checkFails: true } });
    expect(status(out, "check")).toBe("fail");
    expect(out.exitCode).not.toBe(0);
  });

  it("[wrong type] the fake run exits 1: run-fake FAILs, exit != 0", async () => {
    const { out } = await go({ mode: { runFails: true } });
    expect(status(out, "run-fake")).toBe("fail");
    expect(out.exitCode).not.toBe(0);
  });

  it("[missing] the pack list has no INSTALL.md: pack FAILs naming it, nothing is installed", async () => {
    const { out, calls } = await go({ mode: { packOmits: ["INSTALL.md"] } });
    expect(status(out, "pack")).toBe("fail");
    expect(stepLines(out.report, "pack")[0]).toContain("INSTALL.md");
    expect(calls.filter((c) => c.kind === "npm-install")).toEqual([]);
    expect(out.exitCode).not.toBe(0);
  });

  it("[missing] the pack list has no README.md: pack FAILs naming it", async () => {
    const { out } = await go({ mode: { packOmits: ["README.md"] } });
    expect(status(out, "pack")).toBe("fail");
    expect(stepLines(out.report, "pack")[0]).toContain("README.md");
  });

  it("[missing] npm pack fails: later steps are SKIP and no ultron runs", async () => {
    const { out, calls } = await go({ mode: { packFails: true } });
    expect(status(out, "pack")).toBe("fail");
    for (const id of ["install", "version", "check", "run-fake"]) expect(status(out, id), id).toBe("skip");
    expect(ultronCalls(calls)).toEqual([]);
    expect(out.exitCode).not.toBe(0);
  });

  it("[missing] npm install fails: install FAILs, the ultron steps are SKIP", async () => {
    const { out, calls } = await go({ mode: { installFails: true } });
    expect(status(out, "install")).toBe("fail");
    for (const id of ["version", "check", "run-fake"]) expect(status(out, id), id).toBe("skip");
    expect(ultronCalls(calls)).toEqual([]);
  });

  it("[consumer] a child that prints a secret from the env: the report never holds it", async () => {
    const env = { JIRA_API_TOKEN: SYN_TOKEN, MY_SECRET_THING: "zz-t36-secret-value" };
    const { out } = await go({
      env,
      mode: { checkFails: true, checkStderr: `token ${SYN_TOKEN} zz-t36-secret-value\n` },
    });
    expect(out.report).not.toContain(SYN_TOKEN);
    expect(out.report).not.toContain("zz-t36-secret-value");
  });

  it("[wrong type] an unknown flag: exit 2 and no child at all", async () => {
    const { out, calls } = await go({ argv: ["--no-such-flag"] });
    expect(out.exitCode).toBe(2);
    expect(calls).toEqual([]);
  });
});

describe("T36 c2 [nested] the temp prefix has no space in its path", () => {
  it("[nested] a temp root whose path has a space: no npm install into a path with a space", async () => {
    const spaced = join(freshDir("sp", GROUP), "with space");
    mkdirSync(spaced, { recursive: true });
    const { out, calls, prefixes } = await go({ tempRoot: spaced });
    for (const p of prefixes) expect(realpathSync.native(p), p).not.toMatch(/ /);
    for (const c of calls.filter((x) => x.kind === "npm-install")) expect(c.line).not.toContain("with space");
    if (calls.length === 0) {
      expect(out.exitCode).not.toBe(0);
      expect(out.report).toMatch(/space/i);
    }
  });
});

describe("T36 c2 the live step: ULTRON_LIVE=1 only, one hello run, refused on any billing variable", () => {
  it("[consumer] ULTRON_LIVE=1: live-hello PASSes with exactly one real-driver run of hello.ult", async () => {
    const { out, calls } = await go({ env: { ULTRON_LIVE: "1" } });
    expect(out.exitCode, out.report).toBe(0);
    expect(status(out, "live-hello")).toBe("pass");
    const live = ultronCalls(calls).filter((c) => c.words.includes("run") && !c.words.includes("--driver"));
    expect(live.length).toBe(1);
    const w = live[0]?.words ?? [];
    expect(w.some((x) => /hello\.ult$/.test(x))).toBe(true);
    expect(w.some((x) => /^file=/.test(x))).toBe(true);
    expect(w).not.toContain("--allow-api-key");
    for (const n of BILLING_VARS) expect(live[0]?.env[n], n).toBeUndefined();
  });

  it.each([["0"], [""], ["yes"], [" 1"]])(
    "[wrong type] ULTRON_LIVE=%j is not the opt-in: no live run, SKIP",
    async (v) => {
      const { out, calls } = await go({ env: { ULTRON_LIVE: v } });
      expect(status(out, "live-hello")).toBe("skip");
      expect(ultronCalls(calls).filter((c) => c.words.includes("run") && !c.words.includes("--driver"))).toEqual([]);
    },
  );

  it.each(BILLING_VARS.map((n) => [n]))(
    "[missing] ULTRON_LIVE=1 with %s set: refused before any child, the name but never the value",
    async (name) => {
      const value = name.startsWith("CLAUDE_CODE_USE_") ? "1" : SYN_KEY;
      const { out, calls } = await go({ env: { ULTRON_LIVE: "1", [name]: value } });
      expect(calls, "nothing runs at all").toEqual([]);
      expect(out.exitCode).not.toBe(0);
      expect(out.report).toContain(name);
      if (value === SYN_KEY) expect(out.report).not.toContain(SYN_KEY);
    },
  );

  it("[nested] a lower-case variant of the key on win32 is the same variable there", async () => {
    const { out, calls } = await go({ platform: "win32", env: { ULTRON_LIVE: "1", anthropic_api_key: SYN_KEY } });
    expect(calls).toEqual([]);
    expect(out.exitCode).not.toBe(0);
    expect(out.report).not.toContain(SYN_KEY);
  });
});

// ================================================================== the real thing (opt-in)

describe("T36 c2 [consumer] the real `node scripts/test-install.mjs` (ULTRON_TEST_INSTALL=1)", () => {
  it("[indirection] passes every offline step, with a stale `ultron` first on PATH that must not be used", async () => {
    // Opt-in (network, minutes): without ULTRON_TEST_INSTALL=1 it returns early (T26 forbids skip tokens).
    if (process.env.ULTRON_TEST_INSTALL !== "1") {
      console.warn("T36: the real install run is opt-in (ULTRON_TEST_INSTALL=1); it did not run");
      return;
    }
    const stale = freshDir("stale", GROUP);
    writeFileSync(join(stale, "ultron.cmd"), "@echo STALE-ULTRON-ON-PATH\r\n@exit /b 9\r\n");
    writeFileSync(join(stale, "ultron"), "#!/bin/sh\necho STALE-ULTRON-ON-PATH\nexit 9\n", { mode: 0o755 });
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (!/^(npm_|ANTHROPIC|ULTRON_LIVE)/i.test(k)) env[k] = v;
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    env[pathKey] = `${stale}${IS_WIN ? ";" : ":"}${env[pathKey] ?? ""}`;
    const r = await runProc(process.execPath, [SCRIPT], { cwd: REPO, env, timeoutMs: 1_500_000 });
    const all = r.stdout + r.stderr;
    expect(all).not.toContain("STALE-ULTRON-ON-PATH");
    expect(r.code, all).toBe(0);
    for (const id of OFFLINE_IDS) expect(stepLines(r.stdout, id)[0] ?? "", id).toMatch(/^\s*PASS/);
    expect(stepLines(r.stdout, "live-hello")[0] ?? "").toMatch(/^\s*SKIP/);
    const st = spawnSync("git", ["-C", REPO, "status", "--porcelain", "--", "examples", "std", "reference"], {
      encoding: "utf8",
    });
    expect(st.stdout, "the run leaves the checkout's shipped folders untouched").toBe("");
  }, 1_600_000);
});
