// T35 round 1 VERIFY (tester, 2026-11-27): attacks on the developer's fix (sdlc/v0/tasks/T35/plan.md). Written by
// the independent tester after the fix; developers never edit this folder. Offline: a fake `claude` (a .cmd on
// win32, an sh script elsewhere) and an env built from scratch. Windows-only parts return early elsewhere.
//
// Measured by the tester (2026-11-27, Windows 11, Claude Code on PATH as a .cmd npm shim; field values below are
// not account details):
// - v0-lang (744c0ff, built from the same sources as wave12-trial's dist): `ultron run hello.ult --driver fake`
//   with CLAUDE_CODE_USE_BEDROCK=1, CLAUDE_CODE_USE_VERTEX=1 or CLAUDE_CODE_USE_BEDROCK=0 exits 0 with the
//   result; with ANTHROPIC_API_KEY set it exits 1 (T16 pins that one).
// - The real `claude auth status --json` (an empty config dir): CLAUDE_CODE_USE_BEDROCK=1 gives authMethod
//   third_party / apiProvider bedrock; CLAUDE_CODE_USE_BEDROCK=0 gives authMethod none / apiProvider firstParty
//   (exit 1): Claude Code reads the value 0 as "off", so it cannot bill a cloud account.
// - The Agent SDK starts its own bundled claude.exe (@anthropic-ai/claude-agent-sdk-win32-x64), not the `claude`
//   on PATH, so the PATH `claude` is only what the login check runs.
//
// Tester's calls where the spec is silent (consumer's view):
// - The cloud switches (CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_USE_VERTEX) cannot bill on `--driver fake` (no
//   Claude Code program starts), so refusing them there is an over-refusal and a regression from v0-lang for
//   offline demos. ANTHROPIC_API_KEY on the fake driver stays refused (T16 pins it).
// - A cloud switch that Claude Code reads as off (the measured `0`) cannot bill either: "would bill per call" is
//   not true, so the run must not be refused for it. A switch that is on (`1`, `true`) stays refused.
// - A `claude` whose folder holds `&`, `%`, `^` or `!` cannot be run through cmd.exe safely: refused as "could not
//   read" (fail closed; the developer's stated limit). Spaces, parentheses and non-ASCII letters must work.
// - A hung `claude` is killed with its whole tree; a `claude` that prints a status and exits while a detached
//   child holds its stdout ends the check in time (fail closed), the child is outside ultron's reach.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ECHO, HELLO_FIXTURES, HELLO_USAGE_LIMIT, helloSource, SUMMARY } from "../T16/sources.js";
import {
  ALL_MARKS,
  basePathDirs,
  cliExport,
  controlChars,
  internalTerms,
  lines,
  makeT35Project,
  marksInFiles,
  oldNodePreload,
  type ProcResult,
  pretty,
  REPO,
  runBin,
  show,
  statusClaudeAi,
  statusNone,
  statusThirdParty,
  type T35Project,
  WIN,
} from "./helpers.js";

const T = 90_000;
const KEY = "ZZ-KEY-MARKER";
const SETUP_WORDS = /log(ged)? ?in|plan login|Claude Code|claude auth|not found|login status|bills? per call|Node/i;
const SPECIAL_OK = `fake (x86) bin ${String.fromCodePoint(0x928, 0x92e, 0x938, 0x94d, 0x924, 0x947)} ${String.fromCodePoint(0xe9)}`;

type LoginProbe =
  | { kind: "missing" }
  | { kind: "timeout" }
  | { kind: "failed" }
  | { kind: "exited"; code: number | null; stdout: string };
type ProbeFn = (o: { env: Record<string, string | undefined>; cwd: string; timeoutMs: number }) => Promise<LoginProbe>;
type ProblemFn = (p: LoginProbe, allowApiKey: boolean) => readonly [string, string] | undefined;
type ReadFn = (stdout: string, code: number | null) => string;

let p: T35Project | undefined;
const started: number[] = [];

afterEach(() => {
  // Nothing a test started may keep running, even when the test failed.
  for (const pid of started.splice(0)) {
    if (!alive(pid)) continue;
    if (WIN) spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
    else {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // gone
      }
    }
  }
  p?.cleanup();
  p = undefined;
});

function project(): T35Project {
  p = makeT35Project();
  return p;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function deadWithin(pids: number[], ms: number): Promise<number[]> {
  const end = Date.now() + ms;
  for (;;) {
    const live = pids.filter(alive);
    if (live.length === 0 || Date.now() > end) return live;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function fn<F>(name: string): Promise<F> {
  const found = await cliExport(name);
  expect(found, `a module in src/cli/ exports ${name}`).toBeDefined();
  return found?.fn as F;
}

// ------------------------------------------------------------------ a fake claude that misbehaves

const TREE_SCRIPT = `// T35 verify: a fake claude that hangs, floods, or leaves children
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const me = fileURLToPath(import.meta.url);
const dir = dirname(me);
const mode = readFileSync(join(dir, "mode.txt"), "utf8").trim();
const role = process.argv[2] === "--child" ? "child" : "parent";
appendFileSync(join(dir, "pids.txt"), process.pid + "\\n");
const forever = () => setInterval(() => {}, 1000);
const PLAN = JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }) + "\\n";
const kid = (detached) => spawn(process.execPath, [me, "--child"], { stdio: "inherit", detached });
if (role === "child") forever();
else if (mode === "hang") forever();
else if (mode === "hang-with-child") { kid(false); forever(); }
else if (mode === "hang-with-detached-child") { kid(true); forever(); }
else if (mode === "exit-leaving-detached-child") { kid(true); process.stdout.write(PLAN, () => process.exit(0)); }
else if (mode === "flood") {
  const s = "x".repeat(1 << 20);
  let n = 0;
  const w = () => { while (n < 8) { n++; if (!process.stdout.write(s)) return process.stdout.once("drain", w); } process.exit(0); };
  w();
}
else if (mode === "flood-forever") {
  const s = "x".repeat(1 << 16);
  const w = () => { while (process.stdout.write(s)) {} process.stdout.once("drain", w); };
  w();
}
else if (mode === "partial-then-hang") { process.stdout.write('{"loggedIn": true, "authMethod": "claude'); forever(); }
else if (mode === "empty") process.exit(0);
else if (mode === "huge-json") {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", pad: "y".repeat(200000) }), () => process.exit(0));
}
`;

class TreeClaude {
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "tree-claude.mjs"), TREE_SCRIPT, "utf8");
    if (WIN) {
      const cmd = ["@echo off", `"${process.execPath}" "%~dp0tree-claude.mjs" %*`, "exit /b %ERRORLEVEL%", ""];
      writeFileSync(join(dir, "claude.cmd"), cmd.join("\r\n"), "utf8");
    } else {
      const sh = join(dir, "claude");
      writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "tree-claude.mjs")}" "$@"\n`, "utf8");
      chmodSync(sh, 0o755);
    }
    this.mode("hang");
  }

  mode(m: string): void {
    writeFileSync(join(this.dir, "mode.txt"), m, "utf8");
    writeFileSync(join(this.dir, "pids.txt"), "", "utf8");
  }

  /** Every pid the fake (and its children) started; also queued for the afterEach kill. */
  pids(): number[] {
    const f = join(this.dir, "pids.txt");
    const ps = existsSync(f)
      ? readFileSync(f, "utf8")
          .split("\n")
          .map((l) => Number(l.trim()))
          .filter((n) => Number.isSafeInteger(n) && n > 0)
      : [];
    for (const x of ps) if (!started.includes(x)) started.push(x);
    return ps;
  }

  env(): Record<string, string | undefined> {
    const root = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
    return { SystemRoot: root, PATH: [this.dir, ...basePathDirs()].join(delimiter) };
  }
}

/** A fake claude.cmd / claude that prints `stdout` and exits 0, in a folder named `name` under `base`. */
function simpleClaude(base: string, name: string, stdout: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "answer.mjs"), `process.stdout.write(${JSON.stringify(stdout)});\n`, "utf8");
  if (WIN) {
    writeFileSync(
      join(dir, "claude.cmd"),
      ["@echo off", `"${process.execPath}" "%~dp0answer.mjs" %*`, "exit /b %ERRORLEVEL%", ""].join("\r\n"),
      "utf8",
    );
  } else {
    const sh = join(dir, "claude");
    writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "answer.mjs")}" "$@"\n`, "utf8");
    chmodSync(sh, 0o755);
  }
  return dir;
}

// ------------------------------------------------------------------ running the CLI

interface CliOpts {
  claude?: boolean;
  extra?: Record<string, string | undefined>;
  /** Replaces PATH (the fake claude dirs first, then the system dirs). */
  pathDirs?: string[];
  preload?: string;
  timeoutMs?: number;
  cwd?: string;
}

function cli(args: string[], o: CliOpts = {}): Promise<ProcResult> {
  const proj = p as T35Project;
  const env = proj.env({ claude: o.claude !== false, extra: o.extra ?? {} });
  if (o.pathDirs) {
    for (const k of Object.keys(env)) if (k.toUpperCase() === "PATH") delete env[k];
    env.PATH = [...o.pathDirs, ...basePathDirs()].join(delimiter);
  }
  return runBin(args, {
    cwd: o.cwd ?? proj.root,
    env,
    ...(o.preload ? { preload: o.preload } : {}),
    timeoutMs: o.timeoutMs ?? 60_000,
  });
}

function expectExit(r: ProcResult, code: number): void {
  expect(r.timedOut, show(r)).toBe(false);
  expect(r.code, show(r)).toBe(code);
}

function expectNothingWritten(r: ProcResult): void {
  const proj = p as T35Project;
  expect(existsSync(join(proj.root, ".ultron")), `no .ultron/ folder\n${show(r)}`).toBe(false);
  expect(existsSync(join(proj.root, ".agents")), `no .agents/ folder\n${show(r)}`).toBe(false);
  expect(r.stdout, show(r)).not.toMatch(/^run: /m);
}

function expectTwoLines(r: ProcResult): [string, string] {
  const ls = lines(r.stderr);
  expect(ls.length, `exactly two stderr lines (problem, advice)\n${show(r)}`).toBe(2);
  expect(internalTerms(r.stderr), `no internal terms\n${show(r)}`).toEqual([]);
  expect(controlChars(r.stderr), show(r)).toEqual([]);
  return [ls[0] as string, ls[1] as string];
}

function expectSetupProblem(r: ProcResult): [string, string] {
  expectExit(r, 1);
  const two = expectTwoLines(r);
  expectNothingWritten(r);
  return two;
}

/** Past the T35 checks: hello.ult without its `file` arg stops at the program's own arg check (exit 1). */
function expectPastChecks(r: ProcResult): void {
  expectExit(r, 1);
  expect(r.stderr, show(r)).toContain("file");
  expect(r.stderr, show(r)).not.toMatch(SETUP_WORDS);
}

function expectNoLeak(r: ProcResult, marks: readonly string[] = [...ALL_MARKS, KEY]): void {
  const out = `${r.stdout}\n${r.stderr}`;
  for (const m of marks) expect(out, `${m} leaked\n${show(r)}`).not.toContain(m);
  expect(marksInFiles((p as T35Project).root, marks)).toEqual([]);
}

function hello(proj: T35Project): string {
  return proj.write("hello.ult", helloSource());
}

function runIdOf(r: ProcResult): string {
  const m = /^run: (\S+)/m.exec(r.stdout);
  expect(m, show(r)).not.toBeNull();
  return m?.[1] ?? "";
}

// ================================================================== 1. the probe ends and kills its tree

describe("T35 verify: the login probe always ends and kills what it started", () => {
  const LIMIT = 1_500;
  /** The timeout plus the 3 s the kill may take, plus slack for a loaded machine. */
  const BOUND = LIMIT + 3_000 + 3_000;

  async function probeWith(mode: string): Promise<{ r: LoginProbe; ms: number; tree: TreeClaude }> {
    const proj = project();
    const tree = new TreeClaude(join(proj.home, "tree bin"));
    tree.mode(mode);
    const probe = await fn<ProbeFn>("probeClaudeLogin");
    const t0 = Date.now();
    const r = await probe({ env: tree.env(), cwd: proj.root, timeoutMs: LIMIT });
    const ms = Date.now() - t0;
    tree.pids(); // queue every pid for the afterEach kill
    return { r, ms, tree };
  }

  it(
    "[missing] a claude that never answers: timeout in time, its process is dead afterwards",
    async () => {
      const { r, ms, tree } = await probeWith("hang");
      expect(r.kind).toBe("timeout");
      expect(ms).toBeLessThan(BOUND);
      expect(tree.pids().length, "the fake started").toBeGreaterThanOrEqual(1);
      expect(await deadWithin(tree.pids(), 3_000), "nothing the probe started is alive").toEqual([]);
    },
    T,
  );

  it(
    "[nested] a hung claude that started a child: the whole tree is dead afterwards",
    async () => {
      const { r, ms, tree } = await probeWith("hang-with-child");
      expect(r.kind).toBe("timeout");
      expect(ms).toBeLessThan(BOUND);
      expect(tree.pids().length, "parent and child started").toBe(2);
      expect(await deadWithin(tree.pids(), 3_000), "parent and child are dead").toEqual([]);
    },
    T,
  );

  it(
    "[nested] Windows: a hung claude with a detached child: both dead (taskkill /T follows the parent)",
    async () => {
      if (!WIN) return;
      const { r, tree } = await probeWith("hang-with-detached-child");
      expect(r.kind).toBe("timeout");
      expect(tree.pids().length).toBe(2);
      expect(await deadWithin(tree.pids(), 3_000)).toEqual([]);
    },
    T,
  );

  it(
    "[indirection] Windows: a claude that prints a plan status and exits while a detached child holds stdout: ends in time, fail closed or read",
    async () => {
      if (!WIN) return;
      const { r, ms } = await probeWith("exit-leaving-detached-child");
      expect(ms).toBeLessThan(BOUND);
      const problem = await fn<ProblemFn>("loginProblem");
      // Either the status was read (plan: no problem) or the check gave up in time (a plain problem); never a hang.
      if (r.kind !== "exited") expect(problem(r, false)?.length).toBe(2);
    },
    T,
  );

  it(
    "[wrong type] a claude that floods 8 MB on stdout and exits: ends at once, at most 64 KB kept, could not read",
    async () => {
      const { r, ms } = await probeWith("flood");
      expect(ms).toBeLessThan(BOUND);
      expect(r.kind).toBe("exited");
      if (r.kind === "exited") expect(r.stdout.length).toBeLessThanOrEqual(64 * 1024);
      const problem = await fn<ProblemFn>("loginProblem");
      expect(problem(r, false)?.[0]).toMatch(/could not read the login status/);
      expect(problem(r, true)?.[0], "--allow-api-key never passes garbage").toMatch(/could not read/);
    },
    T,
  );

  it(
    "[wrong type] a claude that floods forever: timeout in time, dead afterwards",
    async () => {
      const { r, ms, tree } = await probeWith("flood-forever");
      expect(r.kind).toBe("timeout");
      expect(ms).toBeLessThan(BOUND);
      expect(await deadWithin(tree.pids(), 3_000)).toEqual([]);
    },
    T,
  );

  it(
    "[wrong type] partial JSON then a hang: timeout, the message says the status could not be read",
    async () => {
      const { r, tree } = await probeWith("partial-then-hang");
      expect(r.kind).toBe("timeout");
      const problem = await fn<ProblemFn>("loginProblem");
      const two = problem(r, false);
      expect(two?.length).toBe(2);
      expect(two?.join("\n")).toMatch(/could not read the login status/);
      expect(await deadWithin(tree.pids(), 3_000)).toEqual([]);
    },
    T,
  );

  it(
    "[missing] a claude that exits at once with no output, and one with a 200 KB status: both could not read",
    async () => {
      const problem = await fn<ProblemFn>("loginProblem");
      for (const mode of ["empty", "huge-json"]) {
        const { r, ms } = await probeWith(mode);
        expect(ms, mode).toBeLessThan(BOUND);
        expect(r.kind, mode).toBe("exited");
        expect(problem(r, false)?.[0], mode).toMatch(/could not read the login status/);
        p?.cleanup();
      }
    },
    T,
  );

  it(
    "[nested] through the CLI: a hung claude with a child, exit 1 within 30 s, two lines, nothing written, the tree dead",
    async () => {
      const proj = project();
      const tree = new TreeClaude(join(proj.home, "tree bin"));
      tree.mode("hang-with-child");
      const r = await cli(["run", hello(proj)], { claude: false, pathDirs: [tree.dir], timeoutMs: 45_000 });
      expect(r.ms, show(r)).toBeLessThan(30_000);
      const [first, advice] = expectSetupProblem(r);
      expect(`${first}\n${advice}`).toMatch(/within 20 seconds/);
      expect(`${first}\n${advice}`).toMatch(/could not read the login status/);
      expect(tree.pids().length).toBe(2);
      expect(await deadWithin(tree.pids(), 3_000), "no claude ultron started outlives the CLI").toEqual([]);
    },
    T,
  );
});

// ================================================================== 2. finding claude on Windows

describe("T35 verify: finding claude the way Windows does", () => {
  it(
    "[consumer] a claude in a folder with spaces, parentheses and non-ASCII letters: the login is read",
    async () => {
      const proj = project();
      const dir = simpleClaude(proj.home, SPECIAL_OK, pretty(statusClaudeAi()));
      const r = await cli(["run", hello(proj)], { claude: false, pathDirs: [dir] });
      expectPastChecks(r);
      expectNoLeak(r);
    },
    T,
  );

  it(
    "[wrong type] Windows: a claude in a folder holding & % ^ or !: refused as could not read (fail closed), never a pass",
    async () => {
      if (!WIN) return;
      const proj = project();
      const file = hello(proj);
      for (const name of ["amp & bin", "pct %PATH% bin", "caret ^ bin", "bang ! bin"]) {
        const dir = simpleClaude(proj.home, name, pretty(statusClaudeAi()));
        const r = await cli(["run", file], { claude: false, pathDirs: [dir] });
        const [first, advice] = expectSetupProblem(r);
        expect(`${first}\n${advice}`, name).toMatch(/could not read the login status/);
      }
    },
    T * 2,
  );

  it(
    "[indirection] Windows: the first PATH folder wins, as in cmd.exe (a logged-out claude before a plan one)",
    async () => {
      if (!WIN) return;
      const proj = project();
      const out = simpleClaude(proj.home, "first bin", pretty(statusNone()));
      const plan = simpleClaude(proj.home, "second bin", pretty(statusClaudeAi()));
      const a = await cli(["run", hello(proj)], { claude: false, pathDirs: [out, plan] });
      const [first] = expectSetupProblem(a);
      expect(first).toMatch(/not logged in/);
      const b = await cli(["run", hello(proj)], { claude: false, pathDirs: [plan, out] });
      expectPastChecks(b);
    },
    T,
  );

  it(
    "[indirection] Windows: PATH spelled Path, a quoted PATH entry, and no PATHEXT all find claude.cmd",
    async () => {
      if (!WIN) return;
      const proj = project();
      const dir = simpleClaude(proj.home, "quoted bin", pretty(statusClaudeAi()));
      const file = hello(proj);
      const sys = basePathDirs();
      const ext = ".COM;.EXE;.BAT;.CMD";
      const variants: Record<string, string>[] = [
        { Path: [dir, ...sys].join(";"), PATHEXT: ext },
        { PATH: [`"${dir}"`, ...sys].join(";"), PATHEXT: ext },
        { PATH: [dir, ...sys].join(";") },
      ];
      for (const v of variants) {
        const env = proj.env({ claude: false });
        for (const k of Object.keys(env)) if (/^(PATH|PATHEXT)$/i.test(k)) delete env[k];
        Object.assign(env, v);
        const r = await runBin(["run", file], { cwd: proj.root, env, timeoutMs: 60_000 });
        expectPastChecks(r);
      }
    },
    T * 2,
  );

  it(
    "[missing] Windows: only a claude.ps1 or an extension-less claude on PATH is not found (cmd.exe cannot run them either)",
    async () => {
      if (!WIN) return;
      const proj = project();
      const dir = join(proj.home, "ps1 bin");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "claude.ps1"), "Write-Output '{}'\r\n", "utf8");
      writeFileSync(join(dir, "claude"), "#!/bin/sh\necho '{}'\n", "utf8");
      const r = await cli(["run", hello(proj)], { claude: false, pathDirs: [dir] });
      const [first] = expectSetupProblem(r);
      expect(first).toMatch(/not found/);
    },
    T,
  );
});

// ================================================================== 3. reading the status

describe("T35 verify: reading claude auth status (never a crash, never a pass on garbage)", () => {
  it("[wrong type] the status table: what each odd answer is decided as", async () => {
    const read = await fn<ReadFn>("readLoginStatus");
    const BOM = String.fromCodePoint(0xfeff);
    const plan = JSON.stringify({ loggedIn: true, authMethod: "claude.ai" });
    const cases: [string, string, number | null, string][] = [
      ["extra fields", pretty({ ...statusClaudeAi(), newField: { a: [1] } }), 0, "plan"],
      ["CRLF pretty JSON", pretty(statusClaudeAi()).replaceAll("\n", "\r\n"), 0, "plan"],
      ["a BOM first", `${BOM}${plan}\n`, 0, "plan"],
      ["blank lines and a BOM", `\n\n${BOM}${plan}\n\n`, 0, "plan"],
      ["authMethod in another case", JSON.stringify({ loggedIn: true, authMethod: "Claude.AI" }), 0, "other"],
      ["authMethod with spaces", JSON.stringify({ loggedIn: true, authMethod: " claude.ai " }), 0, "other"],
      ["loggedIn as the text true", JSON.stringify({ loggedIn: "true", authMethod: "claude.ai" }), 0, "unreadable"],
      ["loggedIn as 1", JSON.stringify({ loggedIn: 1, authMethod: "claude.ai" }), 0, "unreadable"],
      ["authMethod as a number", JSON.stringify({ loggedIn: true, authMethod: 1 }), 0, "unreadable"],
      ["claude.ai but loggedIn false", JSON.stringify({ loggedIn: false, authMethod: "claude.ai" }), 0, "logged-out"],
      ["claude.ai but exit 1", plan, 1, "logged-out"],
      ["claude.ai but killed (no exit code)", plan, null, "logged-out"],
      ["loggedIn true, authMethod none", JSON.stringify({ loggedIn: true, authMethod: "none" }), 0, "logged-out"],
      ["a log line before the JSON", `Checking for updates...\n${plan}\n`, 0, "unreadable"],
      ["a log line after the JSON", `${plan}\nUpdate available\n`, 0, "unreadable"],
      ["two JSON objects", `${plan}\n${plan}\n`, 0, "unreadable"],
      ["the fields only under __proto__", '{"__proto__":{"loggedIn":true,"authMethod":"claude.ai"}}', 0, "unreadable"],
      ["the fields in an array", `[${plan}]`, 0, "unreadable"],
      ["JSON true", "true", 0, "unreadable"],
      ["NUL bytes", `${String.fromCodePoint(0)}${plan}`, 0, "unreadable"],
      ["unclosed object", '{"loggedIn": true, "authMethod": "claude.ai"', 0, "unreadable"],
    ];
    for (const [label, stdout, code, want] of cases) expect(read(stdout, code), label).toBe(want);
  });

  it("[wrong type] fuzz: odd text never throws and never reads as a plan login", async () => {
    const read = await fn<ReadFn>("readLoginStatus");
    const problem = await fn<ProblemFn>("loginProblem");
    const odd = ["", " ", "{", "}", "[", "]", "{}", "[]", '""', "0", "-1", "1e999", "NaN", "null", "undefined"];
    odd.push('{"loggedIn":true,"authMethod":"claude.ai"', "claude.ai", "loggedIn: true", '{"loggedIn":true}x');
    odd.push("x".repeat(70_000), `{"a":${"[".repeat(5000)}${"]".repeat(5000)}}`, String.fromCodePoint(0xd800));
    for (const s of odd) {
      for (const code of [0, 1, null]) {
        let state = "";
        expect(
          () => {
            state = read(s, code);
          },
          JSON.stringify(s.slice(0, 40)),
        ).not.toThrow();
        expect(state, JSON.stringify(s.slice(0, 40))).not.toBe("plan");
        const two = problem({ kind: "exited", code, stdout: s }, true);
        expect(two?.length, `--allow-api-key never passes ${JSON.stringify(s.slice(0, 40))}`).toBe(2);
      }
    }
  });

  it(
    "[consumer] an unknown login method is refused with the plan advice; --allow-api-key gets past it",
    async () => {
      const proj = project();
      proj.claude.set({ stdout: pretty({ loggedIn: true, authMethod: "oauth_token" }), exit: 0 });
      const a = await cli(["run", hello(proj)]);
      const [first, advice] = expectSetupProblem(a);
      expect(first).toMatch(/not with a Claude plan/);
      expect(advice).toContain("--allow-api-key");
      const b = await cli(["run", hello(proj), "--allow-api-key"]);
      expectPastChecks(b);
    },
    T,
  );

  it(
    "[consumer] --allow-api-key never gets past a logged-out or unreadable status",
    async () => {
      const proj = project();
      proj.claude.set({ stdout: pretty(statusNone()), exit: 1 });
      const a = await cli(["run", hello(proj), "--allow-api-key"]);
      expect(expectSetupProblem(a)[0]).toMatch(/not logged in/);
      proj.claude.set({ stdout: "Welcome\n", exit: 0 });
      const b = await cli(["run", hello(proj), "--allow-api-key"]);
      expect(expectSetupProblem(b)[0]).toMatch(/could not read/);
    },
    T,
  );
});

// ================================================================== 4. billing variables

describe("T35 verify: billing variables", () => {
  for (const name of ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"]) {
    it(
      `[over-refusal] ${name}=1 on --driver fake: no Claude Code program starts, nothing can bill, so the offline run works (as on v0-lang)`,
      async () => {
        const proj = project();
        const fx = proj.fixtures("fx", HELLO_FIXTURES);
        const r = await cli(
          ["run", hello(proj), "--arg", "file=file:///doc.md", "--driver", "fake", "--fixtures", fx],
          {
            claude: false,
            extra: { [name]: "1" },
          },
        );
        expectExit(r, 0);
        const res = /^result: (.*?)\r?$/m.exec(r.stdout);
        expect(res, show(r)).not.toBeNull();
        expect(JSON.parse(res?.[1] ?? "null")).toEqual(SUMMARY);
      },
      T,
    );
  }

  it(
    "[over-refusal] CLAUDE_CODE_USE_BEDROCK=0 (measured: Claude Code reads it as off) with a plan login gets past the checks",
    async () => {
      const proj = project();
      const r = await cli(["run", hello(proj)], { extra: { CLAUDE_CODE_USE_BEDROCK: "0" } });
      expectPastChecks(r);
    },
    T,
  );

  it(
    "[consumer] a cloud switch that is on (1, true, TRUE) is still refused on the real driver, named, value never shown",
    async () => {
      const proj = project();
      const file = hello(proj);
      for (const [name, value] of [
        ["CLAUDE_CODE_USE_BEDROCK", "1"],
        ["CLAUDE_CODE_USE_VERTEX", "true"],
        ["CLAUDE_CODE_USE_BEDROCK", "TRUE"],
      ] as const) {
        const r = await cli(["run", file], { extra: { [name]: value } });
        const [first, advice] = expectSetupProblem(r);
        expect(first, show(r)).toContain(name);
        expect(advice).toContain(`unset ${name}`);
      }
    },
    T,
  );

  it(
    "[repeated] all four set: one two-line message naming all four, no value",
    async () => {
      const proj = project();
      const names = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"];
      const r = await cli(["run", hello(proj)], {
        claude: false,
        extra: Object.fromEntries(names.map((n) => [n, KEY])),
      });
      const [first, advice] = expectSetupProblem(r);
      for (const n of names) {
        expect(first).toContain(n);
        expect(advice).toContain(`unset ${n}`);
        expect(advice).toContain(`Remove-Item Env:${n}`);
      }
      expectNoLeak(r);
    },
    T,
  );

  it(
    "[wrong type] a key holding a newline, a tab and 30 000 characters: two lines, no fragment of it shown",
    async () => {
      const proj = project();
      const odd = `${KEY}\n${KEY}-line2\t${KEY}-tab ${"k".repeat(30_000)}`;
      const r = await cli(["run", hello(proj)], { claude: false, extra: { ANTHROPIC_API_KEY: odd } });
      const [first] = expectSetupProblem(r);
      expect(first).toContain("ANTHROPIC_API_KEY");
      expect(r.stderr).not.toContain("kkkk");
      expectNoLeak(r);
    },
    T,
  );

  it(
    "[consumer] --allow-api-key with a cloud switch on and a cloud login gets past the checks",
    async () => {
      const proj = project();
      proj.claude.set({ stdout: pretty(statusThirdParty()), exit: 0 });
      const r = await cli(["run", hello(proj), "--allow-api-key"], { extra: { CLAUDE_CODE_USE_BEDROCK: "1" } });
      expectPastChecks(r);
      expectNoLeak(r);
    },
    T,
  );

  it(
    "[over-refusal] check, build and objects with every billing variable set and no claude still work",
    async () => {
      const proj = project();
      const file = hello(proj);
      const extra = { ANTHROPIC_API_KEY: KEY, ANTHROPIC_AUTH_TOKEN: KEY, CLAUDE_CODE_USE_BEDROCK: "1" };
      const c = await cli(["check", file], { claude: false, extra });
      expectExit(c, 0);
      expect(c.stdout.trim()).toBe(`ok: ${file}`);
      const b = await cli(["build", file], { claude: false, extra });
      expectExit(b, 0);
      expect(b.stdout).toMatch(/^built: /m);
      const o = await cli(["objects"], { claude: false, extra });
      expectExit(o, 0);
      expect(`${c.stdout}${b.stdout}${o.stdout}${c.stderr}${b.stderr}${o.stderr}`).not.toContain(KEY);
    },
    T,
  );

  it(
    "[over-refusal] a program that creates no object (ECHO) with a key set runs on the real driver, as on v0-lang",
    async () => {
      const proj = project();
      const file = proj.write("echo.ult", ECHO);
      const r = await cli(["run", file, "--arg", "x=ok"], { claude: false, extra: { ANTHROPIC_API_KEY: KEY } });
      expectExit(r, 0);
      expect(r.stdout).toMatch(/^result: "ok"\r?$/m);
    },
    T,
  );
});

// ================================================================== 5. which programs need the checks

describe("T35 verify: a program that can start a session is always checked", () => {
  const BASE = `agent Base {
  model: "haiku"
  tools: ["Read"]
  hi() -> text """Say hi."""
}
`;
  const sources: [string, string, string[]][] = [
    [
      "[indirection] a class that only inherits its prompted method",
      `${BASE}agent Child extends Base {
  tools: ["Read"]
}
program Inh() {
  let c = new Child()
  return "made"
}
`,
      [],
    ],
    [
      "[nested] an object created only inside a fn of the program",
      `${BASE}program FnOnly() {
  fn make() -> text {
    let g = new Base()
    return "made"
  }
  return make()
}
`,
      [],
    ],
    [
      "[indirection] new of an interface, bound with --bind to a prompted class",
      `interface Greets {
  hi() -> text
}
agent Greeter implements Greets {
  model: "haiku"
  tools: ["Read"]
  hi() -> text """Say hi."""
}
program Bound() {
  let g: Greets = new Greets()
  return "made"
}
`,
      ["--bind", "Greets=Greeter"],
    ],
  ];
  for (const [label, src, extra] of sources) {
    it(
      `${label}: checked (no claude on PATH is refused before anything is written)`,
      async () => {
        const proj = project();
        const file = proj.write("p.ult", src);
        const c = await cli(["check", file], { claude: false });
        expectExit(c, 0);
        const r = await cli(["run", file, ...extra], { claude: false });
        const [first] = expectSetupProblem(r);
        expect(first).toMatch(/not found/);
      },
      T,
    );
  }
});

// ================================================================== 6. resume: order and side effects

describe("T35 verify: resume runs the checks after the run-dir check, and only when it can start a session", () => {
  async function pausedRun(proj: T35Project): Promise<string> {
    const fx = proj.fixtures("fx-limit", HELLO_USAGE_LIMIT);
    const r = await cli(["run", hello(proj), "--arg", "file=file:///doc.md", "--driver", "fake", "--fixtures", fx], {
      claude: false,
    });
    expectExit(r, 75);
    return runIdOf(r);
  }

  it(
    "[toctou] a paused run resumed on the real driver with no claude: two lines, no run: line, the run stays paused",
    async () => {
      const proj = project();
      const id = await pausedRun(proj);
      const runJson = join(proj.root, ".ultron", "runs", id, "run.json");
      const before = readFileSync(runJson, "utf8");
      const r = await cli(["resume", id], { claude: false });
      expectExit(r, 1);
      const [first] = expectTwoLines(r);
      expect(first).toMatch(/not found/);
      expect(r.stdout).not.toMatch(/^run: /m);
      expect(readFileSync(runJson, "utf8")).toBe(before);
    },
    T,
  );

  it(
    "[consumer] a paused run resumed on --driver fake with ANTHROPIC_API_KEY set: the billing message, two lines",
    async () => {
      const proj = project();
      const id = await pausedRun(proj);
      const fx = proj.fixtures("fx", HELLO_FIXTURES);
      const r = await cli(["resume", id, "--driver", "fake", "--fixtures", fx], {
        claude: false,
        extra: { ANTHROPIC_API_KEY: KEY },
      });
      expectExit(r, 1);
      const [first] = expectTwoLines(r);
      expect(first).toContain("ANTHROPIC_API_KEY is set");
      expectNoLeak(r);
    },
    T,
  );

  it(
    "[missing] resume of a run id that does not exist: the run-dir error comes first, not a setup message",
    async () => {
      project();
      const r = await cli(["resume", "r-nope-0001"], { claude: false, extra: { ANTHROPIC_API_KEY: KEY } });
      expectExit(r, 1);
      expect(r.stderr).toMatch(/there is no run r-nope-0001/);
      expect(r.stderr).not.toMatch(SETUP_WORDS);
    },
    T,
  );

  it(
    "[over-refusal] resume of a finished run on the real driver needs no claude: it says the run has finished",
    async () => {
      const proj = project();
      const fx = proj.fixtures("fx", HELLO_FIXTURES);
      const done = await cli(
        ["run", hello(proj), "--arg", "file=file:///doc.md", "--driver", "fake", "--fixtures", fx],
        {
          claude: false,
        },
      );
      expectExit(done, 0);
      const id = runIdOf(done);
      const r = await cli(["resume", id]);
      expect(r.timedOut, show(r)).toBe(false);
      expect(r.stderr, show(r)).toMatch(/already finished/);
      expect(r.stderr, show(r)).not.toMatch(/not found on PATH|not logged in|login status/);
      expect(proj.claude.calls(), "no claude started").toEqual([]);
    },
    T,
  );
});

// ================================================================== 7. help and argv edge cases

describe("T35 verify: help, version and argv edge cases", () => {
  it(
    "[wrong type] look-alikes of help are usage errors naming the offender: --hlep, --arg --help, --arg=--help, --version extra",
    async () => {
      const proj = project();
      const file = hello(proj);
      const cases: [string[], string][] = [
        [["--hlep"], "--hlep"],
        [["run", "--hlep", file], "--hlep"],
        [["run", file, "--hlep"], "--hlep"],
        [["run", file, "--arg", "--help"], "--arg"],
        [["run", file, "--arg=--help"], "--arg=--help"],
        [["--version", "extra"], "--version"],
        [["--version", "--version"], "--version"],
      ];
      for (const [args, name] of cases) {
        const r = await cli(args, { claude: false });
        expectExit(r, 2);
        expect(r.stdout, show(r)).toBe("");
        expect(lines(r.stderr)[0] ?? "", JSON.stringify(args)).toContain(name);
        expect(r.stderr, JSON.stringify(args)).toMatch(/^usage: ultron /m);
        expectNothingWritten(r);
      }
    },
    T * 2,
  );

  it(
    "[consumer] run --help before the file, and --help after a value flag's value, show the run help",
    async () => {
      const proj = project();
      const file = hello(proj);
      const own = await cli(["run", "--help"], { claude: false });
      expectExit(own, 0);
      for (const args of [
        ["run", "--help", file],
        ["run", file, "--driver", "fake", "--help"],
        ["run", file, "--max-steps", "3", "-h"],
      ]) {
        const r = await cli(args, { claude: false });
        expectExit(r, 0);
        expect(r.stdout, JSON.stringify(args)).toBe(own.stdout);
        expectNothingWritten(r);
      }
    },
    T,
  );

  it(
    "[indirection] --help as part of an --arg value is a value, not help: the program gets it",
    async () => {
      const proj = project();
      const file = proj.write("echo.ult", ECHO);
      const r = await cli(["run", file, "--arg", "x=--help"], { claude: false });
      expectExit(r, 0);
      expect(r.stdout).toMatch(/^result: "--help"\r?$/m);
    },
    T,
  );

  it(
    // T39: Node 22 minimum, owner decision 2026-11-28
    "[consumer] help and version work on a Node older than 22.22.2 (they come before the Node check)",
    async () => {
      const proj = project();
      mkdirSync(join(proj.home, "pre"), { recursive: true });
      const pre = oldNodePreload(join(proj.home, "pre"), "v18.19.0");
      const h = await cli(["--help"], { preload: pre, claude: false });
      expectExit(h, 0);
      expect(lines(h.stdout)[0]).toBe("usage: ultron <command> [flags]");
      const v = await cli(["--version"], { preload: pre, claude: false });
      expectExit(v, 0);
      const version = (JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { version: string }).version;
      expect(v.stdout.trim()).toBe(`ultron ${version}`);
    },
    T,
  );
});

// ================================================================== 8. the no-program message (owner decision)

describe("T35 verify: a file with no program block (owner decision 2026-11-27: T35's two lines win)", () => {
  it(
    "[consumer] the first line is exactly T29's, then one line of advice, the same advice for every such file",
    async () => {
      const proj = project();
      const fx = proj.fixtures("fx", {});
      const a = proj.write("noprog.ult", "enum Mood { calm }\n");
      const b = proj.write("other noprog.ult", 'agent A {\n  model: "haiku"\n  hi() -> text """hi"""\n}\n');
      const ra = await cli(["run", a, "--driver", "fake", "--fixtures", fx], { claude: false });
      const rb = await cli(["run", b], { claude: false });
      for (const [r, file] of [
        [ra, a],
        [rb, b],
      ] as const) {
        expectExit(r, 2);
        const [first, advice] = expectTwoLines(r);
        expect(first).toBe(`${file}: error: the file has no program to run.`);
        expect(advice).not.toMatch(/error:|usage:/);
        expect(advice).toMatch(/program/);
        expectNothingWritten(r);
      }
      expect(lines(rb.stderr)[1]).toBe(lines(ra.stderr)[1]);
    },
    T,
  );
});
