// T09: checks the acceptance helpers themselves against hand-built fixtures (lesson T05-tester-2), so a
// red T09 test means missing behaviour, not a broken helper. These pass before any T09 code exists.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  cleanTemps,
  codeOf,
  compileClasses,
  FakeRunner,
  ID_RE,
  ok,
  reviewersClasses,
  SOURCE,
  tempRoot,
  tree,
} from "./helpers.js";

afterAll(cleanTemps);

describe("T09 helpers", () => {
  it("SOURCE compiles to the classes and constructor order the tests assume", () => {
    const c = compileClasses(SOURCE);
    expect(Object.keys(c).sort()).toEqual(["Base", "Echo", "Pick", "Plain", "Twin", "Writer"]);
    const w = c.Writer;
    expect(w?.package).toBe("team");
    expect(w?.chain).toEqual(["Base", "Writer"]);
    expect(w?.constructors.map((k) => [k.name ?? null, k.params.map((p) => p.name), k.prompt ?? null])).toEqual([
      [null, ["rules"], "Load {{rules}}"],
      ["fromFile", ["rulesFile"], "Read {{rulesFile}}"],
      [null, ["tone", "level"], null],
    ]);
    expect(w?.state.map((s) => `${s.access}/${s.path}`)).toEqual([
      "protected/findings.md",
      "protected/logs/log.md",
      "private/notes.md",
      "public/report.json",
      "public/spec.md",
      "private/count.json",
    ]);
    expect(w?.state.find((s) => s.name === "notes")?.init).toBe("hello notes");
    expect(w?.state.find((s) => s.name === "count")?.init).toBe(3);
    expect(c.Base?.abstract).toBe(true);
    expect(c.Base?.instantiable).toBe(false);
    // A class with no constructor gets one implicit, promptless, empty constructor from the compiler.
    expect(c.Plain?.constructors).toHaveLength(1);
    expect(c.Plain?.constructors[0]?.params).toEqual([]);
    expect(c.Plain?.constructors[0]?.prompt).toBeUndefined();
    expect(c.Echo?.methods.ping?.definedIn).toBe("Writer");
    expect(c.Echo?.methods.ping?.native).toBe(true);
    expect(c.Pick?.constructors.map((k) => k.name ?? null)).toEqual([null, "byNumber"]);
    expect(c.Twin?.constructors.map((k) => k.name ?? null)).toEqual([null, "other"]);
  });

  it("reviewers.ult compiles with the std stub; StyleCritic has rules and fromFile", () => {
    const r = reviewersClasses();
    expect(r.Critic?.abstract).toBe(true);
    expect(r.StyleCritic?.constructors.map((k) => k.name ?? null)).toEqual([null, "fromFile"]);
    expect(r.StyleCritic?.chain).toEqual(["Critic", "StyleCritic"]);
  });

  it("FakeRunner records calls, the object.json present at call time, and default results", async () => {
    const root = tempRoot();
    const dir = join(root, "obj");
    mkdirSync(dir);
    const runner = new FakeRunner();
    const r1 = await runner.call({ objectDir: dir, className: "X", method: "init", args: { a: 1 } });
    writeFileSync(join(dir, "object.json"), '{"class":"X"}');
    const r2 = await runner.call({ objectDir: dir, className: "X", method: "init", args: {} });
    expect(r1).toEqual(ok("sess-1"));
    expect(r2.sessionId).toBe("sess-2");
    expect(runner.calls.map((c) => c.objectJsonAtCall)).toEqual([null, '{"class":"X"}']);
    expect(runner.calls[0]?.call.args).toEqual({ a: 1 });
  });

  it("tree lists files and dirs relative, sorted, dirs with a trailing slash", () => {
    const root = tempRoot();
    expect(root).toContain(" ");
    mkdirSync(join(root, "a", "b"), { recursive: true });
    writeFileSync(join(root, "a", "b", "f.md"), "");
    writeFileSync(join(root, "z.json"), "1");
    expect(tree(root)).toEqual(["a/", "a/b/", "a/b/f.md", "z.json"]);
  });

  it("codeOf returns the error code and fails on a resolved promise", async () => {
    const e = Object.assign(new Error("x"), { code: "abstract" });
    expect(await codeOf(Promise.reject(e))).toBe("abstract");
    expect(
      await codeOf(() => {
        throw e;
      }),
    ).toBe("abstract");
    await expect(codeOf(Promise.resolve(1))).rejects.toThrow("expected a rejection");
  });

  it("ID_RE accepts plain ids and rejects separators and leading dots", () => {
    for (const ok of ["b1", "critic-2", "a_b.c"]) expect(ok).toMatch(ID_RE);
    for (const bad of ["", ".x", "a/b", "a\\b", "a b"]) expect(bad).not.toMatch(ID_RE);
  });
});
