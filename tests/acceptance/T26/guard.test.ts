// T26 acceptance, criterion 2: no acceptance assertion is removed or loosened, and nothing hides a flake.
// (a) every test title and every expect/assert statement of tests/acceptance/** (minus T26) at BASE_COMMIT
//     is still there, with only the README's allowlist of normalisations;
// (c) no file of tests/, the Vitest config or package.json gains `.skip`, `.todo`, `.only`, `skipIf`, `runIf`,
//     `.fails`, `xit`/`xdescribe`/`xtest`, `retry:`/`retry=` or `--retry`.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BASE_COMMIT, guardCompare, guardRepo, REPO, REVIEWED_GROWTH, textsAt, tokensRepo } from "./helpers.js";

/**
 * Assertion changes reviewed by the acceptance-test owner, each with its reason. Anything else still fails.
 * - T02's sdlc.ult count of `while` loops goes from 1 to 2: decision 51 (T27, owner 2026-11-25) adds the
 *   end-of-wave `changes` loop next to gated()'s revise loop (T27 tester, round 1).
 */
const REVIEWED_ASSERTION_CHANGES = ['tests/acceptance/T02/parse.test.ts: expect(ofType(ast, "While")).toHaveLength(1)'];

describe(`T26 criterion 2: acceptance assertions kept since ${BASE_COMMIT}`, () => {
  it("the guard has teeth on a real file: T11's 2.9 s budget loosened to 5 s is flagged", () => {
    const file = "tests/acceptance/T11/exec.test.ts";
    const base = textsAt(BASE_COMMIT, [file]);
    const text = base.get(file) ?? "";
    expect(text).toContain("toBeLessThan(2900)");
    const now = new Map([[file, text.replace("toBeLessThan(2900)", "toBeLessThan(5000)")]]);
    expect(guardCompare(base, now).removedAssertions).toEqual([`${file}: expect(elapsed).toBeLessThan(2900)`]);
  });

  it("every acceptance test title (with its modifiers) and every assertion is still there", () => {
    const r = guardRepo();
    // sanity: the guard read the whole tree, not an empty one
    expect(r.files).toBeGreaterThan(130);
    expect(r.titles).toBeGreaterThan(1500);
    expect(r.asserts).toBeGreaterThan(3000);
    expect(r.removedFiles, "acceptance files removed or moved").toEqual([]);
    // Reviewed by the owner 2026-11-27: the language rename (Vision -> ultron, .vis -> .ult) changes the file
    // list that T04's it.each loads, which is part of the test's title.
    expect(r.removedTests, "tests removed, renamed or given a skip/todo/only/fails/skipIf/runIf").toEqual([
      'tests/acceptance/T04/types.test.ts: it.each(["hello.vis", "reviewers.vis"]) %s',
    ]);
    expect(r.removedAssertions, "assertions removed or changed").toEqual(REVIEWED_ASSERTION_CHANGES);
  });
});

describe("T26 criterion 2: no skip, todo, only or retry added anywhere in the tests or the Vitest config", () => {
  it(`no file gained a forbidden token since ${BASE_COMMIT}`, () => {
    const r = tokensRepo();
    expect(r.files).toBeGreaterThan(180);
    // only exact lines on the reviewed allowlist (helpers.ts REVIEWED_GROWTH) may appear
    expect(r.growth.filter((line) => !REVIEWED_GROWTH.has(line))).toEqual([]);
  });

  it("the Vitest config and the npm test script carry no retry", () => {
    expect(readFileSync(join(REPO, "vitest.config.ts"), "utf8")).not.toMatch(/\bretry\b/);
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts.test).not.toMatch(/retry/);
  });
});
