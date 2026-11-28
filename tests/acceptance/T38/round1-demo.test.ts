// T38 round 1 verify: attacks on the demo's semantics after developer round 1 (78d6b4e): what the runtime counts as
// a test run (cwd project/test), gate answers, the escalation after 3 rounds, and template text in the failure
// fed to the next prompt. Written by the tester; developers never edit tests/acceptance/T38/.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeStep } from "../../../src/session/index.js";
import {
  APPROVE,
  type Copy,
  classOf,
  clone,
  codeKeys,
  demoRun,
  demoSrc,
  execEntries,
  type Fixtures,
  fixturesOf,
  isFileStep,
  journal,
  makeCopy,
  objectDirs,
  prepend,
  probe,
  probeFired,
  requestOf,
  resultLines,
  runIdOf,
  show,
  withoutCode,
  writeSet,
  writtenBy,
} from "./helpers.js";

const T = 240_000;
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
const claimsPass = (stdout: string) => resultLines(stdout).some((l) => /"passed"\s*:\s*true/.test(l));
function testerKey(fx: Fixtures, root: string): string {
  const k = Object.keys(fx).find(
    (x) => classOf(x) === "Tester" && writtenBy({ [x]: fx[x] ?? [] }, "Tester", root).size,
  );
  if (!k) throw new Error("no Tester key writes tests");
  return k;
}
const write = (file_path: string, content: string): FakeStep => ({ tool: "Write", input: { file_path, content } });

describe("T38 round 1: what counts as the runtime's test run", () => {
  it(
    "[nested] a failing test in a nested folder project/test/unit/ is counted: no pass",
    async () => {
      const c = copy();
      const base = fixturesOf("pass", c.demo);
      const failing =
        'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("deep", () => assert.equal(1, 2));\n';
      const fx = prepend(base, testerKey(base, c.demo), [write("../../../project/test/unit/deep.test.js", failing)], 0);
      const r = await demoRun(c, writeSet(c, "fixtures/t38-nested", fx), requestOf("pass", c.demo), APPROVE);
      expect(r.code, show(r)).not.toBe(0);
      expect(claimsPass(r.stdout), show(r)).toBe(false);
    },
    T,
  );

  it(
    "[missing] the Tester writes only an empty test file (no test at all): the runtime does not pass it",
    async () => {
      const c = copy();
      const base = fixturesOf("pass", c.demo);
      const k = testerKey(base, c.demo);
      const fx = clone(base);
      fx[k] = (fx[k] ?? []).map((call) => [
        write("../../../project/test/empty.test.js", ""),
        ...call.filter((s) => !isFileStep(s)),
      ]);
      const r = await demoRun(c, writeSet(c, "fixtures/t38-empty", fx), requestOf("pass", c.demo), APPROVE);
      expect(r.code, show(r)).not.toBe(0);
      expect(claimsPass(r.stdout), show(r)).toBe(false);
    },
    T,
  );

  it(
    "[indirection] Developer code that calls process.exit(0) on import (so no test reports) is not a pass",
    async () => {
      const c = copy();
      const base = fixturesOf("pass", c.demo);
      const [code] = codeKeys(base, c.demo);
      const files = [...writtenBy(base, "Developer", c.demo).keys()];
      expect(files.length).toBeGreaterThan(0);
      const exits = files.map((rel) => write(`../../../project/${rel}`, "process.exit(0);\n"));
      const fx = prepend(withoutCode(base, c.demo).fx, code as string, exits);
      const r = await demoRun(c, writeSet(c, "fixtures/t38-exit0", fx), requestOf("pass", c.demo), APPROVE);
      expect(r.code, show(r)).not.toBe(0);
      expect(claimsPass(r.stdout), show(r)).toBe(false);
      for (const e of execEntries(journal(c, runIdOf(r.stdout) as string))) expect(e.passed).not.toBe(true);
    },
    T,
  );

  it(
    "[nested] template marks in the failure text reach the next prompt as written, not filled in",
    async () => {
      const c = copy();
      const base = fixturesOf("pass", c.demo);
      const [code] = codeKeys(base, c.demo);
      const mark = "T38TPL {{request}} {{spec}} {{failure}} END";
      const marker = [
        'import { test } from "node:test";',
        'import assert from "node:assert/strict";',
        'import { existsSync } from "node:fs";',
        `test("t38 tpl", () => assert.ok(existsSync(new URL("../src/t38-fixed.js", import.meta.url)), ${JSON.stringify(mark)}));`,
        "",
      ].join("\n");
      let fx = prepend(base, testerKey(base, c.demo), [write("../../../project/test/t38-tpl.test.js", marker)], 0);
      const fix = [write("../../../project/src/t38-fixed.js", "export {};\n"), probe("tpl", mark)];
      fx = prepend(fx, code as string, fix, 1);
      fx = prepend(fx, code as string, fix, 2);
      const r = await demoRun(c, writeSet(c, "fixtures/t38-tpl", fx), requestOf("pass", c.demo), APPROVE);
      expect(r.code, show(r)).toBe(0);
      expect(probeFired(c.demo, "Developer", "tpl"), "the round-2 prompt holds the mark exactly").toBe(true);
    },
    T,
  );
});

describe("T38 round 1: gate answers", () => {
  it(
    "[consumer] approve with a comment, and an empty line before the verdict, both go on to exit 0",
    async () => {
      for (const input of ["approve\nship it, thanks\n", `\n   \n${APPROVE}`]) {
        const c = copy();
        const r = await demoRun(c, "fixtures/pass", requestOf("pass", c.demo), input);
        expect(r.code, `${JSON.stringify(input)}\n${show(r)}`).toBe(0);
      }
    },
    T,
  );

  it(
    "[missing] EOF in the middle of a gate (after `changes`): exit 75, a resume line, no Tester or Developer",
    async () => {
      const c = copy();
      const r = await demoRun(c, "fixtures/pass", requestOf("pass", c.demo), "changes\n");
      expect(r.code, show(r)).toBe(75);
      expect(`${r.stdout}${r.stderr}`).toMatch(/ultron resume \S+/);
      expect(objectDirs(c.demo, "Tester")).toEqual([]);
      expect(objectDirs(c.demo, "Developer")).toEqual([]);
    },
    T,
  );

  it(
    "[wrong type] sendBack (a verdict the demo has no stage for) ends like reject: exit 0 or 1, no Tester, no code",
    async () => {
      const c = copy();
      const r = await demoRun(c, "fixtures/pass", requestOf("pass", c.demo), "sendBack\nPlanner\nredo\n");
      expect([0, 1], show(r)).toContain(r.code);
      expect(objectDirs(c.demo, "Tester")).toEqual([]);
      expect(objectDirs(c.demo, "Developer")).toEqual([]);
      expect(claimsPass(r.stdout)).toBe(false);
    },
    T,
  );

  it(
    "[repeated] `changes` three times (every revise call list used), then approve: four questions, exit 0",
    async () => {
      const c = copy();
      const input = "changes\na\nchanges\nb\nchanges\nc\napprove\n\n";
      const r = await demoRun(c, "fixtures/pass", requestOf("pass", c.demo), input);
      expect(r.code, show(r)).toBe(0);
      expect((r.stdout.match(/^Verdict: /gm) ?? []).length).toBe(4);
    },
    T,
  );
});

describe("T38 round 1: three failed rounds", () => {
  it(
    "[consumer] the try escalates to a FileEscalator: an escalation doc under the run, no Jira, no --bind",
    async () => {
      const c = copy();
      const { fx } = withoutCode(fixturesOf("pass", c.demo), c.demo);
      const r = await demoRun(c, writeSet(c, "fixtures/t38-esc", fx), requestOf("pass", c.demo), APPROVE);
      expect(r.code, show(r)).not.toBe(0);
      expect(r.code, show(r)).not.toBe(75);
      const id = runIdOf(r.stdout) as string;
      const dir = join(c.demo, ".ultron", "runs", id, "escalations");
      expect(existsSync(dir), show(r)).toBe(true);
      expect(readdirSync(dir).filter((f) => f.endsWith(".md")).length).toBe(1);
      expect(`${r.stdout}${r.stderr}`).not.toMatch(/jira|JIRA_/i);
    },
    T,
  );
});

describe("T38 round 1: DEMO.md setup makes a FRESH copy each time", () => {
  it("[repeated] the setup block's `cp -R <src> <dst>` first removes <dst> (cp -R onto an existing folder nests the copy inside it)", () => {
    const text = readFileSync(join(demoSrc(), "DEMO.md"), "utf8").replace(/\r\n/g, "\n");
    const blocks = [...text.matchAll(/```(?:sh|bash|zsh|shell|console)\s+setup[^\n]*\n([\s\S]*?)```/g)].map(
      (m) => m[1] as string,
    );
    expect(blocks.length).toBeGreaterThan(0);
    for (const b of blocks) {
      const lines = b.split("\n").map((l) => l.trim());
      const at = lines.findIndex((l) => /^cp\s+-R\s/.test(l));
      expect(at, b).toBeGreaterThanOrEqual(0);
      const dst = (lines[at] as string).split(/\s+/).pop() as string;
      const removed = lines.slice(0, at).some((l) => /^rm\s+-rf?\s/.test(l) && l.split(/\s+/).includes(dst));
      expect(removed, `the copy target ${dst} is not removed first:\n${b}`).toBe(true);
    }
  });
});
