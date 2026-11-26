// T09 acceptance: `new` creates the object (tasks.md T09; spec 4 Object/Constructor/Abstract rows, 6.2
// Objects / constructors row). Written by the independent tester; developers never edit this file.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ClassIR } from "../../../src/compiler/index.js";
import {
  cleanTemps,
  clone,
  codeOf,
  compileClasses,
  FakeRunner,
  ID_RE,
  loadObjects,
  type ObjectsApi,
  ok,
  reviewersClasses,
  SOURCE,
  tempRoot,
  tree,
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
const readJson = (p: string): Record<string, unknown> => JSON.parse(readFileSync(p, "utf8"));

describe("T09 new: instance dir and object.json", () => {
  it("creates .agents/<Class>/<id>/ with public, protected, private and object.json", async () => {
    const root = tempRoot();
    const runner = new FakeRunner();
    const ref = await api.newObject({ root, classIr: cls("Writer"), args: { rules: "be brief" }, id: "w1", runner });
    const dir = join(root, ".agents", "Writer", "w1");
    expect(ref).toMatchObject({ class: "Writer", id: "w1", dir, sessionId: "sess-1" });
    const t = tree(dir);
    for (const d of ["public/", "protected/", "private/", "object.json"]) expect(t).toContain(d);
    // Nothing is written outside the instance dir.
    expect(tree(root).filter((p) => !p.startsWith(".agents/Writer/w1/"))).toEqual([".agents/", ".agents/Writer/"]);
  });

  it("object.json records class, id, package, classChain, ctor, args, sessionId, classHash, createdAt", async () => {
    const root = tempRoot();
    const ir = cls("Writer");
    await api.newObject({
      root,
      classIr: ir,
      args: { rulesFile: "file:///rules.md" },
      id: "w2",
      runner: new FakeRunner(),
    });
    const o = readJson(join(root, ".agents", "Writer", "w2", "object.json"));
    expect(o).toMatchObject({
      class: "Writer",
      id: "w2",
      package: "team",
      classChain: ["Base", "Writer"],
      ctor: { index: 1, name: "fromFile" },
      args: { rulesFile: "file:///rules.md" },
      sessionId: "sess-1",
      classHash: api.classHash(ir),
    });
    expect(typeof o.createdAt).toBe("string");
    expect(Number.isNaN(Date.parse(String(o.createdAt)))).toBe(false);
    expect(String(o.createdAt)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("the unnamed constructor is recorded without a name", async () => {
    const root = tempRoot();
    await api.newObject({ root, classIr: cls("Writer"), args: { rules: "r" }, id: "w3", runner: new FakeRunner() });
    const o = readJson(join(root, ".agents", "Writer", "w3", "object.json"));
    expect(o.ctor).toEqual({ index: 0 });
  });

  it("generates a safe, unique id when none is given", async () => {
    const root = tempRoot();
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const ref = await api.newObject({ root, classIr: cls("Plain"), args: {}, runner: new FakeRunner() });
      expect(ref.id).toMatch(ID_RE);
      expect(ref.id.length).toBeLessThanOrEqual(64);
      expect(existsSync(join(root, ".agents", "Plain", ref.id, "object.json"))).toBe(true);
      ids.add(ref.id.toLowerCase());
    }
    expect(ids.size).toBe(20);
  });

  it("works under a project root whose path has spaces", async () => {
    const root = tempRoot();
    expect(root).toContain(" ");
    const ref = await api.newObject({ root, classIr: cls("Plain"), args: {}, id: "p1", runner: new FakeRunner() });
    expect(existsSync(join(ref.dir, "private"))).toBe(true);
  });
});

describe("T09 classHash", () => {
  it("is a stable hex digest that changes when the class changes", () => {
    const ir = cls("Writer");
    const h = api.classHash(ir);
    expect(h).toMatch(/^[0-9a-f]{16,}$/);
    expect(api.classHash(clone(ir))).toBe(h);
    const changed = clone(ir);
    changed.prompt = `${changed.prompt} more`;
    expect(api.classHash(changed)).not.toBe(h);
    expect(api.classHash(cls("Echo"))).not.toBe(h);
  });
});

describe("T09 state templates", () => {
  it("writes init values, doc skeletons and inherited fields under their access dirs", async () => {
    const root = tempRoot();
    const ref = await api.newObject({
      root,
      classIr: cls("Writer"),
      args: { rules: "r" },
      id: "s1",
      runner: new FakeRunner(),
    });
    const at = (p: string) => join(ref.dir, p);
    expect(readFileSync(at("private/notes.md"), "utf8").trimEnd()).toBe("hello notes");
    expect(JSON.parse(readFileSync(at("private/count.json"), "utf8"))).toBe(3);
    // Inherited protected fields, one with a nested `at` path.
    expect(existsSync(at("protected/findings.md"))).toBe(true);
    expect(existsSync(at("protected/logs/log.md"))).toBe(true);
    // Doc field: a frontmatter skeleton.
    const spec = readFileSync(at("public/spec.md"), "utf8").replace(/\r\n/g, "\n");
    const lines = spec.split("\n");
    expect(lines[0]).toBe("---");
    expect(lines.slice(1).includes("---"), `closing --- in ${JSON.stringify(spec)}`).toBe(true);
    // Each state file sits only in its own access dir.
    expect(existsSync(at("public/notes.md"))).toBe(false);
    expect(existsSync(at("private/findings.md"))).toBe(false);
  });

  it("reviewers.ult: StyleCritic gets protected/findings.md from Critic", async () => {
    const root = tempRoot();
    const ref = await api.newObject({
      root,
      classIr: cls("StyleCritic"),
      args: { rules: "r" },
      id: "sc",
      runner: new FakeRunner(),
    });
    expect(existsSync(join(ref.dir, "protected", "findings.md"))).toBe(true);
  });
});

describe("T09 constructor prompt through SessionRunner", () => {
  it("runs a prompted constructor once as method init, with object.json already on disk", async () => {
    const root = tempRoot();
    const runner = new FakeRunner(() => ok("abc-123"));
    const ref = await api.newObject({ root, classIr: cls("Writer"), args: { rules: "be brief" }, id: "c1", runner });
    expect(runner.calls).toHaveLength(1);
    const rec = runner.calls[0];
    expect(rec?.call).toMatchObject({
      objectDir: ref.dir,
      className: "Writer",
      method: "init",
      args: { rules: "be brief" },
    });
    expect(rec?.call.sessionId).toBeUndefined();
    expect(rec?.objectJsonAtCall, "object.json must exist when the constructor call starts").not.toBeNull();
    expect(JSON.parse(rec?.objectJsonAtCall ?? "{}")).toMatchObject({ class: "Writer", id: "c1", ctor: { index: 0 } });
    expect(ref.sessionId).toBe("abc-123");
    expect(readJson(join(ref.dir, "object.json")).sessionId).toBe("abc-123");
  });

  it("passes allowApiKey through to the runner", async () => {
    const root = tempRoot();
    const runner = new FakeRunner();
    await api.newObject({ root, classIr: cls("Writer"), args: { rules: "r" }, id: "k1", runner, allowApiKey: true });
    expect(runner.calls[0]?.call.allowApiKey).toBe(true);
  });

  it("a promptless constructor makes no runner call and leaves sessionId null", async () => {
    const root = tempRoot();
    const runner = new FakeRunner();
    const a = await api.newObject({ root, classIr: cls("Plain"), args: {}, id: "n1", runner });
    const b = await api.newObject({ root, classIr: cls("Writer"), args: { tone: "plain" }, id: "n2", runner });
    expect(runner.calls).toHaveLength(0);
    expect(a.sessionId).toBeNull();
    expect(b.sessionId).toBeNull();
    expect(readJson(join(b.dir, "object.json")).sessionId).toBeNull();
  });

  it("a non-success constructor result raises constructor-failed naming the subtype", async () => {
    const root = tempRoot();
    const runner = new FakeRunner(() => ({ ...ok("s"), subtype: "error_max_turns", errors: ["too many turns"] }));
    let err: unknown;
    try {
      await api.newObject({ root, classIr: cls("Writer"), args: { rules: "r" }, id: "f1", runner });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(api.ObjectError);
    expect((err as { code?: string }).code).toBe("constructor-failed");
    expect(String((err as Error).message)).toContain("error_max_turns");
  });

  it("a throwing runner raises constructor-failed", async () => {
    const root = tempRoot();
    const runner = new FakeRunner(() => {
      throw new Error("driver exploded");
    });
    expect(await codeOf(api.newObject({ root, classIr: cls("Writer"), args: { rules: "r" }, id: "f2", runner }))).toBe(
      "constructor-failed",
    );
  });
});

describe("T09 abstract classes are refused at runtime (defence in depth)", () => {
  it("new on reviewers.ult Critic and on SOURCE Base is refused and writes nothing", async () => {
    for (const name of ["Critic", "Base"]) {
      const root = tempRoot();
      const runner = new FakeRunner();
      expect(await codeOf(api.newObject({ root, classIr: cls(name), args: {}, id: "a1", runner }))).toBe("abstract");
      expect(existsSync(join(root, ".agents", name))).toBe(false);
      expect(runner.calls).toHaveLength(0);
    }
  });

  it("refuses a tampered IR: abstract flag, instantiable false, or an abstract vtable entry", async () => {
    const plain = cls("Plain");
    const a = clone(plain);
    a.abstract = true;
    const b = clone(plain);
    b.instantiable = false;
    const c = clone(cls("Writer"));
    const go = c.methods.go;
    if (!go) throw new Error("Writer.go missing");
    go.abstract = true;
    delete go.prompt;
    for (const [ir, args] of [
      [a, {}],
      [b, {}],
      [c, { rules: "r" }],
    ] as const) {
      const root = tempRoot();
      expect(await codeOf(api.newObject({ root, classIr: ir, args, id: "t1", runner: new FakeRunner() }))).toBe(
        "abstract",
      );
      expect(existsSync(join(root, ".agents"))).toBe(false);
    }
  });
});
