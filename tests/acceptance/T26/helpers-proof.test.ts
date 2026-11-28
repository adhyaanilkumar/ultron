// T26 helper proofs: every helper the acceptance tests rely on, run on hand-made fixtures first
// (lessons T18-tester-2, T05-tester-2). These pass today and must keep passing.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertions,
  BASE_COMMIT,
  countTokens,
  filesAt,
  guardCompare,
  isCleanRun,
  isRegexStart,
  missing,
  PROCESS_HEAVY,
  REPO,
  type RunResult,
  runVitest,
  startLoad,
  testTitles,
  textsAt,
  tokenGrowth,
} from "./helpers.js";

const inChild = process.env.T26_CHILD === "1";

/**
 * CPU seconds a process has used so far. Windows: PowerShell. T39: Linux reads /proc/<pid>/stat (utime + stime in
 * clock ticks, 100 a second), macOS `ps -o time=` ([[dd-]hh:]mm:ss[.cc]); there is no PowerShell there.
 */
function cpuSeconds(pid: number): number {
  if (process.platform === "win32") {
    const r = spawnSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).CPU`], {
      encoding: "utf8",
    });
    return Number(r.stdout.trim());
  }
  if (process.platform === "linux") {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return (Number(f[11]) + Number(f[12])) / 100;
  }
  const r = spawnSync("ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8" });
  const [days, clock] = r.stdout.trim().includes("-") ? r.stdout.trim().split("-") : ["0", r.stdout.trim()];
  return (clock ?? "").split(":").reduce((s, part) => s * 60 + Number(part), Number(days) * 24);
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const BASE = `import { describe, expect, it } from "vitest";
// it("a commented-out test", () => {});
describe("group", () => {
  it("keeps its claim", async () => {
    const re = /it\\("not a test"/;
    expect(re.test("x")).toBe(false);
    expect(
      await run({ timeout: 1_000 }),
      "must settle",
    ).not.toBe("timeout");
  }, 10_000);
  it.each([1, 2])("case %s", (n) => {
    expect(n).toBeGreaterThan(0);
  });
  it(
    "a long title on its own line",
    () => {
      expect.poll(() => 1, { timeout: 2_000 }).toBe(1);
    },
  );
  it(\`template \${"title"}\`, () => {});
  for (const name of ["a", "b"]) it(name, () => assert.ok(name));
});
`;

const mutate = (from: string, to: string) => {
  if (!BASE.includes(from)) throw new Error(`fixture has no ${from}`);
  return BASE.replace(from, to);
};
const report = (now: string) =>
  guardCompare(new Map([["tests/acceptance/X/a.test.ts", BASE]]), new Map([["tests/acceptance/X/a.test.ts", now]]));

describe("T26 helpers: title and assertion extraction", () => {
  it("finds every test title, with modifiers, and ignores comments, strings in regexes and property calls", () => {
    expect(testTitles(BASE)).toEqual([
      "describe group",
      "it keeps its claim",
      "it.each([1, 2]) case %s",
      "it a long title on its own line",
      "it template $" + '{"title"}', // the template text, kept literally
      "it <expr> name",
    ]);
  });

  it("finds every assertion as a whole chain, squashed, with timeout values normalised", () => {
    expect(assertions(BASE)).toEqual([
      'expect(re.test("x")).toBe(false)',
      'expect(await run({timeout: N}), "must settle").not.toBe("timeout")',
      "expect(n).toBeGreaterThan(0)",
      "expect.poll(() => 1, {timeout: N}).toBe(1)",
      "assert.ok(name)",
    ]);
  });

  it("tells a regex literal from a division", () => {
    const t = "const a = b / c; const r = /x\\//g; f(/y/);";
    expect(isRegexStart(t, t.indexOf("/"))).toBe(false);
    expect(isRegexStart(t, t.indexOf("/x"))).toBe(true);
    expect(isRegexStart(t, t.indexOf("/y"))).toBe(true);
  });

  it("missing() is a multiset difference", () => {
    expect(missing(["a", "a", "b"], ["a", "b", "c"])).toEqual(["a"]);
    expect(missing(["a"], ["a", "a"])).toEqual([]);
  });
});

describe("T26 helpers: the guard accepts the allowlist", () => {
  const allowed: Array<[string, string]> = [
    ["unchanged", BASE],
    ["a test timeout argument", mutate("}, 10_000);", "}, 60_000);")],
    ["a timeout option inside an assertion", mutate("{ timeout: 2_000 }", "{ timeout: 20_000 }")],
    ["a timeout passed to the code under test", mutate("run({ timeout: 1_000 })", "run({ timeout: 5_000 })")],
    ["describe.sequential (grouping)", mutate('describe("group"', 'describe.sequential("group"')],
    ["it.concurrent (grouping)", mutate('it("keeps its claim"', 'it.concurrent("keeps its claim"')],
    ["a sleep replaced by a signal", mutate("const re =", "await waitForSignal(child);\n    const re =")],
    [
      "a cleanup helper",
      mutate('describe("group", () => {', 'describe("group", () => {\n  afterEach(() => removeTempDirWithRetry(dir));'),
    ],
    ["a new assertion", mutate("expect(n)", "expect(typeof n).toBe('number');\n    expect(n)")],
    [
      "reformatted lines",
      mutate('expect(re.test("x")).toBe(false);', 'expect(\n      re.test("x"),\n    ).toBe(false);'),
    ],
  ];
  for (const [name, now] of allowed)
    it(`allows: ${name}`, () => {
      const r = report(now);
      expect(r.removedTests).toEqual([]);
      expect(r.removedAssertions).toEqual([]);
      expect(r.removedFiles).toEqual([]);
    });
});

describe("T26 helpers: the guard catches weakening", () => {
  const tests: Array<[string, string]> = [
    ["it.skip", mutate('it("keeps its claim"', 'it.skip("keeps its claim"')],
    ["it.todo", mutate('it("keeps its claim"', 'it.todo("keeps its claim"')],
    ["it.skipIf", mutate('it("keeps its claim"', 'it.skipIf(process.platform === "win32")("keeps its claim"')],
    ["it.fails", mutate('it("keeps its claim"', 'it.fails("keeps its claim"')],
    ["a renamed test", mutate('"a long title on its own line"', '"a long title"')],
    ["a removed test", mutate("it(`template", "void (`template")],
    ["a changed each table", mutate("it.each([1, 2])", "it.each([1])")],
  ];
  for (const [name, now] of tests)
    it(`flags a test change: ${name}`, () => {
      expect(report(now).removedTests.length).toBeGreaterThan(0);
    });

  const asserts: Array<[string, string]> = [
    ["a looser bound", mutate("toBeGreaterThan(0)", "toBeGreaterThanOrEqual(0)")],
    ["a removed .not", mutate('.not.toBe("timeout")', '.toBe("timeout")')],
    ["a changed expected value", mutate("toBe(false)", "toBe(true)")],
    ["a deleted assertion", mutate("    expect(n).toBeGreaterThan(0);\n", "")],
    ["a commented-out assertion", mutate("    expect(n)", "    // expect(n)")],
    ["a changed timing budget", mutate("toBeGreaterThan(0)", "toBeGreaterThan(-1)")],
    ["a changed message", mutate('"must settle"', '"should settle"')],
    ["a changed assert", mutate("assert.ok(name)", "assert.ok(true)")],
  ];
  for (const [name, now] of asserts)
    it(`flags an assertion change: ${name}`, () => {
      expect(report(now).removedAssertions.length).toBeGreaterThan(0);
    });

  it("flags a removed or moved file", () => {
    const r = guardCompare(
      new Map([["tests/acceptance/X/a.test.ts", BASE]]),
      new Map([["tests/acceptance/Y/a.test.ts", BASE]]),
    );
    expect(r.removedFiles).toEqual(["tests/acceptance/X/a.test.ts"]);
  });
});

describe("T26 helpers: forbidden-token counter", () => {
  it("counts every forbidden token", () => {
    const t = `it.skip("a"); it.todo("b"); describe.only("c"); it.skipIf(x)("d"); it.runIf(y)("e"); it.fails("f");
xit("g"); xdescribe("h"); xtest("i"); export default { test: { retry: 2 } }; "vitest run --retry 3"; ctx.skip();`;
    expect(Object.fromEntries(countTokens(t))).toEqual({
      ".skip": 2,
      ".todo": 1,
      ".only": 1,
      skipIf: 1,
      runIf: 1,
      ".fails": 1,
      "xit/xdescribe/xtest": 3,
      "retry:": 1,
      "--retry": 1,
    });
  });

  it("flags growth per file, including new files, and ignores tokens that were already there", () => {
    const base = new Map([
      ["tests/a.test.ts", 'it.skip("old"); const p = { retry: `x` };'],
      ["vitest.config.ts", "export default {}"],
    ]);
    const now = new Map([
      ["tests/a.test.ts", 'it.skip("old"); const p = { retry: `x` };'],
      ["vitest.config.ts", "export default { test: { retry: 2 } }"],
      ["tests/b.test.ts", "it('x', (ctx) => ctx.skip())"],
      ["tests/acceptance/T26/x.test.ts", "it.skip('ignored: T26 itself')"],
    ]);
    expect(tokenGrowth(base, now)).toEqual(["tests/b.test.ts: .skip 0 -> 1", "vitest.config.ts: retry: 0 -> 1"]);
  });
});

describe("T26 helpers: reading the base commit", () => {
  it("every PROCESS_HEAVY file exists in this checkout", () => {
    for (const f of PROCESS_HEAVY) expect(existsSync(join(REPO, f)), f).toBe(true);
  });

  it(`git reads ${BASE_COMMIT}: T11's exec test is there and matches this checkout's history`, () => {
    const files = filesAt(BASE_COMMIT, "tests/acceptance");
    expect(files).toContain("tests/acceptance/T11/exec.test.ts");
    expect(files.length).toBeGreaterThan(150);
    const texts = textsAt(BASE_COMMIT, [
      "tests/acceptance/T11/exec.test.ts",
      "no/such/file.ts",
      "tests/acceptance/T25/tree-kill.test.ts",
    ]);
    expect([...texts.keys()]).toEqual(["tests/acceptance/T11/exec.test.ts", "tests/acceptance/T25/tree-kill.test.ts"]);
    expect(texts.get("tests/acceptance/T11/exec.test.ts")).toContain("the timeout kills the command");
    expect(assertions(texts.get("tests/acceptance/T11/exec.test.ts") ?? "")).toContain(
      "expect(elapsed).toBeLessThan(2900)",
    );
  });

  it("the real T11 exec file yields every title the plain grep finds", () => {
    const text = readFileSync(join(REPO, "tests/acceptance/T11/exec.test.ts"), "utf8");
    const grep = [...text.matchAll(/\bit\(\s*"/g)].length;
    expect(testTitles(text).filter((t) => t.startsWith("it ")).length).toBe(grep);
    const lines = text.split("\n").filter((l) => /\bexpect\(/.test(l) && !/^\s*\/\//.test(l)).length;
    expect(assertions(text).length).toBe(lines);
  });
});

describe.skipIf(inChild)("T26 helpers: child Vitest and the load generator", () => {
  it("a child run of a passing file is clean; a failing fixture is not", async () => {
    const ok = await runVitest(["tests/unit/smoke.test.ts"], 120_000);
    expect(isCleanRun(ok, 1), JSON.stringify(ok.failures)).toBe(true);
    const bad: RunResult = { ...ok, exitCode: 1 };
    expect(isCleanRun(bad, 1)).toBe(false);
    expect(isCleanRun({ ...ok, files: 0 }, 1)).toBe(false);
    expect(isCleanRun({ ...ok, failures: ["x"] }, 1)).toBe(false);
  }, 120_000);

  it("a child run reports a failing test with its name", async () => {
    // --root points the child at a fixture folder holding one deliberately failing test.
    const r = await runVitest(["--root", "tests/fixtures/t26"], 120_000);
    expect(r.exitCode).not.toBe(0);
    expect(r.failed).toBe(1);
    expect(r.failures.join("\n")).toContain("t26 fixture fails on purpose");
  }, 120_000);

  it("the load generator really burns CPU (2 spinners: well over 1 CPU-second in 1.5 s) and stops", async () => {
    const load = startLoad(2);
    expect(load.pid).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 1_500));
    const cpu = cpuSeconds(load.pid);
    await load.stop();
    expect(cpu, "CPU seconds used by the load process").toBeGreaterThan(1.2);
    expect(alive(load.pid)).toBe(false);
  }, 60_000);
});
