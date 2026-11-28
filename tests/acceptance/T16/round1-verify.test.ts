// T16 round 1 verification probes (independent tester). Written after the developer's bf096a4; developers never
// edit this folder. Each block names the claim it checks. No network: fetch is stubbed wherever a JiraEscalator
// could run, and child processes get cleanEnv (no JIRA_*, ANTHROPIC_*, CLAUDE* variables).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UltronError } from "../../../src/runtime/index.js";
import { GatePaused } from "../../../src/std/natives.js";
import {
  BIN,
  type CliDeps,
  cleanEnv,
  controlChars,
  ESC,
  loadCli,
  makeProject,
  type ProcResult,
  type Project,
  REPO,
  resultOf,
  runCli,
  runIdOf,
  show,
  sink,
  writeDoc,
} from "./helpers.js";
import { DOC_REF, ECHO, GATED, helloSource, LOOP_30 } from "./sources.js";

const T = 90_000;
let p: Project | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  p?.cleanup();
  p = undefined;
});

function project(): Project {
  p = makeProject();
  return p;
}

async function cli(args: string[], o: { env?: Record<string, string>; input?: string; keepOpen?: boolean } = {}) {
  const proj = p as Project;
  return runCli(args, {
    cwd: proj.root,
    env: proj.env(o.env ?? {}),
    ...(o.input !== undefined ? { input: o.input } : {}),
    ...(o.keepOpen ? { keepStdinOpen: true } : {}),
    timeoutMs: 60_000,
  });
}

function exit(r: ProcResult, code: number): void {
  expect(r.timedOut, show(r)).toBe(false);
  expect(r.code, show(r)).toBe(code);
}

interface Ran {
  code: number;
  out: string;
  err: string;
}

/** In-process main with a trap SDK driver (every session fails), so no real SDK session can start. */
async function main(
  argv: string[],
  o: { deps?: CliDeps; env?: Record<string, string>; stdin?: NodeJS.ReadableStream } = {},
): Promise<Ran> {
  const api = await loadCli();
  const out = sink();
  const err = sink();
  const code = await api.main(
    argv,
    { stdout: out, stderr: err, stdin: o.stdin ?? Readable.from([]), cwd: (p as Project).root, env: o.env ?? {} },
    {
      // Built eagerly by the CLI (no session may follow), so the trap fails only when a session is attempted.
      sdkDriver: () => ({
        // biome-ignore lint/correctness/useYield: a trap driver that fails before yielding anything
        async *run() {
          throw new Error("round1: no SDK session may start in this test");
        },
      }),
      ...o.deps,
    },
  );
  return { code, out: out.text(), err: err.text() };
}

const shown = (r: Ran) => `exit ${r.code}\n--- stdout\n${r.out}\n--- stderr\n${r.err}`;

function coreHas(re: RegExp): boolean {
  return re.test(readFileSync(join(REPO, "std", "core.ult"), "utf8"));
}

/** Escalator decls the program needs when std/core.ult does not have them yet. */
function escalatorDecls(...classes: string[]): string {
  const out: string[] = [];
  if (!coreHas(/^\s*interface\s+Escalator\b/m)) out.push("interface Escalator { }");
  for (const c of classes) {
    if (!coreHas(new RegExp(`^\\s*agent\\s+${c}\\b`, "m"))) out.push(`agent ${c} implements Escalator { }`);
  }
  return out.join("\n");
}

async function pausedRun(proj: Project): Promise<string> {
  writeDoc(proj.root, DOC_REF);
  const file = proj.write("gated.ult", GATED);
  const r = await main(["run", file, "--arg", `doc=${DOC_REF}`]);
  expect(r.code, shown(r)).toBe(75);
  return runIdOf(r.out) as string;
}

describe("r1: GatePaused anywhere in the cause chain exits 75; a cyclic chain does not hang", () => {
  it(
    "three wrappers deep -> 75; a cause cycle without a pause -> 1",
    async () => {
      const proj = project();
      const id = await pausedRun(proj);
      const deep = new UltronError("Internal", "outer", [], {
        cause: new Error("middle", { cause: new Error("inner", { cause: new GatePaused(DOC_REF, "q", "quit") }) }),
      });
      let r = await main(["resume", id], { deps: { resume: () => Promise.reject(deep) } });
      expect(r.code, shown(r)).toBe(75);
      const a = new Error("a") as Error & { cause?: unknown };
      const b = new Error("b", { cause: a });
      a.cause = b;
      r = await main(["resume", id], { deps: { resume: () => Promise.reject(a) } });
      expect(r.code, shown(r)).toBe(1);
    },
    T,
  );

  it(
    "child process: `quit` as the only line, stdin left open, ends with 75 well inside the timeout",
    async () => {
      const proj = project();
      writeDoc(proj.root, DOC_REF);
      const file = proj.write("gated.ult", GATED);
      const r = await cli(["run", file, "--arg", `doc=${DOC_REF}`], { input: "quit\n", keepOpen: true });
      exit(r, 75);
      expect(r.stdout).toContain(`ultron resume ${runIdOf(r.stdout)}`);
    },
    T,
  );
});

describe("r1: deps.check sees the user's own module and lines", () => {
  it(
    "the module has the user's decls and none of std/core.vis; a checker line N prints as line N of the file",
    async () => {
      const proj = project();
      const file = proj.write("hello.ult", helloSource());
      let names: unknown[] = [];
      const r = await main(["check", file], {
        deps: {
          check: (ast) => {
            names = ((ast as { decls?: { name?: string }[] }).decls ?? []).map((d) => d.name);
            return [{ severity: "error", code: "probe", message: "line two", line: 2, column: 4 }];
          },
        },
      });
      expect(r.code).toBe(2);
      expect(names).toContain("Summarizer");
      expect(names).not.toContain("HumanGate");
      expect(names).not.toContain("Verdict");
      expect(r.err).toMatch(/hello\.ult:2:4: error: /);
    },
    T,
  );
});

// Updated in T17 round 1: T17 wired T12's resumeRun into the CLI (decision 49), so the default resume is real. A
// resume of a run paused at a HumanGate asks the same question again; with no answer (empty stdin) it pauses again
// (exit 75, decision 34), and with an answer it finishes (exit 0). The old stub's exit 1 no longer applies.
describe("r1: the default resume is T12's (since T17)", () => {
  it(
    "after a real paused run: empty stdin pauses again (75) with the hint; `approve` finishes (0)",
    async () => {
      const proj = project();
      const id = await pausedRun(proj);
      const again = await main(["resume", id]);
      expect(again.code, shown(again)).toBe(75);
      expect(again.out).toContain(`ultron resume ${id}`);
      const done = await main(["resume", id], { stdin: Readable.from(["approve\nok\n"]) });
      expect(done.code, shown(done)).toBe(0);
      expect(done.out).toMatch(/^result: .*"approve"/m);
    },
    T,
  );

  it(
    "child process: the same through the real bin",
    async () => {
      const proj = project();
      writeDoc(proj.root, DOC_REF);
      const file = proj.write("gated.ult", GATED);
      const first = await cli(["run", file, "--arg", `doc=${DOC_REF}`], { input: "" });
      exit(first, 75);
      const id = runIdOf(first.stdout) as string;
      exit(await cli(["resume", id], { input: "" }), 75);
      exit(await cli(["resume", id], { input: "approve\nok\n" }), 0);
    },
    T,
  );
});

describe("r1: the project root is the cwd", () => {
  it(
    "a .vis outside the cwd fails with package-outside-root (exit 2) and writes nothing",
    async () => {
      const proj = project();
      const outside = join(proj.root, "..", "elsewhere dir", "e.ult");
      proj.write("../elsewhere dir/e.ult", ECHO);
      const r = await cli(["run", outside, "--arg", "x=1"]);
      exit(r, 2);
      expect(r.stderr).toContain("package-outside-root");
      expect(existsSync(join(proj.root, ".ultron", "runs"))).toBe(false);
    },
    T,
  );

  it(
    "a `package` first line (spec 3.1) is valid: check exits 0 and run works",
    async () => {
      const proj = project();
      const file = proj.write("pkg.ult", `package demo\n\n${ECHO}`);
      const c = await cli(["check", file]);
      exit(c, 0);
      const r = await cli(["run", file, "--arg", "x=hi"]);
      exit(r, 0);
      expect(resultOf(r.stdout)).toBe("hi");
    },
    T,
  );
});

describe("r1: JiraEscalator never reaches the network in tests", () => {
  const JIRA_PROGRAM = () => `${escalatorDecls("JiraEscalator")}
program J() {
  let esc = new JiraEscalator()
  try {
    raise CommandFailed("needs a ticket")
  } escalate (e) to esc
  return "after"
}
`;

  it(
    "with no JIRA_* env it refuses before any fetch, and the run does not report success",
    async () => {
      const proj = project();
      const calls: string[] = [];
      vi.stubGlobal("fetch", async (url: unknown) => {
        calls.push(String(url));
        throw new Error("round1: network blocked");
      });
      const file = proj.write("jira.ult", JIRA_PROGRAM());
      const r = await main(["run", file], { env: {} });
      expect(calls, "fetch must not be called without credentials").toEqual([]);
      expect(r.code, shown(r)).not.toBe(0);
      expect(`${r.out}${r.err}`).toMatch(/JIRA_EMAIL|JIRA_API_TOKEN/);
    },
    T,
  );

  it(
    "with JIRA_* in io.env it uses the global fetch (stubbed here), aimed at the facts site",
    async () => {
      const proj = project();
      const calls: string[] = [];
      vi.stubGlobal("fetch", async (url: unknown) => {
        calls.push(String(url));
        return new Response("{}", { status: 500 });
      });
      const file = proj.write("jira.ult", JIRA_PROGRAM());
      // T37a: ULTRON_JIRA_SITE, owner decision 2026-11-28
      const r = await main(["run", file], {
        env: {
          JIRA_EMAIL: "t16@example.com",
          JIRA_API_TOKEN: "tok-t16",
          ULTRON_JIRA_SITE: "example-site.atlassian.net",
        },
      });
      expect(calls.length, shown(r)).toBeGreaterThan(0);
      expect(calls[0]).toContain("atlassian.net");
      expect(`${r.out}${r.err}`).not.toContain("tok-t16");
    },
    T,
  );

  it("cleanEnv never passes JIRA_* to a child, even when the host has them", () => {
    vi.stubEnv("JIRA_EMAIL", "host@example.com");
    vi.stubEnv("JIRA_API_TOKEN", "host-token");
    const env = cleanEnv("C:/nowhere");
    expect(Object.keys(env).filter((k) => /^JIRA_/i.test(k))).toEqual([]);
  });
});

describe("r1: --arg edge cases", () => {
  it(
    "values that start with '-' or hold '=' and non-ASCII text arrive exactly",
    async () => {
      const proj = project();
      const file = proj.write("echo.ult", ECHO);
      for (const v of ["-1", "--allow-api-key", "a==b=", "नमस्ते é ü 日本", "C:\\Users\\Anil Kumar ML\\x y.md"]) {
        const r = await cli(["run", file, "--arg", `x=${v}`]);
        exit(r, 0);
        expect(resultOf(r.stdout), v).toBe(v);
      }
    },
    T * 2,
  );

  it(
    "invisible, bidi and separator characters in a value survive in the result line (escaped, not dropped)",
    async () => {
      const proj = project();
      const file = proj.write("echo.ult", ECHO);
      const v = `a${String.fromCodePoint(0x200b)}b${String.fromCodePoint(0x2028)}c${String.fromCodePoint(0x202e)}d`;
      const r = await cli(["run", file, "--arg", `x=${v}`]);
      exit(r, 0);
      expect(controlChars(r.stdout)).toEqual([]);
      expect(resultOf(r.stdout), "the result line must not change the program's value").toBe(v);
    },
    T,
  );

  it(
    "ESC and control characters in a value round-trip through JSON escapes; output stays plain",
    async () => {
      const proj = project();
      const file = proj.write("echo.ult", ECHO);
      const v = `${ESC}[31mred${ESC}[0m${String.fromCodePoint(0x07)}`;
      const r = await cli(["run", file, "--arg", `x=${v}`]);
      exit(r, 0);
      expect(controlChars(r.stdout)).toEqual([]);
      expect(resultOf(r.stdout)).toBe(v);
    },
    T,
  );

  it(
    "an arg named like an Object.prototype key is just an unknown program arg (exit 1, no crash)",
    async () => {
      const proj = project();
      const file = proj.write("echo.ult", ECHO);
      for (const k of ["__proto__", "constructor", "toString"]) {
        const r = await cli(["run", file, "--arg", "x=1", "--arg", `${k}=2`]);
        exit(r, 1);
      }
    },
    T * 2,
  );
});

describe("r1: paths, plain text, unknown flags", () => {
  it(
    "folders with %, #, [ ], ( ), é and Devanagari in the name",
    async () => {
      const proj = project();
      for (const dir of ["100% #1 [x] (y)", "é café", "परियोजना"]) {
        const file = proj.write(`${dir}/e.ult`, ECHO);
        const r = await cli(["run", file, "--arg", "x=ok"]);
        exit(r, 0);
        expect(resultOf(r.stdout)).toBe("ok");
      }
    },
    T * 2,
  );

  it(
    "an error message carrying ESC/bidi from user data is plain on stderr (NO_COLOR and FORCE_COLOR)",
    async () => {
      const proj = project();
      const file = proj.write("r.ult", `program R(m: text) {\n  raise CommandFailed(m)\n}\n`);
      const m = `${ESC}[2J${String.fromCodePoint(0x202e)}boom`;
      const envs: Record<string, string>[] = [{ NO_COLOR: "1" }, { FORCE_COLOR: "3" }];
      for (const env of envs) {
        const r = await cli(["run", file, "--arg", `m=${m}`], { env });
        exit(r, 1);
        expect(controlChars(r.stderr), show(r)).toEqual([]);
        expect(r.stderr).not.toContain(ESC);
        expect(r.stderr).toContain("boom");
      }
    },
    T,
  );

  it(
    "unknown flag spellings exit 2",
    async () => {
      const proj = project();
      const file = proj.write("echo.ult", ECHO);
      for (const f of [["--arg=x=1"], ["--Allow-Api-Key"], ["--max_steps", "5"], ["---driver", "fake"], ["--"]]) {
        const r = await cli(["run", file, "--arg", "x=1", ...f]);
        exit(r, 2);
      }
    },
    T * 2,
  );
});

describe("r1: plan check and limits bounds", () => {
  it(
    "ANTHROPIC_API_KEY set without --allow-api-key is refused before a run on the fake driver, in a hello run",
    async () => {
      const proj = project();
      const file = proj.write("hello.ult", helloSource());
      const fx = proj.fixtures("fx", {
        "Summarizer.init": [[]],
        "Summarizer.summarize": [[{ structured: { title: "t", bullets: [], tone: "plain" } }]],
      });
      const r = await cli(["run", file, "--arg", "file=file:///d.md", "--driver", "fake", "--fixtures", fx], {
        env: { ANTHROPIC_API_KEY: " sk-ant-r1 " },
      });
      exit(r, 1);
      expect(r.stderr).toContain("ANTHROPIC_API_KEY is set");
      expect(`${r.stdout}${r.stderr}`).not.toContain("sk-ant-r1");
    },
    T,
  );

  it.skip("ANTHROPIC_AUTH_TOKEN without --allow-api-key (decision 24): skipped, T19 is ESC-10 and not merged", () => {});

  it(
    "the largest safe integer is accepted; one more, signs, spaces and full-width digits are refused",
    async () => {
      const proj = project();
      const file = proj.write("thirty.ult", LOOP_30);
      exit(await cli(["run", file, "--max-steps", "9007199254740991", "--max-depth", "9007199254740991"]), 0);
      for (const v of ["9007199254740992", "+5", " 5", "5 ", String.fromCodePoint(0xff15), "1_000"]) {
        exit(await cli(["run", file, "--max-steps", v]), 2);
      }
    },
    T * 2,
  );
});

describe("r1: exit 3 and the bin", () => {
  it(
    "two escalations in one run: exit 3 with E1 and E2 lines and both docs",
    async () => {
      const proj = project();
      const file = proj.write(
        "esc2.ult",
        `${escalatorDecls("FileEscalator")}
program E2() {
  let esc = new FileEscalator()
  try {
    raise CommandFailed("one")
  } escalate (e) to esc
  try {
    raise Rejected("two")
  } escalate (e) to esc
  return "finished"
}
`,
      );
      const r = await cli(["run", file]);
      exit(r, 3);
      expect(r.stdout).toMatch(/^escalation: E1\b/m);
      expect(r.stdout).toMatch(/^escalation: E2\b/m);
      const dir = join(proj.root, ".ultron", "runs", runIdOf(r.stdout) as string, "escalations");
      expect(existsSync(join(dir, "E1.md")) && existsSync(join(dir, "E2.md"))).toBe(true);
    },
    T,
  );

  it(
    "dist/cli/bin.js keeps the shebang as line 1 and runs under plain `node` from another cwd",
    async () => {
      const proj = project();
      expect(readFileSync(BIN, "utf8").split("\n")[0]).toBe("#!/usr/bin/env node");
      const file = proj.write("echo.ult", ECHO);
      const r = await cli(["run", file, "--arg", "x=shebang ok"]);
      exit(r, 0);
      expect(resultOf(r.stdout)).toBe("shebang ok");
    },
    T,
  );
});
