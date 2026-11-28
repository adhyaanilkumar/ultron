// T35 acceptance: a CLI someone who did not write it can use (tasks.md T35). Written by the independent tester
// before any T35 code exists; developers never edit this folder. Every test runs the real built binary
// (dist/cli/bin.js, `npm run build` first) as a child process in a temp project, with an env built from scratch
// (T16's cleanEnv) and a PATH that holds either the fake `claude` (helpers.ts) or no `claude` at all.
//
// Measured login status shape (tester, 2026-11-27, Claude Code 2.1.332 on Windows 11, `claude auth status --json`
// from an isolated temp folder; field NAMES and the authMethod value only, no account value was printed or kept):
// - plan login, exit 0: loggedIn, authMethod ("claude.ai"), apiProvider ("firstParty"), analyticsDisabled,
//   projectsDirectory, configDirectory, loginExpiresAt, consoleProfileSignInOffered, email, orgId, orgName,
//   subscriptionType, storedClaudeAiLogin, planTier.
// - not logged in (an empty CLAUDE_CONFIG_DIR), EXIT 1 with valid JSON on stdout: loggedIn (false), authMethod
//   ("none"), apiProvider, analyticsDisabled, projectsDirectory, configDirectory, loginExpiresAt (null),
//   consoleProfileSignInOffered.
// - ANTHROPIC_API_KEY set (empty config dir), exit 0: as "not logged in" but loggedIn true, authMethod "api_key",
//   plus apiKeySource.
// - CLAUDE_CODE_USE_BEDROCK=1 (empty config dir), exit 0: loggedIn true, authMethod "third_party", apiProvider
//   "bedrock", analyticsDisabled, projectsDirectory, configDirectory, loginExpiresAt; no consoleProfileSignInOffered.
// - The output is pretty-printed JSON (2-space indent). `--json` is the default; `--text` is the other format.
// - On Windows the npm install puts `claude.cmd` (and a `claude` sh script and `claude.ps1`) on PATH, so the
//   program is a .cmd there; the fake is a .cmd too.
// The fake `claude` (helpers.ts) answers with exactly these field names and synthetic values (MARK).
//
// Contract pinned here (tester's choices where tasks.md is silent; the owner may change them):
// - Help: `ultron --help`, `ultron -h` and `ultron help` print the same text on stdout, stderr empty, exit 0. Its
//   first line is `usage: ultron <command> [flags]`. `ultron <cmd> --help`, `ultron <cmd> -h`, `ultron --help <cmd>`
//   and `ultron help <cmd>` print that command's help, first line `usage: ultron check <file.ult>`,
//   `usage: ultron build <file.ult>`, `usage: ultron run <file.ult> [flags]`, `usage: ultron resume <runId> [flags]`,
//   `usage: ultron objects`. `--help` anywhere after the command (even after the file) wins: nothing is checked,
//   built or run. Help works with no `claude` on PATH. `-h`/`help` follow the common convention (git, npm, cargo).
// - `ultron --version` prints one line, the package.json version (`0.0.1` or `ultron 0.0.1`), exit 0.
// - Usage errors (exit 2, stderr, stdout empty): an unknown command, option or flag, a flag without its value or
//   with a bad value: the first stderr line names the offender, and the help text follows (the top-level help, or
//   the command's). No arguments at all: exit 2 and the top-level help on stderr.
// - File problems (exit 2): a missing file, a directory, an empty path, a file not ending in `.ult`, `ultron run`
//   with no file, a file with no program to run: exactly two stderr lines (the problem naming the file, then one
//   line of advice), no help dump.
// - First-run problems (exit 1, exactly two stderr lines, no `run:` line, nothing written: no `.ultron/`, no
//   `.agents/`): Node older than 22.22.2 (T39); a billing variable set (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN,
//   CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_USE_VERTEX) without --allow-api-key; no `claude` on PATH; `claude auth
//   status` says not logged in, or a login that is not `claude.ai`, or cannot be read (garbage, a non-zero exit
//   without status JSON, a hang). They are checked before anything is built or written, for a `run` (and
//   `resume`) on the real driver of a program that creates objects. Order: Node, billing variables, `claude`,
//   login. `check`, `build`, `objects`, help, and `--driver fake` runs never need `claude` or a login (they start
//   no session). A program that creates no object (T16's ECHO) needs no `claude` either: T16 runs it on the real
//   driver with an empty Claude config dir and expects exit 0.
// - Messages are plain words: no task ids, decision numbers, error class names, stack traces or file:line
//   positions of ultron's own code; never an account value (e-mail, organization, ids, folders) or a key value.
// - `checkNodeVersion(version: string): string | undefined`, exported from a module in src/cli/: undefined for
//   Node 22.22.2 or newer (T39), else the two-line text the CLI prints.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { writeDoc } from "../T16/helpers.js";
import { DOC_REF, ECHO, GATED, HELLO_FIXTURES, helloSource, SUMMARY } from "../T16/sources.js";
import {
  ALL_MARKS,
  type Behavior,
  basePathDirs,
  claudeIn,
  cliExport,
  controlChars,
  internalTerms,
  lines,
  MARK,
  makeT35Project,
  marksInFiles,
  oldNodePreload,
  type ProcResult,
  pretty,
  REPO,
  runBin,
  show,
  statusApiKey,
  statusClaudeAi,
  statusNone,
  statusThirdParty,
  type T35Project,
  WIN,
} from "./helpers.js";

const T = 90_000;
const ESC = String.fromCodePoint(0x1b);
const VERSION = (JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { version: string }).version;
const COMMANDS = ["check", "build", "run", "resume", "objects"] as const;
type Cmd = (typeof COMMANDS)[number];
const RUN_FLAGS = ["--arg", "--bind", "--driver fake", "--fixtures", "--allow-api-key", "--max-steps", "--max-depth"];
const FIRST_LINE: Record<Cmd, string> = {
  check: "usage: ultron check <file.ult>",
  build: "usage: ultron build <file.ult>",
  run: "usage: ultron run <file.ult> [flags]",
  resume: "usage: ultron resume <runId> [flags]",
  objects: "usage: ultron objects",
};
const BILLING = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"];
const KEY = "ZZ-KEY-MARKER";
/** Words that would mean a setup message was printed (used to prove a run got past the checks). */
const SETUP_WORDS = /log(ged)? ?in|plan login|Claude Code|claude auth|not found|login status|bills? per call|Node/i;

let p: T35Project | undefined;
afterEach(() => {
  p?.cleanup();
  p = undefined;
});

function project(): T35Project {
  p = makeT35Project();
  return p;
}

interface CliOpts {
  /** Put the fake claude first on PATH (default true); false leaves no claude on PATH. */
  claude?: boolean;
  extra?: Record<string, string | undefined>;
  preload?: string;
  timeoutMs?: number;
  cwd?: string;
  input?: string;
}

function cli(args: string[], o: CliOpts = {}): Promise<ProcResult> {
  const proj = p as T35Project;
  return runBin(args, {
    cwd: o.cwd ?? proj.root,
    env: proj.env({ claude: o.claude !== false, extra: o.extra ?? {} }),
    ...(o.preload ? { preload: o.preload } : {}),
    ...(o.input !== undefined ? { input: o.input } : {}),
    timeoutMs: o.timeoutMs ?? 60_000,
  });
}

function expectExit(r: ProcResult, code: number): void {
  expect(r.timedOut, show(r)).toBe(false);
  expect(r.code, show(r)).toBe(code);
}

const norm = (s: string) => s.replaceAll("\r\n", "\n");

/** Nothing was built, run or created in the project. */
function expectNothingWritten(r: ProcResult): void {
  const proj = p as T35Project;
  expect(existsSync(join(proj.root, ".ultron")), `no .ultron/ folder\n${show(r)}`).toBe(false);
  expect(existsSync(join(proj.root, ".agents")), `no .agents/ folder\n${show(r)}`).toBe(false);
  expect(r.stdout, show(r)).not.toMatch(/^run: /m);
}

/** One problem line plus one advice line on stderr, plain words, plain text. */
function expectTwoLines(r: ProcResult): [string, string] {
  const ls = lines(r.stderr);
  expect(ls.length, `exactly two stderr lines (problem, advice)\n${show(r)}`).toBe(2);
  expect(internalTerms(r.stderr), `no internal terms\n${show(r)}`).toEqual([]);
  expect(controlChars(r.stderr), show(r)).toEqual([]);
  expect(r.stderr, show(r)).not.toMatch(/^\s*usage:/im);
  return [ls[0] as string, ls[1] as string];
}

/** A first-run problem: exit 1, two plain lines, nothing written or started. */
function expectSetupProblem(r: ProcResult): [string, string] {
  expectExit(r, 1);
  const two = expectTwoLines(r);
  expectNothingWritten(r);
  return two;
}

/** No synthetic account value or key value anywhere: not on stdout or stderr, not in any file of the project. */
function expectNoLeak(r: ProcResult, marks: readonly string[] = [...ALL_MARKS, KEY]): void {
  const out = `${r.stdout}\n${r.stderr}`;
  for (const m of marks) expect(out, `${m} leaked\n${show(r)}`).not.toContain(m);
  expect(marksInFiles((p as T35Project).root, marks)).toEqual([]);
}

function hello(proj: T35Project): string {
  return proj.write("hello.ult", helloSource());
}

/**
 * A run of hello.ult (it creates a Summarizer) on the real driver, without its `file` arg. With the T35 checks
 * a setup problem refuses it before anything is built; past them, runProgram's own arg check stops it (exit 1,
 * naming `file`). Either way no session can start, so no test here ever reaches a real model, even today.
 */
function helloNoArg(proj: T35Project, extra: string[] = []): string[] {
  return ["run", hello(proj), ...extra];
}

function authCalls(proj: T35Project): string[][] {
  return proj.claude.calls().filter((a) => a[0] === "auth" && a[1] === "status");
}

/** The lines of a help text that are examples: `ultron <cmd> ...` with no `<placeholder>` or `[option]`. */
function exampleLines(text: string, cmd?: Cmd): string[] {
  return lines(norm(text)).filter((l) => {
    if (/^\s*usage:/i.test(l)) return false;
    const m = /\bultron (check|build|run|resume|objects)\b(.*)$/.exec(l);
    if (!m) return false;
    if (cmd !== undefined && m[1] !== cmd) return false;
    if (/[<[]/.test(m[2] ?? "")) return false;
    return m[1] === "objects" || m[1] === "resume" || /\S+\.ult\b/.test(m[2] ?? "");
  });
}

// ------------------------------------------------------------------ help texts, cached per argv

const helpCache = new Map<string, ProcResult>();

async function help(args: string[]): Promise<ProcResult> {
  const key = JSON.stringify(args);
  const hit = helpCache.get(key);
  if (hit) return hit;
  const r = await cli(args, { claude: false });
  helpCache.set(key, r);
  return r;
}

async function topHelp(): Promise<string> {
  return norm((await help(["--help"])).stdout);
}

async function cmdHelp(cmd: Cmd): Promise<string> {
  return norm((await help([cmd, "--help"])).stdout);
}

/** stderr of a usage error holds the help text (the top-level one, or `cmd`'s). */
async function expectHelpOnStderr(r: ProcResult, cmd?: Cmd): Promise<void> {
  const err = norm(r.stderr);
  const top = (await topHelp()).trimEnd();
  const own = cmd ? (await cmdHelp(cmd)).trimEnd() : top;
  expect(top.length, "the top-level help is not empty").toBeGreaterThan(40);
  expect(err.includes(top) || err.includes(own), `the help text follows the error\n${show(r)}`).toBe(true);
}

// ================================================================== proof of the helpers (green before T35)

describe("T35 proof: the fake claude, the PATH without claude, the old-Node preload", () => {
  it("[consumer] the base PATH holds no claude program, so 'no claude on PATH' is real", () => {
    expect(claudeIn(basePathDirs())).toEqual([]);
  });

  it(
    "[consumer] the fake claude answers `claude auth status --json` through a shell on the fake PATH, and logs argv",
    () => {
      const proj = project();
      const env = proj.env({ claude: true });
      const r = WIN
        ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "claude auth status --json"], {
            env,
            cwd: proj.root,
            encoding: "utf8",
            windowsHide: true,
          })
        : spawnSync("/bin/sh", ["-c", "claude auth status --json"], { env, cwd: proj.root, encoding: "utf8" });
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
      const v = JSON.parse(r.stdout) as Record<string, unknown>;
      expect(Object.keys(v)).toEqual(Object.keys(statusClaudeAi()));
      expect(v.authMethod).toBe("claude.ai");
      expect(proj.claude.calls()).toEqual([["auth", "status", "--json"]]);
      proj.claude.set({ stdout: pretty(statusNone()), exit: 1 });
      const r2 = WIN
        ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "claude auth status"], {
            env,
            cwd: proj.root,
            encoding: "utf8",
            windowsHide: true,
          })
        : spawnSync("/bin/sh", ["-c", "claude auth status"], { env, cwd: proj.root, encoding: "utf8" });
      expect(r2.status).toBe(1);
      expect((JSON.parse(r2.stdout) as { loggedIn: boolean }).loggedIn).toBe(false);
      const none = WIN
        ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "claude auth status"], {
            env: proj.env({ claude: false }),
            cwd: proj.root,
            encoding: "utf8",
            windowsHide: true,
          })
        : spawnSync("/bin/sh", ["-c", "claude auth status"], {
            env: proj.env({ claude: false }),
            cwd: proj.root,
            encoding: "utf8",
          });
      expect(none.status, "no claude on the base PATH").not.toBe(0);
    },
    T,
  );

  it("[consumer] the measured shapes: field names of each status kind", () => {
    expect(Object.keys(statusClaudeAi())).toHaveLength(14);
    expect(Object.keys(statusNone())).toEqual([
      "loggedIn",
      "authMethod",
      "apiProvider",
      "analyticsDisabled",
      "projectsDirectory",
      "configDirectory",
      "loginExpiresAt",
      "consoleProfileSignInOffered",
    ]);
    expect(statusApiKey().authMethod).toBe("api_key");
    expect(statusThirdParty().authMethod).toBe("third_party");
  });

  it(
    "[consumer] the preload makes Node report v18.19.0",
    () => {
      const proj = project();
      const pre = oldNodePreload(proj.root, "v18.19.0");
      const r = spawnSync(
        process.execPath,
        ["--import", pathToFileURL(pre).href, "-e", "console.log(process.version, process.versions.node)"],
        { encoding: "utf8" },
      );
      expect(r.stdout.trim()).toBe("v18.19.0 18.19.0");
    },
    T,
  );
});

// ================================================================== help and version

describe("T35 help: `ultron --help`, `-h`, `help` (stdout, exit 0)", () => {
  it(
    "[consumer] --help: first line, every command, every flag, one example, plain text, stdout only",
    async () => {
      project();
      const r = await help(["--help"]);
      expectExit(r, 0);
      expect(r.stderr, show(r)).toBe("");
      const text = norm(r.stdout);
      expect(lines(text)[0], show(r)).toBe("usage: ultron <command> [flags]");
      for (const c of COMMANDS) expect(text, `command ${c}`).toMatch(new RegExp(`^\\s+(ultron )?${c}\\b`, "m"));
      for (const f of [...RUN_FLAGS, "--help", "--version"]) expect(text, `flag ${f}`).toContain(f);
      expect(exampleLines(text).length, `at least one example line\n${text}`).toBeGreaterThanOrEqual(1);
      expect(text).toMatch(/example/i);
      expect(controlChars(text)).toEqual([]);
      expect(internalTerms(text)).toEqual([]);
      for (const l of lines(text)) expect(l.length, `line too long: ${l}`).toBeLessThanOrEqual(120);
    },
    T,
  );

  it(
    "[consumer] -h and `help` print the same text as --help; so does `--help --help` [repeated]",
    async () => {
      project();
      const top = await topHelp();
      for (const args of [["-h"], ["help"], ["--help", "--help"]]) {
        const r = await help(args);
        expectExit(r, 0);
        expect(r.stderr, show(r)).toBe("");
        expect(norm(r.stdout), JSON.stringify(args)).toBe(top);
      }
    },
    T,
  );

  it(
    "[consumer] help is plain with FORCE_COLOR and NO_COLOR, and works with no claude on PATH",
    async () => {
      project();
      const top = await topHelp();
      for (const extra of [{ FORCE_COLOR: "3" }, { NO_COLOR: "1" }]) {
        const r = await cli(["--help"], { claude: false, extra });
        expectExit(r, 0);
        expect(r.stdout).not.toContain(ESC);
        expect(norm(r.stdout)).toBe(top);
      }
    },
    T,
  );

  it(
    "[repeated] --help twice gives identical output",
    async () => {
      project();
      const a = await cli(["--help"], { claude: false });
      const b = await cli(["--help"], { claude: false });
      expectExit(a, 0);
      expect(b.stdout).toBe(a.stdout);
      expect(b.code).toBe(0);
    },
    T,
  );
});

describe("T35 help: `ultron <command> --help`", () => {
  for (const c of COMMANDS) {
    it(
      `[consumer] ${c} --help: first line, its flags, one example; -h, --help ${c} and help ${c} agree`,
      async () => {
        project();
        const r = await help([c, "--help"]);
        expectExit(r, 0);
        expect(r.stderr, show(r)).toBe("");
        const text = norm(r.stdout);
        expect(lines(text)[0], show(r)).toBe(FIRST_LINE[c]);
        expect(exampleLines(text, c).length, `an example of ${c}\n${text}`).toBeGreaterThanOrEqual(1);
        expect(text).toContain("--help");
        if (c === "run") {
          for (const f of RUN_FLAGS) expect(text, `run flag ${f}`).toContain(f);
          const allow = lines(text).find((l) => l.includes("--allow-api-key") && !/^\s*usage:/.test(l)) ?? "";
          expect(allow, "the --allow-api-key line says it bills per call").toMatch(/bill/i);
        }
        if (c === "resume") {
          for (const f of RUN_FLAGS.filter((x) => x !== "--arg")) expect(text, `resume flag ${f}`).toContain(f);
        }
        if (c === "check" || c === "build") expect(text).toContain("<file.ult>");
        expect(controlChars(text)).toEqual([]);
        expect(internalTerms(text)).toEqual([]);
        for (const args of [
          [c, "-h"],
          ["--help", c],
          ["help", c],
          [c, "--help", "--help"],
        ]) {
          const o = await help(args);
          expectExit(o, 0);
          expect(o.stderr, show(o)).toBe("");
          expect(norm(o.stdout), JSON.stringify(args)).toBe(text);
        }
      },
      T,
    );
  }

  it(
    "[consumer] --help after the file wins: nothing is checked, built or run",
    async () => {
      const proj = project();
      const file = hello(proj);
      const runHelp = await cmdHelp("run");
      for (const args of [
        ["run", file, "--arg", "file=file:///doc.md", "--help"],
        ["run", file, "-h"],
      ]) {
        const r = await cli(args, { claude: false });
        expectExit(r, 0);
        expect(norm(r.stdout), JSON.stringify(args)).toBe(runHelp);
        expectNothingWritten(r);
      }
      const r = await cli(["check", file, "--help"], { claude: false });
      expectExit(r, 0);
      expect(norm(r.stdout)).toBe(await cmdHelp("check"));
      expect(r.stdout).not.toMatch(/^ok: /m);
      const b = await cli(["build", file, "--help"], { claude: false });
      expectExit(b, 0);
      expect(norm(b.stdout)).toBe(await cmdHelp("build"));
      expect(existsSync(join(proj.root, ".ultron")), "help never builds").toBe(false);
    },
    T,
  );

  it(
    "[repeated] run --help twice gives identical output",
    async () => {
      project();
      const a = await cli(["run", "--help"], { claude: false });
      const b = await cli(["run", "--help"], { claude: false });
      expectExit(a, 0);
      expect(b.stdout).toBe(a.stdout);
    },
    T,
  );
});

describe("T35 version", () => {
  it(
    "[consumer] --version prints the package.json version on one line, exit 0, stdout only",
    async () => {
      project();
      const r = await cli(["--version"], { claude: false });
      expectExit(r, 0);
      expect(r.stderr, show(r)).toBe("");
      expect(lines(r.stdout), show(r)).toHaveLength(1);
      expect(r.stdout.trim()).toMatch(new RegExp(`^(ultron )?${VERSION.replaceAll(".", "\\.")}$`));
      const again = await cli(["--version"], { claude: false });
      expect(again.stdout).toBe(r.stdout);
    },
    T,
  );
});

// ================================================================== usage errors

describe("T35 usage errors: exit 2, the offender named, then the help", () => {
  it(
    "[missing] no arguments at all: exit 2, the top-level help on stderr, nothing on stdout",
    async () => {
      project();
      const r = await cli([], { claude: false });
      expectExit(r, 2);
      expect(r.stdout, show(r)).toBe("");
      await expectHelpOnStderr(r);
    },
    T,
  );

  it(
    "[wrong type] an unknown command, an unknown option before the command, `help <unknown>`",
    async () => {
      project();
      for (const [args, name] of [
        [["frobnicate", "x.ult"], "frobnicate"],
        [["--bogus"], "--bogus"],
        [["help", "frobnicate"], "frobnicate"],
      ] as const) {
        const r = await cli([...args], { claude: false });
        expectExit(r, 2);
        expect(r.stdout, show(r)).toBe("");
        const first = lines(r.stderr)[0] ?? "";
        expect(first, show(r)).toContain(name);
        expect(internalTerms(first), first).toEqual([]);
        await expectHelpOnStderr(r);
        expectNothingWritten(r);
      }
    },
    T,
  );

  it(
    "[wrong type] an unknown flag, a flag without its value, --arg without '=', a bad --max-steps",
    async () => {
      const proj = project();
      const file = hello(proj);
      const cases: [string[], string][] = [
        [["run", file, "--bogus"], "--bogus"],
        [["run", file, "--arg"], "--arg"],
        [["run", file, "--arg", "x"], "--arg"],
        [["run", file, "--max-steps", "abc"], "--max-steps"],
        [["check", file, "--driver", "fake"], "--driver"],
      ];
      for (const [args, name] of cases) {
        const r = await cli(args, { claude: false });
        expectExit(r, 2);
        const first = lines(r.stderr)[0] ?? "";
        expect(first, show(r)).toContain(name);
        expect(internalTerms(first), first).toEqual([]);
        await expectHelpOnStderr(r, args[0] as Cmd);
        expectNothingWritten(r);
      }
    },
    T * 2,
  );
});

describe("T35 file problems: exit 2, one line naming the file, one line of advice", () => {
  it(
    "[missing] a program file that does not exist (check and run)",
    async () => {
      project();
      for (const cmd of ["check", "run"]) {
        const r = await cli([cmd, "no such.ult"], { claude: false });
        expectExit(r, 2);
        const [first] = expectTwoLines(r);
        expect(first).toContain("no such.ult");
        expectNothingWritten(r);
      }
    },
    T,
  );

  it(
    "[wrong type] a directory, an empty path, and a file not ending in .ult",
    async () => {
      const proj = project();
      proj.write("adir.ult/x.txt", "x");
      let r = await cli(["check", "adir.ult"], { claude: false });
      expectExit(r, 2);
      expect(expectTwoLines(r)[0]).toContain("adir.ult");
      r = await cli(["check", ""], { claude: false });
      expectExit(r, 2);
      expectTwoLines(r);
      proj.write("notes.txt", ECHO);
      for (const cmd of ["check", "build", "run"]) {
        r = await cli([cmd, "notes.txt", "--arg", "x=1"].slice(0, cmd === "run" ? 4 : 2), { claude: false });
        expectExit(r, 2);
        const [first, advice] = expectTwoLines(r);
        expect(first, show(r)).toContain("notes.txt");
        expect(`${first}\n${advice}`).toContain(".ult");
        expectNothingWritten(r);
      }
    },
    T * 2,
  );

  it(
    "[missing] `ultron run` with no program file: two lines, the advice shows how to run one",
    async () => {
      project();
      const r = await cli(["run"], { claude: false });
      expectExit(r, 2);
      const [first, advice] = expectTwoLines(r);
      expect(first, show(r)).toMatch(/file/i);
      expect(advice, show(r)).toContain("ultron run ");
      expectNothingWritten(r);
    },
    T,
  );

  it(
    "[missing] a file with no program block: two lines naming the file and the missing program",
    async () => {
      const proj = project();
      proj.write("noprog.ult", 'agent A {\n  model: "haiku"\n  hi() -> text """hi"""\n}\n');
      const r = await cli(["run", "noprog.ult"], { claude: false });
      expectExit(r, 2);
      const [first, advice] = expectTwoLines(r);
      expect(first, show(r)).toContain("noprog.ult");
      expect(`${first}\n${advice}`).toMatch(/program/);
    },
    T,
  );
});

// ================================================================== first-run problems

describe("T35 first run: no claude program on PATH", () => {
  it(
    "[missing] a real-driver run with no claude on PATH: Claude Code not found, how to install, nothing written",
    async () => {
      const proj = project();
      const r = await cli(helloNoArg(proj), { claude: false });
      const [first, advice] = expectSetupProblem(r);
      expect(first, show(r)).toMatch(/Claude Code/);
      expect(first, show(r)).toMatch(/not found|could not find|cannot find|is not installed/i);
      expect(advice, show(r)).toMatch(/install/i);
    },
    T,
  );
});

describe("T35 first run: the login check (claude auth status)", () => {
  it(
    "[missing] not logged in (the real shape: loggedIn false, authMethod none, exit 1): says to log in",
    async () => {
      const proj = project();
      proj.claude.set({ stdout: pretty(statusNone()), exit: 1 });
      const r = await cli(helloNoArg(proj));
      const [first, advice] = expectSetupProblem(r);
      expect(`${first}\n${advice}`, show(r)).toMatch(/not logged in|log in|login/i);
      expect(advice, show(r)).toMatch(/claude/);
      expect(r.stderr, "a not-logged-in status is read, not 'could not read'").not.toMatch(/could not read/i);
      expect(authCalls(proj).length, "ultron ran `claude auth status`").toBeGreaterThanOrEqual(1);
      expectNoLeak(r);
    },
    T,
  );

  it(
    "[wrong type] loggedIn false with exit 0 is still not logged in",
    async () => {
      const proj = project();
      proj.claude.set({ stdout: pretty(statusNone()), exit: 0 });
      const r = await cli(helloNoArg(proj));
      const [first, advice] = expectSetupProblem(r);
      expect(`${first}\n${advice}`).toMatch(/not logged in|log in|login/i);
    },
    T,
  );

  for (const [label, status] of [
    ["an API-key login (api_key)", statusApiKey()],
    ["a cloud login (third_party, bedrock)", statusThirdParty()],
  ] as const) {
    it(
      `[wrong type] ${label} with no billing variable set: a plan login is required`,
      async () => {
        const proj = project();
        proj.claude.set({ stdout: pretty(status), exit: 0 });
        const r = await cli(helloNoArg(proj));
        const [first, advice] = expectSetupProblem(r);
        expect(`${first}\n${advice}`, show(r)).toMatch(/plan/i);
        expect(`${first}\n${advice}`, show(r)).toMatch(/log ?in/i);
        expect(r.stderr).not.toMatch(/could not read/i);
        expectNoLeak(r);
      },
      T,
    );
  }

  it(
    "[consumer] a claude.ai login proceeds: the run gets past the checks to the program's own arg check",
    async () => {
      const proj = project();
      const r = await cli(helloNoArg(proj));
      expectExit(r, 1);
      expect(r.stderr, show(r)).toContain("file");
      expect(r.stderr, show(r)).not.toMatch(SETUP_WORDS);
      expect(authCalls(proj).length, `ultron ran \`claude auth status\` first\n${show(r)}`).toBeGreaterThanOrEqual(1);
      expectNoLeak(r);
    },
    T,
  );

  it(
    "[consumer] the login check reads only the status: the fake is started with `auth status` and nothing else",
    async () => {
      const proj = project();
      await cli(helloNoArg(proj));
      const all = proj.claude.calls();
      expect(all.length).toBeGreaterThanOrEqual(1);
      for (const a of all) expect(a.slice(0, 2), JSON.stringify(all)).toEqual(["auth", "status"]);
    },
    T,
  );

  it(
    "[indirection] account values never leak: e-mail, organization, ids and folders on stdout and stderr of claude",
    async () => {
      const proj = project();
      const noisy = `${MARK.email} ${MARK.orgName} ${MARK.orgId}\n`;
      const cases: Behavior[] = [
        { stdout: pretty(statusClaudeAi()), stderr: noisy, exit: 0 },
        { stdout: pretty({ ...statusNone(), email: MARK.email, orgName: MARK.orgName }), stderr: noisy, exit: 1 },
        { stdout: pretty(statusApiKey()), stderr: noisy, exit: 0 },
        { stdout: `not json ${MARK.email} ${MARK.orgName}\n`, stderr: noisy, exit: 0 },
        { stdout: "", stderr: `error for ${MARK.email} in ${MARK.orgName} (${MARK.orgId})\n`, exit: 2 },
      ];
      for (const b of cases) {
        proj.claude.set(b);
        const r = await cli(helloNoArg(proj));
        expect(r.timedOut, show(r)).toBe(false);
        expectNoLeak(r);
      }
    },
    T * 2,
  );

  for (const [label, b] of [
    ["garbage on stdout, exit 0", { stdout: "Welcome! this is not JSON\n", exit: 0 }],
    ["garbage and a non-zero exit", { stdout: "boom\n", stderr: "something broke\n", exit: 3 }],
    ["nothing at all, exit 0", { stdout: "", exit: 0 }],
    ["nothing on stdout, exit 1", { stdout: "", stderr: "fatal\n", exit: 1 }],
  ] as [string, Behavior][]) {
    it(
      `[wrong type] ${label}: could not read the login status, no crash`,
      async () => {
        const proj = project();
        proj.claude.set(b);
        const r = await cli(helloNoArg(proj));
        const [first, advice] = expectSetupProblem(r);
        expect(`${first}\n${advice}`, show(r)).toMatch(/could not read .*login status/i);
      },
      T,
    );
  }

  const refused: [string, string][] = [
    ["[wrong type] a JSON array", "[]\n"],
    ["[wrong type] JSON null", "null\n"],
    ["[wrong type] a bare JSON string", '"claude.ai"\n'],
    ["[wrong type] loggedIn as the text 'true'", '{"loggedIn":"true","authMethod":"claude.ai"}\n'],
    ["[wrong type] authMethod as a list", '{"loggedIn":true,"authMethod":["claude.ai"]}\n'],
    ["[missing] no authMethod", '{"loggedIn":true}\n'],
    ["[missing] no loggedIn", '{"authMethod":"claude.ai"}\n'],
    ["[nested] authMethod only inside a nested object", '{"loggedIn":true,"account":{"authMethod":"claude.ai"}}\n'],
    [
      "[repeated] authMethod twice, the last (effective) one api_key",
      '{"loggedIn":true,"authMethod":"claude.ai","authMethod":"api_key"}\n',
    ],
    [
      "[repeated] loggedIn twice, the last (effective) one false",
      '{"authMethod":"claude.ai","loggedIn":true,"loggedIn":false}\n',
    ],
  ];
  for (const [label, stdout] of refused) {
    it(
      `${label}: refused before anything runs (fail closed), two plain lines`,
      async () => {
        const proj = project();
        proj.claude.set({ stdout, exit: 0 });
        const r = await cli(helloNoArg(proj));
        expectSetupProblem(r);
      },
      T,
    );
  }

  it(
    "[missing] a claude that never answers: ultron gives up within 30 s with a plain message",
    async () => {
      const proj = project();
      proj.claude.set({ stdout: pretty(statusClaudeAi()), exit: 0, sleepMs: 45_000 });
      const r = await cli(helloNoArg(proj), { timeoutMs: 40_000 });
      expect(r.timedOut, `ultron hung on a silent claude\n${show(r)}`).toBe(false);
      expect(r.ms).toBeLessThan(30_000);
      const [first, advice] = expectSetupProblem(r);
      expect(`${first}\n${advice}`).toMatch(/login status|claude/i);
    },
    T,
  );

  it(
    "[repeated] the not-logged-in message is the same on every run",
    async () => {
      const proj = project();
      proj.claude.set({ stdout: pretty(statusNone()), exit: 1 });
      const a = await cli(helloNoArg(proj));
      const b = await cli(helloNoArg(proj));
      expectSetupProblem(a);
      expect(b.stderr).toBe(a.stderr);
      expect(b.code).toBe(a.code);
    },
    T,
  );
});

describe("T35 first run: a billing variable is set", () => {
  for (const name of BILLING) {
    it(
      `[consumer] ${name}: named, how to unset it (sh and PowerShell), --allow-api-key bills per call, value never shown`,
      async () => {
        const proj = project();
        const r = await cli(helloNoArg(proj), { extra: { [name]: KEY } });
        const [first, advice] = expectSetupProblem(r);
        const both = `${first}\n${advice}`;
        expect(both, show(r)).toContain(name);
        expect(both, show(r)).toContain(`unset ${name}`);
        expect(both, show(r)).toContain(`Remove-Item Env:${name}`);
        expect(both, show(r)).toContain("--allow-api-key");
        expect(both, show(r)).toMatch(/per call/i);
        expectNoLeak(r);
      },
      T,
    );
  }

  it(
    "[repeated] two billing variables set: both named, still two lines, neither value shown",
    async () => {
      const proj = project();
      const r = await cli(helloNoArg(proj), {
        extra: { ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_USE_VERTEX: `${KEY}-2` },
      });
      const [first, advice] = expectSetupProblem(r);
      for (const n of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_VERTEX"]) expect(`${first}\n${advice}`).toContain(n);
      expectNoLeak(r);
    },
    T,
  );

  it(
    "[indirection] the billing check comes before the claude and login checks (no claude on PATH)",
    async () => {
      const proj = project();
      const r = await cli(helloNoArg(proj), { claude: false, extra: { ANTHROPIC_AUTH_TOKEN: KEY } });
      const [first, advice] = expectSetupProblem(r);
      expect(`${first}\n${advice}`).toContain("ANTHROPIC_AUTH_TOKEN");
      expectNoLeak(r);
    },
    T,
  );

  it(
    "[indirection] Windows: a lower-case anthropic_api_key is the same variable",
    async () => {
      if (!WIN) return;
      const proj = project();
      const r = await cli(helloNoArg(proj), { extra: { anthropic_api_key: KEY } });
      const [first, advice] = expectSetupProblem(r);
      expect(`${first}\n${advice}`.toUpperCase()).toContain("ANTHROPIC_API_KEY");
      expectNoLeak(r);
    },
    T,
  );

  it(
    "[consumer] on the fake driver too (T16 refuses it with exit 1): the same two plain lines, value never shown",
    async () => {
      const proj = project();
      const fx = proj.fixtures("fx", HELLO_FIXTURES);
      const r = await cli(["run", hello(proj), "--arg", "file=file:///doc.md", "--driver", "fake", "--fixtures", fx], {
        claude: false,
        extra: { ANTHROPIC_API_KEY: KEY },
      });
      expectExit(r, 1);
      const [first, advice] = expectTwoLines(r);
      const both = `${first}\n${advice}`;
      expect(both).toContain("ANTHROPIC_API_KEY is set");
      expect(both).toContain("unset ANTHROPIC_API_KEY");
      expect(both).toContain("Remove-Item Env:ANTHROPIC_API_KEY");
      expectNoLeak(r);
    },
    T,
  );

  it(
    "[over-refusal] --allow-api-key with a key and an api_key login gets past the checks",
    async () => {
      const proj = project();
      proj.claude.set({ stdout: pretty(statusApiKey()), exit: 0 });
      const r = await cli(helloNoArg(proj, ["--allow-api-key"]), { extra: { ANTHROPIC_API_KEY: KEY } });
      expectExit(r, 1);
      expect(r.stderr, show(r)).toContain("file");
      expect(r.stderr, show(r)).not.toMatch(SETUP_WORDS);
      expectNoLeak(r);
    },
    T,
  );

  it(
    "[over-refusal] a blank billing variable cannot bill: the run gets past the checks",
    async () => {
      const proj = project();
      const r = await cli(helloNoArg(proj), { extra: { ANTHROPIC_API_KEY: "   " } });
      expectExit(r, 1);
      expect(r.stderr, show(r)).toContain("file");
      expect(r.stderr, show(r)).not.toMatch(SETUP_WORDS);
    },
    T,
  );
});

// T39: Node 22 minimum, owner decision 2026-11-28
describe("T35 first run: Node older than 22.22.2", () => {
  it("[wrong type] checkNodeVersion (exported from src/cli/) refuses < 22.22.2 with two lines, accepts >= 22.22.2", async () => {
    const found = await cliExport("checkNodeVersion");
    expect(found, "a module in src/cli/ exports checkNodeVersion(version: string)").toBeDefined();
    const check = found?.fn as (v: string) => string | undefined;
    expect(typeof check).toBe("function");
    // T39: Node 22 minimum, owner decision 2026-11-28
    for (const v of ["v22.22.2", "22.22.2", "v22.23.0", "v24.1.0", "v26.0.0", "v100.0.0"]) {
      expect(check(v), v).toBeUndefined();
    }
    for (const v of ["v18.19.0", "v19.9.0", "v16.20.2", "v3.0.0", "v8.17.0", "18.19.0"]) {
      const text = check(v);
      expect(typeof text, v).toBe("string");
      const ls = lines(String(text));
      expect(ls, v).toHaveLength(2);
      expect(ls[0], v).toContain(v.replace(/^v/, ""));
      expect(String(text), v).toMatch(/Node/);
      // T39: Node 22 minimum, owner decision 2026-11-28
      expect(String(text), v).toContain("22.22");
      expect(internalTerms(String(text)), v).toEqual([]);
    }
  });

  it(
    "[consumer] the CLI on a Node that reports v18.19.0: check and run refuse with two lines, nothing written",
    async () => {
      const proj = project();
      mkdirSync(join(proj.home, "pre"), { recursive: true });
      const pre = oldNodePreload(join(proj.home, "pre"), "v18.19.0");
      const file = hello(proj);
      const c = await cli(["check", file], { preload: pre, claude: false });
      const [first, advice] = expectSetupProblem(c);
      expect(first, show(c)).toContain("18.19.0");
      // T39: Node 22 minimum, owner decision 2026-11-28
      expect(`${first}\n${advice}`).toContain("22.22");
      expect(c.stdout).not.toMatch(/^ok: /m);
      const r = await cli(helloNoArg(proj), { preload: pre });
      const [rf] = expectSetupProblem(r);
      expect(rf, show(r)).toContain("18.19.0");
      expect(authCalls(proj), "Node is checked first").toEqual([]);
    },
    T,
  );

  it(
    // T39: Node 22 minimum, owner decision 2026-11-28
    "[over-refusal] a Node that reports v22.22.2 checks fine",
    async () => {
      const proj = project();
      mkdirSync(join(proj.home, "pre"), { recursive: true });
      // T39: Node 22 minimum, owner decision 2026-11-28
      const pre = oldNodePreload(join(proj.home, "pre"), "v22.22.2");
      const r = await cli(["check", hello(proj)], { preload: pre, claude: false });
      expectExit(r, 0);
      expect(r.stdout).toMatch(/^ok: /m);
    },
    T,
  );
});

describe("T35 first run: what needs no claude and no login", () => {
  it(
    "[over-refusal] check, build, objects and a --driver fake run work with no claude on PATH",
    async () => {
      const proj = project();
      const file = hello(proj);
      const c = await cli(["check", file], { claude: false });
      expectExit(c, 0);
      expect(c.stdout).toMatch(/^ok: /m);
      const b = await cli(["build", file], { claude: false });
      expectExit(b, 0);
      expect(b.stdout).toMatch(/^built: /m);
      const o = await cli(["objects"], { claude: false });
      expectExit(o, 0);
      const fx = proj.fixtures("fx", HELLO_FIXTURES);
      const r = await cli(["run", file, "--arg", "file=file:///doc.md", "--driver", "fake", "--fixtures", fx], {
        claude: false,
      });
      expectExit(r, 0);
      const res = /^result: (.*?)\r?$/m.exec(r.stdout);
      expect(res, show(r)).not.toBeNull();
      expect(JSON.parse(res?.[1] ?? "null")).toEqual(SUMMARY);
    },
    T,
  );

  it(
    "[over-refusal] check, build and --driver fake runs never start claude, even when it is on PATH",
    async () => {
      const proj = project();
      proj.claude.set({ stdout: pretty(statusNone()), exit: 1 });
      const file = hello(proj);
      expectExit(await cli(["check", file]), 0);
      expectExit(await cli(["build", file]), 0);
      const fx = proj.fixtures("fx", HELLO_FIXTURES);
      expectExit(await cli(["run", file, "--arg", "file=file:///doc.md", "--driver", "fake", "--fixtures", fx]), 0);
      expect(proj.claude.calls()).toEqual([]);
    },
    T,
  );

  it(
    "[over-refusal] a program that creates no object runs on the real driver with no claude on PATH (T16's ECHO)",
    async () => {
      const proj = project();
      const file = proj.write("echo.ult", ECHO);
      const r = await cli(["run", file, "--arg", "x=ok"], { claude: false });
      expectExit(r, 0);
      expect(r.stdout).toMatch(/^result: "ok"\r?$/m);
    },
    T,
  );

  it(
    "[over-refusal] a program whose only object is a native HumanGate (T16's GATED) needs no claude either",
    async () => {
      const proj = project();
      writeDoc(proj.root, DOC_REF);
      const file = proj.write("gated.ult", GATED);
      const r = await cli(["run", file, "--arg", `doc=${DOC_REF}`], { claude: false, input: "approve\nfine\n" });
      expectExit(r, 0);
      expect(r.stdout).toContain("Ship it?");
      expect(r.stdout).toMatch(/^result: .*"approve"/m);
    },
    T,
  );

  it(
    "[over-refusal] `ultron check examples/hello.ult` from the repo still prints ok: <path> and exits 0",
    async () => {
      project();
      const r = await cli(["check", "examples/hello.ult"], { claude: false, cwd: REPO });
      expectExit(r, 0);
      expect(r.stdout.trim()).toBe(`ok: ${join(REPO, "examples", "hello.ult")}`);
    },
    T,
  );
});

// ================================================================== help, README and args.ts agree

describe("T35 indirection: the help, the README and the parser agree", () => {
  it(
    "[indirection] every README command and run flag is in the help; every help flag is parsed by args.ts",
    async () => {
      project();
      const readme = readFileSync(join(REPO, "README.md"), "utf8");
      const top = await topHelp();
      const run = await cmdHelp("run");
      const cmds = [...readme.matchAll(/^\| `ultron (\w+)/gm)].map((m) => m[1] as string);
      expect(cmds.length).toBeGreaterThanOrEqual(5);
      for (const c of cmds) expect(top, `README command ${c}`).toMatch(new RegExp(`\\b${c}\\b`));
      const flags = [...readme.matchAll(/^\| `(--[a-z-]+)/gm)].map((m) => m[1] as string);
      const more = [...readme.matchAll(/`(--[a-z-]+) <n>`/g)].map((m) => m[1] as string);
      expect(flags.length).toBeGreaterThanOrEqual(4);
      for (const f of [...flags, ...more]) expect(run, `README flag ${f} in run --help`).toContain(f);
      const args = readFileSync(join(REPO, "src", "cli", "args.ts"), "utf8");
      const shown = new Set<string>();
      for (const c of COMMANDS)
        for (const m of (await cmdHelp(c)).matchAll(/(?<![\w-])--[a-z][a-z-]*/g)) shown.add(m[0]);
      for (const m of top.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)) shown.add(m[0]);
      expect(shown.size).toBeGreaterThanOrEqual(9);
      for (const f of shown) expect(args, `help flag ${f} is parsed in src/cli/args.ts`).toContain(`"${f}"`);
    },
    T,
  );

  it(
    "[indirection] --version equals package.json's version",
    async () => {
      project();
      const r = await cli(["--version"], { claude: false });
      expectExit(r, 0);
      expect(r.stdout.trim().split(" ").pop()).toBe(VERSION);
    },
    T,
  );
});
