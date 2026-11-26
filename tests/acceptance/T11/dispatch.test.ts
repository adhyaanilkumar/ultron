// T11 acceptance: `bind` + `--bind` override, interface dispatch, session resume per object, doc-ref member
// access, and gates through the `Gate` interface only (T14 builds the real gates in parallel).
// Spec 3.5, 4 (Polymorphism: dispatch, Gates, Object rows), 6.2 Inheritance / dispatch row.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeStep } from "../../../src/session/index.js";
import {
  buildProgram,
  fake,
  loadInterpreter,
  makeWorld,
  noRunner,
  options,
  recorder,
  rejection,
  type World,
  writeDoc,
} from "./helpers.js";
import { P } from "./programs.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

const OK = { verdict: "approve", comment: "c" };

function objectIds(root: string, cls: string): string[] {
  const dir = join(root, ".agents", cls);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => !n.startsWith("."));
}

describe("T11 bind and interface dispatch", () => {
  it("`bind Worker to Doer`: new Worker() builds a Doer and w.work dispatches to Doer.work", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.bindWorker);
    const f = fake(world, built, { "Doer.work": [[{ structured: OK }]] });
    const out = await api.runProgram(options(world, built, f.manager));
    expect(out.value).toEqual(OK);
    expect(f.keys()).toEqual(["Doer.work"]);
    expect(f.driver.requests[0]?.prompt).toContain("Round 1. Note: hi");
    expect(objectIds(world.root, "Doer")).toHaveLength(1);
    expect(existsSync(join(world.root, ".agents", "Worker"))).toBe(false);
  });

  it("`--bind Worker=Lazy` (binds option) overrides the program's bind", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.bindWorker);
    const f = fake(world, built, { "Lazy.work": [[{ structured: OK }]] });
    const out = await api.runProgram(options(world, built, f.manager, { binds: { Worker: "Lazy" } }));
    expect(out.value).toEqual(OK);
    expect(f.keys()).toEqual(["Lazy.work"]);
    expect(f.driver.requests[0]?.prompt).toContain("Lazy round 1. Note: hi");
    expect(objectIds(world.root, "Lazy")).toHaveLength(1);
    expect(objectIds(world.root, "Doer")).toHaveLength(0);
  });

  it("an override naming a class that does not implement the interface is refused before any call", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.bindWorker);
    const f = fake(world, built, {});
    const e = await rejection(api.runProgram(options(world, built, f.manager, { binds: { Worker: "Mute" } })));
    expect(e.message).toContain("Mute");
    expect(f.driver.requests).toHaveLength(0);
    expect(objectIds(world.root, "Mute")).toHaveLength(0);
  });

  it("an override naming an unknown class is refused before any call", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.bindWorker);
    const f = fake(world, built, {});
    const e = await rejection(api.runProgram(options(world, built, f.manager, { binds: { Worker: "Ghost" } })));
    expect(e.message).toContain("Ghost");
    expect(f.driver.requests).toHaveLength(0);
  });

  it("new on an interface with no bind fails closed and names the interface", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.newUnboundInterface);
    const runner = noRunner();
    const e = await rejection(api.runProgram(options(world, built, runner)));
    expect(e.message).toContain("Worker");
    expect(runner.calls).toBe(0);
    expect(existsSync(join(world.root, ".agents", "Worker"))).toBe(false);
  });

  it("a second call on the same object resumes its session in its own dir", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.resume);
    const f = fake(world, built, { "Doer.work": [[{ structured: OK }], [{ structured: OK }]] });
    await api.runProgram(options(world, built, f.manager));
    const [first, second] = f.driver.requests;
    expect(f.keys()).toEqual(["Doer.work", "Doer.work"]);
    expect(first?.prompt).toContain("Note: a");
    expect(second?.prompt).toContain("Note: b");
    expect(typeof second?.options.resume).toBe("string");
    expect(second?.options.resume).toMatch(/^fake-/);
    expect(second?.options.cwd).toBe(first?.options.cwd);
  });

  it("member access on a doc ref reads the doc's frontmatter field", async () => {
    // A method whose result is a doc returns ref<Doc> (spec 3.3); sdlc.ult reads `tasks.waves` from one.
    const api = await loadInterpreter();
    world = makeWorld();
    const built = buildProgram(P.docAccess);
    const steps: FakeStep[] = [
      { tool: "Write", input: { file_path: "public/note.md", content: "---\nstatus: formal\n---\nbody\n" } },
      { structured: "ult://Doer/d1/public/note.md" },
    ];
    const f = fake(world, built, { "Doer.write": [steps] });
    const out = await api.runProgram(options(world, built, f.manager));
    expect(out.value).toBe("formal");
    expect(readFileSync(join(world.root, ".agents", "Doer", "d1", "public", "note.md"), "utf8")).toContain("formal");
  });
});

describe("T11 gates through the Gate interface (await approval)", () => {
  it("`bind Gate to StubGate`: await approval calls the native approve with subject and ask", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const doc = writeDoc(world.root, "Author", "a1", "public", "draft.md");
    const built = buildProgram(P.gate);
    const rec = recorder();
    const runner = noRunner();
    const out = await api.runProgram(options(world, built, runner, { args: { doc }, natives: rec.natives }));
    expect(out.value).toBe("approve");
    expect(rec.gateCalls).toEqual([{ subject: doc, ask: "ok?" }]);
    expect(runner.calls).toBe(0);
  });

  it("a `changes` loop asks again until approve (sdlc `gated` shape)", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const doc = writeDoc(world.root, "Author", "a1", "public", "draft.md");
    const built = buildProgram(P.gateLoop);
    const rec = recorder();
    rec.verdicts.push("changes", "changes", "approve");
    const out = await api.runProgram(options(world, built, noRunner(), { args: { doc }, natives: rec.natives }));
    expect(out.value).toBe("approve");
    expect(rec.gateCalls.map((c) => c.ask)).toEqual(["first", "again", "again"]);
  });

  it("a reject verdict raises Rejected with the gate's comment", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const doc = writeDoc(world.root, "Author", "a1", "public", "draft.md");
    const built = buildProgram(P.gateLoop);
    const rec = recorder();
    rec.verdicts.push("changes", "reject");
    const e = await rejection(
      api.runProgram(options(world, built, noRunner(), { args: { doc }, natives: rec.natives })),
    );
    expect(e.kind).toBe("Rejected");
    expect(e.message).toContain("gate said reject");
  });

  it("a fn taking a Gate param (interface-typed) dispatches approvals through it", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const doc = writeDoc(world.root, "Author", "a1", "public", "draft.md");
    const built = buildProgram(P.gatedFn);
    const rec = recorder();
    rec.verdicts.push("changes", "approve");
    const out = await api.runProgram(options(world, built, noRunner(), { args: { doc }, natives: rec.natives }));
    expect(out.value).toBe(doc);
    expect(rec.gateCalls.map((c) => c.ask)).toEqual(["check", "again"]);
  });

  it("await approval without `by:` (a compile error) still fails closed if run: no gate, no call", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const doc = writeDoc(world.root, "Author", "a1", "public", "draft.md");
    const built = buildProgram(P.approvalNoGate, { allowCompileErrors: true });
    expect(built.errors.map((x) => x.code)).toContain("approval-without-gate");
    const rec = recorder();
    const runner = noRunner();
    await rejection(api.runProgram(options(world, built, runner, { args: { doc }, natives: rec.natives })));
    expect(rec.gateCalls).toEqual([]);
    expect(runner.calls).toBe(0);
  });

  it("await approval by a value that is not an object fails closed", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const doc = writeDoc(world.root, "Author", "a1", "public", "draft.md");
    const built = buildProgram(P.approvalBadGate);
    const rec = recorder();
    const runner = noRunner();
    await rejection(api.runProgram(options(world, built, runner, { args: { doc }, natives: rec.natives })));
    expect(rec.gateCalls).toEqual([]);
    expect(runner.calls).toBe(0);
  });
});
