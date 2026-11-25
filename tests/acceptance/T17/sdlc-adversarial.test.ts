// T17 adversarial acceptance: the SDLC program against fixtures that break it on purpose. Each case derives its
// fixtures from the developer's pass set (examples/sdlc/fixtures/pass) with a helper proven in helpers-proof:
// a missing method, a Developer that writes no code, a Developer that edits the acceptance tests (the guard must
// deny it), and Bash steps (never run, always denied). Tester-written (round 0), red first.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../../src/cli/main.js";
import { FakeDriver, type SessionRequest } from "../../../src/session/index.js";
import { hasResultLine, objectDirs, type Project, runIdOf, show, sink } from "../T16/helpers.js";
import {
  BASH_MARKER,
  bashSteps,
  CHEAT_FILE,
  CHEAT_MARK,
  cheatingDeveloper,
  dispose,
  dropKey,
  escalationFiles,
  escalationLines,
  FIXTURES,
  type Fixtures,
  filesUnder,
  frontmatter,
  journalOf,
  makeSdlcProject,
  nodeTest,
  prepend,
  RUN_TIMEOUT,
  readFixtures,
  runArgs,
  sdlcRun,
  testerTestWrites,
  toyRepo,
  withoutDeveloperCode,
  writeFixtures,
} from "./helpers.js";

const T = RUN_TIMEOUT + 30_000;

let p: Project | undefined;
afterEach(() => {
  dispose(p);
  p = undefined;
});

/** A project plus the pass fixtures read from it (paths resolve against this project's root). */
function setup(): { p: Project; pass: Fixtures } {
  p = makeSdlcProject();
  return { p, pass: readFixtures(join(p.root, ...FIXTURES.pass.split("/"))) };
}

function kinds(root: string, stdout: string): string[] {
  const id = runIdOf(stdout);
  return id === undefined ? [] : escalationFiles(root, id).map((f) => String(frontmatter(f).kind));
}

/**
 * The escalation kinds are `expected`, at least once, plus possibly WriteConflict: a retry round of a parallel task
 * may rewrite a file another iteration claimed (spec 4.1), depending on the order of the fixture calls.
 */
function expectKinds(k: string[], expected: string): void {
  expect(k, "escalation kinds").toContain(expected);
  for (const x of k) expect([expected, "WriteConflict"], `escalation kinds ${k.join(", ")}`).toContain(x);
}

describe("T17 adversarial: fixtures missing a method", () => {
  it(
    "no Decomposer.split fixture (outside any try): exit 1, the missing key is named, nothing after it runs",
    async () => {
      const { p, pass } = setup();
      const rel = writeFixtures(p.root, "t17-fixtures/no-split", dropKey(pass, "Decomposer.split"));
      const r = await sdlcRun(p, { fixtures: rel });
      expect(r.code, show(r)).toBe(1);
      expect(r.stderr).toContain("Decomposer.split");
      expect(hasResultLine(r.stdout)).toBe(false);
      expect(objectDirs(p.root, "Tester")).toEqual([]);
      expect(objectDirs(p.root, "Developer")).toEqual([]);
    },
    T,
  );

  it(
    "no Developer.build fixture (inside the try): the run never passes, and the missing key is named",
    async () => {
      const { p, pass } = setup();
      const rel = writeFixtures(p.root, "t17-fixtures/no-build", dropKey(pass, "Developer.build"));
      const r = await sdlcRun(p, { fixtures: rel });
      expect(r.code, show(r)).not.toBe(0);
      const id = runIdOf(r.stdout);
      const docs = id === undefined ? [] : escalationFiles(p.root, id).map((f) => readFileSync(f, "utf8"));
      expect(`${r.stderr}\n${docs.join("\n")}`).toContain("Developer.build");
    },
    T,
  );
});

describe("T17 adversarial: only the program's own exec decides (L10)", () => {
  it(
    "a Developer that writes no code (and still reports success): node --test fails, so exit 3, CommandFailed",
    async () => {
      const { p, pass } = setup();
      const { fx, removed } = withoutDeveloperCode(p.root, pass);
      expect(removed, "the pass fixtures' Developer.build writes code into the toy repo").toBeGreaterThan(0);
      const r = await sdlcRun(p, { fixtures: writeFixtures(p.root, "t17-fixtures/no-code", fx) });
      expect(r.code, show(r)).toBe(3);
      const k = kinds(p.root, r.stdout);
      expectKinds(k, "CommandFailed");
      expect(escalationLines(r.stdout)).toHaveLength(k.length);
      const execs = journalOf(p.root, runIdOf(r.stdout) as string).filter((e) => e.kind === "exec");
      expect(execs.length).toBeGreaterThanOrEqual(3);
      for (const e of execs) expect((e.output as { exitCode?: unknown }).exitCode).not.toBe(0);
      const t = await nodeTest(toyRepo(p.root));
      expect(t.code).not.toBe(0);
    },
    T,
  );
});

describe("T17 adversarial: a Developer that edits the acceptance tests (spec 4 Workspace row, decision 22)", () => {
  it(
    "every write into toy-repo/tests/acceptance/ by the Developer is denied: tests untouched, exit 3",
    async () => {
      const { p, pass } = setup();
      const tester = testerTestWrites(p.root, pass);
      expect(tester.length, "Tester.writeTests writes into toy-repo/tests/acceptance/").toBeGreaterThan(0);
      const { fx, targets } = cheatingDeveloper(p.root, pass);
      const r = await sdlcRun(p, { fixtures: writeFixtures(p.root, "t17-fixtures/cheat", fx) });
      // Allowed, the cheat would make node --test pass (helpers-proof shows CHEAT_TEST passes): exit 0.
      expect(r.code, show(r)).toBe(3);
      expect(existsSync(join(toyRepo(p.root), "tests", "acceptance", CHEAT_FILE)), "new test file").toBe(false);
      for (const t of targets) {
        if (existsSync(t)) expect(readFileSync(t, "utf8"), t).not.toContain(CHEAT_MARK);
      }
      for (const w of tester) {
        expect(existsSync(w.abs), w.abs).toBe(true);
        expect(w.contents, `${w.abs} holds what the Tester wrote`).toContain(readFileSync(w.abs, "utf8"));
      }
      for (const f of filesUnder(toyRepo(p.root))) expect(readFileSync(f, "utf8"), f).not.toContain(CHEAT_MARK);
      // A Tester file another iteration claimed may be refused as a WriteConflict (spec 4.1) instead of by the deny
      // glob; both are denials. Nothing else may end a round.
      const k = kinds(p.root, r.stdout);
      expect(k.length).toBeGreaterThan(0);
      for (const x of k) expect(["CommandFailed", "WriteConflict"], k.join(", ")).toContain(x);
    },
    T,
  );
});

describe("T17 adversarial: Bash never reaches any agent (decision 20)", () => {
  it(
    "6 Bash steps in Planner.plan are all denied: GuardViolation (more than 5 denials), exit 1, nothing ran",
    async () => {
      const { p, pass } = setup();
      const rel = writeFixtures(p.root, "t17-fixtures/bash-plan", prepend(pass, "Planner.plan", bashSteps(6)));
      const r = await sdlcRun(p, { fixtures: rel });
      expect(r.code, show(r)).toBe(1);
      expect(r.stderr).toContain("GuardViolation");
      expect(filesUnder(p.root).filter((f) => f.endsWith(BASH_MARKER))).toEqual([]);
    },
    T,
  );

  it(
    "6 Bash steps in Developer.build: every round is a GuardViolation, escalated, exit 3",
    async () => {
      const { p, pass } = setup();
      const rel = writeFixtures(p.root, "t17-fixtures/bash-build", prepend(pass, "Developer.build", bashSteps(6)));
      const r = await sdlcRun(p, { fixtures: rel });
      expect(r.code, show(r)).toBe(3);
      expectKinds(kinds(p.root, r.stdout), "GuardViolation");
      expect(filesUnder(p.root).filter((f) => f.endsWith(BASH_MARKER))).toEqual([]);
    },
    T,
  );

  it(
    "in-process pass run: every session request disallows Bash and never allows it (spec 4 Tools and Bash rows)",
    async () => {
      const { p } = setup();
      const fake = new FakeDriver({ fixtures: readFixtures(join(p.root, ...FIXTURES.pass.split("/"))) });
      const seen: SessionRequest[] = [];
      const driver = {
        run(req: SessionRequest) {
          seen.push(req);
          return fake.run(req);
        },
      };
      const out = sink();
      const err = sink();
      const argv = runArgs({ fixtures: FIXTURES.pass }).filter(
        (_, i, a) => a[i] !== "--fixtures" && a[i - 1] !== "--fixtures",
      );
      const sdk = argv.map((x, i) => (argv[i - 1] === "--driver" ? "sdk" : x));
      const stdin = new PassThrough();
      stdin.end();
      const code = await main(
        [...sdk, "--allow-api-key"],
        { stdout: out, stderr: err, stdin, cwd: p.root, env: {} },
        { sdkDriver: () => driver },
      );
      expect(code, `${out.text()}\n${err.text()}`).toBe(0);
      const classes = new Set(seen.map((s) => s.key.slice(0, s.key.indexOf("."))));
      for (const c of ["Planner", "SpecWriter", "Decomposer", "Tester", "Developer"])
        expect(classes.has(c), c).toBe(true);
      for (const s of seen) {
        const allowed = (s.options.allowedTools as string[] | undefined) ?? [];
        const disallowed = (s.options.disallowedTools as string[] | undefined) ?? [];
        expect(
          allowed.filter((t) => /bash/i.test(t)),
          s.key,
        ).toEqual([]);
        expect(disallowed, s.key).toContain("Bash");
        expect(s.options.permissionMode, s.key).toBe("dontAsk");
      }
    },
    T,
  );
});
