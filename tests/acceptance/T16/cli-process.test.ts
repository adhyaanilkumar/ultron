// T16 acceptance: the real `ultron` binary as a child process (spec 5.5, 5.6; tasks.md T16; decision 40).
// Exit codes, flags, plain-text output, paths with spaces and Windows paths. Every `run` here uses
// `--driver fake`; the child env has no ANTHROPIC_*/CLAUDE* variables and an empty Claude config dir.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  backslashed,
  controlChars,
  hasResultLine,
  makeProject,
  objectDirs,
  objectJson,
  type ProcResult,
  type Project,
  REPO,
  resultOf,
  runCli,
  runIdOf,
  show,
  writeDoc,
} from "./helpers.js";
import {
  BOOM,
  DEPTH_6,
  DOC_REF,
  ECHO,
  ECHO2,
  escalatingSource,
  GATED,
  HELLO_FIXTURES,
  HELLO_USAGE_LIMIT,
  helloSource,
  LENIENT,
  LOOP_30,
  LOOP_FOREVER,
  reviewersSource,
  reviewFixtures,
  SUMMARY,
  TWO_PROGRAMS,
} from "./sources.js";

const T = 90_000;
const WIN = process.platform === "win32";

let p: Project | undefined;
afterEach(() => {
  p?.cleanup();
  p = undefined;
});

function project(): Project {
  p = makeProject();
  return p;
}

async function cli(
  args: string[],
  o: { env?: Record<string, string | undefined>; input?: string; keepStdinOpen?: boolean; timeoutMs?: number } = {},
): Promise<ProcResult> {
  const proj = p as Project;
  return runCli(args, {
    cwd: proj.root,
    env: proj.env(o.env ?? {}),
    ...(o.input !== undefined ? { input: o.input } : {}),
    ...(o.keepStdinOpen ? { keepStdinOpen: true } : {}),
    timeoutMs: o.timeoutMs ?? 60_000,
  });
}

function expectExit(r: ProcResult, code: number): void {
  expect(r.timedOut, show(r)).toBe(false);
  expect(r.code, show(r)).toBe(code);
}

/** Exit 2 for a usage error: stderr says what was wrong, and nothing ran (no `.ultron/runs`, no `.agents`). */
function expectUsage(r: ProcResult, mention?: string): void {
  expectExit(r, 2);
  expect(r.stderr.trim(), show(r)).not.toBe("");
  if (mention !== undefined) expect(r.stderr, show(r)).toContain(mention);
  const proj = p as Project;
  expect(existsSync(join(proj.root, ".ultron", "runs")), "no run started").toBe(false);
  expect(existsSync(join(proj.root, ".agents", "Summarizer")), "no object created").toBe(false);
}

function hello(proj: Project): { file: string; fx: string } {
  return { file: proj.write("hello.ult", helloSource()), fx: proj.fixtures("fixtures", HELLO_FIXTURES) };
}

function fake(fx: string): string[] {
  return ["--driver", "fake", "--fixtures", fx];
}

describe("T16 bin: package.json and the entry file", () => {
  it("package.json has bin.ultron = dist/cli/bin.js, and src/cli/bin.ts starts with a node shebang", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { bin?: Record<string, string> };
    expect(pkg.bin?.ultron?.replace(/^\.\//, "")).toBe("dist/cli/bin.js");
    const src = join(REPO, "src", "cli", "bin.ts");
    expect(existsSync(src), "src/cli/bin.ts").toBe(true);
    expect(readFileSync(src, "utf8").split("\n")[0]).toBe("#!/usr/bin/env node");
  });
});

describe("T16 usage errors exit 2", () => {
  it(
    "no command at all",
    async () => {
      project();
      expectUsage(await cli([]));
    },
    T,
  );

  it(
    "an unknown command",
    async () => {
      project();
      expectUsage(await cli(["frobnicate", "x.ult"]), "frobnicate");
    },
    T,
  );

  it(
    "an unknown long flag on run is named, and nothing runs",
    async () => {
      const { file, fx } = hello(project());
      expectUsage(await cli(["run", file, "--drvier", "fake", "--fixtures", fx]), "--drvier");
    },
    T,
  );

  it(
    "an unknown short flag",
    async () => {
      const { file } = hello(project());
      expectUsage(await cli(["check", file, "-x"]), "-x");
    },
    T,
  );

  it(
    "a run-only flag on check (--arg) is refused",
    async () => {
      const { file } = hello(project());
      expectUsage(await cli(["check", file, "--arg", "file=x"]), "--arg");
    },
    T,
  );

  it(
    "check with no file, or with two files",
    async () => {
      const { file } = hello(project());
      expectUsage(await cli(["check"]));
      expectUsage(await cli(["check", file, file]));
    },
    T,
  );

  it(
    "--driver with an unknown value, --driver fake without --fixtures, --fixtures without --driver fake",
    async () => {
      const { file, fx } = hello(project());
      const arg = ["--arg", "file=file:///doc.md"];
      expectUsage(await cli(["run", file, ...arg, "--driver", "bogus", "--fixtures", fx]), "bogus");
      expectUsage(await cli(["run", file, ...arg, "--driver", "fake"]), "--fixtures");
      expectUsage(await cli(["run", file, ...arg, "--fixtures", fx]), "--driver");
    },
    T,
  );

  it(
    "--fixtures naming a missing dir, or a dir holding malformed JSON",
    async () => {
      const proj = project();
      const { file } = hello(proj);
      const arg = ["--arg", "file=file:///doc.md"];
      expectUsage(await cli(["run", file, ...arg, "--driver", "fake", "--fixtures", join(proj.root, "nope")]), "nope");
      const bad = proj.fixtures("bad fx", HELLO_FIXTURES);
      proj.write("bad fx/Summarizer.summarize.json", "[[{ not json");
      expectUsage(await cli(["run", file, ...arg, "--driver", "fake", "--fixtures", bad]), "Summarizer.summarize");
    },
    T,
  );
});

describe("T16 --arg k=v", () => {
  it(
    "splits at the first '=': x=a=b gives 'a=b'",
    async () => {
      const proj = project();
      const file = proj.write("echo.ult", ECHO);
      const r = await cli(["run", file, "--arg", "x=a=b"]);
      expectExit(r, 0);
      expect(resultOf(r.stdout)).toBe("a=b");
    },
    T,
  );

  it(
    "keeps spaces and an empty value as text",
    async () => {
      const proj = project();
      const file = proj.write("echo.ult", ECHO);
      let r = await cli(["run", file, "--arg", "x=hello  world "]);
      expectExit(r, 0);
      expect(resultOf(r.stdout)).toBe("hello  world ");
      r = await cli(["run", file, "--arg", "x="]);
      expectExit(r, 0);
      expect(resultOf(r.stdout)).toBe("");
    },
    T,
  );

  it(
    "takes several args, in any order",
    async () => {
      const proj = project();
      const file = proj.write("echo2.ult", ECHO2);
      const r = await cli(["run", file, "--arg", "b=2", "--arg", "a=1"]);
      expectExit(r, 0);
      expect(resultOf(r.stdout)).toEqual({ a: "1", b: "2" });
    },
    T,
  );

  it(
    "refuses a missing value, no '=', an empty name, and a repeated name with exit 2",
    async () => {
      const proj = project();
      const file = proj.write("echo.ult", ECHO);
      expectUsage(await cli(["run", file, "--arg"]), "--arg");
      expectUsage(await cli(["run", file, "--arg", "x"]), "x");
      expectUsage(await cli(["run", file, "--arg", "=v"]), "--arg");
      expectUsage(await cli(["run", file, "--arg", "x=1", "--arg", "x=2"]), "x");
    },
    T,
  );

  it(
    "a missing or unknown program arg is a runtime error (exit 1) from runProgram's input check",
    async () => {
      const proj = project();
      const file = proj.write("echo.ult", ECHO);
      let r = await cli(["run", file]);
      expectExit(r, 1);
      expect(hasResultLine(r.stdout)).toBe(false);
      r = await cli(["run", file, "--arg", "x=1", "--arg", "y=2"]);
      expectExit(r, 1);
    },
    T,
  );
});

describe("T16 ultron check", () => {
  it(
    "hello.ult and reviewers.ult (std/core.ult implicit) check clean with exit 0 and write nothing",
    async () => {
      const proj = project();
      const h = proj.write("hello.ult", helloSource());
      const rv = proj.write("reviewers.ult", reviewersSource());
      expectExit(await cli(["check", h]), 0);
      expectExit(await cli(["check", rv]), 0);
      expect(existsSync(join(proj.root, ".ultron")), "check writes no .ultron/").toBe(false);
    },
    T,
  );

  it(
    "a parse error exits 2 and prints <file>:<line>:<col>: error: with the line in the user's own file",
    async () => {
      const proj = project();
      const text = readFileSync(join(REPO, "tests", "fixtures", "bad", "syntax-semicolon.ult"), "utf8");
      const file = proj.write("bad semi.ult", text);
      const r = await cli(["check", file]);
      expectExit(r, 2);
      const all = `${r.stdout}\n${r.stderr}`;
      const m = /bad semi\.ult:(\d+):(\d+): error: /.exec(all);
      expect(m, show(r)).not.toBeNull();
      expect(Number(m?.[1]), "line 5 of the user's file, not of std/core.ult + file").toBe(5);
    },
    T,
  );

  it(
    "a compile error (two programs) exits 2 and names the code",
    async () => {
      const proj = project();
      const file = proj.write("two.ult", TWO_PROGRAMS);
      const r = await cli(["check", file]);
      expectExit(r, 2);
      expect(`${r.stdout}${r.stderr}`).toContain("multiple-programs");
      expect(`${r.stdout}${r.stderr}`).toMatch(/error/);
    },
    T,
  );

  it(
    "a missing file and a directory exit 2 and name the path",
    async () => {
      const proj = project();
      let r = await cli(["check", join(proj.root, "no such.ult")]);
      expectExit(r, 2);
      expect(r.stderr).toContain("no such.ult");
      proj.write("adir.ult/x.txt", "x");
      r = await cli(["check", join(proj.root, "adir.ult")]);
      expectExit(r, 2);
      expect(r.stderr).toContain("adir.ult");
    },
    T,
  );

  it(
    "a relative path with spaces in folder and file name",
    async () => {
      const proj = project();
      proj.write("sub dir/my app.ult", helloSource());
      expectExit(await cli(["check", "sub dir/my app.ult"]), 0);
    },
    T,
  );

  it(
    "an absolute path with forward slashes",
    async () => {
      const proj = project();
      const file = proj.write("sub dir/my app.ult", helloSource());
      expectExit(await cli(["check", file.split("\\").join("/")]), 0);
    },
    T,
  );

  it.skipIf(!WIN)(
    "(Windows only) an absolute backslash path, a .\\ relative path and a lower-case drive letter",
    async () => {
      const proj = project();
      const file = proj.write("sub dir/my app.ult", helloSource());
      expectExit(await cli(["check", backslashed(file)]), 0);
      expectExit(await cli(["check", ".\\sub dir\\my app.ult"]), 0);
      const lower = backslashed(file).replace(/^([A-Z]):/, (_, d: string) => `${d.toLowerCase()}:`);
      expect(lower).not.toBe(backslashed(file));
      expectExit(await cli(["check", lower]), 0);
    },
    T,
  );
});

describe("T16 ultron build", () => {
  it(
    "hello.ult builds with exit 0 into <cwd>/.ultron/build/",
    async () => {
      const proj = project();
      const file = proj.write("hello.ult", helloSource());
      expectExit(await cli(["build", file]), 0);
      const build = join(proj.root, ".ultron", "build");
      expect(existsSync(join(build, "Summarizer.json"))).toBe(true);
      expect(existsSync(join(build, "Summarizer", "contract.json"))).toBe(true);
      expect(JSON.parse(readFileSync(join(build, "program.json"), "utf8"))).toMatchObject({ name: "Hello" });
    },
    T,
  );

  it(
    "a compile error or parse error exits 2 and writes no program.json",
    async () => {
      const proj = project();
      const two = proj.write("two.ult", TWO_PROGRAMS);
      expectExit(await cli(["build", two]), 2);
      const semi = proj.write(
        "semi.ult",
        readFileSync(join(REPO, "tests", "fixtures", "bad", "syntax-semicolon.ult"), "utf8"),
      );
      expectExit(await cli(["build", semi]), 2);
      expect(existsSync(join(proj.root, ".ultron", "build", "program.json"))).toBe(false);
    },
    T,
  );
});

describe("T16 ultron run on fake fixtures: exit codes", () => {
  it(
    "hello.ult: exit 0, one result: line with the Summary, a run: id whose run dir exists, a build",
    async () => {
      const proj = project();
      const { file, fx } = hello(proj);
      const r = await cli(["run", file, "--arg", "file=file:///doc.md", ...fake(fx)]);
      expectExit(r, 0);
      expect(resultOf(r.stdout)).toEqual(SUMMARY);
      const id = runIdOf(r.stdout);
      expect(id, show(r)).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(existsSync(join(proj.root, ".ultron", "runs", id as string))).toBe(true);
      expect(existsSync(join(proj.root, ".ultron", "build", "program.json"))).toBe(true);
      const [dir] = objectDirs(proj.root, "Summarizer");
      expect(objectJson(dir as string).sessionId).toMatch(/^fake-/);
    },
    T,
  );

  it(
    "reviewers.ult, gate approves: exit 0 with the gate's Decision",
    async () => {
      const proj = project();
      writeDoc(proj.root, DOC_REF);
      const file = proj.write("reviewers.ult", reviewersSource());
      const fx = proj.fixtures("fx", reviewFixtures("approve"));
      const r = await cli(["run", file, "--arg", `doc=${DOC_REF}`, ...fake(fx)]);
      expectExit(r, 0);
      expect(resultOf(r.stdout)).toEqual({ verdict: "approve", comment: "ready" });
      expect(
        readFileSync(join(objectDirs(proj.root, "StyleCritic")[0] as string, "protected", "findings.md"), "utf8"),
      ).toContain("fine");
    },
    T,
  );

  it(
    "reviewers.ult, gate rejects: the uncaught Rejected is a runtime error, exit 1, named on stderr",
    async () => {
      const proj = project();
      writeDoc(proj.root, DOC_REF);
      const file = proj.write("reviewers.ult", reviewersSource());
      const fx = proj.fixtures("fx", reviewFixtures("reject"));
      const r = await cli(["run", file, "--arg", `doc=${DOC_REF}`, ...fake(fx)]);
      expectExit(r, 1);
      expect(r.stderr).toContain("Rejected");
      expect(r.stderr).toContain("not ready yet");
      expect(hasResultLine(r.stdout)).toBe(false);
    },
    T,
  );

  it(
    "an uncaught raise (BOOM) exits 1 and names the kind",
    async () => {
      const proj = project();
      const file = proj.write("boom.ult", BOOM);
      const r = await cli(["run", file]);
      expectExit(r, 1);
      expect(r.stderr).toContain("CommandFailed");
      expect(r.stderr).toContain("boom on purpose");
    },
    T,
  );

  it(
    "a fixture missing for a call is a runtime error, exit 1",
    async () => {
      const proj = project();
      const file = proj.write("hello.ult", helloSource());
      const fx = proj.fixtures("fx", { "Summarizer.init": [[]] });
      expectExit(await cli(["run", file, "--arg", "file=file:///doc.md", ...fake(fx)]), 1);
    },
    T,
  );

  it(
    "a try that always fails, escalated to FileEscalator: exit 3, an escalation: E1 line, the doc on disk",
    async () => {
      const proj = project();
      const file = proj.write("esc.ult", escalatingSource());
      const r = await cli(["run", file]);
      expectExit(r, 3);
      expect(r.stdout, show(r)).toMatch(/^escalation: E1\b/m);
      const id = runIdOf(r.stdout) as string;
      const doc = join(proj.root, ".ultron", "runs", id, "escalations", "E1.md");
      expect(existsSync(doc), doc).toBe(true);
      expect(readFileSync(doc, "utf8")).toContain("CommandFailed");
      expect(resultOf(r.stdout)).toBe("finished");
    },
    T,
  );

  it(
    "the plan's usage limit pauses: exit 75, and the output says how to resume this run",
    async () => {
      const proj = project();
      const file = proj.write("hello.ult", helloSource());
      const fx = proj.fixtures("fx", HELLO_USAGE_LIMIT);
      const r = await cli(["run", file, "--arg", "file=file:///doc.md", ...fake(fx)]);
      expectExit(r, 75);
      const id = runIdOf(r.stdout) as string;
      expect(id, show(r)).toBeDefined();
      expect(`${r.stdout}${r.stderr}`).toContain(`ultron resume ${id}`);
      expect(hasResultLine(r.stdout)).toBe(false);
    },
    T,
  );
});

describe("T16 HumanGate on the real stdin", () => {
  it(
    "answered on stdin: exit 0 with the typed verdict and comment",
    async () => {
      const proj = project();
      writeDoc(proj.root, DOC_REF);
      const file = proj.write("gated.ult", GATED);
      const r = await cli(["run", file, "--arg", `doc=${DOC_REF}`], { input: "approve\nlooks fine\n" });
      expectExit(r, 0);
      expect(r.stdout).toContain("Ship it?");
      expect(resultOf(r.stdout)).toMatchObject({ verdict: "approve", comment: "looks fine" });
    },
    T,
  );

  it(
    "quit with more lines typed ahead and stdin still open: the process ends with 75 (it does not hang)",
    async () => {
      const proj = project();
      writeDoc(proj.root, DOC_REF);
      const file = proj.write("gated.ult", GATED);
      const r = await cli(["run", file, "--arg", `doc=${DOC_REF}`], {
        input: "quit\napprove\nmore\n",
        keepStdinOpen: true,
        timeoutMs: 45_000,
      });
      expectExit(r, 75);
      const id = runIdOf(r.stdout) as string;
      expect(`${r.stdout}${r.stderr}`).toContain(`ultron resume ${id}`);
    },
    T,
  );

  it(
    "stdin already at EOF: exit 75",
    async () => {
      const proj = project();
      writeDoc(proj.root, DOC_REF);
      const file = proj.write("gated.ult", GATED);
      expectExit(await cli(["run", file, "--arg", `doc=${DOC_REF}`], { input: "" }), 75);
    },
    T,
  );
});

describe("T16 --bind I=C reaches the runtime", () => {
  it(
    "--bind Reviewer=LenientCritic overrides the program's bind",
    async () => {
      const proj = project();
      writeDoc(proj.root, DOC_REF);
      const file = proj.write("reviewers.ult", reviewersSource(LENIENT));
      const fx = proj.fixtures("fx", reviewFixtures("approve", "LenientCritic"));
      const r = await cli(["run", file, "--arg", `doc=${DOC_REF}`, "--bind", "Reviewer=LenientCritic", ...fake(fx)]);
      expectExit(r, 0);
      expect(objectDirs(proj.root, "LenientCritic")).toHaveLength(1);
      expect(objectDirs(proj.root, "StyleCritic")).toHaveLength(0);
    },
    T,
  );

  it(
    "a bind to a class that does not exist is a runtime error (exit 1); a malformed --bind is a usage error",
    async () => {
      const proj = project();
      writeDoc(proj.root, DOC_REF);
      const file = proj.write("reviewers.ult", reviewersSource());
      const fx = proj.fixtures("fx", reviewFixtures("approve"));
      const base = ["run", file, "--arg", `doc=${DOC_REF}`, ...fake(fx)];
      expectUsage(await cli([...base, "--bind", "Reviewer"]), "--bind");
      expectUsage(await cli([...base, "--bind", "=StyleCritic"]), "--bind");
      expectUsage(await cli([...base, "--bind"]), "--bind");
      const r = await cli([...base, "--bind", "Reviewer=Nope"]);
      expectExit(r, 1);
      expect(r.stderr).toContain("Nope");
    },
    T,
  );
});

describe("T16 Max-plan check through the CLI (fake driver)", () => {
  const KEY = "sk-ant-t16-not-a-real-key";

  it(
    "ANTHROPIC_API_KEY set and no --allow-api-key: refused with exit 1, the 'unset it' text, the key never printed",
    async () => {
      const proj = project();
      const { file, fx } = hello(proj);
      const r = await cli(["run", file, "--arg", "file=file:///doc.md", ...fake(fx)], {
        env: { ANTHROPIC_API_KEY: KEY },
      });
      expectExit(r, 1);
      expect(r.stderr).toContain("ANTHROPIC_API_KEY is set");
      expect(r.stderr).toContain("--allow-api-key");
      expect(`${r.stdout}${r.stderr}`).not.toContain(KEY);
      expect(hasResultLine(r.stdout)).toBe(false);
      for (const dir of objectDirs(proj.root, "Summarizer")) expect(objectJson(dir).sessionId).toBeNull();
    },
    T,
  );

  it(
    "with --allow-api-key the same run proceeds (exit 0)",
    async () => {
      const proj = project();
      const { file, fx } = hello(proj);
      const r = await cli(["run", file, "--arg", "file=file:///doc.md", ...fake(fx), "--allow-api-key"], {
        env: { ANTHROPIC_API_KEY: KEY },
      });
      expectExit(r, 0);
      expect(resultOf(r.stdout)).toEqual(SUMMARY);
    },
    T,
  );
});

describe("T16 --max-steps and --max-depth (decision 40)", () => {
  it(
    "a tiny --max-steps ends a looping program with exit 1 (LimitExceeded), quickly",
    async () => {
      const proj = project();
      const file = proj.write("spin.ult", LOOP_FOREVER);
      const r = await cli(["run", file, "--max-steps", "50"], { timeoutMs: 30_000 });
      expectExit(r, 1);
      expect(r.stderr).toContain("LimitExceeded");
    },
    T,
  );

  it(
    "--max-steps reaches the runtime: a 30-step loop passes by default and fails under --max-steps 5",
    async () => {
      const proj = project();
      const file = proj.write("thirty.ult", LOOP_30);
      let r = await cli(["run", file]);
      expectExit(r, 0);
      expect(resultOf(r.stdout)).toBe("dd");
      r = await cli(["run", file, "--max-steps", "5"]);
      expectExit(r, 1);
      expect(r.stderr).toContain("LimitExceeded");
      r = await cli(["run", file, "--max-steps", "100000"]);
      expectExit(r, 0);
    },
    T,
  );

  it(
    "--max-depth reaches the runtime: depth 6 passes with --max-depth 50 and fails with --max-depth 3",
    async () => {
      const proj = project();
      const file = proj.write("deep.ult", DEPTH_6);
      let r = await cli(["run", file, "--max-depth", "50"]);
      expectExit(r, 0);
      expect(resultOf(r.stdout)).toBe("bottom");
      r = await cli(["run", file, "--max-depth", "3"]);
      expectExit(r, 1);
      expect(r.stderr).toContain("LimitExceeded");
    },
    T,
  );

  it(
    "non-numeric, zero, negative, fractional, empty or missing values are refused with exit 2",
    async () => {
      const proj = project();
      const file = proj.write("thirty.ult", LOOP_30);
      for (const flag of ["--max-steps", "--max-depth"]) {
        for (const bad of ["abc", "0", "-1", "1.5", "", "1e3x"]) {
          expectUsage(await cli(["run", file, flag, bad]), flag);
        }
        expectUsage(await cli(["run", file, flag]), flag);
      }
    },
    T * 4,
  );
});

describe("T16 ultron objects", () => {
  it(
    "an empty project lists nothing, with exit 0",
    async () => {
      project();
      const r = await cli(["objects"]);
      expectExit(r, 0);
      expect(r.stdout).not.toContain("Summarizer");
    },
    T,
  );

  it(
    "after a hello run: a line with the class, the object id and its session id; .failed dirs are not listed",
    async () => {
      const proj = project();
      const { file, fx } = hello(proj);
      expectExit(await cli(["run", file, "--arg", "file=file:///doc.md", ...fake(fx)]), 0);
      proj.write(".agents/Summarizer/.failed/o-old-1/object.json", "{}");
      const [dir] = objectDirs(proj.root, "Summarizer");
      const id = (dir as string).split(/[\\/]/).pop() as string;
      const sessionId = objectJson(dir as string).sessionId as string;
      const r = await cli(["objects"]);
      expectExit(r, 0);
      const lines = r.stdout.split(/\r?\n/).map((l) => l.trim().split(/\s+/));
      expect(
        lines.some((t) => t.includes("Summarizer") && t.includes(id) && t.includes(sessionId)),
        show(r),
      ).toBe(true);
      expect(r.stdout).not.toContain("o-old-1");
    },
    T,
  );

  it(
    "objects takes no file or flags",
    async () => {
      project();
      expectUsage(await cli(["objects", "x.ult"]));
      expectUsage(await cli(["objects", "--driver", "fake"]), "--driver");
    },
    T,
  );
});

describe("T16 ultron resume (child process; the T12 call itself is tested in-process)", () => {
  it(
    "no run id, or an id that is not a plain name, is a usage error (exit 2)",
    async () => {
      project();
      expectUsage(await cli(["resume"]));
      for (const bad of ["../x", "a/b", "a\\b", "C:\\runs\\r1", ".", ".."]) expectUsage(await cli(["resume", bad]));
    },
    T,
  );

  it(
    "an unknown run id exits 1 and names it",
    async () => {
      project();
      const r = await cli(["resume", "r-no-such-run"]);
      expectExit(r, 1);
      expect(r.stderr).toContain("r-no-such-run");
    },
    T,
  );
});

describe("T16 output is plain text", () => {
  for (const env of [{ FORCE_COLOR: "3" }, { FORCE_COLOR: "1", NO_COLOR: "1" }, { TERM: "xterm-256color" }]) {
    it(
      `no ANSI or control characters with ${JSON.stringify(env)} (check error, usage error, run, pause)`,
      async () => {
        const proj = project();
        const { file, fx } = hello(proj);
        const semi = proj.write(
          "semi.ult",
          readFileSync(join(REPO, "tests", "fixtures", "bad", "syntax-semicolon.ult"), "utf8"),
        );
        writeDoc(proj.root, DOC_REF);
        const gated = proj.write("gated.ult", GATED);
        const runs = [
          await cli(["check", semi], { env }),
          await cli(["run", file, "--nope"], { env }),
          await cli(["run", file, "--arg", "file=file:///doc.md", ...fake(fx)], { env }),
          await cli(["run", gated, "--arg", `doc=${DOC_REF}`], { env, input: "maybe\nquit\n" }),
        ];
        expect(runs.map((r) => r.code)).toEqual([2, 2, 0, 75]);
        for (const r of runs) {
          expect(controlChars(r.stdout), show(r)).toEqual([]);
          expect(controlChars(r.stderr), show(r)).toEqual([]);
        }
      },
      T,
    );
  }
});
