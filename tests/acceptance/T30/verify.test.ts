// T30 tester round 1 VERIFY: attacks on the developer's fix (src/session/cli-schema.ts, the unwrap in
// SessionManager.run). Written by the independent tester after the fix; developers never edit this file.
// Offline: a SessionManager on the real SdkDriver with a fake `query()`; nothing is spawned. The live probes of
// the converted schemas are recorded in the round record, not run here.
//
// The calls on the developer's attack list:
// 1. Unwrap: only a non-object compiled root is wrapped, so an object result with one field named `value` is
//    never unwrapped. Probed with Box { value }, Box[], MaybeBox { value?, other }, a doc with a `value` field,
//    signal { value, confidence }, and malformed wrappers.
// 2. Dropped keywords: the runtime still refuses each violation with the same error lines a raw answer gets
//    (the lines of the compiled 2020-12 schema; the pre-T30 code validated the raw answer the same way).
// 3. `$defs` clashes: not reachable from Vision source (the checker refuses a duplicate type name across
//    packages; compiled schemas carry `$defs` only at the root). For a hand-built schema the runtime still
//    validates against the compiled schema, so a wrong CLI view costs repairs, never a wrong value.
// 4. `$ref` with siblings, deep chains, unicode, refs nested in types, a type used twice, optional fields,
//    const, every primitive result, lists of lists, a map-like object.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Built, loadProject } from "../../../src/cli/project.js";
import type { ClassIR, JsonSchema } from "../../../src/compiler/index.js";
import { Validator } from "../../../src/session/contracts.js";
import {
  cliOutputSchema,
  cliWrapperKey,
  type QueryFn,
  SdkDriver,
  SessionError,
  SessionManager,
  type SessionResult,
  unwrapOutput,
} from "../../../src/session/index.js";
import { PLAN_AUTH_VARS } from "../../../src/session/plan-guard.js";
import {
  boundary,
  buildExample,
  buildFile,
  cliProblems,
  cliValid,
  DIALECT_2020,
  deepFreeze,
  EXAMPLES,
  embed,
  FACTS,
  makeWorld,
  PROBE_SOURCE,
  type PromptMethod,
  promptMethods,
  runtimeValid,
  SAMPLE_REF,
  sampleOf,
  sentSchema,
  type World,
  writeProbe,
} from "./helpers.js";

let w: World;
beforeEach(() => {
  for (const v of PLAN_AUTH_VARS) vi.stubEnv(v, "");
  w = makeWorld();
});
afterEach(() => {
  vi.unstubAllEnvs();
  w.cleanup();
});

// ------------------------------------------------------------------ fixture program

const E_ACUTE = String.fromCodePoint(0xe9);
const SNOWMAN = String.fromCodePoint(0x2603);
const ROCKET = String.fromCodePoint(0x1f680);

/** Every result shape Vision can write, plus object results with a field literally named `value`. */
const VERIFY_SOURCE = `package t30v
/// A mood, caf${E_ACUTE} ${SNOWMAN}
enum Mood { calm, wild }
type Box {
  value: text
}
type MaybeBox {
  value?: text
  other: number
}
doc Boxed {
  value: text
  title: text
}
type Cell {
  v: text
}
type Pair {
  /// the left cell
  left: Cell
  right: Cell
  mood: Mood
  on: bool = true
  label: text = "none"
  link?: ref<Boxed>
}
type Lines {
  cells: text[]
}
type Matrix {
  rows: Lines[]
}
type Odd {
  type: text
  properties: text
  items: text
  required: text
  toString: text
}
type D1 { d: D2 }
type D2 { d: D3 }
type D3 { d: D4 }
type D4 { d: D5 }
type D5 { d: D6 }
type D6 { d: D7 }
type D7 { d: D8 }
type D8 { d: D9 }
type D9 { d: D10 }
type D10 { d: D11 }
type D11 { d: D12 }
type D12 { leaf: text }
agent V {
  model: "haiku"
  tools: ["Read"]
  prompt: """VERIFY"""
  box() -> Box """a"""
  boxes() -> Box[] """a"""
  maybe() -> MaybeBox """a"""
  boxed() -> ref<Boxed> """a"""
  pair() -> Pair """a"""
  pairs() -> Pair[] """a"""
  matrix() -> Matrix """a"""
  odd() -> Odd """a"""
  deep() -> D1 """a"""
  txt() -> text """a"""
  num() -> number """a"""
  yes() -> bool """a"""
  link() -> uri """a"""
  md() -> markdown """a"""
  src() -> code """a"""
  sig() -> signal """a"""
  sigs() -> signal[] """a"""
  emb() -> embedding """a"""
  img() -> blob<"image/png"> """a"""
  mood() -> Mood """a"""
  moods() -> Mood[] """a"""
  me() -> V """a"""
  mes() -> V[] """a"""
  refs() -> ref<Boxed>[] """a"""
}
`;

const OBJECT_METHODS = ["box", "maybe", "pair", "matrix", "odd", "deep", "sig"] as const;
const WRAPPED_METHODS = [
  "boxes",
  "boxed",
  "pairs",
  "txt",
  "num",
  "yes",
  "link",
  "md",
  "src",
  "sigs",
  "emb",
  "img",
  "mood",
  "moods",
  "me",
  "mes",
  "refs",
] as const;
const ALL_METHODS = [...OBJECT_METHODS, ...WRAPPED_METHODS];

async function verifyBuilt(): Promise<Built> {
  const file = join(w.root, "verify.ult");
  writeFileSync(file, VERIFY_SOURCE, "utf8");
  return buildFile(w.root, file);
}

function vMethod(built: Built, name: string): PromptMethod {
  const cls = built.classes.V as ClassIR;
  const method = cls.methods[name];
  if (!method) throw new Error(`V has no ${name}`);
  return { file: "verify.ult", cls, name, method };
}

/** A copy of `built` whose V.<name> output is the hand-built compiled schema `output`. */
function withOutput(built: Built, name: string, output: JsonSchema): Built {
  const cls = structuredClone(built.classes.V) as ClassIR;
  (cls.methods[name] as ClassIR["methods"][string]).output = output;
  return { ...built, classes: { ...built.classes, V: cls } };
}

/** The doc a sample ref (ult://Probe/p1/public/note.md) points at, with Boxed frontmatter. */
function writeBoxedDoc(frontmatter = "value: inner\ntitle: T"): void {
  writeFileSync(join(w.objectDir("Probe", "p1"), "public", "note.md"), `---\n${frontmatter}\n---\n# Boxed\n`, "utf8");
}

// ------------------------------------------------------------------ a boundary that also records prompts

interface Capture {
  manager: SessionManager;
  options: Record<string, unknown>[];
  prompts: string[];
  /** A deep copy of each sent schema taken when `query()` received it (before any mutation). */
  schemas: unknown[];
}

type Reply = (n: number, options: Record<string, unknown>) => { structured?: unknown } | undefined;

function capture(built: Built, reply: Reply): Capture {
  const c: Capture = { manager: undefined as unknown as SessionManager, options: [], prompts: [], schemas: [] };
  const query = ((args: { prompt: unknown; options?: Record<string, unknown> }) => {
    const options = args.options ?? {};
    c.options.push(options);
    c.prompts.push(typeof args.prompt === "string" ? args.prompt : "");
    c.schemas.push(structuredClone(sentSchema(options)));
    const a = reply(c.options.length, options);
    return (async function* () {
      yield a === undefined
        ? {
            type: "result",
            subtype: "success",
            is_error: false,
            result: "",
            session_id: "t30v-session",
            total_cost_usd: 0,
            num_turns: 1,
          }
        : {
            type: "result",
            subtype: "success",
            is_error: false,
            result: "",
            structured_output: a.structured,
            session_id: "t30v-session",
            total_cost_usd: 0,
            num_turns: 1,
          };
    })();
  }) as unknown as QueryFn;
  c.manager = new SessionManager({
    driver: new SdkDriver({ query }),
    classes: built.classes,
    schemas: built.schemas,
    projectRoot: w.root,
    workspaceRoot: w.workspace,
    facts: FACTS,
  });
  return c;
}

type Outcome = { ok: true; structured: unknown } | { ok: false; kind: string; message: string; errors: string[] };

async function outcome(
  c: Capture,
  cls: string,
  method: string,
  args: Record<string, unknown>,
  id = `o${Math.random().toString(36).slice(2, 10)}`,
): Promise<Outcome> {
  try {
    const r: SessionResult = await c.manager.call({
      objectDir: w.objectDir(cls, id),
      className: cls,
      method,
      args,
    });
    return { ok: true, structured: r.structured };
  } catch (e) {
    if (!(e instanceof SessionError)) throw e;
    return { ok: false, kind: e.kind, message: e.message, errors: e.errors };
  }
}

/** Calls V.<name> with every request answered by `answer` (the same each time). */
async function callV(built: Built, name: string, answer: unknown): Promise<{ o: Outcome; c: Capture }> {
  const c = capture(built, () => ({ structured: structuredClone(answer) }));
  const m = vMethod(built, name);
  const o = await outcome(c, "V", name, sampleOf(m.method.input) as Record<string, unknown>);
  return { o, c };
}

/** The error lines the pre-T30 runtime gave for the raw value `raw` (the compiled schema, 2020-12). */
function linesFor(compiled: JsonSchema, raw: unknown): string[] {
  return new Validator().check(compiled, raw, "output");
}

function expectRefusedLike(o: Outcome, key: string, lines: string[]): void {
  expect(lines.length, `${key}: the probe value must really be invalid`).toBeGreaterThan(0);
  expect(o.ok, `${key}: refused`).toBe(false);
  if (o.ok) return;
  expect(o.kind, key).toBe("ContractViolation");
  expect(o.errors, `${key}: the same error lines as a raw answer`).toEqual(lines);
  expect(o.message, key).toBe(
    `ContractViolation: ${key} output still breaks its contract after 2 repairs: ${lines.join("; ")}`,
  );
}

/** Every object (not array) node of a JSON value. */
function objectsOf(v: unknown, out = new Set<object>()): Set<object> {
  if (typeof v === "object" && v !== null) {
    out.add(v);
    for (const x of Object.values(v)) objectsOf(x, out);
  }
  return out;
}

/** Every `$defs` found below the root of a schema (by walking every value). */
function nestedDefs(v: unknown, at = "#", root = true): string[] {
  if (typeof v !== "object" || v === null) return [];
  const out: string[] = [];
  for (const [k, x] of Object.entries(v)) {
    if (k === "$defs" && !root) out.push(at);
    out.push(...nestedDefs(x, `${at}/${k}`, false));
  }
  return out;
}

async function allCompiled(): Promise<{ key: string; output: JsonSchema }[]> {
  const out: { key: string; output: JsonSchema }[] = [];
  for (const file of EXAMPLES) {
    const built = await buildExample(file);
    for (const m of promptMethods(file, built))
      out.push({ key: `${file}:${m.cls.name}.${m.name}`, output: m.method.output });
  }
  const v = await verifyBuilt();
  for (const m of promptMethods("verify.ult", v)) out.push({ key: `verify:${m.name}`, output: m.method.output });
  const p = await buildFile(w.root, writeProbe(w));
  for (const m of promptMethods("probe.ult", p)) out.push({ key: `probe:${m.name}`, output: m.method.output });
  return out;
}

// ------------------------------------------------------------------ 1. unwrap

describe("T30 verify [consumer] an object result with a field named `value` is never unwrapped", () => {
  it("[consumer] Box { value }: sent as an object root, the answer {value} reaches the program as {value}", async () => {
    const built = await verifyBuilt();
    const m = vMethod(built, "box");
    expect(cliWrapperKey(m.method.output)).toBeUndefined();
    const { o, c } = await callV(built, "box", { value: "x" });
    expect(o).toEqual({ ok: true, structured: { value: "x" } });
    expect(c.options).toHaveLength(1);
    const s = c.schemas[0] as JsonSchema;
    expect(Object.keys(s.properties as object)).toEqual(["value"]);
    expect((s.properties as Record<string, JsonSchema>).value).toEqual({ type: "string" });
    expect(cliProblems(s)).toEqual([]);
  });

  it("[nested] Box[]: wrapped once; {value: [{value}]} reaches the program as [{value}]", async () => {
    const built = await verifyBuilt();
    const raw = [{ value: "a" }, { value: "b" }];
    const wrapped = await callV(built, "boxes", { value: raw });
    expect(wrapped.o).toEqual({ ok: true, structured: raw });
    const plain = await callV(built, "boxes", raw);
    expect(plain.o, "a driver that answers the raw list").toEqual({ ok: true, structured: raw });
    const s = wrapped.c.schemas[0] as JsonSchema;
    expect(cliProblems(s)).toEqual([]);
    expect(cliValid(s, { value: raw })).toBe(true);
    expect(cliValid(s, { value: [{ value: 1 }] })).toBe(false);
  });

  it("[nested] Box[] answered {value: {value: 'a'}} (one wrapper too many or too few): refused, not unwrapped twice", async () => {
    const built = await verifyBuilt();
    const m = vMethod(built, "boxes");
    const { o } = await callV(built, "boxes", { value: { value: "a" } });
    expectRefusedLike(o, "V.boxes", linesFor(m.method.output, { value: "a" }));
  });

  it("[missing] MaybeBox { value?, other }: {value, other}, {other} and {value} are all read as objects", async () => {
    const built = await verifyBuilt();
    const m = vMethod(built, "maybe");
    expect((await callV(built, "maybe", { value: "x", other: 1 })).o).toEqual({
      ok: true,
      structured: { value: "x", other: 1 },
    });
    expect((await callV(built, "maybe", { other: 2 })).o).toEqual({ ok: true, structured: { other: 2 } });
    const { o } = await callV(built, "maybe", { value: "x" });
    expectRefusedLike(o, "V.maybe", linesFor(m.method.output, { value: "x" }));
    expect(o.ok ? [] : o.errors).toEqual(["output must have required property 'other'"]);
  });

  it("[consumer] signal { value, confidence }: not wrapped; {value: true} alone is refused as a signal", async () => {
    const built = await verifyBuilt();
    const m = vMethod(built, "sig");
    expect(cliWrapperKey(m.method.output)).toBeUndefined();
    expect((await callV(built, "sig", { value: true, confidence: 0.5 })).o).toEqual({
      ok: true,
      structured: { value: true, confidence: 0.5 },
    });
    const { o } = await callV(built, "sig", { value: true });
    expectRefusedLike(o, "V.sig", linesFor(m.method.output, { value: true }));
  });

  it("[indirection] ref<Boxed> (a doc with a `value` field): the ref comes back, the doc is still checked", async () => {
    const built = await verifyBuilt();
    writeBoxedDoc();
    const ok = await callV(built, "boxed", { value: SAMPLE_REF });
    expect(ok.o).toEqual({ ok: true, structured: SAMPLE_REF });
    expect(ok.c.options).toHaveLength(1);
    writeBoxedDoc("title: T");
    const bad = await callV(built, "boxed", { value: SAMPLE_REF });
    expect(bad.o.ok, "a doc missing its `value` field is refused").toBe(false);
    if (!bad.o.ok) expect(bad.o.errors.join("\n")).toContain("value");
    const raw = await callV(built, "boxed", SAMPLE_REF);
    expect(raw.o, "the same doc check for a raw answer").toEqual(bad.o);
  });

  it("[nested] Pair[] whose items hold a ref<Boxed>: the list comes back as answered", async () => {
    const built = await verifyBuilt();
    const raw = sampleOf(vMethod(built, "pairs").method.output);
    expect((await callV(built, "pairs", { value: raw })).o).toEqual({ ok: true, structured: raw });
  });
});

describe("T30 verify [wrong type] malformed wrappers for a wrapped result (yes() -> bool, txt() -> text)", () => {
  // [label, the answer, the value the contract must judge (the answer itself unless it is a clean wrapper)]
  const cases: [string, unknown, unknown][] = [
    ["extra key", { value: true, extra: 1 }, { value: true, extra: 1 }],
    ["value missing", {}, {}],
    ["other key only", { answer: true }, { answer: true }],
    ["value null", { value: null }, null],
    ["value of the wrong type", { value: "yes" }, "yes"],
    ["wrapped twice", { value: { value: true } }, { value: true }],
    ["a list holding the wrapper", [{ value: true }], [{ value: true }]],
    ["null", null, null],
  ];
  for (const [label, answer, raw] of cases) {
    it(`[wrong type] bool result answered ${label}: refused with the raw value's lines`, async () => {
      const built = await verifyBuilt();
      const m = vMethod(built, "yes");
      const { o, c } = await callV(built, "yes", answer);
      expectRefusedLike(o, "V.yes", linesFor(m.method.output, raw));
      expect(c.options, "two repairs").toHaveLength(3);
      for (const line of linesFor(m.method.output, raw)) expect(c.prompts[1]).toContain(line);
    });
  }

  it("[consumer] bool result: {value: true}, {value: false} and a raw false come back as booleans", async () => {
    const built = await verifyBuilt();
    expect((await callV(built, "yes", { value: true })).o).toEqual({ ok: true, structured: true });
    expect((await callV(built, "yes", { value: false })).o).toEqual({ ok: true, structured: false });
    expect((await callV(built, "yes", false)).o).toEqual({ ok: true, structured: false });
  });

  it("[consumer] text result: {value: ''} is the empty text, {value: 'value'} is the text 'value'", async () => {
    const built = await verifyBuilt();
    expect((await callV(built, "txt", { value: "" })).o).toEqual({ ok: true, structured: "" });
    expect((await callV(built, "txt", { value: "value" })).o).toEqual({ ok: true, structured: "value" });
  });

  it("[missing] no structured output at all for a wrapped result: the same refusal as before", async () => {
    const built = await verifyBuilt();
    const c = capture(built, () => undefined);
    const o = await outcome(c, "V", "yes", {});
    expect(o.ok).toBe(false);
    if (!o.ok) {
      expect(o.kind).toBe("ContractViolation");
      expect(o.errors).toEqual(["no structured output was returned; answer with JSON that matches the output schema"]);
    }
  });

  it("[consumer] unwrapOutput: only a plain one-key object is opened; the key must be the wrapper key", () => {
    expect(unwrapOutput({ value: 1 }, "value")).toBe(1);
    expect(unwrapOutput({ value: 1 }, undefined)).toEqual({ value: 1 });
    expect(unwrapOutput({ other: 1 }, "value")).toEqual({ other: 1 });
    expect(unwrapOutput({ value: 1, b: 2 }, "value")).toEqual({ value: 1, b: 2 });
    expect(unwrapOutput([1], "value")).toEqual([1]);
    expect(unwrapOutput("value", "value")).toBe("value");
    const inherited = Object.create({ value: 3 }) as Record<string, unknown>;
    expect(unwrapOutput(inherited, "value")).toBe(inherited);
    const answer = { value: { deep: 1 } };
    unwrapOutput(answer, "value");
    expect(answer, "unwrap does not change the answer").toEqual({ value: { deep: 1 } });
  });
});

// ------------------------------------------------------------------ 2. dropped keywords: the runtime still checks

describe("T30 verify [over-refusal] keywords the CLI view drops are still checked by the runtime, same lines", () => {
  const handBuilt: { label: string; output: JsonSchema; good: unknown; bad: unknown[] }[] = [
    {
      label: "minLength / maxLength",
      output: { $schema: DIALECT_2020, type: "string", minLength: 3, maxLength: 5 },
      good: "abcd",
      bad: ["ab", "abcdef"],
    },
    {
      label: "format email (not measured: dropped)",
      output: { $schema: DIALECT_2020, type: "string", format: "email" },
      good: "a@b.co",
      bad: ["not an email"],
    },
    {
      label: "format date-time (not measured: dropped)",
      output: { $schema: DIALECT_2020, type: "string", format: "date-time" },
      good: "2031-01-02T03:04:05Z",
      bad: ["yesterday"],
    },
    {
      label: "tuple (prefixItems, items false)",
      output: {
        $schema: DIALECT_2020,
        type: "array",
        prefixItems: [{ type: "string" }, { type: "number" }],
        items: false,
        minItems: 2,
      },
      good: ["a", 1],
      bad: [["a", "b"], ["a"], ["a", 1, 2]],
    },
    {
      label: "pattern with a unicode property escape",
      output: { $schema: DIALECT_2020, type: "string", pattern: "^\\p{Lu}+$" },
      good: `${String.fromCodePoint(0xc9)}T`,
      bad: ["abc"],
    },
    {
      label: "anyOf (dropped)",
      output: { $schema: DIALECT_2020, type: "string", anyOf: [{ const: "x" }, { const: "y" }] },
      good: "y",
      bad: ["z"],
    },
    {
      label: "uniqueItems / maxItems on a list",
      output: { $schema: DIALECT_2020, type: "array", items: { type: "number" }, uniqueItems: true, maxItems: 2 },
      good: [1, 2],
      bad: [
        [1, 1],
        [1, 2, 3],
      ],
    },
    {
      label: "an object with a bounded field (object root, not wrapped)",
      output: {
        $schema: DIALECT_2020,
        type: "object",
        properties: { a: { type: "string", maxLength: 2 }, n: { type: "number", exclusiveMinimum: 0 } },
        required: ["a", "n"],
        additionalProperties: false,
      },
      good: { a: "ok", n: 1 },
      bad: [
        { a: "toolong", n: 1 },
        { a: "ok", n: 0 },
      ],
    },
  ];

  for (const hb of handBuilt) {
    it(`[over-refusal] ${hb.label}: the sent view is within the rule; good accepted, each bad refused as before`, async () => {
      const built = withOutput(await verifyBuilt(), "txt", hb.output);
      const wrapper = cliWrapperKey(hb.output);
      const wrap = (raw: unknown) => (wrapper === undefined ? raw : { [wrapper]: raw });
      const good = await callV(built, "txt", wrap(hb.good));
      expect(good.o, "good").toEqual({ ok: true, structured: hb.good });
      expect(cliProblems(good.c.schemas[0]), "the view follows the measured rule").toEqual([]);
      expect(cliValid(good.c.schemas[0] as JsonSchema, wrap(hb.good)), "good is valid in the view").toBe(true);
      for (const bad of hb.bad) {
        const r = await callV(built, "txt", wrap(bad));
        expectRefusedLike(r.o, "V.txt", linesFor(hb.output, bad));
        const raw = await callV(built, "txt", bad);
        expect(raw.o, "a raw answer gets the very same refusal").toEqual(r.o);
      }
    });
  }
});

// ------------------------------------------------------------------ 3. $defs clashes

describe("T30 verify [indirection] $defs: hoisting, clashes", () => {
  it("[indirection] a clash is not reachable from source: the checker refuses one type name in two packages", async () => {
    writeFileSync(join(w.root, "a.ult"), "package pa\ntype Row { a: text }\n", "utf8");
    writeFileSync(join(w.root, "b.ult"), "package pb\ntype Row { b: number }\ntype Holder { r: Row }\n", "utf8");
    const main = join(w.root, "main.ult");
    writeFileSync(
      main,
      `package pm\nimport "a.ult"\nimport "b.ult"\nagent P {\n  model: "haiku"\n  tools: ["Read"]\n  prompt: """x"""\n  one() -> Holder """a"""\n}\n`,
      "utf8",
    );
    const loaded = await loadProject(w.root, main);
    expect(loaded.errors.join("\n")).toContain("Row is declared more than once");
  });

  it("[indirection] every compiled output (three examples, probe, verify) has $defs only at the root", async () => {
    const found: Record<string, string[]> = {};
    for (const { key, output } of await allCompiled()) {
      const n = nestedDefs(output);
      if (n.length > 0) found[key] = n;
    }
    expect(found).toEqual({});
  });

  it("[indirection] a type used twice (Pair.left, Pair.right: Cell) is one $defs entry; Pair[] hoists Pair and Cell", async () => {
    const built = await verifyBuilt();
    const pair = (await callV(built, "pair", sampleOf(vMethod(built, "pair").method.output))).c
      .schemas[0] as JsonSchema;
    expect(Object.keys(pair.$defs as object)).toEqual(["Cell"]);
    const pairs = (await callV(built, "pairs", { value: [] })).c.schemas[0] as JsonSchema;
    expect(Object.keys(pairs.$defs as object)).toEqual(["Cell", "Pair"]);
    expect(cliProblems(pairs)).toEqual([]);
  });

  it("[indirection] a hand-built clash (nested and root $defs A differ): the runtime still decides by the compiled schema", async () => {
    const compiled: JsonSchema = {
      $schema: DIALECT_2020,
      type: "object",
      properties: {
        a: { $ref: "#/$defs/A" },
        b: {
          type: "object",
          $defs: { A: { type: "number" } },
          properties: { c: { $ref: "#/$defs/A" } },
          required: ["c"],
          additionalProperties: false,
        },
      },
      required: ["a", "b"],
      additionalProperties: false,
      $defs: { A: { type: "string" } },
    };
    const view = cliOutputSchema(compiled);
    expect(cliProblems(view)).toEqual([]);
    expect(Object.keys(view.$defs as object)).toEqual(["A"]);
    const built = withOutput(await verifyBuilt(), "box", compiled);
    // `#/$defs/A` resolves at the document root (2020-12): A is a string everywhere.
    const good = { a: "x", b: { c: "y" } };
    const bad = { a: 1, b: { c: 2 } };
    expect((await callV(built, "box", good)).o).toEqual({ ok: true, structured: good });
    expectRefusedLike((await callV(built, "box", bad)).o, "V.box", linesFor(compiled, bad));
  });
});

// ------------------------------------------------------------------ 4. shapes

describe("T30 verify [nested] every result shape Vision can write", () => {
  it("[nested] every V method: within the rule, wrapped exactly when the root is not an object", async () => {
    const built = await verifyBuilt();
    const problems: Record<string, string[]> = {};
    for (const name of ALL_METHODS) {
      const m = vMethod(built, name);
      const view = cliOutputSchema(m.method.output);
      const p = cliProblems(view);
      const wrapped = (OBJECT_METHODS as readonly string[]).includes(name) ? undefined : "value";
      if (cliWrapperKey(m.method.output) !== wrapped) p.push(`wrapper key ${String(cliWrapperKey(m.method.output))}`);
      if (wrapped !== undefined) {
        if (JSON.stringify(view.required) !== '["value"]') p.push("wrapper not required");
        if (view.additionalProperties !== false) p.push("wrapper not closed");
        if (Object.keys(view.properties as object).length !== 1) p.push("wrapper has more than one property");
      }
      if (p.length > 0) problems[name] = p;
    }
    expect(problems).toEqual({});
  });

  it("[consumer] every V method: a wrapping agent and a raw agent give the program the same sample value", async () => {
    const built = await verifyBuilt();
    writeBoxedDoc();
    const problems: Record<string, unknown> = {};
    for (const name of ALL_METHODS) {
      const m = vMethod(built, name);
      const raw = sampleOf(m.method.output);
      const view = cliOutputSchema(m.method.output);
      const answer = embed(view, m.method.output, raw);
      if (!cliValid(view, answer)) problems[`${name} view`] = "a correct answer is invalid in the view";
      const viaWrap = (await callV(built, name, answer)).o;
      const viaRaw = (await callV(built, name, raw)).o;
      if (JSON.stringify(viaWrap) !== JSON.stringify({ ok: true, structured: raw })) problems[name] = viaWrap;
      if (JSON.stringify(viaRaw) !== JSON.stringify(viaWrap)) problems[`${name} raw`] = viaRaw;
    }
    expect(problems).toEqual({});
  });

  it("[nested] each primitive result refuses a wrong-typed value in the view and at runtime", async () => {
    const built = await verifyBuilt();
    const wrong: Record<string, unknown> = {
      txt: 5,
      num: "5",
      yes: "true",
      link: "not a uri",
      md: 7,
      src: false,
      emb: "no uri",
      img: 3,
      mood: "angry",
      me: 9,
    };
    const problems: Record<string, string[]> = {};
    for (const [name, bad] of Object.entries(wrong)) {
      const m = vMethod(built, name);
      const view = cliOutputSchema(m.method.output);
      const p: string[] = [];
      if (cliValid(view, { value: bad })) p.push("valid in the view");
      const { o } = await callV(built, name, { value: bad });
      if (o.ok) p.push("accepted at runtime");
      else if (JSON.stringify(o.errors) !== JSON.stringify(linesFor(m.method.output, bad))) p.push("other lines");
      if (p.length > 0) problems[name] = p;
    }
    expect(problems).toEqual({});
  });

  it("[nested] $ref with a description sibling and fields with defaults are kept as compiled", async () => {
    const built = await verifyBuilt();
    const view = cliOutputSchema(vMethod(built, "pair").method.output);
    const props = view.properties as Record<string, JsonSchema>;
    expect(props.left).toEqual({ $ref: "#/$defs/Cell", description: "the left cell" });
    expect(props.on).toEqual({ type: "boolean", default: true });
    expect(props.label).toEqual({ type: "string", default: "none" });
    expect(view.required).toEqual(["left", "right", "mood", "on", "label"]);
    expect(props.link?.description).toBe("ref<Boxed>: a ult://<Class>/<id>/<access>/<path> URI.");
    expect(JSON.stringify(view)).not.toContain("x-ultron-");
  });

  it("[nested] a 12-level chain of types: every level in the root $defs; a wrong leaf refused in the view and at runtime", async () => {
    const built = await verifyBuilt();
    const m = vMethod(built, "deep");
    const view = cliOutputSchema(m.method.output);
    expect(cliProblems(view)).toEqual([]);
    expect(Object.keys(view.$defs as object)).toHaveLength(11);
    const good = sampleOf(m.method.output);
    let bad: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 11; i++) bad = { d: bad };
    expect(cliValid(view, good)).toBe(true);
    expect(cliValid(view, bad)).toBe(false);
    expectRefusedLike((await callV(built, "deep", bad)).o, "V.deep", linesFor(m.method.output, bad));
  });

  it("[nested] a list of lists (Matrix { rows: Lines[] }, Lines { cells: text[] }) and a hand-built text[][]", async () => {
    const built = await verifyBuilt();
    const matrix = { rows: [{ cells: ["a", "b"] }, { cells: [] }] };
    expect((await callV(built, "matrix", matrix)).o).toEqual({ ok: true, structured: matrix });
    const listOfLists: JsonSchema = {
      $schema: DIALECT_2020,
      type: "array",
      items: { type: "array", items: { type: "string" } },
    };
    const b2 = withOutput(built, "txt", listOfLists);
    const view = cliOutputSchema(listOfLists);
    expect(cliProblems(view)).toEqual([]);
    const raw = [["a"], [], ["b", "c"]];
    expect((await callV(b2, "txt", { value: raw })).o).toEqual({ ok: true, structured: raw });
    expect(cliValid(view, { value: [["a", 1]] })).toBe(false);
  });

  it("[nested] a hand-built map-like object (additionalProperties: schema) keeps its value schema", async () => {
    const map: JsonSchema = { $schema: DIALECT_2020, type: "object", additionalProperties: { type: "number" } };
    const view = cliOutputSchema(map);
    expect(view).toEqual({ type: "object", additionalProperties: { type: "number" } });
    expect(cliProblems(view)).toEqual([]);
    expect(cliValid(view, { a: 1, value: 2 })).toBe(true);
    expect(cliValid(view, { a: "x" })).toBe(false);
    const built = withOutput(await verifyBuilt(), "box", map);
    expect((await callV(built, "box", { value: 2 })).o, "a map with one key `value` is not unwrapped").toEqual({
      ok: true,
      structured: { value: 2 },
    });
  });

  it("[nested] unicode: enum values and descriptions keep every code point; const booleans kept", async () => {
    const values = [`caf${E_ACUTE}`, `${ROCKET}go`, SNOWMAN];
    const compiled: JsonSchema = {
      $schema: DIALECT_2020,
      type: "string",
      enum: values,
      description: `pick ${ROCKET}`,
    };
    const view = cliOutputSchema(compiled);
    expect(view).toEqual({
      type: "object",
      properties: { value: { type: "string", enum: values, description: `pick ${ROCKET}` } },
      required: ["value"],
      additionalProperties: false,
    });
    expect(cliProblems(view)).toEqual([]);
    const built = withOutput(await verifyBuilt(), "txt", compiled);
    expect((await callV(built, "txt", { value: values[1] })).o).toEqual({ ok: true, structured: values[1] });
    const flagView = cliOutputSchema({
      $schema: DIALECT_2020,
      type: "object",
      properties: { ok: { const: true }, no: { const: false } },
      required: ["ok", "no"],
      additionalProperties: false,
    });
    expect(cliProblems(flagView)).toEqual([]);
    expect(cliValid(flagView, { ok: true, no: false })).toBe(true);
    expect(cliValid(flagView, { ok: false, no: false })).toBe(false);
    const enumView = cliOutputSchema(vMethod(built, "mood").method.output);
    expect(JSON.stringify(enumView)).toContain(`caf${E_ACUTE} ${SNOWMAN}`);
  });

  it("[nested] field names that are schema keywords (type, properties, items, required, toString) stay properties", async () => {
    const built = await verifyBuilt();
    const m = vMethod(built, "odd");
    const view = cliOutputSchema(m.method.output);
    expect(Object.keys(view.properties as object)).toEqual(["type", "properties", "items", "required", "toString"]);
    expect(view.type).toBe("object");
    expect(cliProblems(view)).toEqual([]);
    const raw = { type: "a", properties: "b", items: "c", required: "d", toString: "e" };
    expect((await callV(built, "odd", raw)).o).toEqual({ ok: true, structured: raw });
  });

  it("[indirection] a hand-built recursive $ref terminates and stays within the rule", () => {
    const compiled: JsonSchema = {
      $schema: DIALECT_2020,
      type: "array",
      items: { $ref: "#/$defs/N" },
      $defs: {
        N: {
          type: "object",
          properties: { next: { type: "array", items: { $ref: "#/$defs/N" } } },
          additionalProperties: false,
        },
      },
    };
    const view = cliOutputSchema(compiled);
    expect(cliProblems(view)).toEqual([]);
    expect(cliValid(view, { value: [{ next: [{ next: [] }] }] })).toBe(true);
    expect(cliValid(view, { value: [{ next: [{ other: 1 }] }] })).toBe(false);
  });
});

// ------------------------------------------------------------------ the converter: purity, idempotence, freezing

describe("T30 verify [repeated] [wrong type] the converter is pure, idempotent and works on frozen input", () => {
  it("[repeated] converting twice gives equal, unshared results; converting the view gives the view", async () => {
    const problems: Record<string, string[]> = {};
    for (const { key, output } of await allCompiled()) {
      const p: string[] = [];
      const before = JSON.stringify(output);
      const a = cliOutputSchema(output);
      const b = cliOutputSchema(output);
      if (JSON.stringify(a) !== JSON.stringify(b)) p.push("two conversions differ");
      const shared = [...objectsOf(a)].filter((x) => objectsOf(output).has(x) || objectsOf(b).has(x));
      if (shared.length > 0) p.push(`${shared.length} objects shared`);
      const again = cliOutputSchema(a);
      if (JSON.stringify(again) !== JSON.stringify(a)) p.push("the view does not convert to itself");
      if (cliWrapperKey(a) !== undefined) p.push("the view would be wrapped again");
      if (JSON.stringify(output) !== before) p.push("the compiled schema changed");
      if (p.length > 0) problems[key] = p;
    }
    expect(problems).toEqual({});
  });

  it("[wrong type] a deep-frozen compiled schema converts to the same view", async () => {
    const problems: string[] = [];
    for (const { key, output } of await allCompiled()) {
      const frozen = deepFreeze(structuredClone(output));
      let view: JsonSchema | undefined;
      try {
        view = cliOutputSchema(frozen);
      } catch (e) {
        problems.push(`${key}: ${(e as Error).message}`);
        continue;
      }
      if (JSON.stringify(view) !== JSON.stringify(cliOutputSchema(output))) problems.push(`${key}: differs`);
      if (Object.isFrozen(view)) problems.push(`${key}: the view is frozen`);
    }
    expect(problems).toEqual([]);
  });

  it("[consumer] after calls on every example method, the IR, contract.json and card.json are unchanged", async () => {
    for (const file of EXAMPLES) {
      const built = await buildExample(file);
      const before = JSON.stringify(built.classes);
      const result = JSON.stringify(built.result);
      for (const m of promptMethods(file, built)) {
        const b = boundary(w, built, (o) => ({
          structured: embed(sentSchema(o), m.method.output, sampleOf(m.method.output)),
        }));
        await b.manager
          .call({
            objectDir: w.objectDir(m.cls.name, `u${m.name}`),
            className: m.cls.name,
            method: m.name,
            args: sampleOf(m.method.input) as Record<string, unknown>,
          })
          .catch((e: unknown) => {
            if (!(e instanceof SessionError)) throw e;
          });
      }
      expect(JSON.stringify(built.classes), file).toBe(before);
      expect(JSON.stringify(built.result), file).toBe(result);
    }
  });
});

// ------------------------------------------------------------------ the three examples, program's view

describe("T30 verify [consumer] every method of the three examples: the program gets what it got before", () => {
  it("[consumer] wrapped answers and raw answers end the same way (value or the same refusal)", async () => {
    const problems: Record<string, unknown> = {};
    for (const file of EXAMPLES) {
      const built = await buildExample(file);
      for (const m of promptMethods(file, built)) {
        const raw = sampleOf(m.method.output);
        const args = sampleOf(m.method.input) as Record<string, unknown>;
        const viaWrap = await outcome(
          capture(built, (_n, o) => ({ structured: embed(sentSchema(o), m.method.output, raw) })),
          m.cls.name,
          m.name,
          args,
          `cmpwrap${m.name}`,
        );
        const viaRaw = await outcome(
          capture(built, () => ({ structured: raw })),
          m.cls.name,
          m.name,
          args,
          `cmpraw${m.name}`,
        );
        const strip = (o: Outcome) => JSON.parse(JSON.stringify(o).replaceAll(/cmp(wrap|raw)/g, "cmp"));
        if (JSON.stringify(strip(viaWrap)) !== JSON.stringify(strip(viaRaw)))
          problems[`${file}:${m.cls.name}.${m.name}`] = { viaWrap, viaRaw };
        // A method with no `ensures` and an object result has nothing else to fail on: it must succeed.
        if (m.method.output.type === "object" && m.method.ensures.length === 0 && !viaWrap.ok)
          problems[`${file}:${m.cls.name}.${m.name} object`] = viaWrap;
      }
    }
    expect(problems).toEqual({});
  });
});

// ------------------------------------------------------------------ toctou

describe("T30 verify [toctou] the sent schema is built fresh for every request", () => {
  it("[toctou] a driver that mutates the sent schema cannot change the repair request or the contract", async () => {
    const built = await verifyBuilt();
    const m = vMethod(built, "yes");
    const compiledBefore = JSON.stringify(m.method.output);
    const c = capture(built, (n, options) => {
      const s = sentSchema(options) as Record<string, unknown>;
      s.type = "string";
      s.properties = {};
      delete s.required;
      s.additionalProperties = true;
      return { structured: n === 1 ? { value: "no" } : { value: true } };
    });
    const o = await outcome(c, "V", "yes", {});
    expect(o).toEqual({ ok: true, structured: true });
    expect(c.schemas).toHaveLength(2);
    expect(c.schemas[1], "the repair request got the original view").toEqual(c.schemas[0]);
    expect(c.schemas[0]).toEqual(cliOutputSchema(m.method.output));
    expect(JSON.stringify(m.method.output)).toBe(compiledBefore);
  });

  it("[toctou] the wrapper decision and the sent view come from the same compiled schema on each request", async () => {
    const built = await verifyBuilt();
    const c = capture(built, (n) => ({
      structured: n === 1 ? { value: [{ value: 1 }] } : { value: [{ value: "a" }] },
    }));
    const o = await outcome(c, "V", "boxes", {});
    expect(o).toEqual({ ok: true, structured: [{ value: "a" }] });
    expect(c.prompts[1]).toContain("output/0/value must be string");
  });
});

// ------------------------------------------------------------------ the probe program of the first tests, again

describe("T30 verify [repeated] the earlier probe.ult fixture still round-trips", () => {
  it("[repeated] PROBE_SOURCE builds and each method's view is the same on two managers", async () => {
    expect(PROBE_SOURCE).toContain("agent Probe");
    const built = await buildFile(w.root, writeProbe(w));
    for (const m of promptMethods("probe.ult", built)) {
      const a = boundary(w, built);
      const b = boundary(w, built);
      for (const x of [a, b]) {
        await x.manager
          .call({
            objectDir: w.objectDir("Probe", `q${m.name}${x === a ? 1 : 2}`),
            className: "Probe",
            method: m.name,
            args: sampleOf(m.method.input) as Record<string, unknown>,
          })
          .catch((e: unknown) => {
            if (!(e instanceof SessionError)) throw e;
          });
      }
      expect(sentSchema(b.sent[0]), m.name).toEqual(sentSchema(a.sent[0]));
      expect(runtimeValid(m.method.output, sampleOf(m.method.output)), m.name).toBe(true);
    }
  });
});
