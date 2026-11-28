// T35 developer unit tests: the first-run checks and their plain messages (src/cli/setup.ts).
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadProject } from "../../src/cli/project.js";
import {
  billingProblem,
  billingVars,
  canStartSession,
  checkNodeVersion,
  LOGIN_TIMEOUT_MS,
  type LoginProbe,
  loginProblem,
  probeClaudeLogin,
  readLoginStatus,
} from "../../src/cli/setup.js";
import { BILLING_VARS, PLAN_AUTH_VARS } from "../../src/session/plan-guard.js";

const REPO = join(import.meta.dirname, "..", "..");
const WIN = process.platform === "win32";
const ACCOUNT = ["zz-unit@example.invalid", "ZZ Unit Org", "zz-unit-org-id", "zz-unit-tier", "zz-unit-dir"];
const INTERNAL = [
  /\bT\d{2}\b/,
  /\bdecision\s*\d+/i,
  /\bESC-\d+/,
  /Error\b/,
  /^\s+at\s/m,
  /\.(ts|js|mjs):\d+/,
  /\bundefined\b/,
  /\[object Object\]/,
];

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  dirs = [];
  vi.unstubAllEnvs();
});
function tmp(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t35 unit ")));
  dirs.push(d);
  return d;
}

/** Two non-empty lines, plain words; each line at most `max` characters. */
function expectPlain(two: readonly string[] | string | undefined, max = 220): string {
  expect(two).toBeDefined();
  const text = Array.isArray(two) ? two.join("\n") : String(two);
  const ls = text.split("\n").filter((l) => l.trim() !== "");
  expect(ls, text).toHaveLength(2);
  for (const re of INTERNAL) expect(text, String(re)).not.toMatch(re);
  for (const l of ls) expect(l.length, l).toBeLessThanOrEqual(max);
  return text;
}

function status(o: Record<string, unknown>): string {
  return `${JSON.stringify(
    {
      email: ACCOUNT[0],
      orgName: ACCOUNT[1],
      orgId: ACCOUNT[2],
      planTier: ACCOUNT[3],
      configDirectory: ACCOUNT[4],
      ...o,
    },
    null,
    2,
  )}\n`;
}

describe("checkNodeVersion", () => {
  // T39: Node 22 minimum, owner decision 2026-11-28
  it("accepts Node 22.22.2 and newer in every spelling", () => {
    // T39: Node 22 minimum, owner decision 2026-11-28
    for (const v of ["v22.22.2", "22.22.2", "v22.23.0", "v24.1.0", "v100.0.0", "v24.0.0-pre"]) {
      expect(checkNodeVersion(v), v).toBeUndefined();
    }
  });

  it("refuses older Node with two lines naming the version and 20", () => {
    for (const v of ["v18.19.0", "18.19.0", "v19.9.0", "v16.20.2", "v3.0.0", "v8.17.0", "v0.12.18"]) {
      const text = expectPlain(checkNodeVersion(v));
      const [first] = text.split("\n");
      expect(first, v).toContain(v.replace(/^v/, ""));
      expect(text).toMatch(/Node/);
      // T39: Node 22 minimum, owner decision 2026-11-28
      expect(text).toContain("22.22");
    }
  });

  it("an unreadable version is refused too (fail closed), still in plain words", () => {
    for (const v of ["", "garbage", "vX.Y"]) expectPlain(checkNodeVersion(v));
  });
});

describe("billing variables", () => {
  beforeEach(() => {
    for (const n of BILLING_VARS) {
      vi.stubEnv(n, "");
      vi.stubEnv(n.toLowerCase(), "");
    }
  });

  it("BILLING_VARS is PLAN_AUTH_VARS plus the two cloud switches (PLAN_AUTH_VARS itself is unchanged)", () => {
    expect(PLAN_AUTH_VARS).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);
    expect(BILLING_VARS).toEqual([
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
    ]);
  });

  it("names every set variable, in list order; blanks do not count; values never come back", () => {
    // Round 2: a switch is a boolean (cli-billing.test.ts has every spelling); a credential is set when non-blank.
    const env = { CLAUDE_CODE_USE_VERTEX: "true", ANTHROPIC_API_KEY: "zz-k", ANTHROPIC_AUTH_TOKEN: "  " };
    const found = billingVars(env, process.platform, "sdk");
    expect(found).toEqual({ set: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_VERTEX"], unclear: [] });
    expect(JSON.stringify(found)).not.toContain("zz-");
    expect(billingVars({}, process.platform, "sdk")).toEqual({ set: [], unclear: [] });
  });

  it("process.env counts too (the env the session guard reads)", () => {
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
    expect(billingVars({}, process.platform, "sdk").set).toEqual(["CLAUDE_CODE_USE_BEDROCK"]);
  });

  it("win32 folds names to upper case; linux does not", () => {
    expect(billingVars({ anthropic_api_key: "zz" }, "win32", "sdk").set).toEqual(["ANTHROPIC_API_KEY"]);
    expect(billingVars({ anthropic_api_key: "zz" }, "linux", "sdk").set).toEqual([]);
  });

  it("one name: the T16 sentence, both shells, --allow-api-key, per call", () => {
    for (const name of BILLING_VARS) {
      const text = expectPlain(billingProblem([name]));
      expect(text).toContain(`${name} is set`);
      expect(text).toContain("Unset it to use your Claude plan, or pass --allow-api-key.");
      expect(text).toContain(`unset ${name}`);
      expect(text).toContain(`Remove-Item Env:${name}`);
      expect(text).toMatch(/per call/);
    }
  });

  it("two names: both named, both shells for each, still two lines", () => {
    // Each name is spelled out in both shells, so this advice line is longer than the others.
    const text = expectPlain(billingProblem(["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_VERTEX"]), 300);
    expect(text).toContain("ANTHROPIC_API_KEY and CLAUDE_CODE_USE_VERTEX are set");
    expect(text).toContain("Unset them");
    for (const n of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_VERTEX"]) {
      expect(text).toContain(`unset ${n}`);
      expect(text).toContain(`Remove-Item Env:${n}`);
    }
  });

  it("no names, no problem", () => {
    expect(billingProblem([])).toBeUndefined();
  });
});

describe("readLoginStatus: the measured shapes", () => {
  const cases: [string, string, number | null, ReturnType<typeof readLoginStatus>][] = [
    ["claude.ai, exit 0", status({ loggedIn: true, authMethod: "claude.ai" }), 0, "plan"],
    ["none, exit 1", status({ loggedIn: false, authMethod: "none", loginExpiresAt: null }), 1, "logged-out"],
    ["loggedIn false, exit 0", status({ loggedIn: false, authMethod: "none" }), 0, "logged-out"],
    ["authMethod none but loggedIn true", status({ loggedIn: true, authMethod: "none" }), 0, "logged-out"],
    ["claude.ai but exit 1", status({ loggedIn: true, authMethod: "claude.ai" }), 1, "logged-out"],
    ["api_key", status({ loggedIn: true, authMethod: "api_key", apiKeySource: "zz" }), 0, "api_key"],
    ["third_party", status({ loggedIn: true, authMethod: "third_party", apiProvider: "bedrock" }), 0, "cloud"],
    ["an unknown method", status({ loggedIn: true, authMethod: "zz-new-method" }), 0, "other"],
    ["garbage", "Welcome! not JSON\n", 0, "unreadable"],
    ["garbage, exit 3", "boom\n", 3, "unreadable"],
    ["nothing", "", 0, "unreadable"],
    ["nothing, exit 1", "", 1, "unreadable"],
    ["no exit code (killed)", status({ loggedIn: true, authMethod: "claude.ai" }), null, "logged-out"],
    ["an array", "[]\n", 0, "unreadable"],
    ["null", "null\n", 0, "unreadable"],
    ["a string", '"claude.ai"\n', 0, "unreadable"],
    ["loggedIn as text", '{"loggedIn":"true","authMethod":"claude.ai"}', 0, "unreadable"],
    ["authMethod as a list", '{"loggedIn":true,"authMethod":["claude.ai"]}', 0, "unreadable"],
    ["no authMethod", '{"loggedIn":true}', 0, "unreadable"],
    ["no loggedIn", '{"authMethod":"claude.ai"}', 0, "unreadable"],
    ["nested only", '{"loggedIn":true,"account":{"authMethod":"claude.ai"}}', 0, "unreadable"],
    [
      "authMethod twice, last api_key",
      '{"loggedIn":true,"authMethod":"claude.ai","authMethod":"api_key"}',
      0,
      "api_key",
    ],
    ["loggedIn twice, last false", '{"authMethod":"claude.ai","loggedIn":true,"loggedIn":false}', 0, "logged-out"],
    ["a BOM and CRLF", `${String.fromCodePoint(0xfeff)}{"loggedIn":true,"authMethod":"claude.ai"}\r\n`, 0, "plan"],
  ];
  for (const [label, stdout, code, want] of cases) {
    it(label, () => {
      expect(readLoginStatus(stdout, code)).toBe(want);
    });
  }

  it("an inherited authMethod (a __proto__ key) is not a top-level field", () => {
    expect(readLoginStatus('{"loggedIn":true,"__proto__":{"authMethod":"claude.ai"}}', 0)).toBe("unreadable");
  });
});

describe("loginProblem: plain messages, never an account value", () => {
  const plan = status({ loggedIn: true, authMethod: "claude.ai" });
  const exited = (stdout: string, code: number | null = 0): LoginProbe => ({ kind: "exited", code, stdout });

  it("a plan login passes, with or without --allow-api-key", () => {
    expect(loginProblem(exited(plan), false)).toBeUndefined();
    expect(loginProblem(exited(plan), true)).toBeUndefined();
  });

  it("no claude program: Claude Code not found, how to install", () => {
    const text = expectPlain(loginProblem({ kind: "missing" }, false));
    expect(text).toMatch(/Claude Code/);
    expect(text).toMatch(/not found/);
    expect(text.split("\n")[1]).toMatch(/install/i);
  });

  it("logged out: says to log in, names claude; --allow-api-key does not help", () => {
    for (const allow of [false, true]) {
      const text = expectPlain(loginProblem(exited(status({ loggedIn: false, authMethod: "none" }), 1), allow));
      expect(text).toMatch(/not logged in/);
      expect(text.split("\n")[1]).toMatch(/claude/);
      expect(text).not.toMatch(/could not read/);
    }
  });

  it("an API key, a cloud or an unknown login: a plan login is required, unless --allow-api-key", () => {
    for (const m of ["api_key", "third_party", "zz-new-method"]) {
      const probe = exited(status({ loggedIn: true, authMethod: m }));
      const text = expectPlain(loginProblem(probe, false));
      expect(text).toMatch(/plan/);
      expect(text).toMatch(/log in/);
      expect(text).toContain("--allow-api-key");
      expect(text).not.toContain(m);
      expect(loginProblem(probe, true)).toBeUndefined();
    }
  });

  it("unreadable, failed to start, timed out: could not read the login status", () => {
    for (const p of [exited("garbage"), exited("", 1), { kind: "failed" } as LoginProbe]) {
      expect(expectPlain(loginProblem(p, false))).toMatch(/could not read .*login status/);
      expect(loginProblem(p, true), "fails closed with --allow-api-key too").toBeDefined();
    }
    const t = expectPlain(loginProblem({ kind: "timeout" }, false));
    expect(t).toMatch(/login status/);
    expect(t).toContain(String(LOGIN_TIMEOUT_MS / 1000));
  });

  it("no message ever holds an account value from the status", () => {
    const probes: LoginProbe[] = [
      exited(plan),
      exited(status({ loggedIn: false, authMethod: "none" }), 1),
      exited(status({ loggedIn: true, authMethod: "api_key" })),
      exited(`not json ${ACCOUNT.join(" ")}`),
      exited(ACCOUNT.join(" "), 2),
    ];
    for (const p of probes) {
      for (const allow of [false, true]) {
        const text = (loginProblem(p, allow) ?? []).join("\n");
        for (const m of ACCOUNT) expect(text).not.toContain(m);
      }
    }
  });

  it("LOGIN_TIMEOUT_MS leaves room under 30 s", () => {
    expect(LOGIN_TIMEOUT_MS).toBeGreaterThanOrEqual(5_000);
    expect(LOGIN_TIMEOUT_MS).toBeLessThanOrEqual(22_000);
  });
});

describe("canStartSession", () => {
  async function built(src: string, files: Record<string, string> = {}) {
    const root = tmp();
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(root, ...rel.split("/").slice(0, -1)), { recursive: true });
      writeFileSync(join(root, ...rel.split("/")), text, "utf8");
    }
    const file = join(root, "main.ult");
    writeFileSync(file, src, "utf8");
    const l = await loadProject(root, file);
    expect(l.errors).toEqual([]);
    const b = l.built;
    if (!b?.program) throw new Error("no program");
    return b;
  }
  const TALKER = 'agent Talker {\n  model: "haiku"\n  hi() -> text """hi"""\n}\n';
  const GREETER = 'agent Greeter {\n  model: "haiku"\n  constructor(n: text) """Remember {{n}}."""\n}\n';

  it("hello.ult creates a Summarizer: yes", async () => {
    const b = await built(readFileSync(join(REPO, "examples", "hello.ult"), "utf8"));
    expect(canStartSession(b.program as never, b.classes, {})).toBe(true);
  });

  it("no object (ECHO), a native HumanGate only (GATED): no", async () => {
    const echo = await built("program Echo(x: text) {\n  return x\n}\n");
    expect(canStartSession(echo.program as never, echo.classes, {})).toBe(false);
    const gated = await built(
      'program Gated(doc: ref<Doc>) {\n  let g = new HumanGate()\n  let d = await approval(doc, by: g, ask: "Ship it?")\n  return d\n}\n',
    );
    expect(canStartSession(gated.program as never, gated.classes, {})).toBe(false);
  });

  it("an agent that is declared or imported but never created: no", async () => {
    const b = await built(`import "./lib/t.ult"\n\n${GREETER}\nprogram P() {\n  return 1\n}\n`, {
      "lib/t.ult": TALKER,
    });
    expect(canStartSession(b.program as never, b.classes, {})).toBe(false);
  });

  it("a prompted constructor alone is a session; so is a method in a function", async () => {
    const g = await built(`${GREETER}\nprogram P() {\n  let g = new Greeter(n: "x")\n  return 1\n}\n`);
    expect(canStartSession(g.program as never, g.classes, {})).toBe(true);
    const f = await built(
      `${TALKER}\nprogram P() {\n  fn make() -> text {\n    let t = new Talker()\n    return t.hi()\n  }\n  return 1\n}\n`,
    );
    expect(canStartSession(f.program as never, f.classes, {})).toBe(true);
  });

  it("a --bind that turns a native class into an agent counts", async () => {
    const b = await built(`${TALKER}\nprogram P() {\n  let g = new HumanGate()\n  return 1\n}\n`);
    expect(canStartSession(b.program as never, b.classes, {})).toBe(false);
    expect(canStartSession(b.program as never, b.classes, { HumanGate: "Talker" })).toBe(true);
  });
});

// ---------------------------------------------------------------- the default probe (a fake claude program)

function fakeClaude(dir: string, behavior: { stdout?: string; exit?: number; sleepMs?: number }): string {
  mkdirSync(dir, { recursive: true });
  const script = [
    'import { appendFileSync } from "node:fs";',
    `appendFileSync(${JSON.stringify(join(dir, "calls.jsonl"))}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
    `setTimeout(() => process.stdout.write(${JSON.stringify(behavior.stdout ?? "")}, () => process.exit(${behavior.exit ?? 0})), ${behavior.sleepMs ?? 0});`,
    "",
  ].join("\n");
  writeFileSync(join(dir, "fake.mjs"), script, "utf8");
  if (WIN) {
    writeFileSync(
      join(dir, "claude.cmd"),
      ["@echo off", `"${process.execPath}" "%~dp0fake.mjs" %*`, "exit /b %ERRORLEVEL%", ""].join("\r\n"),
      "utf8",
    );
  } else {
    const sh = join(dir, "claude");
    writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "fake.mjs")}" "$@"\n`, "utf8");
    chmodSync(sh, 0o755);
  }
  return dir;
}

function envWithPath(dirs: string[]): NodeJS.ProcessEnv {
  const sys = WIN ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32")] : ["/usr/bin", "/bin"];
  const env: NodeJS.ProcessEnv = { PATH: [...dirs, ...sys].join(WIN ? ";" : ":") };
  for (const k of ["SystemRoot", "ComSpec", "PATHEXT", "TEMP", "TMP"]) if (process.env[k]) env[k] = process.env[k];
  return env;
}

describe("probeClaudeLogin", () => {
  it("no claude on PATH: missing, nothing started", async () => {
    const r = await probeClaudeLogin({ env: envWithPath([tmp()]), cwd: tmp(), timeoutMs: 5_000 });
    expect(r).toEqual({ kind: "missing" });
  });

  it("runs `claude auth status --json` (a folder with a space) and returns its exit code and stdout", async () => {
    const dir = fakeClaude(join(tmp(), "fake bin"), { stdout: '{"loggedIn":false,"authMethod":"none"}\n', exit: 1 });
    const r = await probeClaudeLogin({ env: envWithPath([dir]), cwd: tmp(), timeoutMs: 15_000 });
    expect(r).toEqual({ kind: "exited", code: 1, stdout: '{"loggedIn":false,"authMethod":"none"}\n' });
    const calls = readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n");
    expect(calls.map((l) => JSON.parse(l))).toEqual([["auth", "status", "--json"]]);
  }, 30_000);

  it("a claude that never answers: timeout, within the limit plus a little", async () => {
    const dir = fakeClaude(join(tmp(), "slow bin"), { stdout: "{}", sleepMs: 20_000 });
    const t0 = Date.now();
    const r = await probeClaudeLogin({ env: envWithPath([dir]), cwd: tmp(), timeoutMs: 1_500 });
    expect(r).toEqual({ kind: "timeout" });
    expect(Date.now() - t0).toBeLessThan(10_000);
  }, 30_000);
});
