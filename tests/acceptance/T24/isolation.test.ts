// T24 acceptance: build tests never touch shared generated files.
// Every child run happens in a throwaway copy of the repo (see helpers.ts), so this file never rebuilds the
// real src/language/generated/ or dist/ while the rest of the suite imports them.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  assertionLines,
  BASE_COMMIT,
  BUILD_CHECKS,
  BUILD_SUITES,
  baseText,
  describeDiff,
  diffSnapshots,
  failures,
  isClean,
  makeSandbox,
  REPO,
  runVitest,
  type Sandbox,
  snapshot,
  startReaders,
  statusOf,
} from "./helpers.js";

// Recursion guard: a child run started by these tests never starts more child runs.
const inChild = process.env.T24_CHILD === "1";
const stress = process.env.T24_STRESS === "1";
const stressRuns = Number(process.env.T24_STRESS_RUNS ?? "10");

const sandboxes: Sandbox[] = [];
afterAll(() => {
  for (const s of sandboxes) s.cleanup();
});
function sandbox(): Sandbox {
  const sb = makeSandbox();
  sandboxes.push(sb);
  return sb;
}

describe("T24: the T01/T02 build and lint tests keep their assertions", () => {
  for (const file of BUILD_SUITES) {
    it(`${file}: every it() title and expect() line of ${BASE_COMMIT} is still there`, () => {
      const base = assertionLines(baseText(file));
      const now = assertionLines(readFileSync(join(REPO, file), "utf8"));
      // T39: Node 22 minimum, owner decision 2026-11-28: T01's engines title and assertion name 22.22.2, not 20.
      const node22 = (x: string) =>
        x
          .replaceAll("is ESM with engines node >=20", "is ESM with engines node >=22.22.2")
          .replaceAll("toMatch(/^>=\\s*20/)", "toMatch(/^>=\\s*22\\.22\\.2$/)");
      for (const t of base.titles.map(node22)) expect(now.titles, `title removed: ${t}`).toContain(t);
      const left = [...now.expects];
      // Reviewed by the owner 2026-11-27: the language rename moved the grammar file, so the one expect line that
      // names it follows (src/language/vision.langium -> ultron.langium). Nothing else may change.
      const renamed = base.expects.map((x) =>
        node22(x.replaceAll("src/language/vision.langium", "src/language/ultron.langium")),
      );
      for (const e of renamed) {
        const i = left.indexOf(e);
        expect(i, `expect line removed or changed: ${e}`).toBeGreaterThanOrEqual(0);
        left.splice(i, 1);
      }
    });
  }

  it("the build/lint test titles are not skipped, todo or only'd in the source", () => {
    for (const file of BUILD_SUITES) {
      const text = readFileSync(join(REPO, file), "utf8");
      expect(text, file).not.toMatch(/\b(it|test|describe)\.(skip|todo|only|skipIf|runIf|fails)\b/);
      expect(text, file).not.toMatch(/\bx(it|describe)\(/);
    }
  });
});

describe.skipIf(inChild)("T24 criterion 2: no test writes inside the repo", () => {
  it("running the T01/T02 build and lint suites leaves every file of the repo copy unchanged (bytes and mtimes)", async () => {
    const sb = sandbox();
    const before = snapshot(sb.dir);
    const readers = startReaders(sb.dir);
    const run = await runVitest(sb.dir, [...BUILD_SUITES]);
    const seen = readers.stop();
    const after = snapshot(sb.dir);

    // The checks must have run and passed, so a red result here is about writes, not a broken build.
    for (const c of BUILD_CHECKS)
      expect(statusOf(run, c.file, c.title), `${c.file} > ${c.title}\n${failures(run).join("\n")}`).toBe("passed");
    expect(run.exitCode, failures(run).join("\n") || run.output.slice(-3000)).toBe(0);

    const diff = diffSnapshots(before, after);
    expect(isClean(diff), `the build/lint suites wrote into the repo:\n${describeDiff(diff)}`).toBe(true);
    expect(seen.events, `readers of the shared outputs saw (${seen.reads} reads)`).toEqual([]);
  }, 600_000);
});

describe.skipIf(inChild)("T24 criterion: every build and lint check still runs against the working tree", () => {
  it("an uncommitted type error and grammar error in the copy make all three build/lint checks fail", async () => {
    const sb = sandbox();
    const index = join(sb.dir, "src", "index.ts");
    writeFileSync(index, `${readFileSync(index, "utf8")}\nexport const t24Mutant: number = "not a number";\n`);
    const grammar = join(sb.dir, "src", "language", "ultron.langium");
    writeFileSync(grammar, `${readFileSync(grammar, "utf8")}\nthis is not langium ((( \n`);

    const run = await runVitest(sb.dir, [...BUILD_SUITES]);
    expect(run.exitCode, run.output.slice(-3000)).not.toBe(0);
    for (const c of BUILD_CHECKS) {
      const s = statusOf(run, c.file, c.title);
      // "missing" is only acceptable when the whole run failed (a failing globalSetup reports no tests).
      expect(["failed", "missing"], `${c.file} > ${c.title} was ${s}; a broken build must not pass or skip`).toContain(
        s,
      );
    }
  }, 600_000);
});

describe.skipIf(inChild || !stress)("T24 criterion 1 (stress, T24_STRESS=1): full runs in a row", () => {
  it(`${stressRuns} full test runs in a row pass, write nothing and never disturb readers`, async () => {
    const sb = sandbox();
    const problems: string[] = [];
    for (let i = 1; i <= stressRuns; i++) {
      const before = snapshot(sb.dir);
      const readers = startReaders(sb.dir);
      const run = await runVitest(sb.dir, ["--exclude", "tests/acceptance/T24/**"]);
      const seen = readers.stop();
      const diff = diffSnapshots(before, snapshot(sb.dir));
      if (run.exitCode !== 0) problems.push(`run ${i}: exit ${run.exitCode}\n  ${failures(run).join("\n  ")}`);
      if (!isClean(diff)) problems.push(`run ${i}: wrote into the repo:\n${describeDiff(diff)}`);
      if (seen.events.length) problems.push(`run ${i}: readers saw ${seen.events.join("; ")}`);
    }
    expect(problems, problems.join("\n")).toEqual([]);
  }, 7_200_000);
});
