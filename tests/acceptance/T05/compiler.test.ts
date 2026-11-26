// T05 acceptance: class and program IR compiler (tasks.md T05; spec 2, 4, 5.1, 5.2, 6.2 Compiler row).
// Written by the independent tester before any implementation exists. Developers never edit this file.
// The assumed API is documented at the top of helpers.ts.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REF_PATTERN, typeRefSchema } from "../../../src/compiler/schema.js";
import type { TypeRef } from "../../../src/language/generated/ast.js";
import { validator } from "../T04/helpers.js";
import {
  type CompileResult,
  type CompilerApi,
  cls,
  errorsOf,
  find,
  type Json,
  loadCompiler,
  method,
  parseOk,
  REPO,
  reviewersSource,
} from "./helpers.js";

let api: CompilerApi;
let reviewers: CompileResult;
const temps: string[] = [];

beforeAll(async () => {
  api = await loadCompiler();
  reviewers = api.compile(parseOk(reviewersSource()));
});

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function tempDir(name: string): string {
  const base = mkdtempSync(join(tmpdir(), "ultron T05 "));
  temps.push(base);
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const entry of readdirSync(d).sort()) {
      const full = join(d, entry);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(dir);
  return out;
}

const INHERIT_SOURCE = `type Report {
  score: number
}

agent Base {
  model: "sonnet"
  tools: ["Read", "Write", "Glob"]
  skills: ["a", "b"]
  mcps: ["m1"]
  hooks: ["h1"]
  prompt: """Base prompt."""
  private state notes: markdown
  public state report: Report
  protected state log: markdown at "logs/log.md"
}

agent Child extends Base {
  tools: ["Read", "Write"]
  skills: ["b", "c"]
  mcps: ["m2"]
  hooks: ["h1", "h2"]
  prompt: """Child prompt."""
  private state extra: markdown
  run(x: text) -> text """Do {{x}}."""
}

agent GrandChild extends Child {
  skills: ["d"]
}
`;

describe("T05 reviewers.vis compiles", () => {
  it("compiles with no error diagnostics and one ClassIR per agent", () => {
    expect(errorsOf(reviewers), JSON.stringify(reviewers.diagnostics)).toEqual([]);
    expect(reviewers.classes.map((c) => c.name)).toEqual(["Critic", "StyleCritic", "CriticGate"]);
    expect(reviewers.program?.name).toBe("Review");
  });

  it("snapshot: ClassIR, ProgramIR, contracts and cards", () => {
    expect(reviewers.classes).toMatchSnapshot("classes");
    expect(reviewers.program).toMatchSnapshot("program");
    expect(reviewers.contracts).toMatchSnapshot("contracts");
    expect(reviewers.cards).toMatchSnapshot("cards");
  });

  it("hello.vis compiles too (no std needed)", () => {
    const hello = api.compile(parseOk(readFileSync(join(REPO, "examples", "hello.ult"), "utf8")));
    expect(errorsOf(hello), JSON.stringify(hello.diagnostics)).toEqual([]);
    const s = cls(hello, "Summarizer");
    expect(s.tools).toEqual(["Read"]);
    expect(method(s, "summarize").prompt).toBe("Read {{path}} and summarise it in at most five bullets.");
    expect(hello.program?.name).toBe("Hello");
  });

  it("an unknown type in a method gives a diagnostic, never a throw", () => {
    const src = `agent A {\n  tools: ["Read"]\n  m(x: Nope) -> text """x"""\n}\n`;
    let result: CompileResult | undefined;
    expect(() => {
      result = api.compile(parseOk(src));
    }).not.toThrow();
    expect(JSON.stringify(result?.diagnostics ?? [])).toContain("Nope");
  });
});

describe("T05 abstract classes and the vtable", () => {
  it("abstract Critic is marked and not instantiable; StyleCritic is", () => {
    const critic = cls(reviewers, "Critic");
    const style = cls(reviewers, "StyleCritic");
    expect(critic.abstract).toBe(true);
    expect(critic.instantiable).toBe(false);
    expect(style.abstract).toBe(false);
    expect(style.instantiable).toBe(true);
    expect(cls(reviewers, "CriticGate").instantiable).toBe(true);
  });

  it("Critic's vtable has review as abstract; StyleCritic's resolves review to its override", () => {
    const abstractReview = method(cls(reviewers, "Critic"), "review");
    expect(abstractReview.abstract).toBe(true);
    expect(abstractReview.definedIn).toBe("Critic");
    const review = method(cls(reviewers, "StyleCritic"), "review");
    expect(review.abstract).toBe(false);
    expect(review.definedIn).toBe("StyleCritic");
    expect(review.prompt).toBe("Check {{subject}} against the rules. Write findings, then decide.");
    expect(review.ensures).toHaveLength(1);
    expect(find(review.ensures, (n) => n.kind === "fn" && n.name === "exists")).toBeDefined();
    expect(JSON.stringify(review.ensures)).toContain("findings");
  });

  it("an inherited, non-overridden method points at the defining class", () => {
    const result = api.compile(parseOk(INHERIT_SOURCE));
    expect(method(cls(result, "GrandChild"), "run").definedIn).toBe("Child");
  });

  it("class chain, extends and implements (inherited) are recorded", () => {
    const style = cls(reviewers, "StyleCritic");
    expect(style.extends).toBe("Critic");
    expect(style.chain).toEqual(["Critic", "StyleCritic"]);
    expect(style.implements).toContain("Reviewer");
    expect(cls(reviewers, "CriticGate").implements).toContain("Gate");
    expect(typeof style.package).toBe("string");
  });

  it("constructors: the unnamed one and the fromFile factory, with input schemas", () => {
    const ctors = cls(reviewers, "StyleCritic").constructors as Json[];
    expect(ctors).toHaveLength(2);
    const fromFile = ctors.find((c) => c.name === "fromFile") as Json;
    expect(fromFile).toBeDefined();
    expect((fromFile.params as Json[]).map((p) => p.name)).toEqual(["rulesFile"]);
    expect(fromFile.prompt).toBe("Read the style rules in {{rulesFile}}.");
    const plain = ctors.find((c) => c !== fromFile) as Json;
    expect((plain.params as Json[]).map((p) => p.name)).toEqual(["rules"]);
    const check = validator(plain.input as Json);
    expect(check({ rules: "no passive voice" })).toBe(true);
    expect(check({})).toBe(false);
    expect(check({ rules: "x", extra: 1 })).toBe(false);
  });
});

describe("T05 inheritance resolution (spec 4)", () => {
  it("StyleCritic's prompt is Critic's prompt (it adds none); model is inherited", () => {
    const style = cls(reviewers, "StyleCritic");
    expect(style.promptChain).toEqual([{ class: "Critic", text: "You review documents strictly and briefly." }]);
    expect(style.prompt).toBe("You review documents strictly and briefly.");
    expect(style.model).toBe("sonnet");
  });

  it("prompt chain is parent first, then child", () => {
    const result = api.compile(parseOk(INHERIT_SOURCE));
    const child = cls(result, "Child");
    expect(child.promptChain).toEqual([
      { class: "Base", text: "Base prompt." },
      { class: "Child", text: "Child prompt." },
    ]);
    const prompt = String(child.prompt);
    expect(prompt.indexOf("Base prompt.")).toBe(0);
    expect(prompt.indexOf("Child prompt.")).toBeGreaterThan(prompt.indexOf("Base prompt."));
    expect(cls(result, "GrandChild").promptChain).toEqual(child.promptChain);
  });

  it("tools: the child's narrowed list wins; a class without tools: inherits", () => {
    expect(cls(reviewers, "StyleCritic").tools).toEqual(["Read", "Write"]);
    expect(cls(reviewers, "Critic").tools).toEqual(["Read", "Glob", "Grep", "Write"]);
    const result = api.compile(parseOk(INHERIT_SOURCE));
    expect(cls(result, "Child").tools).toEqual(["Read", "Write"]);
    expect(cls(result, "GrandChild").tools).toEqual(["Read", "Write"]);
  });

  it("skills, mcps and hooks are the union, parent first, no duplicates", () => {
    const result = api.compile(parseOk(INHERIT_SOURCE));
    const child = cls(result, "Child");
    expect(child.skills).toEqual(["a", "b", "c"]);
    expect(child.mcps).toEqual(["m1", "m2"]);
    expect(child.hooks).toEqual(["h1", "h2"]);
    const grand = cls(result, "GrandChild");
    expect(grand.skills).toEqual(["a", "b", "c", "d"]);
    expect(grand.mcps).toEqual(["m1", "m2"]);
  });

  it("state is merged: parent fields then child fields, with access, path and owner", () => {
    const result = api.compile(parseOk(INHERIT_SOURCE));
    const state = cls(result, "Child").state as Json[];
    expect(state.map((s) => s.name)).toEqual(["notes", "report", "log", "extra"]);
    const byName = Object.fromEntries(state.map((s) => [s.name, s]));
    expect(byName.notes).toMatchObject({ access: "private", path: "notes.md", declaredIn: "Base" });
    expect(byName.report).toMatchObject({ access: "public", path: "report.json", declaredIn: "Base" });
    expect(byName.log).toMatchObject({ access: "protected", path: "logs/log.md", declaredIn: "Base" });
    expect(byName.extra).toMatchObject({ access: "private", path: "extra.md", declaredIn: "Child" });
    expect(validator(byName.report?.schema as Json)({ score: 3 })).toBe(true);
    const style = cls(reviewers, "StyleCritic").state as Json[];
    expect(style).toHaveLength(1);
    expect(style[0]).toMatchObject({ name: "findings", access: "protected", path: "findings.md" });
  });
});

describe("T05 gates desugar", () => {
  it("await approval(doc, by: g, ask: q) compiles to g.approve(subject: doc, ask: q)", () => {
    const body = reviewers.program?.body;
    const let2 = find(body, (n) => n.kind === "let" && n.name === "d2");
    expect(let2, JSON.stringify(body)).toBeDefined();
    expect(let2?.value).toMatchObject({
      kind: "call",
      receiver: { kind: "var", name: "g" },
      method: "approve",
      args: [
        { name: "subject", value: { kind: "var", name: "doc" } },
        { name: "ask", value: { kind: "lit", value: "Is this ready?" } },
      ],
    });
    expect(JSON.stringify(reviewers.program)).not.toMatch(/approval/i);
  });

  it("program binds, interface new and dispatch call are kept", () => {
    const program = reviewers.program as Json;
    expect(program.binds).toEqual([{ interface: "Reviewer", class: "StyleCritic" }]);
    const letR = find(program.body, (n) => n.kind === "let" && n.name === "r");
    expect(letR?.value).toMatchObject({ kind: "new", class: "Reviewer" });
    const letD = find(program.body, (n) => n.kind === "let" && n.name === "d");
    expect(letD?.value).toMatchObject({ kind: "call", receiver: { kind: "var", name: "r" }, method: "review" });
  });
});

describe("T05 contract.json (T04 schemas)", () => {
  function reviewResultRef(): { ast: ReturnType<typeof parseOk>; ref: TypeRef } {
    const ast = parseOk(reviewersSource());
    const node = find(
      ast.decls,
      (n) => n.$type === "Method" && n.name === "review" && (n.$container as Json | undefined)?.name === "StyleCritic",
    );
    expect(node).toBeDefined();
    return { ast, ref: node?.result as TypeRef };
  }

  it("has one contract per concrete class, none for the abstract Critic", () => {
    expect(Object.keys(reviewers.contracts).sort()).toEqual(["CriticGate", "StyleCritic"]);
  });

  it("StyleCritic.review: input is a closed object of the params, output is T04's Decision schema", () => {
    const contract = reviewers.contracts.StyleCritic as Json;
    expect(contract.class).toBe("StyleCritic");
    expect(contract.tools).toEqual(["Read", "Write"]);
    const review = (contract.methods as Record<string, Json>).review as Json;
    const input = review.input as Json;
    expect(input.type).toBe("object");
    expect(input.additionalProperties).toBe(false);
    expect(input.required).toEqual(["subject"]);
    const subject = (input.properties as Record<string, Json>).subject as Json;
    expect(subject.pattern).toBe(REF_PATTERN);
    expect(subject["x-ultron-ref"]).toBe("Doc");
    const checkIn = validator(input);
    expect(checkIn({ subject: "ult://Writer/w1/public/spec.md" })).toBe(true);
    expect(checkIn({ subject: "not a ref" })).toBe(false);
    expect(checkIn({})).toBe(false);

    const { ast, ref } = reviewResultRef();
    expect(review.output).toEqual(typeRefSchema(ref, ast));
    const checkOut = validator(review.output as Json);
    expect(checkOut({ verdict: "approve", comment: "ok" })).toBe(true);
    expect(checkOut({ verdict: "maybe", comment: "ok" })).toBe(false);

    expect(review.errors).toEqual(expect.arrayContaining(["ContractViolation"]));
  });

  it("contract methods match the vtable, and every emitted schema compiles in strict Ajv", () => {
    for (const [name, contract] of Object.entries(reviewers.contracts)) {
      const vtable = Object.keys(cls(reviewers, name).methods as Json).sort();
      expect(Object.keys(contract.methods as Json).sort()).toEqual(vtable);
      for (const m of Object.values(contract.methods as Record<string, Json>)) {
        validator(m.input as Json);
        validator(m.output as Json);
      }
    }
    expect(Object.keys((reviewers.contracts.CriticGate as Json).methods as Json)).toEqual(["approve"]);
  });
});

describe("T05 card.json (A2A Agent Card)", () => {
  it("has name, description, version, capabilities, modes and one skill per method", () => {
    const card = reviewers.cards.StyleCritic as Json;
    expect(card.name).toBe("StyleCritic");
    expect(typeof card.description).toBe("string");
    expect(String(card.description).length).toBeGreaterThan(0);
    expect(typeof card.version).toBe("string");
    expect(String(card.version).length).toBeGreaterThan(0);
    expect(typeof card.capabilities).toBe("object");
    expect(card.defaultInputModes).toContain("application/json");
    expect(card.defaultOutputModes).toContain("application/json");
    const skills = card.skills as Json[];
    expect(skills.map((s) => s.id)).toEqual(["review"]);
    const skill = skills[0] as Json;
    expect(typeof skill.name).toBe("string");
    expect(typeof skill.description).toBe("string");
    expect(Array.isArray(skill.tags)).toBe(true);
    const contractReview = ((reviewers.contracts.StyleCritic as Json).methods as Record<string, Json>).review as Json;
    expect(skill.inputSchema).toEqual(contractReview.input);
    expect(skill.outputSchema).toEqual(contractReview.output);
  });
});

describe("T05 Zod schemas", () => {
  it("every ClassIR and the ProgramIR validate against the exported Zod schemas", () => {
    for (const c of reviewers.classes) {
      expect(api.ClassIRSchema.safeParse(c).success, String(c.name)).toBe(true);
    }
    expect(api.ProgramIRSchema.safeParse(reviewers.program).success).toBe(true);
  });

  it("a corrupted ClassIR / ProgramIR is rejected", () => {
    const bad = { ...cls(reviewers, "StyleCritic"), abstract: "yes" };
    expect(api.ClassIRSchema.safeParse(bad).success).toBe(false);
    expect(api.ClassIRSchema.safeParse({ ...cls(reviewers, "StyleCritic"), tools: "Read" }).success).toBe(false);
    expect(api.ProgramIRSchema.safeParse({ ...(reviewers.program as Json), body: "x" }).success).toBe(false);
  });
});

describe("T05 writeBuild", () => {
  it("writes the build files under <root>/.ultron/build, in a path with spaces", async () => {
    const root = tempDir("my project dir");
    const written = await api.writeBuild(root, reviewers);
    const build = join(root, ".ultron", "build");
    const expected = [
      "Critic.json",
      "CriticGate.json",
      "CriticGate/card.json",
      "CriticGate/contract.json",
      "StyleCritic.json",
      "StyleCritic/card.json",
      "StyleCritic/contract.json",
      "program.json",
    ];
    const actual = listFiles(build)
      .map((f) => relative(build, f).replaceAll("\\", "/"))
      .sort();
    expect(actual).toEqual(expected);
    expect([...written].map((f) => relative(build, f).replaceAll("\\", "/")).sort()).toEqual(expected);
    const style = JSON.parse(readFileSync(join(build, "StyleCritic.json"), "utf8"));
    expect(style).toEqual(JSON.parse(JSON.stringify(cls(reviewers, "StyleCritic"))));
    const card = JSON.parse(readFileSync(join(build, "StyleCritic", "card.json"), "utf8"));
    expect(card).toEqual(JSON.parse(JSON.stringify(reviewers.cards.StyleCritic)));
    const program = JSON.parse(readFileSync(join(build, "program.json"), "utf8"));
    expect(api.ProgramIRSchema.safeParse(program).success).toBe(true);
  });

  it("is deterministic: same input, byte-identical files, no absolute paths or timestamps", async () => {
    const a = tempDir("run a");
    const b = tempDir("run b with spaces");
    const source = reviewersSource();
    await api.writeBuild(a, api.compile(parseOk(source, join(a, "reviewers.ult"))));
    await api.writeBuild(b, api.compile(parseOk(source, join(b, "other name.ult"))));
    const filesA = listFiles(join(a, ".ultron", "build"));
    const filesB = listFiles(join(b, ".ultron", "build"));
    expect(filesA.map((f) => relative(a, f))).toEqual(filesB.map((f) => relative(b, f)));
    filesA.forEach((fa, i) => {
      const bytesA = readFileSync(fa);
      const bytesB = readFileSync(filesB[i] as string);
      expect(bytesA.equals(bytesB), `${relative(a, fa)} differs between runs`).toBe(true);
      const text = bytesA.toString("utf8");
      expect(text).not.toContain(a.replaceAll("\\", "\\\\"));
      expect(text).not.toContain(a);
      expect(text).not.toMatch(/20\d\d-\d\d-\d\dT\d\d:\d\d/);
    });
  });
});
