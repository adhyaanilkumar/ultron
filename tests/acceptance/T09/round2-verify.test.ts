// T09 round-2 verification (tester): spec decision 29 (failed-id reuse), unsafe-dir checks, `.lock-<id>` dirs,
// non-finite numbers nested in args and native results. Developers never edit this file.
import { mkdirSync, readdirSync, readFileSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ClassIR, compile } from "../../../src/compiler/index.js";
import { parseString } from "../../../src/language/parse.js";
import {
  cleanTemps,
  codeOf,
  compileClasses,
  FakeRunner,
  loadNatives,
  loadObjects,
  type NativesApi,
  type ObjectRef,
  type ObjectsApi,
  ok,
  SOURCE,
  tempRoot,
  tree,
} from "./helpers.js";

let api: ObjectsApi;
let nat: NativesApi;
let C: Record<string, ClassIR>;
let N: ClassIR;
beforeAll(async () => {
  api = await loadObjects();
  nat = await loadNatives();
  C = compileClasses(SOURCE);
  const { ast, diagnostics } = parseString(
    `type Pt {
  x: number
  tags: number[]
}
agent Nums {
  model: "haiku"
  tools: ["Read"]
  constructor(xs: number[]) """L"""
  constructor fromPt(p: Pt) """P"""
  native sum(xs: number[]) -> number
  native pt(p: Pt) -> Pt
  native list(n: number) -> number[]
}`,
    "n.ult",
  );
  expect(diagnostics).toEqual([]);
  const n = compile(ast, { package: "p" }).classes[0];
  if (!n) throw new Error("no Nums");
  N = n;
});
afterAll(cleanTemps);

const cls = (name: string): ClassIR => {
  const c = C[name];
  if (!c) throw new Error(`no class ${name}`);
  return c;
};
const LINK = process.platform === "win32" ? "junction" : "dir";
/** Removes a planted link: a Windows junction goes with rmdir, a POSIX symlink with unlink (rmdir fails with ENOTDIR, T39). */
const removeLink = (p: string): void => (process.platform === "win32" ? rmdirSync(p) : unlinkSync(p));
const failing = () => new FakeRunner(() => ({ ...ok("s"), subtype: "error_during_execution" }));
const mkWriter = (root: string, id: string, runner = new FakeRunner()) =>
  api.newObject({ root, classIr: cls("Writer"), args: { rules: "r" }, id, runner });
const locks = (classDir: string) => readdirSync(classDir).filter((n) => n.startsWith(".lock-"));
const objJson = (dir: string) => JSON.parse(readFileSync(join(dir, "object.json"), "utf8")) as Record<string, unknown>;

describe("T09 round 2: unsafe-dir checks (junctions on this Windows machine)", () => {
  it("a link at .agents, .agents/<Class> or .agents/<Class>/.failed is refused; nothing written outside", async () => {
    for (const where of ["agents", "class", "failed"] as const) {
      const root = tempRoot();
      const outside = tempRoot();
      const classDir = join(root, ".agents", "Writer");
      if (where === "failed") {
        await codeOf(mkWriter(root, "w", failing()));
        symlinkSync(outside, join(classDir, ".failed"), LINK);
      } else if (where === "class") {
        mkdirSync(join(root, ".agents"));
        symlinkSync(outside, classDir, LINK);
      } else symlinkSync(outside, join(root, ".agents"), LINK);
      const err = await mkWriter(root, "w").catch((e: unknown) => e);
      expect(err, where).toBeInstanceOf(api.ObjectError);
      expect((err as { code?: string }).code, where).toBe("unsafe-dir");
      expect(readdirSync(outside), `${where}: nothing written through the link`).toEqual([]);
      if (where === "failed") {
        removeLink(join(classDir, ".failed"));
        expect(objJson(join(classDir, "w")).failed, "the failed object is left in place").toBeTypeOf("string");
        expect(locks(classDir)).toEqual([]);
      } else removeLink(where === "class" ? classDir : join(root, ".agents"));
    }
  });

  it("a file at .agents or .agents/<Class> is refused as unsafe-dir", async () => {
    for (const where of [".agents", ".agents/Writer"]) {
      const root = tempRoot();
      if (where !== ".agents") mkdirSync(join(root, ".agents"));
      writeFileSync(join(root, ...where.split("/")), "x");
      expect(await codeOf(mkWriter(root, "w")), where).toBe("unsafe-dir");
    }
  });

  it("a file at .failed makes the retry fail closed and leaves the failed object and no lock", async () => {
    const root = tempRoot();
    const classDir = join(root, ".agents", "Writer");
    await codeOf(mkWriter(root, "w", failing()));
    writeFileSync(join(classDir, ".failed"), "x");
    await expect(mkWriter(root, "w")).rejects.toThrow();
    expect(objJson(join(classDir, "w")).failed).toBeTypeOf("string");
    expect(locks(classDir)).toEqual([]);
  });

  it("a junction at the instance dir is never treated as a failed object", async () => {
    const root = tempRoot();
    const outside = tempRoot();
    writeFileSync(join(outside, "object.json"), JSON.stringify({ failed: "planted" }));
    mkdirSync(join(root, ".agents", "Writer"), { recursive: true });
    symlinkSync(outside, join(root, ".agents", "Writer", "w"), LINK);
    expect(await codeOf(mkWriter(root, "w"))).toBe("exists");
    expect(readdirSync(outside)).toEqual(["object.json"]);
    removeLink(join(root, ".agents", "Writer", "w"));
  });
});

describe("T09 round 2: decision 29, failed-id reuse", () => {
  it("two failures then a success: both failed folders kept under .failed, fresh object clean", async () => {
    const root = tempRoot();
    const classDir = join(root, ".agents", "Writer");
    expect(await codeOf(mkWriter(root, "w", failing()))).toBe("constructor-failed");
    expect(await codeOf(mkWriter(root, "w", failing()))).toBe("constructor-failed");
    const ref = await mkWriter(root, "w");
    const kept = readdirSync(join(classDir, ".failed"));
    expect(kept).toHaveLength(2);
    for (const k of kept) {
      expect(k.startsWith("w-")).toBe(true);
      expect(objJson(join(classDir, ".failed", k)).failed).toBeTypeOf("string");
    }
    expect(objJson(ref.dir).failed).toBeUndefined();
    expect(ref.sessionId).toBe("sess-1");
    expect(locks(classDir)).toEqual([]);
  });

  it("a case variant of a failed id reuses it (Windows folds case)", async () => {
    const root = tempRoot();
    await codeOf(mkWriter(root, "w", failing()));
    const ref = await mkWriter(root, "W");
    expect(ref.id).toBe("W");
    expect(readdirSync(join(root, ".agents", "Writer")).filter((n) => !n.startsWith("."))).toEqual(["W"]);
  });

  it("concurrent retries of one failed id (mixed case): exactly one succeeds, no lock left", async () => {
    const root = tempRoot();
    const classDir = join(root, ".agents", "Writer");
    await codeOf(mkWriter(root, "w", failing()));
    const results = await Promise.allSettled(["w", "W", "w", "W", "w"].map((id) => mkWriter(root, id)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) if (r.status === "rejected") expect((r.reason as { code?: string }).code).toBe("exists");
    expect(readdirSync(join(classDir, ".failed"))).toHaveLength(1);
    expect(locks(classDir)).toEqual([]);
  });

  it("a non-failed object is never moved: exists, and its files stay", async () => {
    const root = tempRoot();
    const first = await mkWriter(root, "w");
    const before = tree(first.dir);
    expect(await codeOf(mkWriter(root, "w"))).toBe("exists");
    expect(tree(first.dir)).toEqual(before);
  });

  it("an object still in its constructor (no failed yet) is not moved by a concurrent new", async () => {
    const root = tempRoot();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slow = new FakeRunner(async () => {
      await gate;
      return ok("slow");
    });
    const p = mkWriter(root, "w", slow);
    await new Promise((r) => setTimeout(r, 50));
    expect(await codeOf(mkWriter(root, "w"))).toBe("exists");
    release();
    const ref = await p;
    expect(objJson(ref.dir).sessionId).toBe("slow");
  });

  const TAMPERED: [string, (dir: string) => void][] = [
    ["failed is a number", (d) => writeFileSync(join(d, "object.json"), JSON.stringify({ failed: 1 }))],
    ["failed is empty object", (d) => writeFileSync(join(d, "object.json"), JSON.stringify({ failed: {} }))],
    ["object.json is not JSON", (d) => writeFileSync(join(d, "object.json"), "{not json")],
    [
      "object.json is a folder",
      (d) => {
        mkdirSync(join(d, "object.json"));
      },
    ],
    ["no object.json", () => {}],
  ];
  for (const [label, make] of TAMPERED) {
    it(`a folder whose ${label} is not failed: exists, left in place`, async () => {
      const root = tempRoot();
      const dir = join(root, ".agents", "Writer", "w");
      mkdirSync(dir, { recursive: true });
      make(dir);
      expect(await codeOf(mkWriter(root, "w"))).toBe("exists");
      expect(readdirSync(join(root, ".agents", "Writer")).sort()).toEqual(["w"]);
    });
  }

  it("advisory: a stale .lock-<id> (crash mid-new) refuses that id with a message naming the lock", async () => {
    const root = tempRoot();
    mkdirSync(join(root, ".agents", "Writer", ".lock-w"), { recursive: true });
    const err = await mkWriter(root, "W").catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe("exists");
    expect(String((err as Error).message)).toContain(".lock-w");
    // Other ids are unaffected, including ids that look like the lock and failed names.
    for (const id of ["lock-w", "failed", "w2"]) expect((await mkWriter(root, id)).id).toBe(id);
  });

  it("refused and successful calls leave no lock dirs", async () => {
    const root = tempRoot();
    const classDir = join(root, ".agents", "Writer");
    await mkWriter(root, "a");
    await codeOf(mkWriter(root, "a"));
    await codeOf(mkWriter(root, "b", failing()));
    await codeOf(
      mkWriter(
        root,
        "c",
        new FakeRunner(() => {
          throw new Error("boom");
        }),
      ),
    );
    expect(locks(classDir)).toEqual([]);
  });
});

describe("T09 round 2: non-finite numbers anywhere", () => {
  const BAD = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  it("nested in constructor args (arrays, objects, named factory) is refused before any write", async () => {
    for (const v of BAD) {
      const root = tempRoot();
      const run = (args: Record<string, unknown>, factory?: string) =>
        codeOf(api.newObject({ root, classIr: N, args, factory, id: "n1", runner: new FakeRunner() }));
      expect(await run({ xs: [1, v] })).toBe("no-constructor-match");
      expect(await run({ p: { x: 1, tags: [2, v] } })).toBe("no-constructor-match");
      expect(await run({ p: { x: v, tags: [] } }, "fromPt")).toBe("bad-args");
      expect(tree(root)).toEqual([]);
    }
    // Finite values still work.
    const ok1 = await api.newObject({
      root: tempRoot(),
      classIr: N,
      args: { p: { x: -0, tags: [1e308] } },
      id: "n2",
      runner: new FakeRunner(),
    });
    expect(ok1.id).toBe("n2");
  });

  it("native args and results: nested NaN/Infinity refused", async () => {
    const self: ObjectRef = { class: "Nums", id: "o", dir: "/x", sessionId: null };
    for (const v of BAD) {
      const reg = new nat.NativeRegistry();
      let called = 0;
      reg.register("Nums", "sum", () => {
        called += 1;
        return 1;
      });
      reg.register("Nums", "pt", () => ({ x: 1, tags: [v] }));
      reg.register("Nums", "list", () => [1, v]);
      expect(await codeOf(reg.invoke(N, self, "sum", { xs: [v] }))).toBe("bad-args");
      expect(called).toBe(0);
      expect(await codeOf(reg.invoke(N, self, "pt", { p: { x: 1, tags: [] } }))).toBe("contract-violation");
      expect(await codeOf(reg.invoke(N, self, "list", { n: 1 }))).toBe("contract-violation");
    }
  });
});
