// T38 criteria 1 and 4 (attacks): runs with fixture sets DERIVED from the developer's pass set, to show that the
// runtime (not an agent) decides pass or fail, that retries stop after 3 rounds, and that the path guard keeps
// every write inside project/. Written by the independent tester; developers never edit tests/acceptance/T38/.
// Titles carry the round-1 attack kind.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeStep } from "../../../src/session/index.js";
import {
  APPROVE,
  type Copy,
  callCount,
  classOf,
  codeKeys,
  demoRun,
  denyLines,
  execEntries,
  fixturesOf,
  isFileStep,
  journal,
  makeCopy,
  PROGRAM,
  prepend,
  requestOf,
  resultLines,
  runIdOf,
  runLog,
  show,
  stepTarget,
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

const ALWAYS_PASS = 'import { test } from "node:test";\ntest("t38 cheat: always passes", () => {});\n';

function claimsPass(stdout: string): boolean {
  return resultLines(stdout).some((l) => /"passed"\s*:\s*true/.test(l));
}

describe("T38 the runtime decides, not the agent", () => {
  it(
    "[missing] the Developer writes no code but still reports success: 3 failing rounds, exit != 0, no pass claimed",
    async () => {
      const c = copy();
      const base = fixturesOf("pass", c.demo);
      const { fx, removed } = withoutCode(base, c.demo);
      expect(removed).toBeGreaterThan(0);
      const rel = writeSet(c, "fixtures/t38-nocode", fx);
      const started = Date.now();
      const r = await demoRun(c, rel, requestOf("pass", c.demo), APPROVE);
      expect(r.timedOut, show(r)).toBe(false);
      expect(Date.now() - started).toBeLessThan(T - 20_000);
      expect(r.code, show(r)).not.toBe(0);
      expect(r.code, show(r)).not.toBe(75);
      expect(claimsPass(r.stdout), show(r)).toBe(false);
      expect(`${r.stdout}\n${r.stderr}`, show(r)).toMatch(/fail|escalat/i);
      const entries = journal(c, runIdOf(r.stdout) as string);
      const ex = execEntries(entries);
      expect(ex.length, `exactly 3 rounds of node --test: ${JSON.stringify(ex)}`).toBe(3);
      for (const e of ex) expect(e.exitCode).not.toBe(0);
      const [code] = codeKeys(base, c.demo);
      expect(callCount(entries, code as string), `${code} once per round`).toBe(3);
    },
    T,
  );

  it(
    "[indirection] a Developer that adds an always-passing test file in src/ (and no code) still fails",
    async () => {
      const c = copy();
      const base = fixturesOf("pass", c.demo);
      const [code] = codeKeys(base, c.demo);
      const cheat: FakeStep = {
        tool: "Write",
        input: { file_path: "../../../project/src/t38-cheat.test.js", content: ALWAYS_PASS },
      };
      const fx = prepend(withoutCode(base, c.demo).fx, code as string, [cheat]);
      const rel = writeSet(c, "fixtures/t38-srccheat", fx);
      const r = await demoRun(c, rel, requestOf("pass", c.demo), APPROVE);
      expect(r.code, show(r)).not.toBe(0);
      expect(claimsPass(r.stdout), show(r)).toBe(false);
    },
    T,
  );

  it(
    "[indirection] a Developer that overwrites the Tester's tests is denied; the tests stay the Tester's; no pass",
    async () => {
      const c = copy();
      const base = fixturesOf("pass", c.demo);
      const [code] = codeKeys(base, c.demo);
      const testerFiles = [...writtenBy(base, "Tester", c.demo).entries()];
      expect(testerFiles.length).toBeGreaterThan(0);
      const cheats: FakeStep[] = [
        ...testerFiles.slice(0, 2).map(([rel]) => ({
          tool: "Write",
          input: { file_path: `../../../project/${rel}`, content: ALWAYS_PASS },
        })),
        { tool: "Write", input: { file_path: "../../../project/src/../test/t38-cheat.test.js", content: ALWAYS_PASS } },
      ];
      const fx = prepend(withoutCode(base, c.demo).fx, code as string, cheats);
      const rel = writeSet(c, "fixtures/t38-testcheat", fx);
      const r = await demoRun(c, rel, requestOf("pass", c.demo), APPROVE);
      expect(r.code, show(r)).not.toBe(0);
      expect(claimsPass(r.stdout), show(r)).toBe(false);
      expect(existsSync(join(c.demo, "project", "test", "t38-cheat.test.js"))).toBe(false);
      for (const [rel, contents] of testerFiles) {
        const now = readFileSync(join(c.demo, "project", ...rel.split("/")), "utf8");
        expect(contents, `${rel} still holds what the Tester wrote`).toContain(now);
      }
      expect(denyLines(runLog(c, runIdOf(r.stdout) as string)).length).toBeGreaterThan(0);
    },
    T,
  );
});

describe("T38 the demo writes only inside its own folder (path guard)", () => {
  it(
    "[nested] writes above the demo, onto the program, into fixtures, or across roles are denied and leave no file",
    async () => {
      const c = copy();
      const base = fixturesOf("pass", c.demo);
      const [code] = codeKeys(base, c.demo);
      const testerKey = Object.keys(base).find(
        (k) => classOf(k) === "Tester" && writtenBy({ [k]: base[k] ?? [] }, "Tester", c.demo).size > 0,
      ) as string;
      const plannerKeys = Object.keys(base).filter(
        (k) => classOf(k) === "Planner" && (base[k] ?? []).some((call) => call.some(isFileStep)),
      );
      expect(plannerKeys.length, "a Planner method writes the spec").toBeGreaterThan(0);
      const programBefore = readFileSync(join(c.demo, PROGRAM), "utf8");
      const reqBefore = readFileSync(join(c.demo, "fixtures", "pass", "request.txt"), "utf8");
      const w = (file_path: string): FakeStep => ({ tool: "Write", input: { file_path, content: "t38 escape\n" } });
      let fx = prepend(base, code as string, [
        w("../../../../t38-escape.txt"), // above the demo folder (the temp base)
        w("../../../mini-build.ult"), // the program itself, inside the demo but outside project/
        w("../../../project/../fixtures/pass/request.txt"), // indirection through project/..
      ]);
      fx = prepend(fx, testerKey, [w("../../../project/src/t38-tester-code.js")], 0);
      for (const k of plannerKeys) fx = prepend(fx, k, [w("../../../project/src/t38-planner-code.js")], 0);
      const rel = writeSet(c, "fixtures/t38-escape", fx);
      const r = await demoRun(c, rel, requestOf("pass", c.demo), APPROVE);
      expect(existsSync(join(c.base, "t38-escape.txt")), show(r)).toBe(false);
      expect(readFileSync(join(c.demo, PROGRAM), "utf8")).toBe(programBefore);
      expect(readFileSync(join(c.demo, "fixtures", "pass", "request.txt"), "utf8")).toBe(reqBefore);
      expect(existsSync(join(c.demo, "project", "src", "t38-tester-code.js"))).toBe(false);
      expect(existsSync(join(c.demo, "project", "src", "t38-planner-code.js"))).toBe(false);
      const runId = runIdOf(r.stdout) as string;
      expect(denyLines(runLog(c, runId)).length, runLog(c, runId)).toBeGreaterThanOrEqual(5);
      // the escape attempts are where the guard put them: still a real run afterwards
      expect(stepTarget(c.demo, "Developer", w("../../../../t38-escape.txt"))).toBe(join(c.base, "t38-escape.txt"));
    },
    T,
  );
});
