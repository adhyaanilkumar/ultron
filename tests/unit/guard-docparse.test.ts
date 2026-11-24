// T08 developer unit tests: frontmatter split, safe YAML, strict JSON, literal Edit application.
import { describe, expect, it } from "vitest";
import { applyEdit, parseJsonSafe, parseState, parseYamlSafe, splitFrontmatter } from "../../src/guard/docparse.js";

const BOM = String.fromCodePoint(0xfeff);

describe("splitFrontmatter", () => {
  it("returns the first block, LF-joined, without the body", () => {
    const r = splitFrontmatter("---\r\na: 1\r\nb: 2\r\n---\r\nbody\n---\nc: 3\n---\n");
    expect(r).toEqual({ ok: true, value: "a: 1\nb: 2" });
  });
  it("accepts a leading BOM and a closing fence at end of file", () => {
    expect(splitFrontmatter(`${BOM}---\na: 1\n---`)).toEqual({ ok: true, value: "a: 1" });
  });
  it("denies missing, unclosed or late frontmatter", () => {
    for (const t of ["", "a: 1\n", "---\na: 1\n", "\n---\na: 1\n---\n", "--- \na: 1\n---\n", "----\na\n----\n"]) {
      expect(splitFrontmatter(t).ok).toBe(false);
    }
  });
});

describe("parseYamlSafe", () => {
  it("parses a plain mapping with core-schema scalars", () => {
    expect(parseYamlSafe("a: 1\nb: yes\nc: [x, 2]\nd: null")).toEqual({
      ok: true,
      value: { a: 1, b: "yes", c: ["x", 2], d: null },
    });
  });
  it.each([
    ["duplicate keys", "a: 1\na: 2"],
    ["keys equal after stringify", "1: a\n'1': b"],
    ["anchor", "a: &x 1"],
    ["alias", "a: 1\nb: *x"],
    ["merge key", "<<: {a: 1}"],
    ["__proto__", "__proto__: {p: 1}"],
    ["nested __proto__", "a:\n  __proto__: 1"],
    ["custom tag", "a: !foo 1"],
    ["complex key", "? [a]\n: 1"],
    ["syntax error", "a: [1"],
    ["two documents", "a: 1\n---\nb: 2"],
    ["not a mapping", "- a"],
    ["scalar", "text"],
    ["empty", ""],
  ])("denies %s", (_n, src) => {
    expect(parseYamlSafe(src).ok).toBe(false);
  });
  it("allows core tags like !!str", () => {
    expect(parseYamlSafe("a: !!str 1")).toEqual({ ok: true, value: { a: "1" } });
  });
});

describe("parseJsonSafe", () => {
  it("parses strict JSON", () => {
    expect(parseJsonSafe('{"a": [1, {"b": "c"}]}')).toEqual({ ok: true, value: { a: [1, { b: "c" }] } });
  });
  it.each([
    ["syntax", "{a: 1}"],
    ["duplicate", '{"a": 1, "a": 2}'],
    ["duplicate after unescape", `{"a": 1, "${String.fromCodePoint(92)}u0061": 2}`],
    ["nested duplicate", '{"x": [{"a": 1, "a": 1}]}'],
    ["__proto__", '{"__proto__": {}}'],
    ["empty", ""],
  ])("denies %s", (_n, src) => {
    expect(parseJsonSafe(src).ok).toBe(false);
  });
  it("same key in sibling objects is fine", () => {
    expect(parseJsonSafe('[{"a": 1}, {"a": 2}]').ok).toBe(true);
  });
});

describe("parseState", () => {
  it("doc kind reads frontmatter; json kind reads the whole file", () => {
    expect(parseState("doc", "---\na: 1\n---\n# b\n")).toEqual({ ok: true, value: { a: 1 } });
    expect(parseState("json", '{"a": 1}\n')).toEqual({ ok: true, value: { a: 1 } });
  });
});

describe("applyEdit", () => {
  it("replaces one unique match literally", () => {
    expect(applyEdit("a X b", "X", "$&$'", false)).toEqual({ ok: true, value: "a $&$' b" });
  });
  it("replace_all replaces every match literally", () => {
    expect(applyEdit("X-X-X", "X", "$1", true)).toEqual({ ok: true, value: "$1-$1-$1" });
  });
  it("denies empty, missing or ambiguous old_string", () => {
    expect(applyEdit("abc", "", "x", false).ok).toBe(false);
    expect(applyEdit("abc", "z", "x", false).ok).toBe(false);
    expect(applyEdit("aa", "a", "x", false).ok).toBe(false);
  });
  it("CRLF file: a multi-line old_string written with LF still matches", () => {
    expect(applyEdit("a\r\nb\r\nc", "a\nb", "z", false)).toEqual({ ok: true, value: "z\nc" });
  });
});
