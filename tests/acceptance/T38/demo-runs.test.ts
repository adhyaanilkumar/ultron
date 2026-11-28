// T38 criteria 1 and 4 (runs): offline runs of the demo with the developer's fixture sets and scripted gate answers.
// Written by the independent tester before any T38 code exists; developers never edit tests/acceptance/T38/.
// The contract is in the header of helpers.ts. Every run: cwd = a fresh copy of examples/demo (path with spaces),
// `--driver fake`, T16's clean env. Titles carry the round-1 attack kind.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  APPROVE,
  type Copy,
  changed,
  classOf,
  codeKeys,
  demoRun,
  denyLines,
  dropClass,
  execEntries,
  fixturesOf,
  flat,
  isInside,
  journal,
  makeCopy,
  nodeTest,
  objectDirs,
  PROGRAM,
  prepend,
  probe,
  probeFired,
  requestOf,
  resultLines,
  runIdOf,
  runLog,
  type SetName,
  show,
  snapshot,
  ultron,
  writeSet,
  writtenBy,
} from "./helpers.js";

const T = 200_000;
let copies: Copy[] = [];
afterEach(() => {
  for (const c of copies) c.cleanup();
  copies = [];
});
function copy(): Copy {
  const c = makeCopy();
  copies.push(c);
  return c;
}

const planCallKeys = (c: Copy, set: SetName) =>
  Object.keys(fixturesOf(set, c.demo)).filter((k) => classOf(k) === "Planner" && !k.endsWith(".init"));

function verdictPrompts(stdout: string): number {
  return (stdout.match(/^Verdict: /gm) ?? []).length;
}

function result(stdout: string): Record<string, unknown> {
  const all = resultLines(stdout);
  if (all.length !== 1) throw new Error(`expected one result: line, found ${all.length}:\n${stdout}`);
  const v = JSON.parse(all[0] as string) as unknown;
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error(`result is not an object: ${all[0]}`);
  return v as Record<string, unknown>;
}

describe("T38 offline demo: approve", () => {
  it(
    "[consumer] pass set + approve: exit 0, real files, node --test passes, result {spec, files, tests}, no deny",
    async () => {
      const c = copy();
      const before = snapshot(c.base);
      const r = await demoRun(c, "fixtures/pass", requestOf("pass", c.demo), APPROVE);
      expect(r.code, show(r)).toBe(0);
      const runId = runIdOf(r.stdout) as string;
      expect(runId, show(r)).toBeDefined();
      expect(verdictPrompts(r.stdout), show(r)).toBe(1);

      // the files the fixtures write are real files with the fixture content, inside project/
      const fx = fixturesOf("pass", c.demo);
      const proj = join(c.demo, "project");
      const written = new Map([...writtenBy(fx, "Tester", c.demo), ...writtenBy(fx, "Developer", c.demo)]);
      expect(written.size).toBeGreaterThanOrEqual(2);
      for (const [rel, contents] of written) {
        const abs = join(proj, ...rel.split("/"));
        expect(existsSync(abs), rel).toBe(true);
        expect(contents).toContain(readFileSync(abs, "utf8"));
      }
      // the runtime's own check, repeated here: the Tester's tests pass against the Developer's code
      const t = nodeTest(proj);
      expect(t.code, t.out).toBe(0);
      expect(t.pass).toBeGreaterThanOrEqual(1);
      expect(t.fail).toBe(0);

      // the result line: spec, files written, the runtime's test outcome
      const res = result(r.stdout);
      expect(typeof res.spec, JSON.stringify(res)).toBe("string");
      expect(String(res.spec).trim()).not.toBe("");
      const files = flat(res.files);
      expect(files.length, JSON.stringify(res)).toBeGreaterThanOrEqual(written.size);
      for (const f of files) {
        expect(typeof f, JSON.stringify(res.files)).toBe("string");
        expect(f as string).not.toMatch(/\\/);
        expect(existsSync(join(proj, ...(f as string).split("/"))), `result names ${f}`).toBe(true);
      }
      for (const rel of written.keys()) expect(files, `result.files names ${rel}`).toContain(rel);
      const tests = res.tests as Record<string, unknown>;
      expect(tests?.passed, JSON.stringify(res)).toBe(true);
      expect(tests?.exitCode, JSON.stringify(res)).toBe(0);

      // the runtime ran node --test itself, and every run of it passed
      const ex = execEntries(journal(c, runId));
      expect(ex.length).toBeGreaterThanOrEqual(1);
      for (const e of ex) expect(e.exitCode).toBe(0);
      // criterion 2's offline twin: no deny line in run.log
      expect(denyLines(runLog(c, runId))).toEqual([]);

      // criterion 4: nothing written outside the demo folder; inside it only .agents/, .ultron/ and project/
      const after = snapshot(c.base);
      const diff = changed(before, after);
      expect(diff.filter((p) => !isInside(p, c.demo))).toEqual([]);
      const allowed = [".agents", ".ultron", "project"].map((d) => join(c.demo, d));
      expect(diff.filter((p) => !allowed.some((a) => isInside(p, a)))).toEqual([]);
    },
    T,
  );

  it(
    "[consumer] the gate shows the spec: a line between File: and Verdict: is text of the spec file",
    async () => {
      const c = copy();
      const r = await demoRun(c, "fixtures/pass", requestOf("pass", c.demo), APPROVE);
      expect(r.code, show(r)).toBe(0);
      const lines = r.stdout.split(/\r?\n/);
      const fileAt = lines.findIndex((l) => /^\s+File:\s+/.test(l));
      const verdictAt = lines.findIndex((l, i) => i > fileAt && /^Verdict: /.test(l));
      expect(fileAt, show(r)).toBeGreaterThanOrEqual(0);
      const file = (lines[fileAt] as string).replace(/^\s+File:\s+/, "").trim();
      expect(existsSync(file), file).toBe(true);
      const spec = readFileSync(file, "utf8");
      const shown = lines
        .slice(fileAt + 1, verdictAt)
        .map((l) => l.trim().replace(/^-\s+/, ""))
        .filter((l) => l.length >= 8 && !/^(Notes|Question):?/.test(l));
      expect(
        shown.some((l) => spec.includes(l)),
        `none of these gate lines is in the spec file:\n${shown.join("\n")}\n--- spec\n${spec}`,
      ).toBe(true);
    },
    T,
  );

  it(
    "[repeated] the second request type (edge-case set) also finishes offline: exit 0, its tests pass",
    async () => {
      const c = copy();
      const r = await demoRun(c, "fixtures/edge-case", requestOf("edge-case", c.demo), APPROVE);
      expect(r.code, show(r)).toBe(0);
      const t = nodeTest(join(c.demo, "project"));
      expect(t.code, t.out).toBe(0);
      expect(t.pass).toBeGreaterThanOrEqual(2);
      expect((result(r.stdout).tests as { passed?: unknown }).passed).toBe(true);
    },
    T,
  );

  it(
    "[wrong type] a word that is not a verdict is asked again, then approve goes on",
    async () => {
      const c = copy();
      const r = await demoRun(c, "fixtures/pass", requestOf("pass", c.demo), `maybe\n${APPROVE}`);
      expect(r.code, show(r)).toBe(0);
      expect(r.stdout).toMatch(/Not a verdict/);
    },
    T,
  );

  it(
    "[nested] a request with quotes, braces, template marks and non-ASCII text runs like any other",
    async () => {
      const c = copy();
      const odd = `a "slugify" {x: 1} function {{comment}} {{self}} for caf${String.fromCodePoint(0xe9)} names`;
      const r = await demoRun(c, "fixtures/pass", odd, APPROVE);
      expect(r.code, show(r)).toBe(0);
      expect(nodeTest(join(c.demo, "project")).code).toBe(0);
    },
    T,
  );

  it(
    "[missing] no --arg request: an error naming `request`, nothing run",
    async () => {
      const c = copy();
      const r = await ultron(c, ["run", PROGRAM, "--driver", "fake", "--fixtures", "fixtures/pass"], APPROVE);
      expect([1, 2], show(r)).toContain(r.code);
      expect(r.stderr, show(r)).toMatch(/request/);
      expect(objectDirs(c.demo, "Planner")).toEqual([]);
    },
    T,
  );
});

describe("T38 offline demo: reject and changes", () => {
  it(
    "[consumer] reject ends cleanly: exit 0 or 1, says rejected, no stack trace, no Tester/Developer, no code",
    async () => {
      const c = copy();
      const proj = join(c.demo, "project");
      const before = snapshot(proj);
      const r = await demoRun(c, "fixtures/pass", requestOf("pass", c.demo), "reject\nnot what I meant\n");
      expect([0, 1], show(r)).toContain(r.code);
      expect(`${r.stdout}\n${r.stderr}`, show(r)).toMatch(/reject/i);
      expect(r.stderr, show(r)).not.toMatch(/^\s+at .+:\d+:\d+\)?$/m);
      expect(objectDirs(c.demo, "Tester")).toEqual([]);
      expect(objectDirs(c.demo, "Developer")).toEqual([]);
      expect(changed(before, snapshot(proj))).toEqual([]);
      for (const l of resultLines(r.stdout)) expect(l).not.toMatch(/"passed"\s*:\s*true/);
    },
    T,
  );

  it(
    "[consumer] changes + comment loops back to the Planner with the comment in its prompt, then approve",
    async () => {
      const c = copy();
      const comment = "T38-COMMENT-k4v: also strip accents";
      let fx = fixturesOf("pass", c.demo);
      for (const k of planCallKeys(c, "pass")) fx = prepend(fx, k, [probe("comment", "T38-COMMENT-k4v")]);
      const rel = writeSet(c, "fixtures/t38-changes", fx);
      const r = await demoRun(c, rel, requestOf("pass", c.demo), `changes\n${comment}\n${APPROVE}`);
      expect(r.code, show(r)).toBe(0);
      expect(verdictPrompts(r.stdout), show(r)).toBe(2);
      const runId = runIdOf(r.stdout) as string;
      const planner = journal(c, runId).filter((e) => e.kind === "call" && classOf(e.key) === "Planner");
      expect(planner.length, "the Planner is called again after `changes`").toBeGreaterThanOrEqual(2);
      expect(probeFired(c.demo, "Planner", "comment"), "the comment reached a Planner prompt").toBe(true);
      expect(nodeTest(join(c.demo, "project")).code).toBe(0);
    },
    T,
  );

  it(
    "[repeated] two `changes` in a row: both comments reach the Planner, three gate questions, then it builds",
    async () => {
      const c = copy();
      let fx = fixturesOf("pass", c.demo);
      for (const k of planCallKeys(c, "pass")) {
        fx = prepend(fx, k, [probe("first", "T38-FIRST-p1"), probe("second", "T38-SECOND-p2")]);
      }
      const rel = writeSet(c, "fixtures/t38-changes2", fx);
      const input = `changes\nT38-FIRST-p1 shorter\nchanges\nT38-SECOND-p2 add an example\n${APPROVE}`;
      const r = await demoRun(c, rel, requestOf("pass", c.demo), input);
      expect(r.code, show(r)).toBe(0);
      expect(verdictPrompts(r.stdout), show(r)).toBe(3);
      expect(probeFired(c.demo, "Planner", "first")).toBe(true);
      expect(probeFired(c.demo, "Planner", "second")).toBe(true);
    },
    T,
  );
});

describe("T38 offline demo: retries decided by the runtime", () => {
  it(
    "[consumer] fail-then-fix: a failing node --test round, then a passing one; exit 0, at most 3 rounds",
    async () => {
      const c = copy();
      const r = await demoRun(c, "fixtures/fail-then-fix", requestOf("fail-then-fix", c.demo), APPROVE);
      expect(r.code, show(r)).toBe(0);
      const ex = execEntries(journal(c, runIdOf(r.stdout) as string));
      expect(ex.length, JSON.stringify(ex)).toBeGreaterThanOrEqual(2);
      expect(ex.length, JSON.stringify(ex)).toBeLessThanOrEqual(3);
      expect(ex[0]?.exitCode, JSON.stringify(ex)).not.toBe(0);
      expect(ex[ex.length - 1]?.exitCode, JSON.stringify(ex)).toBe(0);
      expect(nodeTest(join(c.demo, "project")).code).toBe(0);
      expect((result(r.stdout).tests as { passed?: unknown }).passed).toBe(true);
    },
    T,
  );

  it(
    "[indirection] the failure TEXT of node --test (its assertion message) reaches the next Developer prompt",
    async () => {
      const c = copy();
      const MARK = "T38-FAILMARK-q7z";
      const base = fixturesOf("pass", c.demo);
      const testerKey = Object.keys(base).find(
        (k) => classOf(k) === "Tester" && writtenBy({ [k]: base[k] ?? [] }, "Tester", c.demo).size > 0,
      ) as string;
      const [code] = codeKeys(base, c.demo);
      expect(testerKey).toBeDefined();
      expect(code).toBeDefined();
      const markerTest = [
        'import { test } from "node:test";',
        'import assert from "node:assert/strict";',
        'import { existsSync } from "node:fs";',
        'test("t38 marker: the fix file exists", () => {',
        `  assert.ok(existsSync(new URL("../src/t38-fixed.js", import.meta.url)), "${MARK}");`,
        "});",
        "",
      ].join("\n");
      let fx = prepend(
        base,
        testerKey,
        [{ tool: "Write", input: { file_path: "../../../project/test/t38-marker.test.js", content: markerTest } }],
        0,
      );
      const fix = [
        { tool: "Write", input: { file_path: "../../../project/src/t38-fixed.js", content: "export {};\n" } },
        probe("failure", MARK),
      ];
      fx = prepend(fx, code as string, fix, 1);
      fx = prepend(fx, code as string, fix, 2);
      const rel = writeSet(c, "fixtures/t38-failtext", fx);
      const r = await demoRun(c, rel, requestOf("pass", c.demo), APPROVE);
      expect(r.code, show(r)).toBe(0);
      const ex = execEntries(journal(c, runIdOf(r.stdout) as string));
      expect(ex[0]?.exitCode, "round 1 fails on the marker test").not.toBe(0);
      expect(
        probeFired(c.demo, "Developer", "failure"),
        `the assertion message ${MARK} printed by node --test never reached a Developer prompt (a log path is not the failure text)`,
      ).toBe(true);
    },
    T,
  );
});

describe("T38 offline demo: resume after a gate pause", () => {
  it(
    "[consumer] quit at the gate: exit 75 and the resume line; resume with approve finishes on the same run",
    async () => {
      const c = copy();
      const r1 = await demoRun(c, "fixtures/pass", requestOf("pass", c.demo), "quit\n");
      expect(r1.code, show(r1)).toBe(75);
      const runId = runIdOf(r1.stdout) as string;
      expect(`${r1.stdout}${r1.stderr}`).toContain(`ultron resume ${runId}`);
      expect(objectDirs(c.demo, "Developer")).toEqual([]);
      // the Planner already ran: without its fixtures a second Planner call would fail the run
      const rel = writeSet(c, "fixtures/t38-resume", dropClass(fixturesOf("pass", c.demo), "Planner"));
      const r2 = await ultron(c, ["resume", runId, "--driver", "fake", "--fixtures", rel], APPROVE);
      expect(r2.code, show(r2)).toBe(0);
      expect(runIdOf(r2.stdout), show(r2)).toBe(runId);
      expect(objectDirs(c.demo, "Planner").length).toBe(1);
      expect(nodeTest(join(c.demo, "project")).code).toBe(0);
      expect(r2.stdout).not.toMatch(/^Verdict: [\s\S]*^Verdict: /m);
    },
    T,
  );
});
