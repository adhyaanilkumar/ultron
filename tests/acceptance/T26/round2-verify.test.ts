// T26 round 2 verification (tester). The owner merged T17 into the T26 branch and approved two changes:
// the process group runs 2 files at a time, and the stability check runs only in `npm run test:stress`.
// - From where T26 started (c6e59d4) to now, the only guard findings are T17's own, reviewed under T17;
//   the T26 developer changed nothing else (guard.test.ts checks the rest against the T17 merge, 2e4f95d).
// - `npm test` and `npm run test:stress` between them run every test file exactly once.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BASE_COMMIT,
  blankComments,
  countTokens,
  guardRepo,
  listTree,
  PROCESS_HEAVY,
  REPO,
  REVIEWED_GROWTH,
  START_COMMIT,
  textsAt,
  tokensRepo,
} from "./helpers.js";

const inChild = process.env.T26_CHILD === "1";

describe(`T26 round 2: since ${START_COMMIT}, only T17's reviewed test changes`, () => {
  it("the guard from the start commit flags exactly the T16 resume test that T17 rewrote (81e0369)", () => {
    const r = guardRepo(REPO, START_COMMIT);
    expect(r.removedFiles).toEqual([]);
    // Reviewed by the owner 2026-11-27: the language rename (Vision -> ultron, .vis -> .ult, vis:// -> ult://); every line differs from its old form only by those substitutions.
    expect(r.removedTests).toEqual([
      // T39: Node 22 minimum, owner decision 2026-11-28 (the old titles named Node 20)
      "tests/acceptance/T01/scaffold.test.ts: describe T01 scaffold: npm, ESM, Node 20+, toolchain",
      "tests/acceptance/T01/scaffold.test.ts: it is ESM with engines node >=20",
      'tests/acceptance/T04/round1-verify.test.ts: it.each([ "vis://Planner/p1/public/../private/secret.md", "vis://Planner/p1/public/a/../../private/secret.md", "vis://Planner/../public/spec.md", "vis://Planner/./public/spec.md", "vis://Planner/p1/public/..", "vis://Planner/p1/public/a/..", ]) rejects %s',
      `tests/acceptance/T04/round2-verify.test.ts: it.each([ "VIS://Planner/p1/public/a.md", "vis://Planner/p1/PUBLIC/a.md", "vis://Planner/p1/public/%2e%2e/private/a.md", "vis://Planner/p1/public/..%2fprivate/a.md", "vis://Planner/p1/public/..\\\\private\\\\a.md", "vis://Planner/p1/public//a.md", "vis://Planner/p1/public/a.md/", \`vis://Planner/p1/public/a\${String.fromCodePoint(0x3000)}/b.md\`, "vis://Planner/p1/public/a\\nb.md", " vis://Planner/p1/public/a.md", "vis://Pl/anner/p1/public/a.md", ]) rejects %j`,
      'tests/acceptance/T04/round2-verify.test.ts: it.each([ "vis://Planner/p1/public/notes/résumé.md", "vis://Planner/p1/protected/.hidden", "vis://Planner/p1/private/a/...b", "vis://pkg.sub.Planner/p-1_x/public/a.md", ]) accepts %j',
      'tests/acceptance/T04/types.test.ts: it.each(["hello.vis", "reviewers.vis"]) %s',
      'tests/acceptance/T11/round2-verify.test.ts: it.each([ "vis://Doer/d1/public/../private/x.md", "vis://Doer/d1/public/./x.md", "vis://Doer/d1/public//x.md", "vis://Doer/d1/public/a\\\\b.md", "vis://Doer/d1/public/a%2e%2e.md", "vis://Doer/d1/public/a b.md", "vis://Doer/.d1/public/x.md", "vis://Doer/d1/secret/x.md", "vis://Doer/d1/public/", "vis://Doer/d1/public", "vis://1Doer/d1/public/x.md", "vis://t11..Doer/d1/public/x.md", "vis://Doer/d1/public/x.md\\n", "VIS://Doer/d1/public/x.md", "", ]) PROBE: refuses %j',
      "tests/acceptance/T16/round1-verify.test.ts: describe r1: resume without T12",
      "tests/acceptance/T16/round1-verify.test.ts: it the default resume exits 1 with a message, after a real paused run",
    ]);
    expect(r.removedAssertions).toEqual([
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
      // T37a: ULTRON_JIRA_SITE, owner decision 2026-11-28 (the shipped facts.yaml holds a placeholder site)
      "tests/acceptance/T15/escalation.test.ts: expect(new URL(c.url).host).toBe(facts.jira.site)",
      "tests/acceptance/T16/cli-main.test.ts: expect(all).toMatch(/hello\\.vis:3:7: error: /)",
      'tests/acceptance/T16/cli-process.test.ts: expect(Number(m?.[1]), "line 5 of the user\'s file, not of std/core.vis + file").toBe(5)',
      'tests/acceptance/T16/cli-process.test.ts: expect(r.stderr).toContain("no such.vis")',
      'tests/acceptance/T16/cli-process.test.ts: expect(r.stderr).toContain("adir.vis")',
      'tests/acceptance/T16/helpers-proof.test.ts: expect(backslashed("C:/a b/c.vis")).toBe("C:\\\\a b\\\\c.vis")',
      "tests/acceptance/T16/round1-verify.test.ts: expect(r.err).toMatch(/hello\\.vis:2:4: error: /)",
      "tests/acceptance/T16/round1-verify.test.ts: expect(r.code, shown(r)).toBe(1)",
      "tests/acceptance/T16/round1-verify.test.ts: expect(r.err).toMatch(/resum/i)",
      'tests/acceptance/T16/round2-verify.test.ts: expect(r.err).toContain("gone.vis")',
      "tests/acceptance/T16/round2-verify.test.ts: expect(r.err, shown(r)).toMatch(/bad lib\\.vis:4:\\d+: error: /)",
      "tests/acceptance/T16/round2-verify.test.ts: expect(r.err).not.toMatch(/main\\.vis:4:/)",
      'tests/acceptance/T25/decision-doc.test.ts: expect(d, "std/core.vis must declare `doc DecisionDoc`").toBeDefined()',
      `tests/acceptance/integration-w6/doc-refs.test.ts: expect(parseRef(\`vis://Doer/d1/public/\${seg}\`)).toBeUndefined()`,
      `tests/acceptance/integration-w6/doc-refs.test.ts: expect(parseRef(\`vis://Doer/d1/public/dir/\${seg}/x.md\`)).toBeUndefined()`,
      `tests/acceptance/integration-w6/doc-refs.test.ts: expect(parseRef(\`vis://Doer/\${id}/public/note.md\`)).toBeUndefined()`,
      `tests/acceptance/integration-w6/doc-refs.test.ts: expect(parseRef(\`vis://\${cls}/d1/public/note.md\`)).toBeUndefined()`,
      'tests/acceptance/integration-w6/doc-refs.test.ts: expect(parseRef("vis://Doer/d1/public/note.md")?.segments).toEqual(["note.md"])',
      'tests/acceptance/integration-w6/doc-refs.test.ts: expect(parseRef("vis://a.b.Doer/d-1_x/private/dir/v1.2.json")?.className).toBe("Doer")',
      'tests/acceptance/integration-w6/doc-refs.test.ts: expect(checkDocRef(OUTPUT, "vis://Doer/d1/public/note.md", root, schemas as never, new Validator())).toEqual([])',
    ]);
    // ...and that rewrite is already in the T17 merge, so it is T17's, not T26's.
    const atMerge = textsAt(BASE_COMMIT, ["tests/acceptance/T16/round1-verify.test.ts"]).get(
      "tests/acceptance/T16/round1-verify.test.ts",
    );
    expect(atMerge).toContain('describe("r1: the default resume is T12\'s (since T17)"');
  });

  it("the new tokens are T17's: two Windows-only runIf, a resolved todo in a comment, a node:test skip in a string", () => {
    expect(tokensRepo(REPO, START_COMMIT).growth.filter((line) => !REVIEWED_GROWTH.has(line))).toEqual([
      "tests/acceptance/T17/round1-verify.test.ts: runIf 0 -> 1",
      "tests/acceptance/T17/round2-verify.test.ts: .todo 0 -> 1",
      "tests/acceptance/T17/round2-verify.test.ts: runIf 0 -> 1",
      "tests/acceptance/T17/round3-verify.test.ts: .skip 0 -> 1",
    ]);
    const text = (f: string) => readFileSync(join(REPO, "tests/acceptance/T17", f), "utf8");
    // runIf only on Windows
    expect(text("round1-verify.test.ts")).toMatch(/\bit\.runIf\(WIN\)\(/);
    expect(text("round2-verify.test.ts")).toMatch(/\bit\.runIf\(WIN\)\(/);
    // no live todo: the only `.todo` is inside a comment
    const r2 = text("round2-verify.test.ts");
    expect(countTokens(r2).get(".todo")).toBe(1);
    expect(countTokens(blankComments(r2)).get(".todo")).toBeUndefined();
    // the `.skip` is `t.skip()` inside a node:test fixture string, not a Vitest skip
    const r3 = text("round3-verify.test.ts");
    expect(r3).toMatch(/`\$\{H\}test\("a", \(t\) => \{ t\.skip\(\); \}\);/);
    expect(r3).not.toMatch(/\b(it|test|describe)\.skip\b|ctx\.skip\(/);
  });

  it("the reviewed T19 runIf (allowlist, T19 tester round 4) are all Windows-only", () => {
    expect([...REVIEWED_GROWTH.keys()].every((k) => k.startsWith("tests/acceptance/T19/"))).toBe(true);
    for (const f of ["round1.test.ts", "round2.test.ts", "round3.test.ts", "round4-verify.test.ts"]) {
      const text = readFileSync(join(REPO, "tests/acceptance/T19", f), "utf8");
      const conds = [...text.matchAll(/\brunIf\(([^)]*)\)/g)].map((m) => (m[1] ?? "").trim());
      expect(conds.length, f).toBeGreaterThan(0);
      for (const c of conds) expect(['process.platform === "win32"', "win"], f).toContain(c);
      if (conds.includes("win")) expect(text, f).toMatch(/^const win = process\.platform === "win32";$/m);
    }
  });
});

function listFiles(args: string[]): string[] {
  const r = spawnSync(
    process.execPath,
    [join(REPO, "node_modules", "vitest", "vitest.mjs"), "list", "--filesOnly", "--json", ...args],
    { cwd: REPO, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, T26_CHILD: "1" } },
  );
  if (r.status !== 0) throw new Error(`vitest list failed: ${r.stderr.slice(-2000)}`);
  const root = `${REPO.split("\\").join("/")}/`;
  const listed = JSON.parse(r.stdout.slice(r.stdout.indexOf("["))) as Array<{ file: string }>;
  return listed.map((e) => e.file.split("\\").join("/").replace(root, "")).sort();
}

describe.skipIf(inChild)("T26 round 2: npm test and test:stress cover every file once", () => {
  it("the scripts select the projects, with no retry and no file filter", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts.test).toBe("vitest run --project process --project default");
    expect(pkg.scripts["test:stress"]).toBe("vitest run --project load");
  });

  it("npm test's projects hold every test file but the stability check; test:stress holds only that", () => {
    const fast = listFiles(["--project", "process", "--project", "default"]);
    const stress = listFiles(["--project", "load"]);
    const all = listTree(REPO, "tests").filter((f) => f.endsWith(".test.ts"));
    expect(stress).toEqual(["tests/acceptance/T26/stability.test.ts"]);
    expect(new Set(fast).size, "a file listed twice").toBe(fast.length);
    expect(fast).toEqual(all.filter((f) => f !== "tests/acceptance/T26/stability.test.ts"));
    // the fast guard stays in npm test
    for (const f of ["guard.test.ts", "helpers-proof.test.ts", "round1-verify.test.ts", "round2-verify.test.ts"])
      expect(fast).toContain(`tests/acceptance/T26/${f}`);
    for (const f of PROCESS_HEAVY) expect(fast).toContain(f);
  }, 180_000);
});
