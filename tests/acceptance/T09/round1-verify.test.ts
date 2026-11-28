// T09 round-1 verification (tester). Probes beyond the red-first tests: planted junctions, failed constructors,
// non-finite args, classHash on `__proto__` keys, duplicate factory names, case-only id races on a
// case-sensitive folder, `package: ""`. Developers never edit this file.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ClassIR, compile } from "../../../src/compiler/index.js";
import { parseString } from "../../../src/language/parse.js";
import {
  cleanTemps,
  clone,
  codeOf,
  compileClasses,
  FakeRunner,
  loadObjects,
  type ObjectsApi,
  ok,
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
const IS_WIN = process.platform === "win32";
const LINK = IS_WIN ? "junction" : "dir";
/** Removes a planted link: a Windows junction goes with rmdir, a POSIX symlink with unlink (rmdir fails with ENOTDIR, T39). */
const removeLink = (p: string): void => (process.platform === "win32" ? rmdirSync(p) : unlinkSync(p));

/** Compiles one agent with an explicit package; returns its ClassIR (diagnostics ignored on purpose). */
function one(source: string, pkg = "p"): ClassIR {
  const { ast, diagnostics } = parseString(source, "m.ult");
  expect(diagnostics).toEqual([]);
  const c = compile(ast, { package: pkg }).classes[0];
  if (!c) throw new Error("no class");
  return c;
}

describe("T09 round 1: planted links under .agents/ (checked on Windows: junctions need no admin)", () => {
  // A junction/symlink at .agents or .agents/<Class> would put the object, its private/ state and the
  // session cwd outside the project. The runtime must refuse instead of writing through it.
  for (const where of [".agents", ".agents/Plain"]) {
    it(`refuses to create an object through a link at ${where}`, async () => {
      const root = tempRoot();
      const outside = tempRoot();
      const link = join(root, ...where.split("/"));
      if (where !== ".agents") mkdirSync(join(root, ".agents"), { recursive: true });
      symlinkSync(outside, link, LINK);
      await expect(
        api.newObject({ root, classIr: cls("Plain"), args: {}, id: "j1", runner: new FakeRunner() }),
      ).rejects.toBeInstanceOf(api.ObjectError);
      expect(readdirSync(outside), "nothing written through the link").toEqual([]);
      removeLink(link);
    });
  }
});

describe("T09 round 1: a failed constructor does not block a retry", () => {
  // Spec 4 try/escalate reruns the block; `new C(..) as "id"` inside it must be retryable, or round 2
  // always fails with `exists` instead of the real error. (Spec is silent on cleanup: owner question.)
  it("new with the same id after constructor-failed succeeds", async () => {
    const root = tempRoot();
    const bad = new FakeRunner(() => ({ ...ok("s1"), subtype: "error_during_execution" }));
    expect(
      await codeOf(api.newObject({ root, classIr: cls("Writer"), args: { rules: "r" }, id: "w", runner: bad })),
    ).toBe("constructor-failed");
    const ref = await api.newObject({
      root,
      classIr: cls("Writer"),
      args: { rules: "r" },
      id: "w",
      runner: new FakeRunner(),
    });
    expect(ref.sessionId).toBe("sess-1");
    expect(JSON.parse(readFileSync(join(ref.dir, "object.json"), "utf8")).failed).toBeUndefined();
  });
});

describe("T09 round 1: args must survive as validated", () => {
  // Ajv's `number` accepts NaN and Infinity, but JSON stores them as null, so object.json would hold
  // args that no longer validate (T08 lesson: reject non-finite numbers explicitly).
  const NON_FINITE: [string, number][] = [
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
  ];
  for (const [label, v] of NON_FINITE) {
    it(`refuses a ${label} arg`, async () => {
      const root = tempRoot();
      const code = await codeOf(
        api.newObject({
          root,
          classIr: cls("Writer"),
          args: { tone: "plain", level: v },
          id: "n1",
          runner: new FakeRunner(),
        }),
      );
      expect(["no-constructor-match", "bad-args"]).toContain(code);
      expect(tree(root)).toEqual([]);
    });
  }

  it("holds: non-JSON values (BigInt, Date, function) are refused", async () => {
    const cases: Record<string, unknown>[] = [
      { tone: "plain", level: 1n },
      { rules: new Date() },
      { rules: () => "x" },
    ];
    for (const args of cases) {
      const root = tempRoot();
      expect(
        await codeOf(api.newObject({ root, classIr: cls("Writer"), args, id: "x1", runner: new FakeRunner() })),
      ).toBe("no-constructor-match");
    }
  });

  it("holds: own __proto__ / constructor keys in args never match and never pollute", async () => {
    for (const raw of ['{"rules":"r","__proto__":{"p":1}}', '{"rules":"r","constructor":{"p":1}}']) {
      const args = JSON.parse(raw) as Record<string, unknown>;
      const root = tempRoot();
      expect(
        await codeOf(api.newObject({ root, classIr: cls("Writer"), args, id: "x1", runner: new FakeRunner() })),
      ).toBe("no-constructor-match");
    }
    expect(({} as Record<string, unknown>).p).toBeUndefined();
  });

  it("holds: a 20 MB text arg is stored intact", async () => {
    const root = tempRoot();
    const big = "x".repeat(20_000_000);
    const ref = await api.newObject({
      root,
      classIr: cls("Writer"),
      args: { rules: big },
      id: "h1",
      runner: new FakeRunner(),
    });
    expect(JSON.parse(readFileSync(join(ref.dir, "object.json"), "utf8")).args.rules.length).toBe(big.length);
  }, 30_000);
});

describe("T09 round 1: classHash", () => {
  // The compiler emits object-literal keys as written, including `__proto__` (commands, workspace).
  // A hash that drops them lets a changed class keep its old hash, so T10 would resume an old session.
  it("differs when only a __proto__-named command changes", () => {
    const a = one(`agent A { model: "haiku" tools: ["Read"] commands: { __proto__: "npm test" } }`);
    const b = one(`agent A { model: "haiku" tools: ["Read"] commands: { __proto__: "rm -rf src" } }`);
    expect(a.commands).toEqual(JSON.parse('{"__proto__":"npm test"}'));
    expect(api.classHash(a)).not.toBe(api.classHash(b));
  });

  it("differs when only a __proto__ key in workspace changes", () => {
    const a = one(`agent A { model: "haiku" tools: ["Read"] workspace: { write: ["src/**"], __proto__: ["x"] } }`);
    const b = one(`agent A { model: "haiku" tools: ["Read"] workspace: { write: ["src/**"], __proto__: ["y"] } }`);
    expect(api.classHash(a)).not.toBe(api.classHash(b));
  });

  it("holds: key order does not change the hash", () => {
    const ir = cls("Writer");
    const reordered = Object.fromEntries(Object.entries(clone(ir)).reverse()) as unknown as ClassIR;
    expect(api.classHash(reordered)).toBe(api.classHash(ir));
  });
});

describe("T09 round 1: duplicate factory names", () => {
  // The compiler emits two constructors named `f` without a diagnostic (the checker, T03, is escalated),
  // so `new A.f(..)` must not silently take the first one.
  it("new A.f(b: 1) is refused as ambiguous, not answered with the first f", async () => {
    const ir = one(`agent A { model: "haiku" tools: ["Read"]
  constructor f(a: text) """x"""
  constructor f(b: number) """y"""
}`);
    expect(ir.constructors.map((k) => k.name)).toEqual(["f", "f"]);
    const code = await codeOf(() => api.chooseConstructor(ir, { b: 1 }, "f"));
    expect(["ambiguous-constructor", "bad-class"]).toContain(code);
  });
});

describe("T09 round 1: things that hold", () => {
  it('package "" is refused as bad-class (fail closed: it would make every such object same-package)', async () => {
    const ir = clone(cls("Plain"));
    ir.package = "";
    const root = tempRoot();
    expect(await codeOf(api.newObject({ root, classIr: ir, args: {}, id: "p1", runner: new FakeRunner() }))).toBe(
      "bad-class",
    );
    expect(tree(root)).toEqual([]);
  });

  it("a file planted at .agents/<Class> makes new fail (fail closed)", async () => {
    const root = tempRoot();
    mkdirSync(join(root, ".agents"));
    writeFileSync(join(root, ".agents", "Plain"), "x");
    await expect(
      api.newObject({ root, classIr: cls("Plain"), args: {}, id: "f1", runner: new FakeRunner() }),
    ).rejects.toThrow();
  });

  it("a link planted at .agents/<Class>/<id> counts as exists", async () => {
    const root = tempRoot();
    const outside = tempRoot();
    mkdirSync(join(root, ".agents", "Plain"), { recursive: true });
    const link = join(root, ".agents", "Plain", "j1");
    symlinkSync(outside, link, LINK);
    expect(
      await codeOf(api.newObject({ root, classIr: cls("Plain"), args: {}, id: "j1", runner: new FakeRunner() })),
    ).toBe("exists");
    expect(readdirSync(outside)).toEqual([]);
    removeLink(link);
  });

  it("case-only ids racing in a case-sensitive folder: never two objects", async (ctx) => {
    const root = tempRoot();
    const classDir = join(root, ".agents", "Plain");
    mkdirSync(classDir, { recursive: true });
    try {
      if (IS_WIN) execFileSync("fsutil.exe", ["file", "setCaseSensitiveInfo", classDir, "enable"], { stdio: "pipe" });
    } catch (e) {
      ctx.skip(`cannot make the folder case-sensitive here: ${String(e).slice(0, 80)}`);
    }
    for (let round = 0; round < 5; round++) {
      const ids = [`bob${round}`, `Bob${round}`, `BOB${round}`];
      await Promise.allSettled(
        ids.map((id) => api.newObject({ root, classIr: cls("Plain"), args: {}, id, runner: new FakeRunner() })),
      );
      const made = readdirSync(classDir).filter((n) => n.toLowerCase() === `bob${round}`);
      expect(made.length, `round ${round}: ${made.join(",")}`).toBeLessThanOrEqual(1);
      for (const n of made) expect(existsSync(join(classDir, n, "object.json"))).toBe(true);
    }
  });
});
