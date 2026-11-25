// T09 developer unit tests: native method registry (spec 4 "Native methods").
import { describe, expect, it } from "vitest";
import { type ClassIR, compile } from "../../src/compiler/index.js";
import { parseString } from "../../src/language/parse.js";
import { NativeRegistry } from "../../src/runtime/natives.js";
import { ObjectError, type ObjectRef } from "../../src/runtime/objects.js";

const { ast } = parseString(
  `package unit
agent N {
  model: "haiku"
  tools: ["Read"]
  native twice(n: number) -> number
  native hello(name: text) -> text
}
agent M extends N { }
`,
  "n.vis",
);
const classes = Object.fromEntries(compile(ast, { package: "unit" }).classes.map((c) => [c.name, c]));
const N = classes.N as ClassIR;
const M = classes.M as ClassIR;
const self: ObjectRef = { class: "N", id: "n1", dir: "/x", sessionId: null };

async function code(p: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    expect(e).toBeInstanceOf(ObjectError);
    return (e as ObjectError).code;
  }
  return "no error";
}

describe("NativeRegistry", () => {
  it("register, get, duplicate", async () => {
    const reg = new NativeRegistry();
    const f = () => 1;
    reg.register("N", "twice", f);
    expect(reg.get("N", "twice")).toBe(f);
    expect(reg.get("N", "hello")).toBeUndefined();
    expect(reg.get("__proto__", "twice")).toBeUndefined();
    expect(await code(() => reg.register("N", "twice", f))).toBe("duplicate-native");
  });

  it("invoke checks input, output and inheritance", async () => {
    const reg = new NativeRegistry();
    reg.register("N", "twice", (_s, a) => (a.n as number) * 2);
    reg.register("N", "hello", () => 5);
    expect(await reg.invoke(N, self, "twice", { n: 4 })).toBe(8);
    expect(await reg.invoke(M, { ...self, class: "M" }, "twice", { n: 1 })).toBe(2);
    expect(await code(reg.invoke(N, self, "twice", { n: "4" }))).toBe("bad-args");
    expect(await code(reg.invoke(N, self, "twice", [] as unknown as Record<string, unknown>))).toBe("bad-args");
    expect(await code(reg.invoke(N, self, "hello", { name: "a" }))).toBe("contract-violation");
    expect(await code(reg.invoke(N, self, "toString", {}))).toBe("not-native");
  });

  it("an impl that throws propagates its error", async () => {
    const reg = new NativeRegistry();
    reg.register("N", "twice", () => {
      throw new Error("inner");
    });
    await expect(reg.invoke(N, self, "twice", { n: 1 })).rejects.toThrow("inner");
  });
});
