// T30 developer unit tests: the CLI view of a compiled output schema (src/session/cli-schema.ts) and the
// unwrap of a wrapped answer in the session manager. The acceptance tests are tests/acceptance/T30 (tester).
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv } from "ajv";
import addFormatsModule from "ajv-formats";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Built, loadProject } from "../../../src/cli/project.js";
import type { JsonSchema } from "../../../src/compiler/index.js";
import { REF_PATTERN } from "../../../src/compiler/schema.js";
import type { Facts } from "../../../src/facts.js";
import { isValid } from "../../../src/runtime/ajv.js";
import {
  CLI_FORMATS,
  CLI_KEYWORDS,
  CLI_WRAPPER_KEY,
  cliOutputSchema,
  cliWrapperKey,
  unwrapOutput,
} from "../../../src/session/cli-schema.js";
import { FakeDriver, type QueryFn, SdkDriver, SessionError, SessionManager } from "../../../src/session/index.js";
import { PLAN_AUTH_VARS } from "../../../src/session/plan-guard.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const D2020 = "https://json-schema.org/draft/2020-12/schema";

type FormatsPlugin = (ajv: Ajv) => Ajv;
const addFormats: FormatsPlugin =
  (addFormatsModule as unknown as { default?: FormatsPlugin }).default ??
  (addFormatsModule as unknown as FormatsPlugin);

/** Ajv 8, default dialect (draft-07), strict: the model of the CLI's own schema check. */
function draft07(schema: JsonSchema) {
  const ajv = new Ajv({ logger: false });
  addFormats(ajv);
  return ajv.compile(structuredClone(schema));
}

function keywordsOf(node: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(node)) for (const x of node) keywordsOf(x, out);
  else if (typeof node === "object" && node !== null) {
    for (const [k, v] of Object.entries(node)) {
      out.add(k);
      if (k === "properties" || k === "$defs") for (const s of Object.values(v as object)) keywordsOf(s, out);
      else if (k === "items" || k === "additionalProperties") keywordsOf(v, out);
    }
  }
  return out;
}

function deepFreeze<T>(v: T): T {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v as object)) deepFreeze(x);
  }
  return v;
}

const rowDefs = {
  Row: {
    type: "object",
    properties: { name: { type: "string" }, note: { type: "string", "x-ultron-ref": "Note", pattern: REF_PATTERN } },
    required: ["name"],
    additionalProperties: false,
  },
};

describe("cliOutputSchema: R1 dialect", () => {
  it("drops the 2020-12 $schema at the root and below it", () => {
    const s = cliOutputSchema({
      $schema: D2020,
      type: "object",
      properties: { a: { $schema: D2020, type: "string" } },
      required: ["a"],
      additionalProperties: false,
    });
    expect(s.$schema).toBeUndefined();
    expect(JSON.stringify(s)).not.toContain("$schema");
    expect(s.properties).toEqual({ a: { type: "string" } });
  });
});

describe("cliOutputSchema: R2 keywords", () => {
  it("strips x-ultron-ref and x-ultron-handle at any depth and leaves a description hint", () => {
    const s = cliOutputSchema({
      $schema: D2020,
      type: "object",
      properties: {
        doc: { type: "string", pattern: REF_PATTERN, "x-ultron-ref": "Note" },
        helper: { type: "string", "x-ultron-handle": "Probe" },
        list: { type: "array", items: { type: "string", "x-ultron-handle": "Probe", description: "kept" } },
        map: { type: "object", additionalProperties: { type: "string", "x-ultron-ref": "Note" } },
        rows: { type: "array", items: { $ref: "#/$defs/Row" } },
      },
      required: ["doc"],
      additionalProperties: false,
      $defs: rowDefs,
    });
    expect(JSON.stringify(s)).not.toContain("x-ultron-");
    const p = s.properties as Record<string, JsonSchema>;
    expect(p.doc).toEqual({
      type: "string",
      pattern: REF_PATTERN,
      description: "ref<Note>: a ult://<Class>/<id>/<access>/<path> URI.",
    });
    expect(p.helper).toEqual({ type: "string", description: "Handle of a Probe object." });
    expect((p.list as JsonSchema).items).toEqual({ type: "string", description: "kept" });
    const row = (s.$defs as Record<string, JsonSchema>).Row as JsonSchema;
    expect((row.properties as Record<string, JsonSchema>).note).toEqual({
      type: "string",
      pattern: REF_PATTERN,
      description: "ref<Note>: a ult://<Class>/<id>/<access>/<path> URI.",
    });
  });

  it("keeps only measured keywords and formats; every value it keeps is a copy", () => {
    const input: JsonSchema = {
      type: "object",
      properties: {
        when: { type: "string", format: "date-time", minLength: 2 },
        link: { type: "string", format: "uri", contentMediaType: "text/markdown" },
        n: { type: "number", minimum: 0, maximum: 1, multipleOf: 0.5, default: 0.5 },
        e: { type: "string", enum: ["a", "b"], const: "a", examples: ["a"] },
        any: { oneOf: [{ type: "string" }], not: { type: "number" } },
      },
      required: ["when"],
      additionalProperties: false,
      title: "dropped",
    };
    const s = cliOutputSchema(input);
    for (const k of keywordsOf(s)) expect(CLI_KEYWORDS.has(k), k).toBe(true);
    const p = s.properties as Record<string, JsonSchema>;
    expect(p.when).toEqual({ type: "string" });
    expect(p.link).toEqual({ type: "string", format: "uri", contentMediaType: "text/markdown" });
    expect(p.n).toEqual({ type: "number", minimum: 0, maximum: 1, default: 0.5 });
    expect(p.e).toEqual({ type: "string", enum: ["a", "b"], const: "a" });
    expect(p.any).toEqual({});
    expect(s.title).toBeUndefined();
    expect(s.required).not.toBe(input.required);
    expect((p.e as JsonSchema).enum).not.toBe(((input.properties as Record<string, JsonSchema>).e as JsonSchema).enum);
  });

  it("the keyword and format lists are the measured ones", () => {
    expect([...CLI_KEYWORDS].sort()).toEqual(
      [
        "$defs",
        "$ref",
        "additionalProperties",
        "const",
        "contentMediaType",
        "default",
        "description",
        "enum",
        "format",
        "items",
        "maximum",
        "minimum",
        "pattern",
        "properties",
        "required",
        "type",
      ].sort(),
    );
    expect([...CLI_FORMATS]).toEqual(["uri"]);
  });

  it("keeps property names that are Object.prototype names as own data properties", () => {
    const s = cliOutputSchema({
      type: "object",
      properties: { constructor: { type: "string" }, toString: { type: "number" } },
      required: ["constructor"],
      additionalProperties: false,
    });
    const p = s.properties as Record<string, unknown>;
    expect(Object.keys(p)).toEqual(["constructor", "toString"]);
    expect(p.constructor).toEqual({ type: "string" });
  });
});

describe("cliOutputSchema: R3 root and $defs", () => {
  it("an object root is not wrapped: same properties, required, additionalProperties", () => {
    const compiled: JsonSchema = {
      $schema: D2020,
      type: "object",
      properties: { title: { type: "string" }, tone: { type: "string", enum: ["plain"] } },
      required: ["title", "tone"],
      additionalProperties: false,
    };
    expect(cliWrapperKey(compiled)).toBeUndefined();
    const { $schema: _drop, ...rest } = compiled;
    expect(cliOutputSchema(compiled)).toEqual(rest);
  });

  it.each([
    ["bool", { $schema: D2020, type: "boolean" }, true, "yes"],
    ["number", { $schema: D2020, type: "number" }, 2, "2"],
    ["text[]", { $schema: D2020, type: "array", items: { type: "string" } }, ["a"], [1]],
    ["enum", { $schema: D2020, type: "string", enum: ["low", "high"] }, "low", "medium"],
    [
      "ref",
      { $schema: D2020, type: "string", pattern: REF_PATTERN, "x-ultron-ref": "Note" },
      "ult://A/a1/public/n.md",
      "https://x/n.md",
    ],
    ["handle", { $schema: D2020, type: "string", "x-ultron-handle": "Probe" }, "ult://Probe/p1", 5],
  ])(
    "a %s root is wrapped in one required, closed property; good and bad answers told apart",
    (_n, compiled, good, bad) => {
      const c = compiled as JsonSchema;
      expect(cliWrapperKey(c)).toBe(CLI_WRAPPER_KEY);
      const s = cliOutputSchema(c);
      expect(s.type).toBe("object");
      expect(Object.keys(s.properties as object)).toEqual([CLI_WRAPPER_KEY]);
      expect(s.required).toEqual([CLI_WRAPPER_KEY]);
      expect(s.additionalProperties).toBe(false);
      expect(((s.properties as Record<string, JsonSchema>)[CLI_WRAPPER_KEY] as JsonSchema).type).toBe(c.type);
      const v = draft07(s);
      expect(v({ [CLI_WRAPPER_KEY]: good })).toBe(true);
      expect(v({ [CLI_WRAPPER_KEY]: bad })).toBe(false);
      expect(v({})).toBe(false);
      expect(v({ [CLI_WRAPPER_KEY]: good, extra: 1 })).toBe(false);
      expect(isValid(s, { [CLI_WRAPPER_KEY]: good })).toBe(true);
      expect(isValid(s, { [CLI_WRAPPER_KEY]: bad })).toBe(false);
      // the inverse of the wrap
      expect(unwrapOutput({ [CLI_WRAPPER_KEY]: good }, cliWrapperKey(c))).toEqual(good);
    },
  );

  it("a list of a type: the wrapper carries the root $defs, the wrapped list keeps its $ref", () => {
    const compiled: JsonSchema = {
      $schema: D2020,
      type: "array",
      items: { $ref: "#/$defs/Row" },
      $defs: rowDefs,
    };
    const s = cliOutputSchema(compiled);
    expect(Object.keys((s.$defs ?? {}) as object)).toEqual(["Row"]);
    const inner = (s.properties as Record<string, JsonSchema>)[CLI_WRAPPER_KEY] as JsonSchema;
    expect(inner).toEqual({ type: "array", items: { $ref: "#/$defs/Row" } });
    const v = draft07(s);
    expect(v({ [CLI_WRAPPER_KEY]: [{ name: "a" }] })).toBe(true);
    expect(v({ [CLI_WRAPPER_KEY]: [{ name: 1 }] })).toBe(false);
  });

  it("$defs found below the root are hoisted to the root, sorted, first one kept", () => {
    const s = cliOutputSchema({
      type: "object",
      properties: {
        a: { type: "array", items: { $ref: "#/$defs/B" }, $defs: { B: { type: "string" } } },
      },
      required: ["a"],
      additionalProperties: false,
      $defs: { C: { type: "number", $defs: { A: { type: "boolean" } } }, B: { type: "string", description: "root" } },
    });
    const defs = s.$defs as Record<string, JsonSchema>;
    expect(Object.keys(defs)).toEqual(["A", "B", "C"]);
    expect(defs.C).toEqual({ type: "number" });
    expect((s.properties as Record<string, JsonSchema>).a).toEqual({ type: "array", items: { $ref: "#/$defs/B" } });
    expect(JSON.stringify(s.properties)).not.toContain('"$defs":');
    expect(JSON.stringify(defs)).not.toContain('"$defs":');
  });
});

describe("cliOutputSchema: copies, never changes its input", () => {
  it("a deeply frozen input converts; the result shares no object with it", () => {
    const compiled = deepFreeze({
      $schema: D2020,
      type: "array",
      items: { $ref: "#/$defs/Row" },
      $defs: structuredClone(rowDefs),
    }) as JsonSchema;
    const before = JSON.stringify(compiled);
    const s = cliOutputSchema(compiled);
    expect(JSON.stringify(compiled)).toBe(before);
    (s.$defs as Record<string, JsonSchema>).Row = { type: "null" };
    expect(JSON.stringify(compiled)).toBe(before);
    expect(cliOutputSchema(compiled)).toEqual(cliOutputSchema(compiled));
  });

  it("is idempotent: converting the CLI view again changes nothing (never wrapped twice)", () => {
    for (const c of [
      { $schema: D2020, type: "boolean" },
      { $schema: D2020, type: "array", items: { $ref: "#/$defs/Row" }, $defs: rowDefs },
      {
        $schema: D2020,
        type: "object",
        properties: { a: { type: "string" } },
        required: ["a"],
        additionalProperties: false,
      },
    ] as JsonSchema[]) {
      const once = cliOutputSchema(c);
      expect(cliOutputSchema(once)).toEqual(once);
      expect(cliWrapperKey(once)).toBeUndefined();
    }
  });
});

describe("unwrapOutput", () => {
  const K = CLI_WRAPPER_KEY;
  it("no wrapper key: the answer as is", () => {
    const o = { [K]: 1 };
    expect(unwrapOutput(o, undefined)).toBe(o);
  });
  it("exactly the wrapper: its value (also falsy values and null)", () => {
    expect(unwrapOutput({ [K]: true }, K)).toBe(true);
    expect(unwrapOutput({ [K]: false }, K)).toBe(false);
    expect(unwrapOutput({ [K]: 0 }, K)).toBe(0);
    expect(unwrapOutput({ [K]: "" }, K)).toBe("");
    expect(unwrapOutput({ [K]: null }, K)).toBe(null);
    expect(unwrapOutput({ [K]: ["a"] }, K)).toEqual(["a"]);
    const bare = Object.create(null) as Record<string, unknown>;
    bare[K] = "x";
    expect(unwrapOutput(bare, K)).toBe("x");
  });
  it("anything else is passed on unchanged (a raw answer, or a malformed wrapper the contract then refuses)", () => {
    for (const v of [true, "x", 3, null, undefined, ["a"], {}, { [K]: 1, extra: 2 }, { other: 1 }, [{ [K]: 1 }]]) {
      expect(unwrapOutput(v, K)).toBe(v);
    }
  });
  it("an inherited wrapper key is not unwrapped", () => {
    const o = Object.create({ [K]: 1 }) as object;
    expect(unwrapOutput(o, K)).toBe(o);
  });
});

// ------------------------------------------------------------------ examples and the session manager

const FACTS: Facts = {
  date: "2031-01-02",
  models: { opus: "o", sonnet: "s", haiku: "h" },
  inr: { usd_rate: 100, estimate: true, as_of: "2031-01-02" },
  jira: { site: "example.atlassian.net", project: "ESC", epic: "ESC-1" },
};

async function build(root: string, file: string): Promise<Built> {
  const loaded = await loadProject(root, file);
  expect(loaded.errors).toEqual([]);
  if (!loaded.built) throw new Error("no build");
  return loaded.built;
}

describe("every example method's CLI view", () => {
  it.each(["examples/hello.ult", "examples/reviewers.ult", "examples/sdlc/sdlc.ult"])(
    "%s: object root, no $schema, measured keywords only, compiles under Ajv draft-07 strict",
    async (file) => {
      const built = await build(REPO, join(REPO, file));
      let n = 0;
      for (const cls of Object.values(built.classes)) {
        for (const [name, m] of Object.entries(cls.methods)) {
          if (m.abstract || m.native || m.prompt === undefined) continue;
          n++;
          const s = cliOutputSchema(m.output);
          const at = `${cls.name}.${name}`;
          expect(s.type, at).toBe("object");
          expect(s.$schema, at).toBeUndefined();
          for (const k of keywordsOf(s)) expect(CLI_KEYWORDS.has(k), `${at}: ${k}`).toBe(true);
          expect(JSON.stringify(s), at).not.toContain("x-ultron-");
          expect(() => draft07(s), at).not.toThrow();
          expect(m.output.$schema, at).toBe(D2020);
        }
      }
      expect(n).toBeGreaterThan(0);
    },
  );
});

const SOURCE = `package t30u
agent Asker {
  model: "haiku"
  tools: ["Read"]
  prompt: """ASK"""
  flag() -> bool """Yes or no."""
  names() -> text[] """Names."""
}
`;

describe("SessionManager: the CLI view is sent, a wrapped answer is unwrapped before the contract check", () => {
  let root: string;
  let built: Built;
  beforeEach(async () => {
    for (const v of PLAN_AUTH_VARS) vi.stubEnv(v, "");
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t30u ")));
    writeFileSync(join(root, "asker.ult"), SOURCE, "utf8");
    built = await build(root, join(root, "asker.ult"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function sdk(answer: () => unknown) {
    const sent: Record<string, unknown>[] = [];
    const query = ((args: { options?: Record<string, unknown> }) => {
      sent.push(args.options ?? {});
      return (async function* () {
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          result: "",
          structured_output: answer(),
          session_id: "s1",
          total_cost_usd: 0,
          num_turns: 1,
        };
      })();
    }) as unknown as QueryFn;
    return { driver: new SdkDriver({ query }), sent };
  }

  function manager(driver: FakeDriver | SdkDriver) {
    return new SessionManager({
      driver,
      classes: built.classes,
      schemas: built.schemas,
      projectRoot: root,
      workspaceRoot: root,
      facts: FACTS,
    });
  }

  const call = (method: string) => ({
    objectDir: join(root, ".agents", "Asker", "a1"),
    className: "Asker",
    method,
    args: {},
  });

  it("the SDK gets the wrapped view; the program gets the raw value; one request", async () => {
    const d = sdk(() => ({ [CLI_WRAPPER_KEY]: ["a", "b"] }));
    const r = await manager(d.driver).call(call("names"));
    expect(r.structured).toEqual(["a", "b"]);
    expect(d.sent).toHaveLength(1);
    const of = d.sent[0]?.outputFormat as { type: string; schema: JsonSchema };
    expect(of.schema).toEqual(cliOutputSchema((built.classes.Asker?.methods.names?.output ?? {}) as JsonSchema));
  });

  it("a FakeDriver fixture with the raw value still passes (non-wrapping drivers keep working)", async () => {
    const d = new FakeDriver({ fixtures: { "Asker.flag": [[{ structured: false }]] } });
    const r = await manager(d).call(call("flag"));
    expect(r.structured).toBe(false);
    const of = d.requests[0]?.options.outputFormat as { schema: JsonSchema };
    expect(of.schema.type).toBe("object");
  });

  it("a wrong value inside the wrapper fails with the same lines as the raw wrong value", async () => {
    const wrapped = await manager(sdk(() => ({ [CLI_WRAPPER_KEY]: "yes" })).driver)
      .call(call("flag"))
      .catch((e: unknown) => e);
    const raw = await manager(sdk(() => "yes").driver)
      .call(call("flag"))
      .catch((e: unknown) => e);
    expect(wrapped).toBeInstanceOf(SessionError);
    expect((wrapped as SessionError).kind).toBe("ContractViolation");
    expect((wrapped as SessionError).message).toBe((raw as SessionError).message);
  });

  it.each([[{}], [{ [CLI_WRAPPER_KEY]: true, extra: 1 }], [{ other: true }]])(
    "a malformed wrapper %j is refused after the repairs",
    async (answer) => {
      const d = sdk(() => answer);
      const e = await manager(d.driver)
        .call(call("flag"))
        .catch((x: unknown) => x);
      expect(e).toBeInstanceOf(SessionError);
      expect((e as SessionError).kind).toBe("ContractViolation");
      expect(d.sent).toHaveLength(3);
    },
  );

  it("the compiled method output is not changed by sending it", async () => {
    const before = JSON.stringify(built.classes);
    await manager(sdk(() => ({ [CLI_WRAPPER_KEY]: true })).driver).call(call("flag"));
    expect(JSON.stringify(built.classes)).toBe(before);
  });
});
