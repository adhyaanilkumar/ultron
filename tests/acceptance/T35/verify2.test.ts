// T35 round 2 VERIFY (tester, 2026-11-27): attacks on the round 2 fix (sdlc/v0/tasks/T35/plan.md, "Round 2"): a
// provider switch is a boolean read the way Claude Code reads it, the fake driver checks only what the session
// guard checks, and the no-program message has one advice line. Written by the independent tester after the fix;
// developers never edit this folder. Offline: a fake `claude`, an env built from scratch, or `main` in process with
// an injected driver and login probe. Windows-only parts return early elsewhere.
//
// Measured by the tester (2026-11-27, Windows 11), 8 live calls of `claude auth status --json` (no model call) on
// the Agent SDK's bundled claude.exe (@anthropic-ai/claude-agent-sdk-win32-x64 0.3.331, the program a real-driver
// session starts), an EMPTY config dir and home, an env built from scratch, CLAUDE_CODE_USE_BEDROCK set to:
//   " 1 ", "TRUE", "yes"                    -> authMethod third_party, apiProvider bedrock (read as ON)
//   "off", "", "2", "01", "yes please"      -> authMethod none, apiProvider firstParty, exit 1 (read as OFF)
// Round 1's tester measured "1" (ON) and "0" (OFF) on the PATH claude (Claude Code 2.1.332). Both binaries hold the
// same reader (fixed-string search, one hit each):
//   function Ne(e){if(!e)return!1;if(typeof e==="boolean")return e;let n=String(e).toLowerCase().trim();
//   return["1","true","yes","on"].includes(n)}
// Not measured (skipped to stay within 8 calls): "1", "true", "on", "no", "maybe", "1 ".
//
// v0-lang (565d20a, built by the tester from `git archive v0-lang`; its src is identical to this branch's base
// 744c0ff) versus this branch, `--driver fake`, ANTHROPIC_API_KEY set, no claude on PATH:
//   a program that creates no object:           v0-lang exit 0 with the result; here exit 0 with the result (same)
//   hello.ult (creates and uses an agent):      v0-lang exit 1, `run:` printed, one `error: Internal: ...` line,
//                                               .ultron/ and .agents/ written; here exit 1, no `run:`, two plain
//                                               lines, nothing written (pinned by cli-usability.test.ts "on the
//                                               fake driver too" and T16's exit 1)
//   an agent made only in a fn never called,    v0-lang exit 0 with the result; here refused up front in two lines
//   or `new` of a class with no prompted        (the developer's disclosed over-refusal: canStartSession is a static
//   constructor whose method is never called:   "can", the round 1 design pinned by verify.test.ts section 5)
//   CLAUDE_CODE_USE_BEDROCK=1 (hello):          exit 0 with the result on both
//   ANTHROPIC_API_KEY with --allow-api-key:     exit 0 with the result on both
//
// Tester's calls where the spec is silent (consumer's view):
// - A value the real CLI reads as ON must always be refused on the real driver (silent per-call billing).
// - A value the real CLI reads as off but ultron does not understand ("2", "01", "yes please") is refused with a
//   message that says so and names the variable: an over-refusal by design (fail closed against another CLI
//   version), low severity: rare values, an honest message, and --allow-api-key or unsetting it gets past.
// - The agent-never-used over-refusal above is low severity and stays as the developer disclosed it; the probe
//   below pins only that such a run is never the v0-lang crash: it runs, or it is refused cleanly in two lines.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main as cliMain } from "../../../src/cli/main.js";
import { finish, RecordingDriver, sink } from "../T16/helpers.js";
import { HELLO_FIXTURES, HELLO_USAGE_LIMIT, helloSource, SUMMARY } from "../T16/sources.js";
import {
  cliExport,
  controlChars,
  internalTerms,
  lines,
  makeT35Project,
  type ProcResult,
  pretty,
  REPO,
  runBin,
  show,
  statusClaudeAi,
  statusThirdParty,
  type T35Project,
  WIN,
} from "./helpers.js";

const T = 90_000;
const KEY = "ZZ-KEY-MARKER";
const BEDROCK = "CLAUDE_CODE_USE_BEDROCK";
const VERTEX = "CLAUDE_CODE_USE_VERTEX";
const API_KEY = "ANTHROPIC_API_KEY";
const TOKEN = "ANTHROPIC_AUTH_TOKEN";
const ALL = [API_KEY, TOKEN, BEDROCK, VERTEX];
const SETUP_WORDS = /log(ged)? ?in|plan login|Claude Code|claude auth|not found|login status|bills? per call|Node/i;
const NBSP = String.fromCodePoint(0xa0);
const FULLWIDTH_ONE = String.fromCodePoint(0xff11);

const SET1 = (n: string) => `${n} is set, so this run would bill per call instead of using your Claude plan.`;
const ADVICE1 = (n: string) =>
  `Unset it to use your Claude plan, or pass --allow-api-key. To unset it: unset ${n} (bash, zsh) or Remove-Item Env:${n} (PowerShell).`;
const VALUES_TEXT = "(on is 1, true, yes or on; off is 0, false, no or off)";
const UNCLEAR1 = (n: string) =>
  `${n} has a value ultron does not understand ${VALUES_TEXT}, so this run could bill per call instead of using your Claude plan.`;
const T16_SENTENCE = "Unset it to use your Claude plan, or pass --allow-api-key.";
const NO_PROGRAM_ADVICE = "Add a program block to it (see examples/hello.ult), or run a file that has one.";

/** The bundled CLI's own reader, copied from the binary's text (see the header). */
function cliReadsOn(v: string): boolean {
  if (!v) return false;
  return ["1", "true", "yes", "on"].includes(String(v).toLowerCase().trim());
}

/** Live-measured readings of CLAUDE_CODE_USE_BEDROCK by the real CLI (header): value -> read as ON. */
const MEASURED: ReadonlyArray<[string, boolean]> = [
  [" 1 ", true],
  ["TRUE", true],
  ["yes", true],
  ["1", true],
  ["off", false],
  ["", false],
  ["0", false],
  ["2", false],
  ["01", false],
  ["yes please", false],
];

type LoginProbe =
  | { kind: "missing" }
  | { kind: "timeout" }
  | { kind: "failed" }
  | { kind: "exited"; code: number | null; stdout: string };
const PLAN: LoginProbe = { kind: "exited", code: 0, stdout: pretty(statusClaudeAi()) };

let p: T35Project | undefined;

beforeEach(() => {
  // In-process runs read process.env too (overlaid by io.env): the host's own values must not decide a test.
  for (const n of ALL) vi.stubEnv(n, "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  p?.cleanup();
  p = undefined;
});

function project(): T35Project {
  p = makeT35Project();
  return p;
}

function hello(proj: T35Project): string {
  return proj.write("hello.ult", helloSource());
}

// ------------------------------------------------------------------ in process

interface InRun {
  code: number;
  out: string;
  err: string;
  probes: number;
  requests: number;
  factory: number;
}

function showIn(r: InRun): string {
  return `exit ${r.code} probes ${r.probes} requests ${r.requests}\n--- stdout\n${r.out}\n--- stderr\n${r.err}`;
}

/** `main` in the project with an injected driver (hello's two sessions) and an injected login probe. */
async function inproc(argv: string[], env: object, probe: LoginProbe = PLAN): Promise<InRun> {
  const proj = p as T35Project;
  const out = sink();
  const err = sink();
  let probes = 0;
  let factory = 0;
  const driver = new RecordingDriver({ "Summarizer.init": [finish()], "Summarizer.summarize": [finish(SUMMARY)] });
  const code = await cliMain(
    argv,
    {
      stdout: out,
      stderr: err,
      stdin: Readable.from([]),
      cwd: proj.root,
      env: env as Record<string, string | undefined>,
    },
    {
      sdkDriver: () => {
        factory++;
        return driver;
      },
      probeLogin: async () => {
        probes++;
        return probe;
      },
    },
  );
  return { code, out: out.text(), err: err.text(), probes, requests: driver.requests.length, factory };
}

function realRun(proj: T35Project): string[] {
  return ["run", hello(proj), "--arg", "file=file:///doc.md"];
}

function fakeRun(proj: T35Project): string[] {
  const fx = proj.fixtures("fx", HELLO_FIXTURES);
  return ["run", hello(proj), "--arg", "file=file:///doc.md", "--driver", "fake", "--fixtures", fx];
}

function expectInRefused(r: InRun, first: string, advice?: string): void {
  expect(r.code, showIn(r)).toBe(1);
  const ls = lines(r.err);
  expect(ls, showIn(r)).toHaveLength(2);
  expect(ls[0], showIn(r)).toBe(first);
  if (advice !== undefined) expect(ls[1], showIn(r)).toBe(advice);
  expect(ls[1], showIn(r)).toMatch(/^Unset (it|them) to use your Claude plan, or pass --allow-api-key\. /);
  expect(r.out, showIn(r)).toBe("");
  expect(r.requests, "no session started").toBe(0);
  expect(r.factory, "no driver built").toBe(0);
  expect(r.probes, "the billing check comes before the login probe").toBe(0);
  expect(internalTerms(r.err), showIn(r)).toEqual([]);
}

function expectInRan(r: InRun): void {
  expect(r.code, showIn(r)).toBe(0);
  expect(r.err, showIn(r)).toBe("");
  const m = /^result: (.*?)\r?$/m.exec(r.out);
  expect(m, showIn(r)).not.toBeNull();
  expect(JSON.parse(m?.[1] ?? "null")).toEqual(SUMMARY);
}

// ------------------------------------------------------------------ the real binary

interface CliOpts {
  claude?: boolean;
  extra?: Record<string, string | undefined>;
}

function cli(args: string[], o: CliOpts = {}): Promise<ProcResult> {
  const proj = p as T35Project;
  return runBin(args, {
    cwd: proj.root,
    env: proj.env({ claude: o.claude !== false, extra: o.extra ?? {} }),
    timeoutMs: 60_000,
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

/** Past the T35 checks: hello.ult without its `file` arg stops at the program's own arg check (exit 1). */
function expectPastChecks(r: ProcResult): void {
  expectExit(r, 1);
  expect(r.stderr, show(r)).toContain("file");
  expect(r.stderr, show(r)).not.toMatch(SETUP_WORDS);
}

function expectFakeRan(r: ProcResult): void {
  expectExit(r, 0);
  const m = /^result: (.*?)\r?$/m.exec(r.stdout);
  expect(m, show(r)).not.toBeNull();
  expect(JSON.parse(m?.[1] ?? "null")).toEqual(SUMMARY);
}

// ================================================================== 1. the switch reader versus the real CLI

describe("T35 verify2: a provider switch is read as the real Claude Code reads it", () => {
  it(
    "[consumer] every value the real CLI was measured to read as ON is refused on the real driver, before the login probe",
    async () => {
      project();
      for (const [value, on] of MEASURED) {
        if (!on) continue;
        const r = await inproc(realRun(p as T35Project), { [BEDROCK]: value });
        expectInRefused(r, SET1(BEDROCK), ADVICE1(BEDROCK));
      }
    },
    T,
  );

  it(
    "[over-refusal] values the real CLI reads as off: off, empty and 0 run; 2, 01 and yes please are refused as not understood (fail closed, named, value never shown)",
    async () => {
      project();
      for (const [value, on] of MEASURED) {
        if (on) continue;
        const r = await inproc(realRun(p as T35Project), { [BEDROCK]: value });
        if (["off", "", "0"].includes(value)) {
          expectInRan(r);
          expect(r.probes, "the login is still checked").toBe(1);
        } else {
          expectInRefused(r, UNCLEAR1(BEDROCK), ADVICE1(BEDROCK));
          if (value === "yes please") expect(r.err).not.toContain("please");
        }
      }
    },
    T,
  );

  it(
    "[wrong type] unmeasured spellings, judged by the CLI's own reader: whatever it reads as ON is refused, and nothing ultron lets through is ON",
    async () => {
      project();
      const values = [
        "true",
        "True",
        "on",
        "ON",
        "1 ",
        "\ton\n",
        `${NBSP}yes${NBSP}`,
        "no",
        "NO",
        "false",
        "FALSE",
        "Off",
        "  ",
        "\t",
        "maybe",
        "y",
        "t",
        "enabled",
        "1.0",
        "+1",
        "-1",
        "o n",
        FULLWIDTH_ONE,
        "k".repeat(5_000),
      ];
      for (const [i, name] of [BEDROCK, VERTEX].entries()) {
        for (const value of values) {
          if (i === 1 && !["on", "no", "maybe"].includes(value)) continue;
          const r = await inproc(realRun(p as T35Project), { [name]: value });
          const label = `${name}=${JSON.stringify(value.slice(0, 20))}\n${showIn(r)}`;
          if (cliReadsOn(value)) {
            expect(r.code, label).toBe(1);
            expect(lines(r.err)[0], label).toBe(SET1(name));
          } else if (r.code === 0) {
            // let through: must be a value the CLI reads as off, and the login was still checked
            expect(cliReadsOn(value), label).toBe(false);
            expect(r.probes, label).toBe(1);
            expect(["no", "false", "off", "", "0"]).toContain(value.toLowerCase().trim());
          } else {
            expect(lines(r.err)[0], label).toBe(UNCLEAR1(name));
          }
          const shown = value.trim();
          if (shown.length > 3 && !UNCLEAR1(name).includes(shown)) expect(r.err, label).not.toContain(shown);
        }
      }
    },
    T * 2,
  );

  it(
    "[consumer] through the binary: ' 1 ' is refused before claude is started; 'off' and '' get past; 'yes please' is not understood",
    async () => {
      const proj = project();
      const file = hello(proj);
      const on = await cli(["run", file], { extra: { [BEDROCK]: " 1 " } });
      expectExit(on, 1);
      expect(expectTwoLines(on)).toEqual([SET1(BEDROCK), ADVICE1(BEDROCK)]);
      expectNothingWritten(on);
      // (before any run gets past the checks, so "nothing written" is meaningful)
      const odd = await cli(["run", file], { extra: { [VERTEX]: "yes please" } });
      expectExit(odd, 1);
      expect(expectTwoLines(odd)).toEqual([UNCLEAR1(VERTEX), ADVICE1(VERTEX)]);
      expect(odd.stderr).not.toContain("please");
      expectNothingWritten(odd);
      expect(proj.claude.calls(), "claude is never started when a switch is on or not understood").toEqual([]);
      for (const value of ["off", ""]) {
        const r = await cli(["run", file], { extra: { [BEDROCK]: value } });
        expectPastChecks(r);
      }
      expect(proj.claude.calls().length, "the login was checked on each run that got past").toBe(2);
    },
    T,
  );
});

// ================================================================== 2. several values, several names, odd envs

describe("T35 verify2: names, candidate values and odd env objects", () => {
  it(
    "[repeated] a key and an unclear switch: one message, 'would', both named, set first; two unclear switches: 'have values', 'could'",
    async () => {
      project();
      const both = await inproc(realRun(p as T35Project), { [API_KEY]: KEY, [VERTEX]: "maybe" });
      expectInRefused(
        both,
        `${API_KEY} is set, and ${VERTEX} has a value ultron does not understand ${VALUES_TEXT}, so this run would bill per call instead of using your Claude plan.`,
        `Unset them to use your Claude plan, or pass --allow-api-key. To unset them: unset ${API_KEY}; unset ${VERTEX} (bash, zsh) or Remove-Item Env:${API_KEY}; Remove-Item Env:${VERTEX} (PowerShell).`,
      );
      expect(both.err).not.toContain(KEY);
      expect(both.err).not.toContain("maybe");
      const two = await inproc(realRun(p as T35Project), { [BEDROCK]: "2", [VERTEX]: "maybe" });
      expectInRefused(
        two,
        `${BEDROCK} and ${VERTEX} have values ultron does not understand ${VALUES_TEXT}, so this run could bill per call instead of using your Claude plan.`,
      );
      const onAndOdd = await inproc(realRun(p as T35Project), { [BEDROCK]: "yes", [VERTEX]: "maybe" });
      expect(lines(onAndOdd.err)[0]).toBe(
        `${BEDROCK} is set, and ${VERTEX} has a value ultron does not understand ${VALUES_TEXT}, so this run would bill per call instead of using your Claude plan.`,
      );
    },
    T,
  );

  it(
    "[indirection] the host's process env counts too: a switch on there is refused even when the run's env says 0",
    async () => {
      project();
      vi.stubEnv(BEDROCK, "1");
      const r = await inproc(realRun(p as T35Project), { [BEDROCK]: "0" });
      expectInRefused(r, SET1(BEDROCK));
      vi.stubEnv(BEDROCK, "maybe");
      const odd = await inproc(realRun(p as T35Project), { [BEDROCK]: "0" });
      expectInRefused(odd, UNCLEAR1(BEDROCK));
      vi.stubEnv(BEDROCK, "maybe");
      const on = await inproc(realRun(p as T35Project), { [BEDROCK]: "1" });
      expectInRefused(on, SET1(BEDROCK));
      vi.stubEnv(BEDROCK, "0");
      expectInRan(await inproc(realRun(p as T35Project), { [BEDROCK]: "" }));
    },
    T,
  );

  it(
    "[wrong type] non-string env values are read as a child would get them: 1, true and an object saying yes are on; 0 and false are off; an unreadable one is refused",
    async () => {
      project();
      const yes = { toString: () => "yes" };
      for (const v of [1, true, yes]) {
        const r = await inproc(realRun(p as T35Project), { [BEDROCK]: v });
        expectInRefused(r, SET1(BEDROCK));
      }
      for (const v of [0, false]) expectInRan(await inproc(realRun(p as T35Project), { [VERTEX]: v }));
      const bad = {
        toString: () => {
          throw new Error("zz-unreadable");
        },
      };
      const r = await inproc(realRun(p as T35Project), { [VERTEX]: bad });
      expect(r.code, showIn(r)).toBe(1);
      expect(r.requests).toBe(0);
      expect(r.err).not.toContain("zz-unreadable");
      expect(lines(r.err)).toHaveLength(2);
    },
    T,
  );

  it(
    "[indirection] a switch inherited through the env object's prototype is seen (a spawn copies inherited keys)",
    async () => {
      project();
      const env = Object.create({ [VERTEX]: "on" }) as object;
      const r = await inproc(realRun(p as T35Project), env);
      expectInRefused(r, SET1(VERTEX));
    },
    T,
  );

  it(
    "[nested] win32: two spellings of one name in the run's env, one 0 and one 1, are refused (on wins)",
    async () => {
      if (!WIN) return;
      project();
      const r = await inproc(realRun(p as T35Project), { [BEDROCK]: "0", claude_code_use_bedrock: "1" });
      expectInRefused(r, SET1(BEDROCK));
      const odd = await inproc(realRun(p as T35Project), { Claude_Code_Use_Vertex: "maybe", [VERTEX]: "off" });
      expectInRefused(odd, UNCLEAR1(VERTEX));
    },
    T,
  );

  it(
    "[consumer] win32 through the binary: claude_code_use_bedrock=1 and Claude_Code_Use_Vertex=TRUE are refused under the upper-case name; claude_code_use_bedrock=0 gets past",
    async () => {
      if (!WIN) return;
      const proj = project();
      const file = hello(proj);
      const lower = await cli(["run", file], { extra: { claude_code_use_bedrock: "1" } });
      expectExit(lower, 1);
      expect(expectTwoLines(lower)).toEqual([SET1(BEDROCK), ADVICE1(BEDROCK)]);
      expectNothingWritten(lower);
      const mixed = await cli(["run", file], { extra: { Claude_Code_Use_Vertex: "TRUE" } });
      expectExit(mixed, 1);
      expect(expectTwoLines(mixed)[0]).toBe(SET1(VERTEX));
      const off = await cli(["run", file], { extra: { claude_code_use_bedrock: "0" } });
      expectPastChecks(off);
      const fx = proj.fixtures("fx", HELLO_FIXTURES);
      const key = await cli(["run", file, "--arg", "file=file:///doc.md", "--driver", "fake", "--fixtures", fx], {
        claude: false,
        extra: { anthropic_api_key: KEY },
      });
      expectExit(key, 1);
      expect(expectTwoLines(key)[0]).toBe(SET1(API_KEY));
      expect(key.stderr).not.toContain(KEY);
    },
    T,
  );

  it(
    "[consumer] --allow-api-key skips the switch check on the real driver, on or not understood, and the cloud login then passes",
    async () => {
      project();
      const cloud: LoginProbe = { kind: "exited", code: 0, stdout: pretty(statusThirdParty()) };
      for (const v of ["1", "maybe"]) {
        const r = await inproc([...realRun(p as T35Project), "--allow-api-key"], { [BEDROCK]: v }, cloud);
        expectInRan(r);
      }
    },
    T,
  );
});

// ================================================================== 3. the fake driver: only the session guard's set

describe("T35 verify2: --driver fake checks exactly what the session guard checks", () => {
  it(
    "[over-refusal] every switch spelling (on, upper case, not understood, blank, a key-like text, both at once) runs offline as on v0-lang",
    async () => {
      const proj = project();
      const args = fakeRun(proj);
      for (const extra of [
        { [BEDROCK]: "TRUE" },
        { [BEDROCK]: "yes please" },
        { [VERTEX]: " " },
        { [VERTEX]: KEY },
        { [BEDROCK]: "1", [VERTEX]: "maybe" },
      ]) {
        const r = await cli(args, { claude: false, extra });
        expectFakeRan(r);
        expect(r.stderr, show(r)).toBe("");
      }
    },
    T * 2,
  );

  it(
    "[wrong type] a credential is a key whatever it says: ANTHROPIC_API_KEY=0 and ANTHROPIC_AUTH_TOKEN=false are refused on the fake driver; a blank key is not",
    async () => {
      const proj = project();
      const args = fakeRun(proj);
      for (const [name, value] of [
        [API_KEY, "0"],
        [TOKEN, "false"],
      ] as const) {
        const r = await cli(args, { claude: false, extra: { [name]: value } });
        expectExit(r, 1);
        expect(expectTwoLines(r)).toEqual([SET1(name), ADVICE1(name)]);
        expectNothingWritten(r);
      }
      const blank = await cli(args, { claude: false, extra: { [API_KEY]: "   " } });
      expectFakeRan(blank);
    },
    T,
  );

  it(
    "[consumer] the fake driver with a key: exit 1 as T16 pins, T16's sentence exactly, no run: line, nothing written, key never shown",
    async () => {
      const proj = project();
      const r = await cli(fakeRun(proj), { claude: false, extra: { [API_KEY]: KEY } });
      expectExit(r, 1);
      const [first, advice] = expectTwoLines(r);
      expect(first).toBe(SET1(API_KEY));
      expect(advice).toContain(T16_SENTENCE);
      expectNothingWritten(r);
      expect(`${r.stdout}${r.stderr}`).not.toContain(KEY);
      const allowed = await cli([...fakeRun(proj), "--allow-api-key"], { claude: false, extra: { [API_KEY]: KEY } });
      expectFakeRan(allowed);
    },
    T,
  );

  it(
    "[over-refusal] a program that creates no object runs on the fake driver with a key set, as on v0-lang (exit 0, the result)",
    async () => {
      const proj = project();
      const file = proj.write("lit.ult", 'program Lit() {\n  return "lit"\n}\n');
      const fx = proj.fixtures("fx", {});
      const r = await cli(["run", file, "--driver", "fake", "--fixtures", fx], {
        claude: false,
        extra: { [API_KEY]: KEY, [BEDROCK]: "1" },
      });
      expectExit(r, 0);
      expect(r.stdout).toMatch(/^result: "lit"\r?$/m);
    },
    T,
  );

  it(
    "[nested] an agent made only in a fn that is never called, or made and never asked: never the v0-lang crash; it runs, or two plain lines and nothing written",
    async () => {
      const proj = project();
      const agents = helloSource().split("program Hello")[0] ?? "";
      const never = proj.write(
        "never.ult",
        `${agents}program Never() {\n  fn make() -> text {\n    let s = new Summarizer(tone: plain)\n    return "made"\n  }\n  return "skipped"\n}\n`,
      );
      const quiet = proj.write(
        "quiet.ult",
        'agent Quiet {\n  model: "haiku"\n  tools: ["Read"]\n  hi() -> text """Say hi."""\n}\nprogram MakeOnly() {\n  let q = new Quiet()\n  return "made"\n}\n',
      );
      const fx = proj.fixtures("fx", { "Quiet.init": [[]] });
      for (const [file, result] of [
        [never, "skipped"],
        [quiet, "made"],
      ] as const) {
        const r = await cli(["run", file, "--driver", "fake", "--fixtures", fx], {
          claude: false,
          extra: { [API_KEY]: KEY },
        });
        expect(r.timedOut, show(r)).toBe(false);
        if (r.code === 0) {
          expect(r.stdout).toContain(`result: "${result}"`);
        } else {
          expectExit(r, 1);
          expect(expectTwoLines(r)[0]).toBe(SET1(API_KEY));
          expect(r.stdout, show(r)).not.toMatch(/^run: /m);
        }
        expect(`${r.stdout}${r.stderr}`).not.toContain(KEY);
        expect(r.stderr).not.toMatch(/error: Internal/);
      }
    },
    T,
  );

  it("[repeated] billingVars on the fake driver, the switch values the unit matrix dropped: never a switch, exactly the non-blank credentials", async () => {
    const found = await cliExport("billingVars");
    expect(found, "src/cli exports billingVars").toBeDefined();
    const billingVars = found?.fn as (env: unknown, platform: NodeJS.Platform, driver: "sdk" | "fake") => unknown;
    const switches = [undefined, "", " ", "false", "true", "TRUE", "zz-key-marker", "yes please"];
    const keys = [undefined, "", "0", "k"];
    const tokens = [undefined, " ", "false"];
    let n = 0;
    for (const platform of ["win32", "linux"] as const) {
      for (const k of keys) {
        for (const t of tokens) {
          for (const b of switches) {
            for (const v of switches) {
              const env: Record<string, string | undefined> = { [API_KEY]: k, [TOKEN]: t, [BEDROCK]: b, [VERTEX]: v };
              const mine = [API_KEY, TOKEN].filter((x) => (env[x] ?? "").trim() !== "");
              const got = billingVars(env, platform, "fake");
              if (JSON.stringify(got) !== JSON.stringify({ set: mine, unclear: [] })) {
                expect(got, `${platform} ${JSON.stringify(env)}`).toEqual({ set: mine, unclear: [] });
              }
              n++;
            }
          }
        }
      }
    }
    expect(n).toBe(2 * keys.length * tokens.length * switches.length ** 2);
  }, 60_000);
});

// ================================================================== 4. an injected driver and resume

describe("T35 verify2: an injected driver, and resume after the env changed", () => {
  it(
    "[consumer] an injected sdkDriver still gets the switch check (no driver built, no session); with the switch at 0 the run uses it",
    async () => {
      project();
      const r = await inproc(realRun(p as T35Project), { [VERTEX]: "true" });
      expectInRefused(r, SET1(VERTEX));
      const ok = await inproc(realRun(p as T35Project), { [VERTEX]: "0" });
      expectInRan(ok);
      expect(ok.factory).toBe(1);
      expect(ok.requests).toBe(2);
    },
    T,
  );

  it(
    "[toctou] a run paused with no switch, resumed on the real driver after CLAUDE_CODE_USE_BEDROCK=1 was set: refused, no run: line, claude not started, the run stays paused; on the fake driver it finishes",
    async () => {
      const proj = project();
      const fxLimit = proj.fixtures("fx-limit", HELLO_USAGE_LIMIT);
      const paused = await cli(
        ["run", hello(proj), "--arg", "file=file:///doc.md", "--driver", "fake", "--fixtures", fxLimit],
        { claude: false },
      );
      expectExit(paused, 75);
      const id = /^run: (\S+)/m.exec(paused.stdout)?.[1] ?? "";
      expect(id, show(paused)).not.toBe("");
      const runJson = join(proj.root, ".ultron", "runs", id, "run.json");
      const before = readFileSync(runJson, "utf8");
      proj.claude.resetCalls();
      const r = await cli(["resume", id], { extra: { [BEDROCK]: "1" } });
      expectExit(r, 1);
      expect(expectTwoLines(r)).toEqual([SET1(BEDROCK), ADVICE1(BEDROCK)]);
      expect(r.stdout).not.toMatch(/^run: /m);
      expect(proj.claude.calls()).toEqual([]);
      expect(readFileSync(runJson, "utf8")).toBe(before);
      const fx = proj.fixtures("fx", HELLO_FIXTURES);
      const done = await cli(["resume", id, "--driver", "fake", "--fixtures", fx], {
        claude: false,
        extra: { [BEDROCK]: "1" },
      });
      expectFakeRan(done);
    },
    T,
  );
});

// ================================================================== 5. the no-program advice line

describe("T35 verify2: a file with no program block gets T29's line and one advice line", () => {
  it(
    "[consumer] std/core.ult and a normal file: exit 2, exactly the two lines, the same advice, before any setup check (key and switch set, no claude)",
    async () => {
      const proj = project();
      const plain = proj.write("noprog.ult", "enum Mood { calm }\n");
      const core = join(REPO, "std", "core.ult");
      expect(existsSync(core)).toBe(true);
      expect(existsSync(join(REPO, "examples", "hello.ult")), "the advice names a file that exists").toBe(true);
      const fx = proj.fixtures("fx", {});
      for (const file of [plain, core]) {
        for (const tail of [[], ["--driver", "fake", "--fixtures", fx]]) {
          const r = await cli(["run", file, ...tail], {
            claude: false,
            extra: { [API_KEY]: KEY, [BEDROCK]: "maybe" },
          });
          expectExit(r, 2);
          expect(r.stdout, show(r)).toBe("");
          // exact lines (the repo path itself may hold a task id, so no internal-term scan of the path)
          expect(lines(r.stderr), show(r)).toEqual([
            `${file}: error: the file has no program to run.`,
            NO_PROGRAM_ADVICE,
          ]);
          expect(controlChars(r.stderr), show(r)).toEqual([]);
          expect(internalTerms(NO_PROGRAM_ADVICE)).toEqual([]);
          expect(existsSync(join(proj.root, ".ultron")), show(r)).toBe(false);
        }
      }
    },
    T,
  );

  it(
    "[over-refusal] check and build need no claude and no login, with every billing variable on or not understood",
    async () => {
      const proj = project();
      const file = hello(proj);
      const extra = { [API_KEY]: KEY, [TOKEN]: KEY, [BEDROCK]: "maybe", [VERTEX]: "1" };
      const c = await cli(["check", file], { claude: false, extra });
      expectExit(c, 0);
      expect(c.stdout.trim()).toBe(`ok: ${file}`);
      const b = await cli(["build", file], { claude: false, extra });
      expectExit(b, 0);
      expect(b.stdout).toMatch(/^built: /m);
      const h = await cli(["run", "--help"], { claude: false, extra });
      expectExit(h, 0);
      expect(`${c.stderr}${b.stderr}${h.stderr}`).toBe("");
    },
    T,
  );
});
