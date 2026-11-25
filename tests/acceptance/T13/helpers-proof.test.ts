// Proves the T13 helpers, programs and fixtures against the real T02-T11 code, without any T13 code.
// These tests pass before T13 exists; if one fails, the helper is wrong, not the implementation.
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonical, IS_WINDOWS } from "../../../src/guard/paths.js";
import { newObject } from "../../../src/runtime/objects.js";
import { FakeDriver } from "../../../src/session/index.js";
import {
  buildProgram,
  deferred,
  flush,
  GatedDriver,
  Held,
  loadInterpreter,
  makeWorld,
  RecordingRunner,
  runOptions,
  session,
  stubEscalators,
  until,
  type World,
  watch,
  writeDoc,
  writeStep,
} from "./helpers.js";
import { P } from "./programs.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

const noRun = { call: async () => Promise.reject(new Error("no session call expected")) };

describe("T13 helpers proof: sources", () => {
  it.each(Object.keys(P))("program %s parses and compiles", (name) => {
    const b = buildProgram(P[name as keyof typeof P]);
    expect(b.program.body.length).toBeGreaterThan(0);
  });

  it("the compiled loops carry parallel and max as written", () => {
    const find = (src: string): [string, string] | undefined => {
      const f = buildProgram(src).program.body.find((x) => x.kind === "for") as
        | { parallel: boolean; max?: number }
        | undefined;
      return f ? [String(f.parallel), String(f.max)] : undefined;
    };
    expect(find(P.cap2)).toEqual(["true", "2"]);
    expect(find(P.capMaxSafe)?.[1]).toBe("9007199254740991");
    expect(find(P.cap)).toEqual(["true", "undefined"]);
  });

  it("the T11 interpreter (sequential today) runs a cap program to the end when nothing is held", async () => {
    const api = await loadInterpreter();
    world = makeWorld();
    const held = new Held(() => false);
    const out = await api.runProgram(
      runOptions(world, buildProgram(P.cap2), noRun, { natives: held.natives, args: { xs: ["a", "b", "c"] } }),
    );
    expect(out.value).toBe("after");
    expect(held.started).toEqual(["a", "b", "c"]);
    expect(held.marks).toEqual(["a", "b", "c"]);
    expect(held.high).toBe(1);
  });
});

describe("T13 helpers proof: waiting and holding", () => {
  it("until() gives up with a clear error when the condition never holds", async () => {
    await expect(until(() => false, "never", 50)).rejects.toThrow(/gave up after 50 event-loop turns.*never/);
  });

  it("watch() reports pending, then the outcome", async () => {
    const d = deferred();
    const w = watch(d.promise.then(() => 7));
    await flush(5);
    expect(w.state()).toBe("pending");
    d.resolve();
    await until(() => w.state() !== "pending", "settled");
    expect(w.value()).toBe(7);
    const bad = watch(Promise.reject(Object.assign(new Error("x"), { kind: "Raised" })));
    await until(() => bad.state() === "rejected", "rejected");
    expect(bad.error()?.kind).toBe("Raised");
  });

  it("Held counts calls in flight through the real NativeRegistry and holds until released", async () => {
    world = makeWorld();
    const b = buildProgram(P.cap);
    const cls = b.classes.Hold;
    if (!cls) throw new Error("no Hold class");
    const ref = await newObject({ root: world.root, classIr: cls, args: {}, runner: noRun });
    const held = new Held((x) => x !== "free");
    const calls = ["a", "b", "free"].map((x) => watch(held.natives.invoke(cls, ref, "note", { x })));
    await until(() => held.started.length === 3, "3 started");
    await flush(20);
    expect(held.high).toBe(3);
    expect(calls.map((c) => c.state())).toEqual(["pending", "pending", "fulfilled"]);
    held.release("a");
    await until(() => calls[0]?.state() === "fulfilled", "a done");
    expect(calls[1]?.state()).toBe("pending");
    held.releaseAll();
    await until(() => calls[1]?.state() === "fulfilled", "b done");
    expect(held.inFlight).toBe(0);
    // Today natives get no context (T13 adds the 3rd argument).
    expect(held.contexts.map((c) => c.iteration)).toEqual([undefined, undefined, undefined]);
  });

  it("StubGate builds its id from the gate object and the context it is given", async () => {
    world = makeWorld();
    const b = buildProgram(P.gateIds);
    const gate = b.classes.StubGate;
    if (!gate) throw new Error("no StubGate");
    const ref = await newObject({ root: world.root, classIr: gate, args: {}, runner: noRun, id: "g1" });
    const held = new Held(() => false);
    const subject = writeDoc(world.root, "Hold", "h1", "public", "spec.md");
    const d = await held.natives.invoke(gate, ref, "approve", { subject, ask: "q" });
    expect(d).toEqual({ verdict: "approve", comment: "g1@null" });
    expect(held.gateIds).toEqual([{ ask: "q", id: "g1@null" }]);
  });

  it("GatedDriver holds sessions; FakeDriver fixtures follow the release order", async () => {
    world = makeWorld();
    const file = join(world.workspace, "out.txt");
    const fake = new FakeDriver({ fixtures: { "K.m": [writeStep(file, "first"), writeStep(file, "second")] } });
    const g = new GatedDriver(fake);
    const drain = async (prompt: string) => {
      const ev = [];
      for await (const e of g.run({ key: "K.m", prompt, options: { cwd: world?.root } })) ev.push(e);
      return ev;
    };
    const a = watch(drain("item a"));
    const b = watch(drain("item b"));
    await until(() => g.started.length === 2, "2 started");
    expect(g.inFlight).toBe(2);
    g.releaseWhere("item b");
    await until(() => b.state() === "fulfilled", "b done");
    expect(readFileSync(file, "utf8")).toBe("first");
    expect(a.state()).toBe("pending");
    g.releaseAll();
    await until(() => a.state() === "fulfilled", "a done");
    expect(readFileSync(file, "utf8")).toBe("second");
    expect(g.high).toBe(2);
    expect(g.inFlight).toBe(0);
  });

  it("session() wires FakeDriver -> GatedDriver -> SessionManager, with the guard journal", async () => {
    world = makeWorld();
    const b = buildProgram(P.writers);
    const file = join(world.workspace, "out.txt");
    const s = session(world, b, { "Writer.write": [writeStep(file, "x")] }, { hold: false });
    const cls = b.classes.Writer;
    if (!cls) throw new Error("no Writer");
    const ref = await newObject({ root: world.root, classIr: cls, args: {}, runner: noRun });
    const r = await s.manager.call({
      objectDir: ref.dir,
      className: "Writer",
      method: "write",
      args: { x: "a" },
      allowApiKey: true,
    });
    expect(r.subtype).toBe("success");
    expect(readFileSync(file, "utf8")).toBe("x");
    expect(s.journal.some((e) => e.tool === "Write" && e.decision === "allow")).toBe(true);
    expect(s.gated.started[0]?.prompt).toContain("Write for item a.");
  });

  it("RecordingRunner records calls and holds them when asked", async () => {
    const r = new RecordingRunner(true);
    const p = watch(r.call({ objectDir: "d", className: "Doer", method: "work", args: { x: "a" } }));
    await flush(5);
    expect(p.state()).toBe("pending");
    expect(r.high).toBe(1);
    r.releaseAll();
    await until(() => p.state() === "fulfilled", "done");
    expect(p.value()?.subtype).toBe("success");
  });

  it("stubEscalators records escalations by class StubEsc", async () => {
    world = makeWorld();
    const s = stubEscalators();
    const held = new Held(() => false);
    const out = await (await loadInterpreter()).runProgram(
      runOptions(world, buildProgram(P.outerTry), noRun, {
        natives: held.natives,
        escalators: s.escalators,
        args: { xs: ["a", "b"] },
      }),
    );
    expect(out.value).toBe("after");
    expect(s.calls.map((c) => c.kind)).toEqual(["CommandFailed"]);
  });
});

describe("T13 helpers proof: path variants used by the claim tests resolve to one canonical key", () => {
  it("case, trailing dots, `..`, separators, relative paths and a junction all name ws/real/f.txt", () => {
    world = makeWorld();
    const real = join(world.workspace, "real");
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, "f.txt"), "x");
    symlinkSync(real, join(world.workspace, "link"), IS_WINDOWS ? "junction" : "dir");
    const inst = join(world.root, ".agents", "Writer", "w1");
    mkdirSync(inst, { recursive: true });
    const key = (p: string) => {
      const c = canonical(inst, p);
      if (!c.ok) throw new Error(c.reason);
      return c.key;
    };
    const want = key(join(real, "f.txt"));
    const variants = [
      join(world.workspace, "link", "f.txt"),
      join(world.workspace, "real", "sub", "..", "f.txt"),
      join(world.workspace, "real", "f.txt").split("\\").join("/"),
      "../../../ws/real/f.txt",
    ];
    if (IS_WINDOWS) {
      variants.push(join(world.workspace, "REAL", "F.TXT"));
      variants.push(`${join(world.workspace, "real", "f.txt")}.`);
      variants.push(`${join(world.workspace, "real", "f.txt")} `);
    }
    for (const v of variants) expect(key(v), v).toBe(want);
  });
});
