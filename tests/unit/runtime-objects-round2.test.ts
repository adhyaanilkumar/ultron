// T09 round 2 developer unit tests: failed-object reuse (spec decision 29), planted links, non-finite args,
// duplicate factory names.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type ClassIR, compile } from "../../src/compiler/index.js";
import { parseString } from "../../src/language/parse.js";
import { chooseConstructor, newObject, ObjectError } from "../../src/runtime/objects.js";
import type { SessionResult, SessionRunner } from "../../src/session/index.js";

function one(source: string): ClassIR {
  const { ast, diagnostics } = parseString(source, "r2.ult");
  expect(diagnostics).toEqual([]);
  const c = compile(ast, { package: "unit" }).classes[0];
  if (!c) throw new Error("no class");
  return c;
}
const A = one(`agent A {
  model: "haiku"
  tools: ["Read"]
  private state memo: text = "hi"
  constructor(name: text) """Hello {{name}}"""
  constructor quiet(n?: number, list?: number[])
}`);
const Dup = one(`agent D {
  model: "haiku"
  tools: ["Read"]
  constructor f(a: text) """x"""
  constructor f(b: number) """y"""
  constructor g(c: text)
}`);

const runner = (subtype: SessionResult["subtype"] = "success"): SessionRunner => ({
  call: async () => ({ sessionId: "s", subtype, errors: [], costUsd: 0, turns: 1 }),
});
const temps: string[] = [];
function root(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t09 r2 ")));
  temps.push(d);
  return d;
}
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});
async function code(p: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    expect(e).toBeInstanceOf(ObjectError);
    return (e as ObjectError).code;
  }
  return "no error";
}
const LINK = process.platform === "win32" ? "junction" : "dir";
/** Removes a planted link: a Windows junction goes with rmdir, a POSIX symlink with unlink (rmdir fails with ENOTDIR, T39). */
const removeLink = (p: string): void => (process.platform === "win32" ? rmdirSync(p) : unlinkSync(p));

describe("failed constructor: id reuse (spec decision 29)", () => {
  it("moves the failed folder to .failed/<id>-<time>/ and builds a fresh object", async () => {
    const r = root();
    expect(
      await code(newObject({ root: r, classIr: A, args: { name: "a" }, id: "w", runner: runner("error_max_turns") })),
    ).toBe("constructor-failed");
    const ref = await newObject({ root: r, classIr: A, args: { name: "b" }, id: "w", runner: runner() });
    const o = JSON.parse(readFileSync(join(ref.dir, "object.json"), "utf8"));
    expect(o.failed).toBeUndefined();
    expect(o.args).toEqual({ name: "b" });
    const kept = readdirSync(join(r, ".agents", "A", ".failed"));
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(/^w-\d{8}T\d{6}/);
    const old = JSON.parse(readFileSync(join(r, ".agents", "A", ".failed", kept[0] as string, "object.json"), "utf8"));
    expect(old.failed).toContain("error_max_turns");
    expect(old.args).toEqual({ name: "a" });
  });

  it("a case variant of a failed id is moved too; two failures keep two folders", async () => {
    const r = root();
    for (const id of ["Bob", "bob"]) {
      expect(
        await code(
          newObject({ root: r, classIr: A, args: { name: "a" }, id, runner: runner("error_during_execution") }),
        ),
      ).toBe("constructor-failed");
    }
    expect(readdirSync(join(r, ".agents", "A", ".failed"))).toHaveLength(1);
    await newObject({ root: r, classIr: A, args: { name: "a" }, id: "BOB", runner: runner() });
    expect(readdirSync(join(r, ".agents", "A", ".failed"))).toHaveLength(2);
    expect(readdirSync(join(r, ".agents", "A")).sort()).toEqual([".failed", "BOB"]);
  });

  it("a folder that is not failed (or has no readable object.json) still raises exists", async () => {
    const r = root();
    await newObject({ root: r, classIr: A, args: {}, id: "ok1", runner: runner() });
    expect(await code(newObject({ root: r, classIr: A, args: {}, id: "ok1", runner: runner() }))).toBe("exists");
    mkdirSync(join(r, ".agents", "A", "half"));
    expect(await code(newObject({ root: r, classIr: A, args: {}, id: "half", runner: runner() }))).toBe("exists");
    mkdirSync(join(r, ".agents", "A", "junk"));
    writeFileSync(join(r, ".agents", "A", "junk", "object.json"), "{not json");
    expect(await code(newObject({ root: r, classIr: A, args: {}, id: "junk", runner: runner() }))).toBe("exists");
    expect(existsSync(join(r, ".agents", "A", ".failed"))).toBe(false);
  });

  it("concurrent retries of one failed id: exactly one succeeds", async () => {
    const r = root();
    await code(newObject({ root: r, classIr: A, args: { name: "a" }, id: "race", runner: runner("error_max_turns") }));
    const results = await Promise.allSettled(
      [1, 2, 3].map(() => newObject({ root: r, classIr: A, args: { name: "a" }, id: "race", runner: runner() })),
    );
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(readdirSync(join(r, ".agents", "A", ".failed"))).toHaveLength(1);
  });
});

describe("planted links", () => {
  it("a link at .agents/<Class> is refused with unsafe-dir and nothing is written through it", async () => {
    const r = root();
    const outside = root();
    mkdirSync(join(r, ".agents"));
    symlinkSync(outside, join(r, ".agents", "A"), LINK);
    expect(await code(newObject({ root: r, classIr: A, args: {}, id: "x", runner: runner() }))).toBe("unsafe-dir");
    expect(readdirSync(outside)).toEqual([]);
    removeLink(join(r, ".agents", "A"));
  });

  it("a file at .agents is refused with unsafe-dir", async () => {
    const r = root();
    writeFileSync(join(r, ".agents"), "x");
    expect(await code(newObject({ root: r, classIr: A, args: {}, id: "x", runner: runner() }))).toBe("unsafe-dir");
  });

  it("a root reached through a link is fine (the root itself is resolved)", async () => {
    const real = root();
    const parent = root();
    const via = join(parent, "via");
    symlinkSync(real, via, LINK);
    const ref = await newObject({ root: via, classIr: A, args: {}, id: "x", runner: runner() });
    expect(existsSync(join(real, ".agents", "A", "x", "object.json"))).toBe(true);
    expect(ref.dir).toBe(join(via, ".agents", "A", "x"));
    removeLink(via);
  });
});

describe("non-finite numbers", () => {
  it("are refused anywhere in args", async () => {
    for (const v of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(await code(() => chooseConstructor(A, { n: v }))).toBe("no-constructor-match");
      expect(await code(() => chooseConstructor(A, { list: [1, v] }, "quiet"))).toBe("bad-args");
    }
    expect(chooseConstructor(A, { n: 1, list: [2, 3] })).toEqual({ index: 1, name: "quiet" });
  });
});

describe("duplicate factory names", () => {
  it("new D.f is ambiguous; a unique factory still works", async () => {
    expect(await code(() => chooseConstructor(Dup, { b: 1 }, "f"))).toBe("ambiguous-constructor");
    expect(await code(() => chooseConstructor(Dup, { a: "x" }, "f"))).toBe("ambiguous-constructor");
    expect(chooseConstructor(Dup, { c: "x" }, "g")).toEqual({ index: 2, name: "g" });
  });
});
