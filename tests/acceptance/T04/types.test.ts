// T04 acceptance: one test per ultron datatype (tasks.md T04; spec 3.3). See helpers.ts for the API.
// Written by the independent tester before any implementation exists. Developers never edit this file.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileSchemas, typeRefSchema } from "../../../src/compiler/schema.js";
import {
  at,
  compileClean,
  DIALECT,
  deref,
  expectAccepts,
  expectRejects,
  type Json,
  parseOk,
  prop,
  validator,
  wrap,
} from "./helpers.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

describe("T04 primitives (spec 3.3)", () => {
  it.each(["text", "markdown", "code"])("%s is a string", (t) => {
    const { set, root } = wrap(t);
    expect(prop(set, "W", "v").type).toBe("string");
    expectAccepts(root, { v: "hello\nworld" });
    expectRejects(root, { v: 42 });
    expectRejects(root, { v: null });
  });

  it("markdown carries the contentMediaType hint text/markdown", () => {
    const { set } = wrap("markdown");
    expect(prop(set, "W", "v").contentMediaType).toBe("text/markdown");
  });

  it("number is a JSON number (ints and floats)", () => {
    const { set, root } = wrap("number");
    expect(prop(set, "W", "v").type).toBe("number");
    expectAccepts(root, { v: 3 });
    expectAccepts(root, { v: -0.25 });
    expectRejects(root, { v: "3" });
  });

  it("bool is a JSON boolean", () => {
    const { set, root } = wrap("bool");
    expect(prop(set, "W", "v").type).toBe("boolean");
    expectAccepts(root, { v: false });
    expectRejects(root, { v: "true" });
    expectRejects(root, { v: 1 });
  });

  it("signal is a closed {value: boolean, confidence: number 0..1}", () => {
    const { set, root } = wrap("signal");
    const s = prop(set, "W", "v");
    expect(s.type).toBe("object");
    expect(s.additionalProperties).toBe(false);
    expect([...((s.required as string[]) ?? [])].sort()).toEqual(["confidence", "value"]);
    const props = s.properties as Record<string, Json>;
    expect(deref(root, at(props, "value")).type).toBe("boolean");
    const conf = deref(root, at(props, "confidence"));
    expect(conf.type).toBe("number");
    expect(conf.minimum).toBe(0);
    expect(conf.maximum).toBe(1);
    expectAccepts(root, { v: { value: true, confidence: 0.8 } });
    expectAccepts(root, { v: { value: false, confidence: 0 } });
    expectAccepts(root, { v: { value: false, confidence: 1 } });
    expectRejects(root, { v: { value: true, confidence: 1.5 } });
    expectRejects(root, { v: { value: true, confidence: -0.1 } });
    expectRejects(root, { v: { value: true } });
    expectRejects(root, { v: { value: "yes", confidence: 0.5 } });
    expectRejects(root, { v: { value: true, confidence: 0.5, why: "x" } });
    expectRejects(root, { v: true });
  });

  it("embedding is a uri-format string (a ref to a vector file or store)", () => {
    const { set, root } = wrap("embedding");
    const e = prop(set, "W", "v");
    expect(e.type).toBe("string");
    expect(e.format).toBe("uri");
    expectAccepts(root, { v: "file:///vectors/doc1.npy" });
    expectRejects(root, { v: "not a uri" });
    expectRejects(root, { v: [0.1, 0.2, 0.3] });
  });

  it('blob<"image/png"> is a uri-format string with the mime recorded as contentMediaType', () => {
    const { set, root } = wrap('blob<"image/png">');
    const b = prop(set, "W", "v");
    expect(b.type).toBe("string");
    expect(b.format).toBe("uri");
    expect(b.contentMediaType).toBe("image/png");
    expectAccepts(root, { v: "file:///shots/home.png" });
    expectRejects(root, { v: "home png" });
    expectRejects(root, { v: 7 });
  });

  it("two blob fields keep their own mime types", () => {
    const set = compileClean('type M {\n  pic: blob<"image/png">\n  clip: blob<"audio/wav">\n}\n');
    expect(prop(set, "M", "pic").contentMediaType).toBe("image/png");
    expect(prop(set, "M", "clip").contentMediaType).toBe("audio/wav");
  });

  it("uri is a uri-format string", () => {
    const { set, root } = wrap("uri");
    const u = prop(set, "W", "v");
    expect(u.type).toBe("string");
    expect(u.format).toBe("uri");
    expectAccepts(root, { v: "https://example.com/a?b=c" });
    expectAccepts(root, { v: "file:///C:/git/repo/spec.md" });
    expectRejects(root, { v: "just words" });
  });
});

describe("T04 ref<T> (spec 3.3: vis://<Class>/<id>/<access>/<path>)", () => {
  const src = "doc Spec {\n  title: text\n}\n";

  it("accepts vis:// URIs with public/protected/private access and a path", () => {
    const { set, root } = wrap("ref<Spec>", src);
    expect(prop(set, "W", "v").type).toBe("string");
    expectAccepts(root, { v: "vis://SpecWriter/s1/public/spec.md" });
    expectAccepts(root, { v: "vis://Critic/c-2/protected/findings.md" });
    expectAccepts(root, { v: "vis://Planner/p1/private/notes/deep/a.md" });
  });

  it("rejects other schemes, bad access levels, and missing parts", () => {
    const { root } = wrap("ref<Spec>", src);
    for (const bad of [
      "file:///spec.md",
      "https://x/SpecWriter/s1/public/spec.md",
      "vis://SpecWriter/s1/secret/spec.md",
      "vis://SpecWriter/s1/public/",
      "vis://SpecWriter/s1/public",
      "vis://SpecWriter/public/spec.md",
      "vis:///s1/public/spec.md",
      "",
    ]) {
      expectRejects(root, { v: bad });
    }
    expectRejects(root, { v: 12 });
  });

  it("records the target type T in the schema", () => {
    const { set } = wrap("ref<Spec>", src);
    expect(JSON.stringify(prop(set, "W", "v"))).toContain("Spec");
  });
});

describe("T04 enums", () => {
  it("enum X {...} emits a JSON Schema enum of its literals", () => {
    const set = compileClean("enum Verdict { approve, changes, reject, }\n");
    const v = at(set.types, "Verdict");
    expect(v.enum).toEqual(["approve", "changes", "reject"]);
    expectAccepts(v, "changes");
    expectRejects(v, "maybe");
    expectRejects(v, "Approve");
    expectRejects(v, 0);
  });

  it("an enum used as a field type validates through the field", () => {
    const { root } = wrap("Tone", "enum Tone { plain, formal }\n");
    expectAccepts(root, { v: "formal" });
    expectRejects(root, { v: "casual" });
  });

  it("enum literals that are soft keywords stay as written", () => {
    const set = compileClean("enum Kind { doc, type, text }\n");
    expect(at(set.types, "Kind").enum).toEqual(["doc", "type", "text"]);
  });
});

describe("T04 closed type objects", () => {
  const src = "type Summary {\n  title: text\n  bullets: text[]\n  score: number\n}\n";

  it("type X {...} is an object with additionalProperties:false and every non-optional field required", () => {
    const set = compileClean(src);
    const s = at(set.types, "Summary");
    expect(s.$schema).toBe(DIALECT);
    const obj = deref(s, s);
    expect(obj.type).toBe("object");
    expect(obj.additionalProperties).toBe(false);
    expect(Object.keys(obj.properties as Json).sort()).toEqual(["bullets", "score", "title"]);
    expect([...(obj.required as string[])].sort()).toEqual(["bullets", "score", "title"]);
  });

  it("valid sample passes; extra, missing and mistyped fields fail", () => {
    const s = at(compileClean(src).types, "Summary");
    expectAccepts(s, { title: "t", bullets: ["a", "b"], score: 2 });
    expectRejects(s, { title: "t", bullets: [], score: 2, extra: 1 });
    expectRejects(s, { title: "t", bullets: [] });
    expectRejects(s, { title: "t", bullets: "a", score: 2 });
    expectRejects(s, ["t"]);
  });

  it("nested named types are closed too", () => {
    const set = compileClean("type Inner {\n  a: text\n}\ntype Outer {\n  inner: Inner\n}\n");
    const o = at(set.types, "Outer");
    expectAccepts(o, { inner: { a: "x" } });
    expectRejects(o, { inner: { a: "x", b: "y" } });
    expectRejects(o, { inner: {} });
  });

  it("graph shape: a type with nodes[] and edges[] (spec 3.3)", () => {
    const set = compileClean(
      "type Node {\n  id: text\n}\ntype Edge {\n  from: text\n  to: text\n}\ntype Dag {\n  nodes: Node[]\n  edges: Edge[]\n}\n",
    );
    const d = at(set.types, "Dag");
    expectAccepts(d, { nodes: [{ id: "a" }, { id: "b" }], edges: [{ from: "a", to: "b" }] });
    expectRejects(d, { nodes: [{ id: "a" }], edges: [{ from: "a" }] });
  });
});

describe("T04 optional fields", () => {
  it("a `?` field is in properties but not in required", () => {
    const set = compileClean("type T {\n  a: text\n  b?: number\n}\n");
    const t = at(set.types, "T");
    const obj = deref(t, t);
    expect(Object.keys(obj.properties as Json).sort()).toEqual(["a", "b"]);
    expect(obj.required).toEqual(["a"]);
    expectAccepts(t, { a: "x" });
    expectAccepts(t, { a: "x", b: 1 });
    expectRejects(t, { b: 1 });
    expectRejects(t, { a: "x", b: "one" });
  });
});

describe("T04 lists", () => {
  it("T[] is an array of T", () => {
    const { set, root } = wrap("number[]");
    const l = prop(set, "W", "v");
    expect(l.type).toBe("array");
    expect(deref(root, l.items as Json).type).toBe("number");
    expectAccepts(root, { v: [] });
    expectAccepts(root, { v: [1, 2.5] });
    expectRejects(root, { v: [1, "2"] });
    expectRejects(root, { v: 1 });
  });

  it("lists of enums, refs, signals and closed types validate each item", () => {
    const set = compileClean(
      'enum Tone { plain, formal }\ndoc Spec {\n  title: text\n}\ntype Item {\n  n: number\n}\ntype L {\n  tones: Tone[]\n  specs: ref<Spec>[]\n  votes: signal[]\n  items: Item[]\n  pics: blob<"image/png">[]\n}\n',
    );
    const l = at(set.types, "L");
    const ok = {
      tones: ["plain", "formal"],
      specs: ["vis://SpecWriter/s1/public/spec.md"],
      votes: [{ value: true, confidence: 0.9 }],
      items: [{ n: 1 }],
      pics: ["file:///a.png"],
    };
    expectAccepts(l, ok);
    expectRejects(l, { ...ok, tones: ["loud"] });
    expectRejects(l, { ...ok, specs: ["file:///spec.md"] });
    expectRejects(l, { ...ok, votes: [{ value: true, confidence: 2 }] });
    expectRejects(l, { ...ok, items: [{ n: 1, m: 2 }] });
    expectRejects(l, { ...ok, pics: ["not a uri"] });
  });
});

describe("T04 doc frontmatter schemas", () => {
  const src =
    "enum Status { draft, approved }\n/// A design spec.\ndoc Spec {\n  /// Short title\n  title: text\n  status: Status\n  version?: number\n  owner: ref<Spec>\n  body: markdown\n}\n";

  it("doc X {...} emits a closed frontmatter schema under docs, not types", () => {
    const set = compileClean(src);
    expect(set.types.Spec).toBeUndefined();
    const d = at(set.docs, "Spec");
    expect(d.$schema).toBe(DIALECT);
    const obj = deref(d, d);
    expect(obj.type).toBe("object");
    expect(obj.additionalProperties).toBe(false);
    expect(Object.keys(obj.properties as Json).sort()).toEqual(["owner", "status", "title", "version"]);
    expect([...(obj.required as string[])].sort()).toEqual(["owner", "status", "title"]);
  });

  it("the body is not a frontmatter field", () => {
    const d = at(compileClean(src).docs, "Spec");
    const obj = deref(d, d);
    expect((obj.properties as Json).body).toBeUndefined();
    expectRejects(d, { title: "t", status: "draft", owner: "vis://S/s/public/a.md", body: "# x" });
  });

  it("valid and invalid frontmatter samples", () => {
    const d = at(compileClean(src).docs, "Spec");
    const ok = { title: "V0", status: "draft", owner: "vis://SpecWriter/s1/public/spec.md" };
    expectAccepts(d, ok);
    expectAccepts(d, { ...ok, version: 2 });
    expectRejects(d, { ...ok, status: "done" });
    expectRejects(d, { title: "V0", status: "draft" });
    expectRejects(d, { ...ok, reviewer: "me" });
  });

  it("a doc with no body clause still compiles", () => {
    const d = at(compileClean("doc Note {\n  when: text\n}\n").docs, "Note");
    expectAccepts(d, { when: "today" });
  });
});

describe("T04 `///` doc comments become description", () => {
  it("on fields, types, enums and docs", () => {
    const set = compileClean(
      "/// How formal to be.\nenum Tone { plain, formal }\n/// A short summary.\ntype Summary {\n  /// One-line headline\n  title: text\n  /// The bullets.\n  bullets: text[]\n}\n/// The intent doc.\ndoc Intent {\n  /// What hurts\n  problem: text\n}\n",
    );
    expect(prop(set, "Summary", "title").description).toBe("One-line headline");
    expect(prop(set, "Summary", "bullets").description).toBe("The bullets.");
    const summary = at(set.types, "Summary");
    expect(deref(summary, summary).description).toBe("A short summary.");
    expect(at(set.types, "Tone").description).toBe("How formal to be.");
    const intent = at(set.docs, "Intent");
    expect(deref(intent, intent).description).toBe("The intent doc.");
    const problem = (deref(intent, intent).properties as Record<string, Json>).problem;
    expect(problem?.description).toBe("What hurts");
  });

  it("multi-line `///` comments keep every line's text, without the markers", () => {
    const set = compileClean("type T {\n  /// First line.\n  /// Second line.\n  a: text\n}\n");
    const desc = String(prop(set, "T", "a").description);
    expect(desc).toContain("First line.");
    expect(desc).toContain("Second line.");
    expect(desc).not.toContain("///");
  });

  it("a field without a doc comment has no description", () => {
    const set = compileClean("type T {\n  a: text\n}\n");
    expect(prop(set, "T", "a").description).toBeUndefined();
  });
});

describe("T04 defaults", () => {
  it("field defaults become `default` and are valid for the field", () => {
    const set = compileClean('type T {\n  n: number = 3\n  s: text = "hi"\n  b: bool = true\n}\n');
    expect(prop(set, "T", "n").default).toBe(3);
    expect(prop(set, "T", "s").default).toBe("hi");
    expect(prop(set, "T", "b").default).toBe(true);
    for (const f of ["n", "s", "b"]) {
      const schema = prop(set, "T", f);
      const { default: dflt, ...rest } = schema;
      expect(validator(rest)(dflt), `default of ${f} must validate`).toBe(true);
    }
  });
});

describe("T04 typeRefSchema (method params, results, state)", () => {
  it("maps hello.vis's summarize(path: uri) -> Summary", () => {
    const source = readFileSync(join(REPO, "examples", "hello.ult"), "utf8");
    const ast = parseOk(source);
    const agent = (ast.decls as unknown as Json[]).find((d) => d.$type === "Agent" && d.name === "Summarizer");
    expect(agent).toBeDefined();
    const method = ((agent?.members ?? []) as Json[]).find((m) => m.$type === "Method" && m.name === "summarize");
    expect(method).toBeDefined();
    const result = typeRefSchema(method?.result as never, ast);
    expectAccepts(result, { title: "t", bullets: ["a"], tone: "plain" });
    expectRejects(result, { title: "t", bullets: ["a"], tone: "loud" });
    expectRejects(result, { title: "t", bullets: ["a"], tone: "plain", extra: true });
    const param = ((method?.params ?? []) as Json[])[0];
    const p = typeRefSchema(param?.type as never, ast);
    expectAccepts(p, "file:///docs/a.md");
    expectRejects(p, "no scheme here");
  });
});

describe("T04 examples: every emitted schema compiles in Ajv", () => {
  it.each(["hello.ult", "reviewers.ult"])("%s", (file) => {
    const ast = parseOk(readFileSync(join(REPO, "examples", file), "utf8"));
    const set = compileSchemas(ast);
    expect(set.diagnostics).toEqual([]);
    for (const schema of [...Object.values(set.types), ...Object.values(set.docs)]) validator(schema);
  });

  it("hello.vis emits Tone and Summary", () => {
    const set = compileSchemas(parseOk(readFileSync(join(REPO, "examples", "hello.ult"), "utf8")));
    expect(Object.keys(set.types).sort()).toEqual(["Summary", "Tone"]);
    expect(prop(set, "Summary", "title").description).toBe("One-line headline");
  });
});
