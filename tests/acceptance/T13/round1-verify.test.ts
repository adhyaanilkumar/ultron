import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compile } from "../../../src/compiler/index.js";
import { parseString } from "../../../src/language/parse.js";
import { NativeRegistry } from "../../../src/runtime/natives.js";
import type { FakeStep } from "../../../src/session/index.js";
import {
  buildProgram,
  DECLS,
  deferred,
  expectKind,
  Harness,
  Held,
  loadClaims,
  loadInterpreter,
  noRunner,
  runOptions,
  session,
  stubEscalators,
  writeDoc,
  writeStep,
} from "./helpers.js";

const h = new Harness();
afterEach(() => h.cleanup());

const pathOf = (ctx: unknown) => (ctx as { iteration?: unknown } | undefined)?.iteration;

describe("T13 round 1: REAL GAP", () => {
  it("REAL GAP: contract.json of a workspace-writing prompt method lists WriteConflict among its errors", () => {
    // Spec 4 Contract row: a contract names the errors a call may raise. Since T13 a prompt method of a class
    // that may write the workspace can raise WriteConflict (SessionManager rejects with it), so a caller
    // typed by the contract must see it. Fixing this changes T05's snapshot of PROMPT_METHOD_ERRORS.
    const { ast } = parseString(DECLS, "t13.ult");
    const r = compile(ast, { package: "t13" });
    expect(r.contracts.Writer?.methods.write?.errors).toContain("WriteConflict");
  });
});

describe("T13 round 1: PROBE AsyncLocalStorage across awaits", () => {
  it("PROBE: an iteration resumed by another iteration's native keeps its own path", async () => {
    // Iteration a waits on a promise that iteration b's native resolves. The continuation of a must still
    // run in a's frame (ALS follows the awaiting code, not the resolver).
    const api = await loadInterpreter();
    const world = h.newWorld();
    const natives = new NativeRegistry();
    const d = deferred();
    const seen: [string, string, unknown][] = [];
    natives.register("Hold", "note", async (_s, args, ctx?: unknown) => {
      seen.push(["note", String(args.x), structuredClone(pathOf(ctx))]);
      if (args.x === "a") {
        await d.promise;
        await new Promise<void>((r) => setImmediate(r));
      }
      return String(args.x);
    });
    natives.register("Hold", "mark", (_s, args, ctx?: unknown) => {
      seen.push(["mark", String(args.x), structuredClone(pathOf(ctx))]);
      if (args.x === "b") d.resolve();
      return String(args.x);
    });
    natives.register("Hold", "pair", (_s, args) => String(args.x));
    const out = await api.runProgram(
      runOptions(
        world,
        buildProgram(`program P(xs: text[]) {
  let r = new Hold()
  parallel for x in xs (max: 2) {
    r.note(x: x)
    r.mark(x: x)
  }
  return "after"
}`),
        noRunner,
        { natives, args: { xs: ["a", "b"] } },
      ),
    );
    expect(out.value).toBe("after");
    expect(seen.filter(([m]) => m === "mark")).toEqual(
      expect.arrayContaining([
        ["mark", "a", [0]],
        ["mark", "b", [1]],
      ]),
    );
  });

  it("PROBE: after a real HumanGate turn (T14 queue, resolved by another iteration) natives see the right path", async () => {
    const api = await loadInterpreter();
    const gates = (await import(/* @vite-ignore */ new URL("../../../src/std/natives.ts", import.meta.url).href)) as {
      registerGates(r: unknown, o: Record<string, unknown>): void;
    };
    const world = h.newWorld();
    const built = buildProgram(`program P(xs: text[], s: ref<Doc>) {
  let r = new Hold()
  let g = new HumanGate(name: "owner")
  parallel for x in xs (max: 3) {
    let d = await approval(s, by: g, ask: x)
    r.mark(x: x)
  }
  return "after"
}`);
    const held = new Held(() => false);
    const { PassThrough, Writable } = await import("node:stream");
    const input = new PassThrough();
    const output = new Writable({ write: (_c, _e, cb) => cb() });
    gates.registerGates(held.natives, {
      root: world.root,
      classes: built.classes,
      schemas: built.schemas,
      input,
      output,
    });
    h.hold({ releaseAll: () => input.end() });
    const subject = writeDoc(world.root, "Hold", "h1", "public", "spec.md");
    input.write("approve\nc1\nreject\nc2\nchanges\nc3\n");
    const out = await api.runProgram(
      runOptions(world, built, noRunner, { natives: held.natives, args: { xs: ["a", "b", "c"], s: subject } }),
    );
    expect(out.value).toBe("after");
    const marks = held.contexts.filter((c) => c.method === "mark").map((c) => [c.x, c.iteration]);
    expect(marks).toEqual(
      expect.arrayContaining([
        ["a", [0]],
        ["b", [1]],
        ["c", [2]],
      ]),
    );
  });

  it("PROBE: a native that mutates ctx.iteration cannot change the path later calls see", async () => {
    const api = await loadInterpreter();
    const world = h.newWorld();
    const natives = new NativeRegistry();
    const seen: unknown[] = [];
    natives.register("Hold", "note", (_s, args, ctx?: unknown) => {
      const it = pathOf(ctx);
      if (Array.isArray(it)) it.push(99);
      return String(args.x);
    });
    natives.register("Hold", "mark", (_s, args, ctx?: unknown) => {
      seen.push(structuredClone(pathOf(ctx)));
      return String(args.x);
    });
    natives.register("Hold", "pair", (_s, args) => String(args.x));
    await api.runProgram(
      runOptions(
        world,
        buildProgram(`program P(xs: text[]) {
  let r = new Hold()
  parallel for x in xs (max: 1) {
    r.note(x: x)
    r.mark(x: x)
  }
}`),
        noRunner,
        { natives, args: { xs: ["a"] } },
      ),
    );
    expect(seen).toEqual([[0]]);
  });
});

describe("T13 round 1: PROBE nested ids", () => {
  it("PROBE: three levels give [i, j, k]; a loop inside a fn called from an iteration extends that path", async () => {
    const api = await loadInterpreter();
    const world = h.newWorld();
    const held = new Held(() => false);
    const subject = writeDoc(world.root, "Hold", "h1", "public", "spec.md");
    await api.runProgram(
      runOptions(
        world,
        buildProgram(`program P(xs: text[], s: ref<Doc>) {
  fn inner(s: ref<Doc>, g: StubGate, xs: text[]) {
    parallel for z in xs (max: 2) {
      let d = await approval(s, by: g, ask: "fn")
    }
  }
  let g = new StubGate() as "g1"
  parallel for x in xs (max: 2) {
    parallel for y in xs (max: 2) {
      parallel for z in xs (max: 2) {
        let d = await approval(s, by: g, ask: "deep")
      }
    }
    inner(s: s, g: g, xs: xs)
  }
}`),
        noRunner,
        { natives: held.natives, args: { xs: ["p", "q"], s: subject } },
      ),
    );
    const ids = (ask: string) =>
      held.gateIds
        .filter((g) => g.ask === ask)
        .map((g) => g.id)
        .sort();
    expect(ids("deep")).toEqual([
      "g1@[0,0,0]",
      "g1@[0,0,1]",
      "g1@[0,1,0]",
      "g1@[0,1,1]",
      "g1@[1,0,0]",
      "g1@[1,0,1]",
      "g1@[1,1,0]",
      "g1@[1,1,1]",
    ]);
    expect(ids("fn")).toEqual(["g1@[0,0]", "g1@[0,1]", "g1@[1,0]", "g1@[1,1]"]);
  });

  it("PROBE: a try round 2 that reruns an inner loop asks with the same ids as round 1", async () => {
    const api = await loadInterpreter();
    const world = h.newWorld();
    const held = new Held(() => false);
    const esc = stubEscalators();
    const subject = writeDoc(world.root, "Hold", "h1", "public", "spec.md");
    await api.runProgram(
      runOptions(
        world,
        buildProgram(`program P(xs: text[], s: ref<Doc>) {
  let g = new StubGate() as "g1"
  let esc = new StubEsc()
  parallel for x in xs (max: 2) {
    try (rounds: 2) {
      parallel for y in xs (max: 2) {
        let d = await approval(s, by: g, ask: y)
      }
      raise CommandFailed("again")
    } escalate (e) to esc
  }
}`),
        noRunner,
        { natives: held.natives, escalators: esc.escalators, args: { xs: ["p", "q"], s: subject } },
      ),
    );
    const ids = held.gateIds.map((g) => g.id).sort();
    // 2 outer x 2 rounds x 2 inner = 8 questions, each id asked exactly twice (once per round).
    expect(ids).toEqual([
      "g1@[0,0]",
      "g1@[0,0]",
      "g1@[0,1]",
      "g1@[0,1]",
      "g1@[1,0]",
      "g1@[1,0]",
      "g1@[1,1]",
      "g1@[1,1]",
    ]);
    expect(esc.calls).toHaveLength(2);
  });
});

describe("T13 round 1: PROBE claims released on every failure", () => {
  async function writerRun(program: string, fixtures: (f: string) => FakeStep[][], xs: string[]) {
    const api = await loadInterpreter();
    const { WriteClaims } = await loadClaims();
    const world = h.newWorld();
    const built = buildProgram(program);
    const claims = new WriteClaims();
    const f = join(world.workspace, "out.txt");
    const s = session(world, built, { "Writer.write": fixtures(f) }, { hold: false, claims });
    let err: unknown;
    try {
      await api.runProgram(runOptions(world, built, s.manager, { claims, args: { xs } }));
    } catch (e) {
      err = e;
    }
    return { err, claims, s };
  }

  it("PROBE: a fatal ProgramError in an iteration after a claimed write still releases the claims", async () => {
    const r = await writerRun(
      `program P(xs: text[]) {
  parallel for x in xs (max: 2) {
    let w = new Writer()
    w.write(x: x)
    let boom = nosuchvariable
  }
}`,
      (f) => [writeStep(f, "first"), writeStep(join(f, "..", "b.txt"), "b")],
      ["a", "b"],
    );
    expectKind(r.err, "ProgramError");
    expect(r.claims.size).toBe(0);
  });

  it("PROBE + ADVISORY: a UsageLimit in one iteration releases the claims; records whether later iterations still start", async () => {
    const r = await writerRun(
      `program P(xs: text[]) {
  parallel for x in xs (max: 1) {
    let w = new Writer()
    w.write(x: x)
  }
}`,
      (f) => [
        [{ tool: "Write", input: { file_path: f.split("\\").join("/"), content: "a" } }, { usageLimit: true }],
        writeStep(join(f, "..", "b.txt"), "b"),
        writeStep(join(f, "..", "c.txt"), "c"),
      ],
      ["a", "b", "c"],
    );
    expectKind(r.err, "UsageLimit");
    expect(r.claims.size).toBe(0);
    // ADVISORY: the loop never cancels, so after the plan's usage limit it still starts b and c (each a new
    // session call that will most likely hit the limit too). Recorded, not pinned.
    console.log(`T13 round 1 ADVISORY: sessions started after a UsageLimit: ${r.s.gated.started.length - 1}`);
  });
});
