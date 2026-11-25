// T09 adversarial cases: unsafe ids and class names, tampered state paths, re-running `new` on an existing
// id, concurrent `new`. Written by the independent tester; developers never edit this file.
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
  loadObjects,
  type ObjectsApi,
  SOURCE,
  tempRoot,
  tree,
} from "./helpers.js";

let api: ObjectsApi;
let C: Record<string, ClassIR>;

beforeAll(async () => {
  api = await loadObjects();
  C = compileClasses(SOURCE);
});
afterAll(cleanTemps);

const cls = (name: string): ClassIR => {
  const c = C[name];
  if (!c) throw new Error(`no class ${name}`);
  return c;
};

const BAD_IDS: [string, string][] = [
  ["empty", ""],
  ["dot", "."],
  ["dot-dot", ".."],
  ["parent escape", "../x"],
  ["deep parent escape", "../../../escape"],
  ["slash", "a/b"],
  ["backslash", "a\\b"],
  ["absolute posix", "/tmp/x"],
  ["drive letter", "C:x"],
  ["drive absolute", "C:\\x"],
  ["colon (NTFS stream)", "x:y"],
  ["leading dot", ".hidden"],
  ["trailing dot", "a."],
  ["trailing space", "a "],
  ["leading space", " a"],
  ["inner space", "a b"],
  ["percent", "a%2e"],
  ["tab", "a\tb"],
  ["newline", "a\nb"],
  ["NUL char", `a${String.fromCodePoint(0)}b`],
  ["right-to-left override", `${String.fromCodePoint(0x202e)}x`],
  ["zero-width space", `a${String.fromCodePoint(0x200b)}b`],
  ["non-ASCII letter", `caf${String.fromCodePoint(0xe9)}`],
  ["device con", "con"],
  ["device NUL upper", "NUL"],
  ["device com1", "com1"],
  ["device Lpt9", "Lpt9"],
  ["device with extension", "aux.md"],
  ["device prn.txt", "PRN.txt"],
  ["wildcard", "a*"],
  ["question mark", "a?"],
  ["angle bracket", "a<b"],
  ["pipe", "a|b"],
  ["quote", 'a"b'],
  ["too long (200)", "a".repeat(200)],
  ["too long (65)", "a".repeat(65)],
];

describe("T09 object ids", () => {
  for (const [label, id] of BAD_IDS) {
    it(`refuses id: ${label}`, async () => {
      const root = tempRoot();
      const runner = new FakeRunner();
      expect(await codeOf(api.newObject({ root, classIr: cls("Plain"), args: {}, id, runner }))).toBe("bad-id");
      expect(tree(root), "nothing written").toEqual([]);
    });
  }

  it("accepts plain ids up to 64 chars", async () => {
    const root = tempRoot();
    for (const id of ["b1", "critic-2", "a_b.c", "A9", "x".repeat(64), "_x", "-x", "con1", "comx", "nul-ish"]) {
      const ref = await api.newObject({ root, classIr: cls("Plain"), args: {}, id, runner: new FakeRunner() });
      expect(ref.id).toBe(id);
      expect(existsSync(join(root, ".agents", "Plain", id, "object.json")), id).toBe(true);
    }
  });
});

describe("T09 re-running new on an existing id", () => {
  it("refuses with exists and leaves the existing object untouched", async () => {
    const root = tempRoot();
    const runner = new FakeRunner();
    const first = await api.newObject({ root, classIr: cls("Writer"), args: { rules: "one" }, id: "w1", runner });
    const before = readFileSync(join(first.dir, "object.json"), "utf8");
    const notes = readFileSync(join(first.dir, "private", "notes.md"), "utf8");
    expect(
      await codeOf(api.newObject({ root, classIr: cls("Writer"), args: { rules: "two" }, id: "w1", runner })),
    ).toBe("exists");
    expect(readFileSync(join(first.dir, "object.json"), "utf8")).toBe(before);
    expect(readFileSync(join(first.dir, "private", "notes.md"), "utf8")).toBe(notes);
    expect(runner.calls, "no constructor call for the refused new").toHaveLength(1);
  });

  it("ids that differ only in case are the same object (Windows folds case)", async () => {
    const root = tempRoot();
    await api.newObject({ root, classIr: cls("Plain"), args: {}, id: "bob", runner: new FakeRunner() });
    expect(
      await codeOf(api.newObject({ root, classIr: cls("Plain"), args: {}, id: "Bob", runner: new FakeRunner() })),
    ).toBe("exists");
  });

  it("the same id in two different classes is fine", async () => {
    const root = tempRoot();
    await api.newObject({ root, classIr: cls("Plain"), args: {}, id: "same", runner: new FakeRunner() });
    const r = await api.newObject({
      root,
      classIr: cls("Pick"),
      args: { x: "s" },
      id: "same",
      runner: new FakeRunner(),
    });
    expect(r.dir).toBe(join(root, ".agents", "Pick", "same"));
  });

  it("two concurrent new calls with one id: exactly one succeeds", async () => {
    const root = tempRoot();
    const slow = new FakeRunner(async (_c, n) => {
      await new Promise((r) => setTimeout(r, 20));
      return { sessionId: `s${n}`, subtype: "success", errors: [], costUsd: 0, turns: 1 };
    });
    const results = await Promise.allSettled(
      [1, 2, 3].map((i) =>
        api.newObject({ root, classIr: cls("Writer"), args: { rules: `r${i}` }, id: "race", runner: slow }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) {
      if (r.status === "rejected") expect((r.reason as { code?: string }).code).toBe("exists");
    }
    expect(slow.calls).toHaveLength(1);
  });
});

describe("T09 tampered ClassIR (the runtime does not trust the build dir)", () => {
  const BAD_CLASS_NAMES = ["../evil", "a/b", "a\\b", "", ".", "..", "CON", "nul", "Com1", "x:y", "a b", "C:"];
  for (const name of BAD_CLASS_NAMES) {
    it(`refuses class name ${JSON.stringify(name)}`, async () => {
      const root = tempRoot();
      const ir = clone(cls("Plain"));
      ir.name = name;
      ir.chain = [name];
      expect(await codeOf(api.newObject({ root, classIr: ir, args: {}, id: "o1", runner: new FakeRunner() }))).toBe(
        "bad-class",
      );
      expect(tree(root)).toEqual([]);
    });
  }

  const BAD_STATE_PATHS = [
    "../escape.md",
    "../../../escape.md",
    "sub/../../escape.md",
    "/abs.md",
    "C:/abs.md",
    "C:abs.md",
    "a\\..\\..\\escape.md",
    "",
    ".",
    "con",
    "nul.md",
    "x.md.",
    "x.md ",
    "a:b.md",
  ];
  for (const p of BAD_STATE_PATHS) {
    it(`refuses state path ${JSON.stringify(p)} and writes nothing`, async () => {
      const root = tempRoot();
      const ir = clone(cls("Writer"));
      const notes = ir.state.find((s) => s.name === "notes");
      if (!notes) throw new Error("Writer.notes missing");
      notes.path = p;
      const runner = new FakeRunner();
      expect(await codeOf(api.newObject({ root, classIr: ir, args: { rules: "r" }, id: "o1", runner }))).toBe(
        "bad-state-path",
      );
      expect(tree(root)).toEqual([]);
      expect(runner.calls).toHaveLength(0);
    });
  }

  it("refuses a state access outside public/protected/private", async () => {
    const root = tempRoot();
    const ir = clone(cls("Writer"));
    const notes = ir.state.find((s) => s.name === "notes");
    if (!notes) throw new Error("Writer.notes missing");
    (notes as { access: string }).access = "..";
    expect(
      await codeOf(api.newObject({ root, classIr: ir, args: { rules: "r" }, id: "o1", runner: new FakeRunner() })),
    ).toBe("bad-state-path");
    expect(tree(root)).toEqual([]);
  });

  it("refuses two state fields mapped to one file (case-insensitive)", async () => {
    const root = tempRoot();
    const ir = clone(cls("Writer"));
    const notes = ir.state.find((s) => s.name === "notes");
    const count = ir.state.find((s) => s.name === "count");
    if (!notes || !count) throw new Error("state missing");
    count.path = "NOTES.md";
    expect(
      await codeOf(api.newObject({ root, classIr: ir, args: { rules: "r" }, id: "o1", runner: new FakeRunner() })),
    ).toBe("bad-state-path");
    expect(tree(root)).toEqual([]);
  });
});

describe("T09 args are stored as given and not shared", () => {
  it("object.json args are a copy: later mutation of the caller's object does not change them", async () => {
    const root = tempRoot();
    const args: Record<string, unknown> = { rules: "r" };
    const ref = await api.newObject({ root, classIr: cls("Writer"), args, id: "a1", runner: new FakeRunner() });
    args.rules = "changed";
    expect(JSON.parse(readFileSync(join(ref.dir, "object.json"), "utf8")).args).toEqual({ rules: "r" });
  });

  it("a __proto__ arg name is not a constructor param and is refused", async () => {
    const root = tempRoot();
    const args = JSON.parse('{"rules":"r","__proto__":{"polluted":true}}') as Record<string, unknown>;
    expect(
      await codeOf(api.newObject({ root, classIr: cls("Writer"), args, id: "p1", runner: new FakeRunner() })),
    ).toBe("no-constructor-match");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
