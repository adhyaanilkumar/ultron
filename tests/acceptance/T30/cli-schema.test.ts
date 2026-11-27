// T30 acceptance: the output schema ultron hands the SDK (`options.outputFormat.schema`, which the SDK passes to
// the CLI as `--json-schema <JSON>`) is one the real CLI and the API behind it accept. Written by the independent
// tester before the fix (tasks.md T30); developers never edit this file. Offline: no test calls the real CLI.
//
// MEASURED RULE (2026-11-27, 7 live calls on the plan login, the SDK's own bundled CLI:
// node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe, 2.1.331, the binary SdkDriver spawns).
// Each call: claude -p "reply with OK" --json-schema <schema> --model haiku --max-turns 1 --output-format json
//            --no-session-persistence --strict-mcp-config, from an empty temp folder, environment untouched.
// "accepted" = the CLI started and the API took the schema (the run then ended error_max_turns at 1 turn,
// because structured output needs a second, tool turn; that is not a schema problem).
//
//   # | schema sent                                                         | result
//   1 | hello.ult Summary as compiled ($schema 2020-12)                     | REFUSED at startup: Error: --json-schema is not
//     |                                                                     |   a valid JSON Schema: no schema with key or ref
//     |                                                                     |   "https://json-schema.org/draft/2020-12/schema"
//   2 | Summary without $schema                                             | accepted
//   3 | Summary with $schema http://json-schema.org/draft-07/schema#        | accepted
//   4 | sdlc.ult Planner.plan (ref<Intent>) without $schema: string root,   | REFUSED at startup: Error: --json-schema is not
//     |   pattern REF_PATTERN, "x-ultron-ref"                               |   a valid JSON Schema: strict mode: unknown
//     |                                                                     |   keyword: "x-ultron-ref"
//   5 | #4 without "x-ultron-ref" (string root + pattern only)              | CLI starts, API REFUSES: API Error: 400
//     |                                                                     |   tools.11.custom.input_schema.type: Input
//     |                                                                     |   should be 'object'
//   6 | object root, no $schema: $defs + $ref "#/$defs/Row", items of items | accepted
//     |   of $ref, enum, const, default, pattern REF_PATTERN, format "uri", |
//     |   contentMediaType, minimum/maximum (signal), description           |
//   7 | #6 plus nested "x-ultron-ref" and "x-ultron-handle"                 | REFUSED at startup: strict mode: unknown
//     |                                                                     |   keyword: "x-ultron-ref"
//
// So the rule the offline tests enforce (helpers.ts cliProblems):
//   R1 `$schema` is absent or exactly "http://json-schema.org/draft-07/schema#" (2020-12 is refused).
//   R2 only these keywords, at any depth: type properties required additionalProperties description items enum
//      const pattern format contentMediaType minimum maximum default $defs $ref (the CLI validates with Ajv 8,
//      draft-07, strict mode: any other keyword, e.g. every `x-ultron-*` annotation, is refused); format "uri".
//   R3 the root is `type: "object"` (the API takes only object tool input schemas): a method whose result is
//      not an object (bool, list, enum, ref<T>, handle) must be sent wrapped in an object with exactly ONE
//      required property holding the result schema; every `$ref` resolves in the ROOT `$defs`.
//   R4 the sent schema still describes the output: a correct result (wrapped when R3 wraps) is valid and a wrong
//      one invalid, both under the CLI's validator model (Ajv draft-07 strict + formats) and under the runtime's
//      own 2020-12 validator; the runtime keeps validating against the compiled 2020-12 schema, unchanged.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Built } from "../../../src/cli/project.js";
import type { ClassIR, JsonSchema } from "../../../src/compiler/index.js";
import { REF_PATTERN } from "../../../src/compiler/schema.js";
import { SessionError } from "../../../src/session/index.js";
import { PLAN_AUTH_VARS } from "../../../src/session/plan-guard.js";
import {
  type Answer,
  boundary,
  buildExample,
  buildFile,
  CLI_KEYWORDS,
  cliProblems,
  cliValid,
  DIALECT_2020,
  deepFreeze,
  EXAMPLES,
  embed,
  makeWorld,
  type PromptMethod,
  promptMethods,
  runtimeValid,
  SAMPLE_REF,
  sampleOf,
  sentSchema,
  type World,
  writeProbe,
  wrongOf,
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

const keyOf = (m: PromptMethod) => `${m.file}:${m.cls.name}.${m.name}`;

/** Runs one call through SessionManager + SdkDriver and returns the options `query()` received. */
async function sendOnce(built: Built, m: PromptMethod, answer?: Answer): Promise<Record<string, unknown>> {
  const b = boundary(w, built, answer);
  const objectDir = w.objectDir(m.cls.name, `o${Math.random().toString(36).slice(2, 8)}`);
  await b.manager
    .call({
      objectDir,
      className: m.cls.name,
      method: m.name,
      args: sampleOf(m.method.input) as Record<string, unknown>,
    })
    .catch((e: unknown) => {
      if (!(e instanceof SessionError)) throw e;
    });
  expect(b.sent.length, `${keyOf(m)}: query() was called`).toBeGreaterThan(0);
  return b.sent[0] as Record<string, unknown>;
}

/** R4 plus the shape checks: why `sent` no longer describes the compiled output `compiled`. */
function describesProblems(sent: unknown, compiled: JsonSchema): string[] {
  const out: string[] = [];
  const s = sent as JsonSchema;
  if (compiled.type === "object") {
    if (s.type !== "object") out.push("type is not object");
    const props = (s.properties ?? {}) as Record<string, unknown>;
    const want = (compiled.properties ?? {}) as Record<string, unknown>;
    if (JSON.stringify(Object.keys(props)) !== JSON.stringify(Object.keys(want))) out.push("properties changed");
    if (JSON.stringify(s.required) !== JSON.stringify(compiled.required)) out.push("required changed");
    if (s.additionalProperties !== compiled.additionalProperties) out.push("additionalProperties changed");
  } else {
    const props = (s.properties ?? {}) as Record<string, JsonSchema>;
    const keys = Object.keys(props);
    if (s.type !== "object" || keys.length !== 1) {
      out.push(`a ${String(compiled.type)} result is not wrapped in an object with exactly one property`);
    } else {
      const key = keys[0] as string;
      if (JSON.stringify(s.required) !== JSON.stringify([key])) out.push("the wrapper property is not required");
      if (s.additionalProperties !== false) out.push("the wrapper is not closed (additionalProperties false)");
      if (props[key]?.type !== compiled.type) out.push("the wrapped schema has another type");
    }
  }
  const good = embed(sent, compiled, sampleOf(compiled));
  const bad = embed(sent, compiled, wrongOf(compiled));
  try {
    if (!cliValid(s, good)) out.push("a correct result is invalid under the CLI's validator");
    if (cliValid(s, bad)) out.push("a wrong result is valid under the CLI's validator");
  } catch (e) {
    out.push(`the CLI's validator cannot compile it: ${(e as Error).message}`);
  }
  if (!runtimeValid(s, good)) out.push("a correct result is invalid under the runtime's 2020-12 validator");
  if (runtimeValid(s, bad)) out.push("a wrong result is valid under the runtime's 2020-12 validator");
  return out;
}

async function exampleMethods(): Promise<{ built: Built; m: PromptMethod }[]> {
  const all: { built: Built; m: PromptMethod }[] = [];
  for (const file of EXAMPLES) {
    const built = await buildExample(file);
    for (const m of promptMethods(file, built)) all.push({ built, m });
  }
  return all;
}

async function probe(): Promise<Built> {
  return buildFile(w.root, writeProbe(w));
}

function probeMethod(built: Built, name: string): PromptMethod {
  const cls = built.classes.Probe as ClassIR;
  const method = cls.methods[name];
  if (!method) throw new Error(`Probe has no ${name}`);
  return { file: "probe.ult", cls, name, method };
}

const PROBE_METHODS = ["grid", "rows", "flag", "names", "level", "note", "helper"] as const;

describe("T30 [consumer] the schema sent for every prompt method of the three examples", () => {
  it("[consumer] iterates the compiled classes: every example's prompt methods are found (not hand-listed)", async () => {
    const keys = (await exampleMethods()).map(({ m }) => keyOf(m));
    for (const k of [
      "examples/hello.ult:Summarizer.summarize",
      "examples/reviewers.ult:StyleCritic.review",
      "examples/reviewers.ult:CriticGate.approve",
      "examples/sdlc/sdlc.ult:Planner.plan",
      "examples/sdlc/sdlc.ult:Tester.writeTests",
      "examples/sdlc/sdlc.ult:Developer.build",
    ]) {
      expect(keys, k).toContain(k);
    }
  });

  it("[consumer] hello.ult Summarizer.summarize: the live failure, $schema 2020-12 is not sent", async () => {
    const built = await buildExample("examples/hello.ult");
    const m = promptMethods("examples/hello.ult", built).find((x) => x.name === "summarize") as PromptMethod;
    const options = await sendOnce(built, m);
    const of = options.outputFormat as { type?: unknown };
    expect(of?.type).toBe("json_schema");
    const s = sentSchema(options) as JsonSchema;
    expect(s.$schema, "the CLI refuses this dialect").not.toBe(DIALECT_2020);
    expect(cliProblems(s)).toEqual([]);
  });

  it("[consumer] every prompt method: the sent schema follows the measured rule (R1, R2, R3)", async () => {
    const problems: Record<string, string[]> = {};
    for (const { built, m } of await exampleMethods()) {
      const p = cliProblems(sentSchema(await sendOnce(built, m)));
      if (p.length > 0) problems[keyOf(m)] = p;
    }
    expect(problems).toEqual({});
  });

  it("[consumer] every prompt method: the sent schema still describes the output (R4)", async () => {
    const problems: Record<string, string[]> = {};
    for (const { built, m } of await exampleMethods()) {
      const p = describesProblems(sentSchema(await sendOnce(built, m)), m.method.output);
      if (p.length > 0) problems[keyOf(m)] = p;
    }
    expect(problems).toEqual({});
  });
});

describe("T30 [nested] [indirection] types, lists, enums, refs and handles (fixture probe.ult)", () => {
  it("[nested] every Probe method's sent schema follows the measured rule", async () => {
    const built = await probe();
    const problems: Record<string, string[]> = {};
    for (const name of PROBE_METHODS) {
      const p = cliProblems(sentSchema(await sendOnce(built, probeMethod(built, name))));
      if (p.length > 0) problems[name] = p;
    }
    expect(problems).toEqual({});
  });

  it("[nested] Grid (type -> Row[] -> Cell[], enum, signal, uri): $refs resolve in the root $defs; correct/wrong outputs", async () => {
    const built = await probe();
    const m = probeMethod(built, "grid");
    const s = sentSchema(await sendOnce(built, m)) as JsonSchema;
    expect(cliProblems(s)).toEqual([]);
    expect(describesProblems(s, m.method.output)).toEqual([]);
    const good = sampleOf(m.method.output) as Record<string, unknown>;
    const deepBad = structuredClone(good) as { rows: { cells: { v: unknown }[] }[] };
    (deepBad.rows[0] as { cells: { v: unknown }[] }).cells[0] = { v: 7 };
    expect(cliValid(s, deepBad), "a wrong value two refs deep is refused by the CLI's validator").toBe(false);
    expect(runtimeValid(s, deepBad), "and by the runtime's validator").toBe(false);
  });

  it("[indirection] a list of a type (Row[]): wrapped in one object property, $defs hoisted to the root", async () => {
    const built = await probe();
    const m = probeMethod(built, "rows");
    const s = sentSchema(await sendOnce(built, m)) as JsonSchema;
    expect(s.type).toBe("object");
    expect(cliProblems(s)).toEqual([]);
    expect(describesProblems(s, m.method.output)).toEqual([]);
  });

  it("[nested] an optional field (Row.note?) stays optional in the sent schema", async () => {
    const built = await probe();
    const m = probeMethod(built, "grid");
    const s = sentSchema(await sendOnce(built, m)) as JsonSchema;
    expect(cliProblems(s)).toEqual([]);
    const row = ((s.$defs ?? {}) as Record<string, JsonSchema>).Row as JsonSchema;
    expect(Object.keys(row.properties as object)).toContain("note");
    expect(row.required).not.toContain("note");
    const good = sampleOf(m.method.output) as { rows: Record<string, unknown>[] };
    delete (good.rows[0] as Record<string, unknown>).note;
    expect(cliValid(s, good)).toBe(true);
  });

  it("[indirection] ref<Note>: the ult:// pattern is kept, no x-ultron-ref is sent, refs and non-refs told apart", async () => {
    const built = await probe();
    const m = probeMethod(built, "note");
    const s = sentSchema(await sendOnce(built, m)) as JsonSchema;
    expect(cliProblems(s)).toEqual([]);
    expect(JSON.stringify(s)).not.toContain("x-ultron-");
    expect(JSON.stringify(s)).toContain(JSON.stringify(REF_PATTERN));
    expect(cliValid(s, embed(s, m.method.output, SAMPLE_REF))).toBe(true);
    expect(cliValid(s, embed(s, m.method.output, "https://example.com/note.md"))).toBe(false);
    expect(runtimeValid(s, embed(s, m.method.output, "ult://Probe/p1/secret/note.md"))).toBe(false);
  });

  it("[indirection] a handle result (helper() -> Probe): no x-ultron-handle is sent", async () => {
    const built = await probe();
    const m = probeMethod(built, "helper");
    const s = sentSchema(await sendOnce(built, m)) as JsonSchema;
    expect(cliProblems(s)).toEqual([]);
    expect(JSON.stringify(s)).not.toContain("x-ultron-");
  });

  it("[nested] bool, text[] and enum results: each wrapped once, correct and wrong outputs told apart", async () => {
    const built = await probe();
    const problems: Record<string, string[]> = {};
    for (const name of ["flag", "names", "level"]) {
      const m = probeMethod(built, name);
      const s = sentSchema(await sendOnce(built, m));
      const p = [...cliProblems(s), ...describesProblems(s, m.method.output)];
      if (p.length > 0) problems[name] = p;
    }
    expect(problems).toEqual({});
  });
});

describe("T30 [consumer] round trip: the agent answers the sent schema, the program gets the method's value", () => {
  function answerWith(compiled: JsonSchema, raw: unknown): Answer {
    return (options) => ({ structured: embed(sentSchema(options), compiled, raw) });
  }

  async function roundTrip(name: string, raw: unknown) {
    const built = await probe();
    const m = probeMethod(built, name);
    const b = boundary(w, built, answerWith(m.method.output, raw));
    const objectDir = w.objectDir("Probe", "p1");
    const r = await b.manager.call({
      objectDir,
      className: "Probe",
      method: name,
      args: sampleOf(m.method.input) as Record<string, unknown>,
    });
    return { r, b };
  }

  it("[consumer] object, list-of-type, bool, list, enum and handle results come back as the raw value", async () => {
    const built = await probe();
    for (const name of ["grid", "rows", "flag", "names", "level", "helper"]) {
      const raw = sampleOf(probeMethod(built, name).method.output);
      const { r, b } = await roundTrip(name, raw);
      expect(r.subtype, name).toBe("success");
      expect(r.structured, name).toEqual(raw);
      expect(b.sent, `${name}: one request, no repair`).toHaveLength(1);
    }
  });

  it("[consumer] a ref<Note> result comes back as the ref and the doc is still checked", async () => {
    const dir = w.objectDir("Probe", "p1");
    writeFileSync(join(dir, "public", "note.md"), "---\ntitle: Hello\nlevel: low\n---\n# Note\n", "utf8");
    const { r, b } = await roundTrip("note", SAMPLE_REF);
    expect(r.structured).toBe(SAMPLE_REF);
    expect(b.sent).toHaveLength(1);
  });
});

describe("T30 [over-refusal] the runtime validates outputs exactly as before (2020-12, compiled schema)", () => {
  async function answerAndCall(name: string, raw: unknown) {
    const built = await probe();
    const m = probeMethod(built, name);
    const b = boundary(w, built, (o) => ({ structured: embed(sentSchema(o), m.method.output, raw) }));
    const call = b.manager.call({
      objectDir: w.objectDir("Probe", "p1"),
      className: "Probe",
      method: name,
      args: sampleOf(m.method.input) as Record<string, unknown>,
    });
    return { call, b, m };
  }

  it("[over-refusal] a valid Grid is accepted on the first request", async () => {
    const built = await probe();
    const { call, b } = await answerAndCall("grid", sampleOf(probeMethod(built, "grid").method.output));
    await expect(call).resolves.toMatchObject({ subtype: "success" });
    expect(b.sent).toHaveLength(1);
  });

  it("[over-refusal] signal confidence 1.5 is still refused (a 2020-12 bound), after the repairs", async () => {
    const built = await probe();
    const bad = sampleOf(probeMethod(built, "grid").method.output) as { sig: { confidence: number } };
    bad.sig.confidence = 1.5;
    const { call, b } = await answerAndCall("grid", bad);
    await expect(call).rejects.toMatchObject({ kind: "ContractViolation" });
    expect(b.sent).toHaveLength(3);
  });

  it("[over-refusal] an unknown enum value and an extra property are still refused", async () => {
    const built = await probe();
    const level = await answerAndCall("level", "medium");
    await expect(level.call).rejects.toMatchObject({ kind: "ContractViolation" });
    const extra = { ...(sampleOf(probeMethod(built, "grid").method.output) as object), more: 1 };
    const grid = await answerAndCall("grid", extra);
    await expect(grid.call).rejects.toMatchObject({ kind: "ContractViolation" });
  });

  it("[over-refusal] the compiled Summary (T04/T05 style) still validates with 2020-12: valid ok, invalid refused", async () => {
    const built = await buildExample("examples/hello.ult");
    const out = (built.classes.Summarizer as ClassIR).methods.summarize?.output as JsonSchema;
    expect(out.$schema).toBe(DIALECT_2020);
    expect(runtimeValid(out, { title: "T", bullets: ["a"], tone: "plain" })).toBe(true);
    expect(runtimeValid(out, { title: "T", bullets: ["a"] })).toBe(false);
    expect(runtimeValid(out, { title: "T", bullets: ["a"], tone: "loud" })).toBe(false);
    expect(runtimeValid(out, { title: "T", bullets: [1], tone: "plain" })).toBe(false);
    expect(runtimeValid(out, { title: "T", bullets: ["a"], tone: "plain", x: 1 })).toBe(false);
  });
});

describe("T30 [missing] [repeated] what has no output schema, and the same schema twice", () => {
  it("[missing] a constructor call (init) sends no outputFormat at all", async () => {
    const hello = await buildExample("examples/hello.ult");
    const b = boundary(w, hello);
    await b.manager
      .call({
        objectDir: w.objectDir("Summarizer", "s1"),
        className: "Summarizer",
        method: "init",
        args: { tone: "plain" },
      })
      .catch((e: unknown) => {
        if (!(e instanceof SessionError)) throw e;
      });
    expect(b.sent).toHaveLength(1);
    expect(b.sent[0]?.outputFormat).toBeUndefined();
    expect(Object.hasOwn(b.sent[0] as object, "outputFormat")).toBe(false);
  });

  it("[missing] a (hand-built) output that already has no $schema is sent within the rule and still describes it", async () => {
    const built = await probe();
    const cls = structuredClone(built.classes.Probe) as ClassIR;
    const grid = cls.methods.grid as ClassIR["methods"][string];
    delete (grid.output as JsonSchema).$schema;
    const copy: Built = { ...built, classes: { ...built.classes, Probe: cls } };
    const m: PromptMethod = { file: "probe.ult", cls, name: "grid", method: grid };
    const s = sentSchema(await sendOnce(copy, m));
    expect(cliProblems(s)).toEqual([]);
    expect(describesProblems(s, grid.output)).toEqual([]);
  });

  it("[repeated] the same method twice on one manager: the same sent schema, never wrapped twice", async () => {
    const built = await probe();
    for (const name of ["flag", "rows", "grid"]) {
      const m = probeMethod(built, name);
      const b = boundary(w, built);
      for (let i = 0; i < 2; i++) {
        await b.manager
          .call({
            objectDir: w.objectDir("Probe", `r${name}${i}`),
            className: "Probe",
            method: name,
            args: sampleOf(m.method.input) as Record<string, unknown>,
          })
          .catch((e: unknown) => {
            if (!(e instanceof SessionError)) throw e;
          });
      }
      expect(b.sent, name).toHaveLength(2);
      const [first, second] = b.sent.map(sentSchema);
      expect(second, name).toEqual(first);
      expect(cliProblems(second), name).toEqual([]);
      expect(describesProblems(second, m.method.output), name).toEqual([]);
    }
  });

  it("[repeated] two methods with the same result type (Decision) send equal schemas within the rule", async () => {
    const built = await buildExample("examples/reviewers.ult");
    const ms = promptMethods("examples/reviewers.ult", built);
    const review = ms.find((x) => x.cls.name === "StyleCritic" && x.name === "review") as PromptMethod;
    const approve = ms.find((x) => x.cls.name === "CriticGate" && x.name === "approve") as PromptMethod;
    const a = sentSchema(await sendOnce(built, review));
    const c = sentSchema(await sendOnce(built, approve));
    expect(c).toEqual(a);
    expect(cliProblems(a)).toEqual([]);
  });

  it("[repeated] the rule's keyword list is the measured one (no keyword added without a live probe)", () => {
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
  });
});

describe("T30 [wrong type] the compiled schemas are not changed by building what is sent", () => {
  it("[wrong type] frozen compiled outputs: building the options does not try to change them", async () => {
    const built = await probe();
    for (const m of Object.values((built.classes.Probe as ClassIR).methods)) deepFreeze(m.output);
    for (const name of PROBE_METHODS) {
      const m = probeMethod(built, name);
      const b = boundary(w, built);
      const err = await b.manager
        .call({
          objectDir: w.objectDir("Probe", `f${name}`),
          className: "Probe",
          method: name,
          args: sampleOf(m.method.input) as Record<string, unknown>,
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(err instanceof SessionError || err === undefined, `${name}: ${String(err)}`).toBe(true);
      expect(b.sent, name).toHaveLength(1);
    }
  });

  it("[wrong type] after sending, the IR, contract.json and card.json schemas still carry $schema 2020-12 and x-ultron-*", async () => {
    const built = await probe();
    const before = JSON.stringify(built.result);
    const beforeClasses = JSON.stringify(built.classes);
    for (const name of PROBE_METHODS) await sendOnce(built, probeMethod(built, name));
    expect(JSON.stringify(built.classes)).toBe(beforeClasses);
    expect(JSON.stringify(built.result)).toBe(before);
    const contract = built.result.contracts.Probe;
    const card = built.result.cards.Probe;
    for (const name of PROBE_METHODS) {
      expect(contract?.methods[name]?.output.$schema, name).toBe(DIALECT_2020);
      expect((built.classes.Probe as ClassIR).methods[name]?.output.$schema, name).toBe(DIALECT_2020);
    }
    for (const skill of card?.skills ?? []) expect(skill.outputSchema.$schema, skill.id).toBe(DIALECT_2020);
    expect(contract?.methods.note?.output["x-ultron-ref"]).toBe("Note");
    expect(contract?.methods.helper?.output["x-ultron-handle"]).toBe("Probe");
  });

  it("[wrong type] what is sent is plain JSON: outputFormat {type: json_schema, schema: object}, survives stringify", async () => {
    for (const { built, m } of await exampleMethods()) {
      const options = await sendOnce(built, m);
      const of = options.outputFormat as Record<string, unknown>;
      expect(Object.keys(of).sort(), keyOf(m)).toEqual(["schema", "type"]);
      expect(of.type, keyOf(m)).toBe("json_schema");
      const s = of.schema;
      expect(typeof s === "object" && s !== null && !Array.isArray(s), keyOf(m)).toBe(true);
      expect(JSON.parse(JSON.stringify(s)), keyOf(m)).toEqual(s);
    }
  });
});
