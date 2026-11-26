// T13 round 2 verification probes, by the independent tester after the developer's 7d20af0. Developers never
// edit this file. REAL GAP = a failing test the developer must fix; PROBE = a risk checked and found to hold.
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compile } from "../../../src/compiler/index.js";
import { parseString } from "../../../src/language/parse.js";
import type { FakeStep } from "../../../src/session/index.js";
import {
  buildProgram,
  CORE,
  expectKind,
  fwd,
  Harness,
  loadClaims,
  loadInterpreter,
  OK,
  runOptions,
  session,
  stubEscalators,
  writeStep,
} from "./helpers.js";

const h = new Harness();
afterEach(() => h.cleanup());

function errorsOf(source: string, cls: string, method = "m"): string[] {
  const { ast, diagnostics } = parseString(`${CORE}\n${source}`, "r2.ult");
  expect(diagnostics).toEqual([]);
  const r = compile(ast, { package: "r2" });
  expect(r.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const errs = r.contracts[cls]?.methods[method]?.errors;
  if (!errs) throw new Error(`no contract for ${cls}.${method}`);
  return errs;
}

const AGENT = (name: string, body: string, ext = "") => `agent ${name}${ext} {
  model: "haiku"
${body}
  prompt: """p"""
  m(x: text) -> Decision """do {{x}}"""
}`;

describe("T13 round 2: PROBE WriteConflict in contract errors", () => {
  const parent = AGENT("Base", `  tools: ["Read", "Write"]\n  workspace: "write"`);

  it.each([
    ["a class with Write and workspace write", parent, "Base", true],
    [
      "a child that inherits the write tool and workspace",
      `${parent}\n${AGENT("Kid", "", " extends Base")}`,
      "Kid",
      true,
    ],
    [
      "a child that narrows its tools to Read",
      `${parent}\n${AGENT("Kid", `  tools: ["Read"]`, " extends Base")}`,
      "Kid",
      false,
    ],
    [
      "a child that narrows its workspace to read",
      `${parent}\n${AGENT("Kid", `  workspace: "read"`, " extends Base")}`,
      "Kid",
      false,
    ],
    [
      "write globs but only a Read tool",
      AGENT("G", `  tools: ["Read"]\n  workspace: { write: ["src/**"] }`),
      "G",
      false,
    ],
    ["write globs and Edit", AGENT("G", `  tools: ["Read", "Edit"]\n  workspace: { write: ["src/**"] }`), "G", true],
    ["Write but workspace read", AGENT("G", `  tools: ["Read", "Write"]\n  workspace: "read"`), "G", false],
    ["Write but no workspace (own instance dir only)", AGENT("G", `  tools: ["Read", "Write"]`), "G", false],
  ])("%s", (_n, src, cls, listed) => {
    const errs = errorsOf(src as string, cls as string);
    expect(errs.includes("WriteConflict")).toBe(listed);
    expect(errs).toEqual(expect.arrayContaining(["ContractViolation", "UsageLimit", "GuardViolation"]));
  });
});

describe("T13 round 2: UsageLimit in parallel loops", () => {
  const usage = (f: string): FakeStep[] => [
    { tool: "Write", input: { file_path: fwd(f), content: "u" } },
    { usageLimit: true },
  ];

  it("PROBE: a UsageLimit in a nested loop stops the whole run: no inner or outer iteration starts after it", async () => {
    const api = await loadInterpreter();
    const { WriteClaims } = await loadClaims();
    const world = h.newWorld();
    const built = buildProgram(`program P(xs: text[], ys: text[]) {
  parallel for x in xs (max: 1) {
    parallel for y in ys (max: 1) {
      let w = new Writer()
      w.write(x: y)
    }
  }
}`);
    const claims = new WriteClaims();
    const f = join(world.workspace, "out.txt");
    const s = session(
      world,
      built,
      { "Writer.write": [usage(f), writeStep(f, "2"), writeStep(f, "3")] },
      {
        hold: false,
        claims,
      },
    );
    let err: unknown;
    try {
      await api.runProgram(runOptions(world, built, s.manager, { claims, args: { xs: ["a", "b"], ys: ["p", "q"] } }));
    } catch (e) {
      err = e;
    }
    expectKind(err, "UsageLimit");
    expect(s.gated.started).toHaveLength(1);
    expect(claims.size).toBe(0);
  });

  it("REAL GAP: a UsageLimit in one outer iteration also stops new inner iterations of a sibling outer iteration", async () => {
    // Outer max 2: a and b run at once, each with an inner loop over [p, q, r] (max 1). a/p hits the plan's
    // usage limit while b/p runs. The run is pausing (exit 75), so b must not start b/q or b/r: each would be
    // one more session call into the usage limit. Today the stop flag is per loop, so b's inner loop goes on.
    const api = await loadInterpreter();
    const { WriteClaims } = await loadClaims();
    const world = h.newWorld();
    const built = buildProgram(`program P(xs: text[], ys: text[]) {
  parallel for x in xs (max: 2) {
    parallel for y in ys (max: 1) {
      let w = new Writer()
      w.write(x: x)
    }
  }
}`);
    const claims = new WriteClaims();
    const dir = world.workspace;
    const fixtures = [usage(join(dir, "a.txt")), ...[1, 2, 3, 4, 5].map((n) => writeStep(join(dir, `b${n}.txt`), "b"))];
    const s = session(world, built, { "Writer.write": fixtures }, { claims });
    h.hold(s.gated);
    const run = h.run(
      api.runProgram(runOptions(world, built, s.manager, { claims, args: { xs: ["a", "b"], ys: ["p", "q", "r"] } })),
    );
    await s.gated.when(() => s.gated.started.length === 2);
    s.gated.releaseWhere("item a"); // gets fixture 0: the usage limit
    await s.gated.when(() => s.gated.ended.length === 1);
    s.gated.releaseAll();
    await run.promise.catch(() => {});
    expectKind(run.error(), "UsageLimit");
    expect(s.gated.started.length, "only a/p and the already running b/p ever started").toBe(2);
    expect(claims.size).toBe(0);
  });

  it("PROBE: UsageLimit wins over a lower-index WriteConflict, and the claims are released", async () => {
    const api = await loadInterpreter();
    const { WriteClaims } = await loadClaims();
    const world = h.newWorld();
    const built = buildProgram(`program P(xs: text[]) {
  parallel for x in xs (max: 3) {
    let w = new Writer()
    w.write(x: x)
  }
}`);
    const claims = new WriteClaims();
    const f = join(world.workspace, "out.txt");
    const s = session(
      world,
      built,
      { "Writer.write": [writeStep(f, "a"), writeStep(f, "b"), usage(join(world.workspace, "c.txt"))] },
      { claims },
    );
    h.hold(s.gated);
    const run = h.run(api.runProgram(runOptions(world, built, s.manager, { claims, args: { xs: ["a", "b", "c"] } })));
    await s.gated.when(() => s.gated.started.length === 3);
    for (const x of ["a", "b", "c"]) {
      s.gated.releaseWhere(`item ${x}`);
      await s.gated.when(() => s.gated.ended.some((r) => r.prompt.includes(`item ${x}`)));
    }
    await run.promise.catch(() => {});
    expectKind(run.error(), "UsageLimit");
    expect(claims.size).toBe(0);
  });

  it("PROBE: a try inside the iteration escalates the WriteConflict but cannot catch the UsageLimit", async () => {
    const api = await loadInterpreter();
    const { WriteClaims } = await loadClaims();
    const world = h.newWorld();
    const built = buildProgram(`program P(xs: text[]) {
  let esc = new StubEsc()
  parallel for x in xs (max: 1) {
    let w = new Writer()
    try (rounds: 2) { w.write(x: x) } escalate (e) to esc
  }
}`);
    const claims = new WriteClaims();
    const f = join(world.workspace, "out.txt");
    const s = session(
      world,
      built,
      {
        "Writer.write": [
          writeStep(f, "a"),
          writeStep(f, "b1"),
          writeStep(f, "b2"),
          usage(join(world.workspace, "c.txt")),
          [{ structured: { ...OK } }],
        ],
      },
      { hold: false, claims },
    );
    const esc = stubEscalators();
    let err: unknown;
    try {
      await api.runProgram(
        runOptions(world, built, s.manager, { claims, escalators: esc.escalators, args: { xs: ["a", "b", "c", "d"] } }),
      );
    } catch (e) {
      err = e;
    }
    expectKind(err, "UsageLimit");
    expect(esc.calls.map((c) => c.kind)).toEqual(["WriteConflict"]);
    expect(s.gated.started, "d never starts").toHaveLength(4);
    expect(claims.size).toBe(0);
  });
});
