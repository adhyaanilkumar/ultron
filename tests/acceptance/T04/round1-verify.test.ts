// T04 acceptance, tester round-1 verification: inputs the first test pass did not try.
// Written by the independent tester after round 1. Developers never edit this file.
import { describe, expect, it } from "vitest";
import { compileSchemas } from "../../../src/compiler/schema.js";
import {
  at,
  compileClean,
  expectAccepts,
  expectProblem,
  expectRejects,
  type Json,
  parseOk,
  prop,
  validator,
  walk,
} from "./helpers.js";

/** `depth` types, each holding two fields of the next one (a diamond chain). */
function diamonds(depth: number): string {
  const lines: string[] = [];
  for (let i = 0; i < depth; i++) lines.push(`type T${i} {\n  a: T${i + 1}\n  b: T${i + 1}\n}`);
  lines.push(`type T${depth} {\n  leaf: text\n}`);
  return `${lines.join("\n")}\n`;
}

describe("T04 round 1: size and termination", () => {
  // A synchronous blow-up cannot be stopped by a Vitest timeout (depth 30 hung the run), so measure growth on
  // small chains: each extra level must not double the emitted schema. Inlining every use is 2^depth.
  // Rejecting such programs with a clear diagnostic is accepted too.
  it("a diamond chain of named types does not grow exponentially", () => {
    const size = (depth: number): number | undefined => {
      const set = compileSchemas(parseOk(diamonds(depth)));
      if (set.diagnostics.length > 0) return undefined;
      return JSON.stringify(at(set.types, "T0")).length;
    };
    const small = size(8);
    const large = size(12);
    if (small === undefined || large === undefined) return;
    expect(large / small, `T0 size depth 8 = ${small}, depth 12 = ${large} chars`).toBeLessThan(4);
  });

  it("a long mutual-recursion ring A0 -> A1 -> ... -> A0 is flagged, not looped", () => {
    const n = 40;
    const lines: string[] = [];
    for (let i = 0; i < n; i++) lines.push(`type A${i} {\n  next: A${(i + 1) % n}\n}`);
    expectProblem(`${lines.join("\n")}\n`, "A0");
  });

  it("recursion through a list inside an optional field of a third type is flagged", () => {
    expectProblem("type A {\n  b?: B\n}\ntype B {\n  cs: C[]\n}\ntype C {\n  a?: A\n}\n", "A");
  });
});

describe("T04 round 1: ref<T> URIs must not escape their access level", () => {
  const src = "doc Spec {\n  title: text\n}\n";
  const { root } = (() => {
    const set = compileClean(`${src}type W {\n  v: ref<Spec>\n}\n`);
    return { root: at(set.types, "W") };
  })();

  it.each([
    "ult://Planner/p1/public/../private/secret.md",
    "ult://Planner/p1/public/a/../../private/secret.md",
    "ult://Planner/../public/spec.md",
    "ult://Planner/./public/spec.md",
    "ult://Planner/p1/public/..",
    "ult://Planner/p1/public/a/..",
  ])("rejects %s", (bad) => {
    expectRejects(root, { v: bad });
  });

  it("output mode rejects the same escape", () => {
    const set = compileClean(`${src}type W {\n  v: ref<Spec>\n}\n`, "output");
    expectRejects(at(set.types, "W"), { v: "ult://Planner/p1/public/../private/secret.md" });
  });

  it("still accepts nested paths and dotted file names", () => {
    expectAccepts(root, { v: "ult://Planner/p1/public/notes/v1.2/a.b.md" });
  });
});

describe("T04 round 1: small cases", () => {
  it("an enum with a single value", () => {
    const set = compileClean("enum Only { one }\ntype T {\n  o: Only\n}\n");
    expect(at(set.types, "Only").enum).toEqual(["one"]);
    expectAccepts(at(set.types, "T"), { o: "one" });
    expectRejects(at(set.types, "T"), { o: "two" });
  });

  it("optional + default: not required, default kept and valid", () => {
    const set = compileClean("type T {\n  a: text\n  n?: number = 3\n}\n");
    const t = at(set.types, "T");
    expect((t.required as string[]).includes("n")).toBe(false);
    expect(prop(set, "T", "n").default).toBe(3);
    expectAccepts(t, { a: "x" });
    expectRejects(t, { a: "x", n: "3" });
  });

  it("a list field with a scalar default is reported", () => {
    expectProblem('type T {\n  xs: text[] = "a"\n}\n', "T");
  });

  it("doc frontmatter stays closed in output mode, and nested type fields too", () => {
    const set = compileClean("type In {\n  a: text\n}\ndoc D {\n  i: In\n  t: text\n  body: markdown\n}\n", "output");
    const d = at(set.docs, "D");
    expectAccepts(d, { i: { a: "x" }, t: "y" });
    expectRejects(d, { i: { a: "x" }, t: "y", body: "z" });
    expectRejects(d, { i: { a: "x", b: 1 }, t: "y" });
  });

  it("a field named __proto__ is kept as a real property or reported", () => {
    const ast = parseOk("type T {\n  __proto__: text\n}\n");
    const set = compileSchemas(ast);
    if (set.diagnostics.length > 0) return;
    const t = at(set.types, "T");
    expect(Object.keys(JSON.parse(JSON.stringify(t)).properties)).toEqual(["__proto__"]);
  });

  it("every schema in output mode, for every datatype in a list, avoids bounds and oneOf", () => {
    const set = compileClean(
      'enum E { x }\ndoc S {\n  t: text\n}\ntype I {\n  n: number\n}\ntype L {\n  a: text[]\n  b: markdown[]\n  c: code[]\n  d: number[]\n  e: bool[]\n  f: signal[]\n  g: embedding[]\n  h: blob<"image/png">[]\n  i: uri[]\n  j: ref<S>[]\n  k: E[]\n  l: I[]\n}\n',
      "output",
    );
    const l = at(set.types, "L");
    validator(l);
    walk(l, (node: Json, path) => {
      for (const key of ["oneOf", "not", "minimum", "maximum", "minLength", "maxLength", "maxItems", "$schema"]) {
        expect(Object.hasOwn(node, key), `${path} has ${key}`).toBe(false);
      }
      for (const key of Object.keys(node)) {
        if (key !== "properties" && !path.endsWith("/properties")) {
          expect(key.startsWith("x-"), `${path} has vendor keyword ${key}`).toBe(false);
        }
      }
    });
  });
});
