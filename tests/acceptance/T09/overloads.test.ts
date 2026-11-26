// T09 acceptance: constructor overload choice by name set, then Ajv (spec 4 "Polymorphism: constructors"),
// and `new C.factory(...)`. Written by the independent tester; developers never edit this file.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ClassIR } from "../../../src/compiler/index.js";
import {
  cleanTemps,
  codeOf,
  compileClasses,
  FakeRunner,
  loadObjects,
  type ObjectsApi,
  reviewersClasses,
  SOURCE,
  tempRoot,
} from "./helpers.js";

let api: ObjectsApi;
let C: Record<string, ClassIR>;
let R: Record<string, ClassIR>;

beforeAll(async () => {
  api = await loadObjects();
  C = compileClasses(SOURCE);
  R = reviewersClasses();
});
afterAll(cleanTemps);

const cls = (name: string): ClassIR => {
  const c = C[name] ?? R[name];
  if (!c) throw new Error(`no class ${name}`);
  return c;
};
const choose = (name: string, args: Record<string, unknown>, factory?: string) =>
  api.chooseConstructor(cls(name), args, factory);
const chooseCode = (name: string, args: Record<string, unknown>, factory?: string) =>
  codeOf(() => choose(name, args, factory));

describe("T09 overload choice by shape", () => {
  it("picks by the set of given names (Writer: rules / rulesFile / tone)", () => {
    expect(choose("Writer", { rules: "x" })).toEqual({ index: 0 });
    expect(choose("Writer", { rulesFile: "file:///r.md" })).toEqual({ index: 1, name: "fromFile" });
    expect(choose("Writer", { tone: "plain" })).toEqual({ index: 2 });
    expect(choose("Writer", { tone: "formal", level: 2 })).toEqual({ index: 2 });
  });

  it("reviewers.ult: StyleCritic(rulesFile:) picks fromFile by shape, StyleCritic(rules:) the unnamed one", () => {
    expect(choose("StyleCritic", { rulesFile: "file:///rules.md" })).toEqual({ index: 1, name: "fromFile" });
    expect(choose("StyleCritic", { rules: "no passive voice" })).toEqual({ index: 0 });
  });

  it("an implicit empty constructor takes no args", () => {
    expect(choose("Plain", {})).toEqual({ index: 0 });
    expect(choose("CriticGate", {})).toEqual({ index: 0 });
  });

  it("uses Ajv to separate candidates that share a name set (Pick: x text vs x number)", () => {
    expect(choose("Pick", { x: "s" })).toEqual({ index: 0 });
    expect(choose("Pick", { x: 5 })).toEqual({ index: 1, name: "byNumber" });
    expect(choose("Pick", {})).toEqual({ index: 1, name: "byNumber" });
    expect(choose("Pick", { y: "t" })).toEqual({ index: 1, name: "byNumber" });
  });

  it("zero matches raise no-constructor-match", async () => {
    expect(await chooseCode("Writer", {})).toBe("no-constructor-match"); // no ctor has zero required names
    expect(await chooseCode("Writer", { nope: 1 })).toBe("no-constructor-match"); // unknown name
    expect(await chooseCode("Writer", { rules: "r", tone: "plain" })).toBe("no-constructor-match"); // mixed shapes
    expect(await chooseCode("Writer", { tone: "loud" })).toBe("no-constructor-match"); // enum fails Ajv
    expect(await chooseCode("Writer", { rules: 7 })).toBe("no-constructor-match"); // type fails Ajv
    expect(await chooseCode("Writer", { rulesFile: "not a uri" })).toBe("no-constructor-match"); // format fails
    expect(await chooseCode("Pick", { x: true })).toBe("no-constructor-match"); // both candidates fail Ajv
    expect(await chooseCode("Plain", { x: 1 })).toBe("no-constructor-match");
  });

  it("two matches raise ambiguous-constructor (Twin: x text vs other(x?, y?))", async () => {
    expect(await chooseCode("Twin", { x: "s" })).toBe("ambiguous-constructor");
    // Ajv narrows it back to one when the types differ.
    expect(choose("Twin", { y: 1 })).toEqual({ index: 1, name: "other" });
  });

  it("errors are ObjectError instances", () => {
    expect(() => choose("Writer", {})).toThrow(api.ObjectError);
    expect(() => choose("Twin", { x: "s" })).toThrow(api.ObjectError);
  });
});

describe("T09 named factories: new C.factory(...)", () => {
  it("names the constructor directly", () => {
    expect(choose("Writer", { rulesFile: "file:///r.md" }, "fromFile")).toEqual({ index: 1, name: "fromFile" });
    // Even where shape choice would be ambiguous.
    expect(choose("Twin", { x: "s" }, "other")).toEqual({ index: 1, name: "other" });
  });

  it("unknown factory raises unknown-factory", async () => {
    expect(await chooseCode("Writer", { rules: "r" }, "fromUrl")).toBe("unknown-factory");
    expect(await chooseCode("Writer", { rules: "r" }, "")).toBe("unknown-factory");
    expect(await chooseCode("Writer", { rules: "r" }, "FromFile")).toBe("unknown-factory"); // case matters
    expect(await chooseCode("Writer", {}, "constructor")).toBe("unknown-factory");
    expect(await chooseCode("Writer", {}, "__proto__")).toBe("unknown-factory");
  });

  it("args that do not fit the named factory raise bad-args", async () => {
    expect(await chooseCode("Writer", { rules: "r" }, "fromFile")).toBe("bad-args"); // wrong name
    expect(await chooseCode("Writer", {}, "fromFile")).toBe("bad-args"); // missing required
    expect(await chooseCode("Writer", { rulesFile: "file:///r.md", extra: 1 }, "fromFile")).toBe("bad-args");
    expect(await chooseCode("Writer", { rulesFile: 42 }, "fromFile")).toBe("bad-args"); // Ajv type
    expect(await chooseCode("Writer", { rulesFile: "not a uri" }, "fromFile")).toBe("bad-args"); // Ajv format
  });

  it("newObject with factory records the factory and runs its prompt", async () => {
    const root = tempRoot();
    const runner = new FakeRunner();
    const ref = await api.newObject({
      root,
      classIr: cls("StyleCritic"),
      args: { rulesFile: "file:///rules.md" },
      factory: "fromFile",
      id: "f1",
      runner,
    });
    const o = JSON.parse(readFileSync(join(ref.dir, "object.json"), "utf8"));
    expect(o.ctor).toEqual({ index: 1, name: "fromFile" });
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.call.args).toEqual({ rulesFile: "file:///rules.md" });
  });
});

describe("T09 newObject refuses bad args before writing anything", () => {
  it("zero, two, bad-args and unknown factory leave no instance dir and make no runner call", async () => {
    const cases: [string, Record<string, unknown>, string | undefined, string][] = [
      ["Writer", { tone: "loud" }, undefined, "no-constructor-match"],
      ["Twin", { x: "s" }, undefined, "ambiguous-constructor"],
      ["Writer", { rulesFile: 42 }, "fromFile", "bad-args"],
      ["Writer", { rules: "r" }, "nope", "unknown-factory"],
    ];
    for (const [name, args, factory, code] of cases) {
      const root = tempRoot();
      const runner = new FakeRunner();
      expect(await codeOf(api.newObject({ root, classIr: cls(name), args, factory, id: "x1", runner }))).toBe(code);
      expect(existsSync(join(root, ".agents", name, "x1")), `${name} ${code}: no dir`).toBe(false);
      expect(runner.calls).toHaveLength(0);
    }
  });
});
