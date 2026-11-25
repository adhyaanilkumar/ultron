// T09 acceptance: native method registry (spec 4 "Native methods": implemented in TypeScript, registered by
// name, with contracts like any method). Written by the independent tester; developers never edit this file.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ClassIR } from "../../../src/compiler/index.js";
import { cleanTemps, codeOf, compileClasses, loadNatives, type NativesApi, type ObjectRef, SOURCE } from "./helpers.js";

let api: NativesApi;
let C: Record<string, ClassIR>;

beforeAll(async () => {
  api = await loadNatives();
  C = compileClasses(SOURCE);
});
afterAll(cleanTemps);

const cls = (name: string): ClassIR => {
  const c = C[name];
  if (!c) throw new Error(`no class ${name}`);
  return c;
};
const self = (cls: string, id = "o1"): ObjectRef => ({
  class: cls,
  id,
  dir: `/x/.agents/${cls}/${id}`,
  sessionId: null,
});

describe("T09 native method registry", () => {
  it("registers and looks up an implementation by class and method name", () => {
    const reg = new api.NativeRegistry();
    const impl = () => 1;
    expect(reg.get("Writer", "ping")).toBeUndefined();
    reg.register("Writer", "ping", impl);
    expect(reg.get("Writer", "ping")).toBe(impl);
    expect(reg.get("Writer", "pong")).toBeUndefined();
    expect(reg.get("Echo", "ping"), "get is exact; invoke resolves inheritance").toBeUndefined();
  });

  it("refuses a duplicate registration", async () => {
    const reg = new api.NativeRegistry();
    reg.register("Writer", "ping", () => 1);
    expect(await codeOf(() => reg.register("Writer", "ping", () => 2))).toBe("duplicate-native");
  });

  it("registries are independent instances", () => {
    const a = new api.NativeRegistry();
    const b = new api.NativeRegistry();
    a.register("Writer", "ping", () => 1);
    expect(b.get("Writer", "ping")).toBeUndefined();
  });

  it("invoke passes self and args and returns the result", async () => {
    const reg = new api.NativeRegistry();
    const seen: unknown[] = [];
    reg.register("Writer", "ping", (s, a) => {
      seen.push([s.id, a]);
      return (a.n as number) * 2;
    });
    expect(await reg.invoke(cls("Writer"), self("Writer"), "ping", { n: 21 })).toBe(42);
    expect(seen).toEqual([["o1", { n: 21 }]]);
  });

  it("invoke awaits an async implementation", async () => {
    const reg = new api.NativeRegistry();
    reg.register("Writer", "ping", async (_s, a) => (a.n as number) + 1);
    expect(await reg.invoke(cls("Writer"), self("Writer"), "ping", { n: 1 })).toBe(2);
  });

  it("invoke on a subclass finds the impl under the defining class (Echo inherits Writer.ping)", async () => {
    const reg = new api.NativeRegistry();
    reg.register("Writer", "ping", () => 7);
    expect(await reg.invoke(cls("Echo"), self("Echo"), "ping", { n: 0 })).toBe(7);
  });

  it("invoke checks args against the method's input schema before calling", async () => {
    const reg = new api.NativeRegistry();
    let called = 0;
    reg.register("Writer", "ping", () => {
      called += 1;
      return 1;
    });
    for (const args of [{ n: "x" }, {}, { n: 1, extra: 2 }]) {
      expect(await codeOf(reg.invoke(cls("Writer"), self("Writer"), "ping", args))).toBe("bad-args");
    }
    expect(called).toBe(0);
  });

  it("invoke checks the result against the method's output schema", async () => {
    const reg = new api.NativeRegistry();
    reg.register("Writer", "ping", () => "not a number");
    expect(await codeOf(reg.invoke(cls("Writer"), self("Writer"), "ping", { n: 1 }))).toBe("contract-violation");
    const reg2 = new api.NativeRegistry();
    reg2.register("Writer", "ping", () => undefined);
    expect(await codeOf(reg2.invoke(cls("Writer"), self("Writer"), "ping", { n: 1 }))).toBe("contract-violation");
  });

  it("invoke refuses a non-native method, an unknown method and a missing impl", async () => {
    const reg = new api.NativeRegistry();
    reg.register("Writer", "go", () => "x"); // registering is by name; invoke still checks the IR
    expect(await codeOf(reg.invoke(cls("Writer"), self("Writer"), "go", { x: "a" }))).toBe("not-native");
    expect(await codeOf(reg.invoke(cls("Writer"), self("Writer"), "nope", {}))).toBe("not-native");
    expect(await codeOf(reg.invoke(cls("Writer"), self("Writer"), "__proto__", {}))).toBe("not-native");
    expect(await codeOf(new api.NativeRegistry().invoke(cls("Writer"), self("Writer"), "ping", { n: 1 }))).toBe(
      "missing-native",
    );
  });
});
