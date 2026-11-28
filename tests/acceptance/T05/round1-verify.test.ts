// T05 round-1 verification: inputs the first acceptance pass did not try (tester, 2026-11-25).
// Written by the independent tester. Developers never edit this file.
// Option assumed in addition to helpers.ts: compile(module, { root?: string, package?: string }). With `root`,
// a module without a `package` line gets the package of its file's directory relative to `root`
// (spec 3.1: "default: the file's directory"), written with "/" or "." separators.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type CompileResult, type CompilerApi, cls, type Json, loadCompiler, method, parseOk } from "./helpers.js";

type CompileWith = (module: unknown, options?: { root?: string; package?: string }) => CompileResult;
let api: CompilerApi;
let compileWith: CompileWith;
const temps: string[] = [];

beforeAll(async () => {
  api = await loadCompiler();
  compileWith = api.compile as unknown as CompileWith;
});

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function errorsMention(result: CompileResult, ...words: string[]): boolean {
  return result.diagnostics.some((d) => words.every((w) => `${d.code} ${d.message} ${d.name ?? ""}`.includes(w)));
}

describe("T05 verify: build files never overwrite each other", () => {
  it("class names that differ only in case are refused (Windows file names are case-insensitive)", async () => {
    const result = api.compile(
      parseOk(
        `agent Foo {\n  tools: ["Read"]\n  m() -> text """upper"""\n}\nagent foo {\n  tools: ["Write"]\n  m() -> text """lower"""\n}\n`,
      ),
    );
    const diagnosed = errorsMention(result, "foo") || errorsMention(result, "Foo");
    let refused = false;
    const base = mkdtempSync(join(tmpdir(), "ultron T05 verify "));
    temps.push(base);
    try {
      await api.writeBuild(base, result);
    } catch {
      refused = true;
    }
    if (!diagnosed && !refused) {
      const foo = JSON.parse(readFileSync(join(base, ".ultron", "build", "Foo.json"), "utf8")) as Json;
      expect(foo.name, "Foo.json was silently overwritten by class foo").toBe("Foo");
    }
    expect(diagnosed || refused, "a case-only clash must give a diagnostic or make writeBuild refuse").toBe(true);
  });

  it("a duplicate class name is a diagnostic, not a silent drop", () => {
    const result = api.compile(parseOk(`agent A {\n  tools: ["Read"]\n}\nagent A {\n  tools: ["Write"]\n}\n`));
    expect(result.diagnostics.length, JSON.stringify(result.diagnostics)).toBeGreaterThan(0);
    expect(errorsMention(result, "A")).toBe(true);
  });
});

describe("T05 verify: abstract and instantiable stay consistent (defence in depth, spec 4)", () => {
  it("a class whose vtable still has an abstract entry is not instantiable and gets no contract or card", () => {
    const result = api.compile(
      parseOk(
        `interface I {\n  m() -> text\n}\nabstract agent A implements I {\n  tools: ["Read"]\n}\nagent B extends A {\n  tools: ["Read"]\n}\n`,
      ),
    );
    expect(method(cls(result, "B"), "m").abstract).toBe(true);
    expect(cls(result, "B").instantiable).toBe(false);
    expect(result.contracts.B).toBeUndefined();
    expect(result.cards.B).toBeUndefined();
  });
});

describe("T05 verify: state paths stay inside their access dir (spec 4 State)", () => {
  it.each([
    ["parent climb", "../../other/x.md"],
    ["absolute posix", "/etc/x.md"],
    ["absolute drive", "C:/x.md"],
  ])("`at` with a %s is a diagnostic", (_label, at) => {
    const result = api.compile(parseOk(`agent S {\n  tools: ["Read"]\n  private state a: markdown at "${at}"\n}\n`));
    expect(result.diagnostics.length, `state at "${at}" was accepted`).toBeGreaterThan(0);
  });
});

describe("T05 verify: package default (spec 3.1, 4 protected)", () => {
  it("without a package line, the package is the file's directory relative to root", () => {
    const root = mkdtempSync(join(tmpdir(), "ultron T05 pkg "));
    temps.push(root);
    mkdirSync(join(root, "team", "alpha"), { recursive: true });
    const src = `agent P {\n  tools: ["Read"]\n}\n`;
    const a = compileWith(parseOk(src, join(root, "team", "alpha", "x.ult")), { root });
    const b = compileWith(parseOk(src, join(root, "team", "beta", "y.ult")), { root });
    expect(["team/alpha", "team.alpha"]).toContain(cls(a, "P").package);
    expect(cls(a, "P").package).not.toBe(cls(b, "P").package);
  });

  it("a `package` line still wins", () => {
    const root = mkdtempSync(join(tmpdir(), "ultron T05 pkg "));
    temps.push(root);
    const result = compileWith(
      parseOk(`package acme.review\nagent P {\n  tools: ["Read"]\n}\n`, join(root, "d", "x.ult")),
      {
        root,
      },
    );
    expect(cls(result, "P").package).toBe("acme.review");
  });

  it("with no package line, no option and no root, the package is never silently empty", () => {
    const result = api.compile(parseOk(`agent P {\n  tools: ["Read"]\n}\n`));
    const pkg = cls(result, "P").package;
    expect(pkg !== "" || errorsMention(result, "package"), "empty package puts every file in one package").toBe(true);
  });
});

describe("T05 verify: ClassIRs share no mutable objects", () => {
  it("changing a child's inherited state or method does not change the parent", () => {
    const result = api.compile(
      parseOk(
        `agent A {\n  tools: ["Read"]\n  private state n: markdown\n  m() -> text """a"""\n}\nagent B extends A {\n}\n`,
      ),
    );
    const b = cls(result, "B");
    ((b.state as Json[])[0] as Json).name = "changed";
    method(b, "m").prompt = "changed";
    const a = cls(result, "A");
    expect(((a.state as Json[])[0] as Json).name).toBe("n");
    expect(method(a, "m").prompt).toBe("a");
  });
});
