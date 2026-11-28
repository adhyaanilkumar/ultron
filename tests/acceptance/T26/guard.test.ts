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
// Reviewed by the owner 2026-11-27: the language rename (Vision -> ultron, .vis -> .ult, vis:// -> ult://); every line differs from its old form only by those substitutions.
const REVIEWED_ASSERTION_CHANGES = [
  // T39: Node 22 minimum, owner decision 2026-11-28 (now toMatch(/^>=\s*22\.22\.2$/))
  "tests/acceptance/T01/scaffold.test.ts: expect(pkg.engines?.node).toMatch(/^>=\\s*20/)",
  'tests/acceptance/T02/build.test.ts: expect(existsSync(join(root, "src/language/vision.langium"))).toBe(true)',
  'tests/acceptance/T02/build.test.ts: expect(git("ls-files", "--error-unmatch", "src/language/vision.langium").status).toBe(0)',
  'tests/acceptance/T02/parse.test.ts: expect((ast.imports as Node[]).map((i) => i.path)).toEqual(["std/sdlc.vis"])',
  'tests/acceptance/T02/parse.test.ts: expect(ofType(ast, "While")).toHaveLength(1)',
  'tests/acceptance/T02/parse.test.ts: expect((ast.imports as Node[])[0]?.path).toBe("lib/my types.vis")',
  'tests/acceptance/T05/compiler.test.ts: expect(subject["x-vision-ref"]).toBe("Doc")',
  'tests/acceptance/T05/compiler.test.ts: expect(checkIn({subject: "vis://Writer/w1/public/spec.md"})).toBe(true)',
  'tests/acceptance/T11/helpers-proof.test.ts: expect(r.structured).toBe("vis://Doer/d1/public/note.md")',
  'tests/acceptance/T11/round2-verify.test.ts: expect(parseRef("vis://a.b.Doer/d1/protected/dir/x.md")).toEqual({className: "Doer", qualified: "a.b.Doer", id: "d1", access: "protected", segments: ["dir", "x.md"]})',
  'tests/acceptance/T14/adversarial.test.ts: expect(w.approve(gate, {subject: "vis://Writer/w1/public/../private/secret.md"})).rejects.toThrow()',
  'tests/acceptance/T14/core.test.ts: expect(props.subject?.["x-vision-ref"]).toBe("Doc")',
  'tests/acceptance/T14/helpers-proof.test.ts: expect(input({subject: "vis://Writer/w1/public/../private/secret.md"})).toBe(false)',
  // T37a: ULTRON_JIRA_SITE, owner decision 2026-11-28 (now the env site when facts.yaml holds the placeholder)
  "tests/acceptance/T15/escalation.test.ts: expect(new URL(c.url).host).toBe(facts.jira.site)",
  "tests/acceptance/T16/cli-main.test.ts: expect(all).toMatch(/hello\\.vis:3:7: error: /)",
  'tests/acceptance/T16/cli-process.test.ts: expect(Number(m?.[1]), "line 5 of the user\'s file, not of std/core.vis + file").toBe(5)',
  'tests/acceptance/T16/cli-process.test.ts: expect(r.stderr).toContain("no such.vis")',
  'tests/acceptance/T16/cli-process.test.ts: expect(r.stderr).toContain("adir.vis")',
  'tests/acceptance/T16/helpers-proof.test.ts: expect(backslashed("C:/a b/c.vis")).toBe("C:\\\\a b\\\\c.vis")',
  "tests/acceptance/T16/round1-verify.test.ts: expect(r.err).toMatch(/hello\\.vis:2:4: error: /)",
  'tests/acceptance/T16/round2-verify.test.ts: expect(r.err).toContain("gone.vis")',
  "tests/acceptance/T16/round2-verify.test.ts: expect(r.err, shown(r)).toMatch(/bad lib\\.vis:4:\\d+: error: /)",
  "tests/acceptance/T16/round2-verify.test.ts: expect(r.err).not.toMatch(/main\\.vis:4:/)",
  'tests/acceptance/T17/helpers-proof.test.ts: expect(a.slice(0, 2)).toEqual(["run", "examples/sdlc/sdlc.vis"])',
  'tests/acceptance/T17/helpers-proof.test.ts: expect(readFileSync(join(copy.root, "std", "sdlc.vis"), "utf8")).toBe("// std\\n")',
  `tests/acceptance/T17/sdlc-sources.test.ts: expect(ir, \`agent \${c} in std/core.vis\`).toBeDefined()`,
  `tests/acceptance/T17/sdlc-sources.test.ts: expect(ir?.package, \`\${c} comes from std/core.vis\`).toBe("std")`,
  'tests/acceptance/T25/decision-doc.test.ts: expect(d, "std/core.vis must declare `doc DecisionDoc`").toBeDefined()',
  `tests/acceptance/integration-w6/doc-refs.test.ts: expect(parseRef(\`vis://Doer/d1/public/\${seg}\`)).toBeUndefined()`,
  `tests/acceptance/integration-w6/doc-refs.test.ts: expect(parseRef(\`vis://Doer/d1/public/dir/\${seg}/x.md\`)).toBeUndefined()`,
  `tests/acceptance/integration-w6/doc-refs.test.ts: expect(parseRef(\`vis://Doer/\${id}/public/note.md\`)).toBeUndefined()`,
  `tests/acceptance/integration-w6/doc-refs.test.ts: expect(parseRef(\`vis://\${cls}/d1/public/note.md\`)).toBeUndefined()`,
  'tests/acceptance/integration-w6/doc-refs.test.ts: expect(parseRef("vis://Doer/d1/public/note.md")?.segments).toEqual(["note.md"])',
  'tests/acceptance/integration-w6/doc-refs.test.ts: expect(parseRef("vis://a.b.Doer/d-1_x/private/dir/v1.2.json")?.className).toBe("Doer")',
  'tests/acceptance/integration-w6/doc-refs.test.ts: expect(checkDocRef(OUTPUT, "vis://Doer/d1/public/note.md", root, schemas as never, new Validator())).toEqual([])',
];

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
    // Reviewed by the owner 2026-11-27: the language rename (Vision -> ultron, .vis -> .ult, vis:// -> ult://); every line differs from its old form only by those substitutions.
    expect(r.removedTests, "tests removed, renamed or given a skip/todo/only/fails/skipIf/runIf").toEqual([
      // T39: Node 22 minimum, owner decision 2026-11-28 (the old titles named Node 20)
      "tests/acceptance/T01/scaffold.test.ts: describe T01 scaffold: npm, ESM, Node 20+, toolchain",
      "tests/acceptance/T01/scaffold.test.ts: it is ESM with engines node >=20",
      'tests/acceptance/T04/round1-verify.test.ts: it.each([ "vis://Planner/p1/public/../private/secret.md", "vis://Planner/p1/public/a/../../private/secret.md", "vis://Planner/../public/spec.md", "vis://Planner/./public/spec.md", "vis://Planner/p1/public/..", "vis://Planner/p1/public/a/..", ]) rejects %s',
      `tests/acceptance/T04/round2-verify.test.ts: it.each([ "VIS://Planner/p1/public/a.md", "vis://Planner/p1/PUBLIC/a.md", "vis://Planner/p1/public/%2e%2e/private/a.md", "vis://Planner/p1/public/..%2fprivate/a.md", "vis://Planner/p1/public/..\\\\private\\\\a.md", "vis://Planner/p1/public//a.md", "vis://Planner/p1/public/a.md/", \`vis://Planner/p1/public/a\${String.fromCodePoint(0x3000)}/b.md\`, "vis://Planner/p1/public/a\\nb.md", " vis://Planner/p1/public/a.md", "vis://Pl/anner/p1/public/a.md", ]) rejects %j`,
      'tests/acceptance/T04/round2-verify.test.ts: it.each([ "vis://Planner/p1/public/notes/résumé.md", "vis://Planner/p1/protected/.hidden", "vis://Planner/p1/private/a/...b", "vis://pkg.sub.Planner/p-1_x/public/a.md", ]) accepts %j',
      'tests/acceptance/T04/types.test.ts: it.each(["hello.vis", "reviewers.vis"]) %s',
      'tests/acceptance/T11/round2-verify.test.ts: it.each([ "vis://Doer/d1/public/../private/x.md", "vis://Doer/d1/public/./x.md", "vis://Doer/d1/public//x.md", "vis://Doer/d1/public/a\\\\b.md", "vis://Doer/d1/public/a%2e%2e.md", "vis://Doer/d1/public/a b.md", "vis://Doer/.d1/public/x.md", "vis://Doer/d1/secret/x.md", "vis://Doer/d1/public/", "vis://Doer/d1/public", "vis://1Doer/d1/public/x.md", "vis://t11..Doer/d1/public/x.md", "vis://Doer/d1/public/x.md\\n", "VIS://Doer/d1/public/x.md", "", ]) PROBE: refuses %j',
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
