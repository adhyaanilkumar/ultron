// T16 acceptance: the in-process API `main(argv, io, deps)` from src/cli/main.ts (spec 5.5, 6.2 Max plan row,
// integration-w6 T16 note, decision 40). Proves the flags reach the runtime: the SDK-driver factory (never the
// real SDK here), --allow-api-key, --bind, --max-steps/--max-depth, agent `commands:` through T23's runCommand,
// the T03 checker hook, and resume through an injected T12 function.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UltronError } from "../../../src/runtime/index.js";
import { GatePaused } from "../../../src/std/natives.js";
import {
  type CheckDiagnostic,
  type CliDeps,
  controlChars,
  finish,
  loadCli,
  makeProject,
  objectDirs,
  type Project,
  REPO,
  RecordingDriver,
  type ResumeOutcome,
  type ResumeRequest,
  resultOf,
  runIdOf,
  runsCommand,
  sink,
  writeDoc,
} from "./helpers.js";
import {
  COMMANDS,
  DEPTH_6,
  DOC_REF,
  GATED,
  HELLO_FIXTURES,
  helloSource,
  LENIENT,
  LOOP_30,
  MARK_SCRIPT,
  reviewersSource,
  SUMMARY,
  TWO_PROGRAMS,
} from "./sources.js";

const T = 60_000;
let p: Project | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  p?.cleanup();
  p = undefined;
});

function project(): Project {
  p = makeProject();
  return p;
}

interface Ran {
  code: number;
  out: string;
  err: string;
  sdkCalls: { allowApiKey: boolean }[];
}

/**
 * Calls main in the project. Unless the test passes its own `sdkDriver`, the factory is a trap that records
 * the call and returns a driver that fails every request, so no real SDK session can ever start.
 */
async function main(
  argv: string[],
  o: { stdin?: NodeJS.ReadableStream; deps?: CliDeps; tty?: boolean; env?: Record<string, string> } = {},
): Promise<Ran> {
  const api = await loadCli();
  const out = sink(o.tty ?? false);
  const err = sink(o.tty ?? false);
  const sdkCalls: { allowApiKey: boolean }[] = [];
  const trap = new RecordingDriver({});
  const deps: CliDeps = {
    sdkDriver: (x) => {
      sdkCalls.push(x);
      return trap;
    },
    ...o.deps,
  };
  if (o.deps?.sdkDriver) {
    const given = o.deps.sdkDriver;
    deps.sdkDriver = (x) => {
      sdkCalls.push(x);
      return given(x);
    };
  }
  const code = await api.main(
    argv,
    {
      stdout: out,
      stderr: err,
      stdin: o.stdin ?? Readable.from([]),
      cwd: (p as Project).root,
      env: { ...(o.env ?? {}) },
    },
    deps,
  );
  return { code, out: out.text(), err: err.text(), sdkCalls };
}

function show(r: Ran): string {
  return `exit ${r.code}\n--- stdout\n${r.out}\n--- stderr\n${r.err}`;
}

function helloDriver(): RecordingDriver {
  return new RecordingDriver({ "Summarizer.init": [finish()], "Summarizer.summarize": [finish(SUMMARY)] });
}

describe("T16 main: the driver choice", () => {
  it(
    "without --driver, the SDK-driver factory builds the driver (allowApiKey false) and every session goes to it",
    async () => {
      const proj = project();
      const file = proj.write("hello.vis", helloSource());
      const d = helloDriver();
      const r = await main(["run", file, "--arg", "file=file:///doc.md"], { deps: { sdkDriver: () => d } });
      expect(r.code, show(r)).toBe(0);
      expect(r.sdkCalls).toEqual([{ allowApiKey: false }]);
      expect(d.keys()).toEqual(["Summarizer.init", "Summarizer.summarize"]);
      expect(resultOf(r.out)).toEqual(SUMMARY);
    },
    T,
  );

  it(
    "with --driver fake --fixtures, the SDK-driver factory is never called",
    async () => {
      const proj = project();
      const file = proj.write("hello.vis", helloSource());
      const fx = proj.fixtures("fx", HELLO_FIXTURES);
      const r = await main(["run", file, "--arg", "file=file:///doc.md", "--driver", "fake", "--fixtures", fx]);
      expect(r.code, show(r)).toBe(0);
      expect(r.sdkCalls).toEqual([]);
      expect(resultOf(r.out)).toEqual(SUMMARY);
    },
    T,
  );

  it(
    "check and build never build a driver",
    async () => {
      const proj = project();
      const file = proj.write("hello.vis", helloSource());
      expect((await main(["check", file])).sdkCalls).toEqual([]);
      expect((await main(["build", file])).sdkCalls).toEqual([]);
    },
    T,
  );
});

describe("T16 main: --allow-api-key reaches the plan check", () => {
  it(
    "ANTHROPIC_API_KEY set, no flag: exit 1 with the 'unset it' error before any driver request",
    async () => {
      const proj = project();
      vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-t16-not-real");
      const file = proj.write("hello.vis", helloSource());
      const d = helloDriver();
      const r = await main(["run", file, "--arg", "file=file:///doc.md"], { deps: { sdkDriver: () => d } });
      expect(r.code, show(r)).toBe(1);
      expect(r.err).toContain("Unset it to use your Claude plan, or pass --allow-api-key.");
      expect(d.requests).toHaveLength(0);
    },
    T,
  );

  it(
    "ANTHROPIC_API_KEY set, --allow-api-key: the factory gets allowApiKey true and the run proceeds",
    async () => {
      const proj = project();
      vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-t16-not-real");
      const file = proj.write("hello.vis", helloSource());
      const d = helloDriver();
      const r = await main(["run", file, "--arg", "file=file:///doc.md", "--allow-api-key"], {
        deps: { sdkDriver: () => d },
      });
      expect(r.code, show(r)).toBe(0);
      expect(r.sdkCalls).toEqual([{ allowApiKey: true }]);
      expect(d.keys()).toEqual(["Summarizer.init", "Summarizer.summarize"]);
    },
    T,
  );
});

describe("T16 main: --bind reaches the interpreter", () => {
  it(
    "--bind Reviewer=LenientCritic: the sessions are LenientCritic's",
    async () => {
      const proj = project();
      writeDoc(proj.root, DOC_REF);
      const file = proj.write("reviewers.vis", reviewersSource(LENIENT));
      const d = new RecordingDriver({
        "LenientCritic.init": [finish()],
        "LenientCritic.review": [finish({ verdict: "approve", comment: "fine" })],
        "CriticGate.approve": [finish({ verdict: "approve", comment: "ready" })],
      });
      const r = await main(["run", file, "--arg", `doc=${DOC_REF}`, "--bind", "Reviewer=LenientCritic"], {
        deps: { sdkDriver: () => d },
      });
      expect(r.code, show(r)).toBe(0);
      expect(d.keys()).toEqual(["LenientCritic.init", "LenientCritic.review", "CriticGate.approve"]);
      expect(objectDirs(proj.root, "StyleCritic")).toEqual([]);
    },
    T,
  );
});

describe("T16 main: agent commands: run through T23's runCommand (integration-w6 T16 note)", () => {
  it(
    "mcp__ultron__run runs the declared command in the workspace (the project root) and returns its exit code",
    async () => {
      const proj = project();
      proj.write("mark.cjs", MARK_SCRIPT);
      const file = proj.write("cmd.vis", COMMANDS);
      const seen: string[] = [];
      const d = new RecordingDriver({ "Runner.go": [runsCommand("mark", seen)] });
      const r = await main(["run", file], { deps: { sdkDriver: () => d } });
      expect(seen[0] ?? "", "the run tool's answer").not.toContain("no command runner");
      expect(r.code, show(r)).toBe(0);
      expect(resultOf(r.out)).toEqual({ code: 0 });
      expect(readFileSync(join(proj.root, "marker.txt"), "utf8")).toContain("ran in");
    },
    T,
  );
});

describe("T16 main: --max-steps / --max-depth reach T11's limits (decision 40)", () => {
  it(
    "--max-steps 5 stops a 30-step loop with exit 1 and LimitExceeded; no flag lets it finish",
    async () => {
      const proj = project();
      const file = proj.write("thirty.vis", LOOP_30);
      expect((await main(["run", file])).code).toBe(0);
      const r = await main(["run", file, "--max-steps", "5"]);
      expect(r.code, show(r)).toBe(1);
      expect(r.err).toContain("LimitExceeded");
    },
    T,
  );

  it(
    "--max-depth 3 stops six nested calls; --max-depth 50 lets them finish",
    async () => {
      const proj = project();
      const file = proj.write("deep.vis", DEPTH_6);
      const r = await main(["run", file, "--max-depth", "3"]);
      expect(r.code, show(r)).toBe(1);
      expect(r.err).toContain("LimitExceeded");
      expect((await main(["run", file, "--max-depth", "50"])).code).toBe(0);
    },
    T,
  );

  it(
    "zero, negative and non-numeric values exit 2 before anything runs",
    async () => {
      const proj = project();
      const file = proj.write("thirty.vis", LOOP_30);
      for (const v of ["0", "-3", "x", "2.5"]) {
        expect((await main(["run", file, "--max-steps", v])).code, v).toBe(2);
        expect((await main(["run", file, "--max-depth", v])).code, v).toBe(2);
      }
      expect(existsSync(join(proj.root, ".ultron", "runs"))).toBe(false);
    },
    T,
  );
});

describe("T16 main: the checker hook for T03", () => {
  const ERR: CheckDiagnostic = {
    severity: "error",
    code: "unknown-name",
    message: "No such name Foo.",
    line: 3,
    column: 7,
  };
  const WARN: CheckDiagnostic = { severity: "warning", code: "style", message: "Consider a shorter name." };

  it(
    "check calls deps.check with the parsed module and the absolute file; its error exits 2 and is printed",
    async () => {
      const proj = project();
      const file = proj.write("sub dir/hello.vis", helloSource());
      const calls: { ast: unknown; file: string }[] = [];
      const r = await main(["check", "sub dir/hello.vis"], {
        deps: {
          check: (ast, f) => {
            calls.push({ ast, file: f });
            return [ERR];
          },
        },
      });
      expect(r.code, show(r)).toBe(2);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.file.toLowerCase()).toBe(file.toLowerCase());
      const ast = calls[0]?.ast as { decls?: { name?: string }[] } | undefined;
      const decls = ast?.decls ?? [];
      expect(decls.map((d) => d.name)).toContain("Summarizer");
      const all = `${r.out}${r.err}`;
      expect(all).toContain("unknown-name");
      expect(all).toContain("No such name Foo.");
      expect(all).toMatch(/hello\.vis:3:7: error: /);
    },
    T,
  );

  it(
    "a warning is printed but check exits 0",
    async () => {
      const proj = project();
      const file = proj.write("hello.vis", helloSource());
      const r = await main(["check", file], { deps: { check: () => [WARN] } });
      expect(r.code, show(r)).toBe(0);
      expect(`${r.out}${r.err}`).toContain("Consider a shorter name.");
    },
    T,
  );

  it(
    "a checker error also stops build (no program.json) and run (no driver, no run dir)",
    async () => {
      const proj = project();
      const file = proj.write("hello.vis", helloSource());
      const b = await main(["build", file], { deps: { check: () => [ERR] } });
      expect(b.code, show(b)).toBe(2);
      expect(existsSync(join(proj.root, ".ultron", "build", "program.json"))).toBe(false);
      const fx = proj.fixtures("fx", HELLO_FIXTURES);
      const r = await main(["run", file, "--arg", "file=x", "--driver", "fake", "--fixtures", fx], {
        deps: { check: () => [ERR] },
      });
      expect(r.code, show(r)).toBe(2);
      expect(existsSync(join(proj.root, ".ultron", "runs"))).toBe(false);
      expect(objectDirs(proj.root, "Summarizer")).toEqual([]);
    },
    T,
  );

  it(
    "the checker is not called on a file with parse errors; compile errors still exit 2 without a checker",
    async () => {
      const proj = project();
      const semi = proj.write(
        "semi.vis",
        readFileSync(join(REPO, "tests", "fixtures", "bad", "syntax-semicolon.vis"), "utf8"),
      );
      let called = 0;
      const r = await main(["check", semi], {
        deps: {
          check: () => {
            called++;
            return [];
          },
        },
      });
      expect(r.code).toBe(2);
      expect(called).toBe(0);
      const two = proj.write("two.vis", TWO_PROGRAMS);
      expect((await main(["check", two])).code).toBe(2);
    },
    T,
  );
});

describe("T16 main: ultron resume calls the injected T12 resume", () => {
  /** A real paused run (HumanGate at EOF) so the run dir is whatever `ultron run` writes. */
  async function pausedRun(proj: Project): Promise<string> {
    writeDoc(proj.root, DOC_REF);
    const file = proj.write("gated.vis", GATED);
    const r = await main(["run", file, "--arg", `doc=${DOC_REF}`]);
    expect(r.code, show(r)).toBe(75);
    const id = runIdOf(r.out);
    expect(id, show(r)).toBeDefined();
    expect(`${r.out}${r.err}`).toContain(`ultron resume ${id}`);
    return id as string;
  }

  function spy(outcome: () => Promise<ResumeOutcome>) {
    const calls: ResumeRequest[] = [];
    const resume = (req: ResumeRequest) => {
      calls.push(req);
      return outcome();
    };
    return { calls, resume };
  }

  it(
    "passes the run id, root, run dir, binds, allowApiKey and a session runner; a clean finish exits 0",
    async () => {
      const proj = project();
      const id = await pausedRun(proj);
      const fx = proj.fixtures("fx", HELLO_FIXTURES);
      const s = spy(async () => ({ value: { verdict: "approve", comment: "ok" }, escalations: [] }));
      const r = await main(
        ["resume", id, "--driver", "fake", "--fixtures", fx, "--bind", "Gate=AutoGate", "--allow-api-key"],
        { deps: { resume: s.resume } },
      );
      expect(r.code, show(r)).toBe(0);
      expect(s.calls).toHaveLength(1);
      const req = s.calls[0] as ResumeRequest;
      expect(req.runId).toBe(id);
      expect(req.root).toBe(proj.root);
      expect(req.runDir).toBe(join(proj.root, ".ultron", "runs", id));
      expect(req.binds).toEqual({ Gate: "AutoGate" });
      expect(req.allowApiKey).toBe(true);
      expect(typeof req.runner?.call).toBe("function");
      expect(resultOf(r.out)).toEqual({ verdict: "approve", comment: "ok" });
      expect(r.sdkCalls).toEqual([]);
    },
    T,
  );

  it(
    "maps the resume outcome to exit codes: escalations 3, UsageLimit 75, GatePaused 75, ProgramError 1",
    async () => {
      const proj = project();
      const id = await pausedRun(proj);
      const path = join(proj.root, ".ultron", "runs", id, "escalations", "E1.md");
      const cases: [string, () => Promise<ResumeOutcome>, number][] = [
        ["escalations", async () => ({ value: null, escalations: [{ id: "E1", path }] }), 3],
        ["UsageLimit", () => Promise.reject(new UltronError("UsageLimit", "limit reached")), 75],
        ["GatePaused", () => Promise.reject(new GatePaused(DOC_REF, "Ship it?", "the owner quit")), 75],
        [
          "GatePaused wrapped as Internal (as runProgram's asUltron does)",
          () =>
            Promise.reject(
              new UltronError("Internal", "Internal failure: Gate paused", [], {
                cause: new GatePaused(DOC_REF, undefined, "stdin ended"),
              }),
            ),
          75,
        ],
        ["ProgramError", () => Promise.reject(new UltronError("ProgramError", "bad program")), 1],
        ["LimitExceeded", () => Promise.reject(new UltronError("LimitExceeded", "too many steps")), 1],
        ["a plain Error", () => Promise.reject(new Error("journal is corrupt")), 1],
      ];
      for (const [name, outcome, code] of cases) {
        const s = spy(outcome);
        const r = await main(["resume", id], { deps: { resume: s.resume } });
        expect(r.code, `${name}\n${show(r)}`).toBe(code);
        expect(s.calls, name).toHaveLength(1);
        if (code === 3) expect(r.out).toMatch(/^escalation: E1\b/m);
      }
    },
    T,
  );

  it(
    "an unknown run id or an unsafe one never calls resume",
    async () => {
      project();
      const s = spy(async () => ({ value: null, escalations: [] }));
      expect((await main(["resume", "r-missing"], { deps: { resume: s.resume } })).code).toBe(1);
      expect((await main(["resume", "../etc"], { deps: { resume: s.resume } })).code).toBe(2);
      expect(s.calls).toEqual([]);
    },
    T,
  );
});

describe("T16 main: plain text even on a TTY", () => {
  it(
    "isTTY streams and FORCE_COLOR still get no ANSI or control characters",
    async () => {
      const proj = project();
      const file = proj.write("hello.vis", helloSource());
      const semi = proj.write(
        "semi.vis",
        readFileSync(join(REPO, "tests", "fixtures", "bad", "syntax-semicolon.vis"), "utf8"),
      );
      const env = { FORCE_COLOR: "3", TERM: "xterm-256color" };
      const d = helloDriver();
      const runs = [
        await main(["check", semi], { tty: true, env }),
        await main(["frob"], { tty: true, env }),
        await main(["run", file, "--arg", "file=file:///doc.md"], { tty: true, env, deps: { sdkDriver: () => d } }),
      ];
      expect(runs.map((r) => r.code)).toEqual([2, 2, 0]);
      for (const r of runs) {
        expect(controlChars(r.out), show(r)).toEqual([]);
        expect(controlChars(r.err), show(r)).toEqual([]);
      }
    },
    T,
  );
});

describe("T16 main never throws", () => {
  it(
    "odd argv values return an exit code instead of rejecting",
    async () => {
      project();
      for (const argv of [[""], ["run", ""], ["check", "\0"], ["--"], ["run", "--arg"], ["resume", ""]]) {
        const r = await main(argv);
        expect([1, 2], JSON.stringify(argv)).toContain(r.code);
      }
    },
    T,
  );
});
