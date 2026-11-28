// T16 round 3 developer unit tests: per-module packages and duplicate declarations across a module set.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadProject } from "../../src/cli/project.js";
import { compile, compileModules } from "../../src/compiler/index.js";
import { parseString } from "../../src/language/parse.js";

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
function tmp(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron compiler mods ")));
  dirs.push(d);
  return d;
}
function write(root: string, rel: string, text: string): string {
  const abs = join(root, ...rel.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text, "utf8");
  return abs;
}
const errors = (r: { diagnostics: { severity: string; code: string; message: string }[] }) =>
  r.diagnostics.filter((d) => d.severity === "error");

describe("compileModules: each module keeps its own package", () => {
  it("package lines, folder defaults and an override for a library module", () => {
    const root = tmp();
    const lib = parseString("package lib\nagent L {\n  native a() -> text\n}\n", join(root, "lib.ult")).ast;
    const tools = parseString("agent T {\n  native b() -> text\n}\n", join(root, "tools", "t.ult")).ast;
    const std = parseString("agent S {\n  native c() -> text\n}\n", join(root, "..", "std", "core.ult")).ast;
    const main = parseString("package app\nagent M {\n  native d() -> text\n}\n", join(root, "main.ult")).ast;
    const r = compileModules([std, lib, tools, main], { root, modulePackage: (m) => (m === std ? "std" : undefined) });
    expect(errors(r)).toEqual([]);
    const pkg = Object.fromEntries(r.classes.map((c) => [c.name, c.package]));
    expect(pkg).toEqual({ S: "std", L: "lib", T: "tools", M: "app" });
  });

  it("a single module is unchanged", () => {
    const r = compile(parseString("package p\nagent A {\n  native a() -> text\n}\n", "a.ult").ast);
    expect(r.classes[0]?.package).toBe("p");
  });
});

describe("duplicate declarations are compile errors naming both places", () => {
  const cases: [string, string, string][] = [
    ["type", "type D {\n  a: text\n}\n", "type D {\n  b: text\n}\n"],
    ["enum", "enum D { a, b }\n", "enum D { c }\n"],
    ["doc", "doc D {\n  a: text\n}\n", "doc D { }\n"],
    ["interface", "interface D {\n  m() -> text\n}\n", "interface D { }\n"],
    ["class", "agent D {\n  native a() -> text\n}\n", "agent D {\n  native b() -> text\n}\n"],
  ];
  for (const [kind, a, b] of cases) {
    it(`duplicate-${kind} across two modules`, () => {
      const ma = parseString(a, "/p/a.ult").ast;
      const mb = parseString(`\n${b}`, "/p/b.ult").ast;
      const found = errors(compileModules([ma, mb], { package: "p" })).filter((d) => d.code === `duplicate-${kind}`);
      expect(found, kind).toHaveLength(1);
      expect(found[0]?.message).toMatch(/a\.ult:1/);
      expect(found[0]?.message).toMatch(/b\.ult:2/);
    });
  }

  it("two kinds with one name clash too; within one module as well", () => {
    const r = compile(parseString("enum D { a }\ntype D {\n  x: text\n}\n", "/p/one.ult").ast, { package: "p" });
    expect(errors(r).map((d) => d.code)).toContain("duplicate-type");
    const again = compile(parseString('agent A {\n  tools: ["Read"]\n}\nagent A {\n  tools: ["Write"]\n}\n').ast);
    expect(errors(again).filter((d) => d.code === "duplicate-class")).toHaveLength(1);
  });

  it("the CLI refuses a user type that clashes with std/core.ult", async () => {
    const root = tmp();
    const file = write(root, "m.ult", "type Decision {\n  ok: bool\n}\nprogram P() {\n  return 1\n}\n");
    const p = await loadProject(root, file);
    expect(p.errors.join("\n")).toContain("duplicate-type");
    expect(p.errors.join("\n")).toContain("core.ult");
  });

  it("the CLI keeps std/core.ult classes in package std and an import in its own folder", async () => {
    const root = tmp();
    write(root, "tools/lib.ult", "agent ToolAgent {\n  native ping() -> text\n}\n");
    const file = write(root, "main.ult", 'import "tools/lib.ult"\nprogram P() {\n  return 1\n}\n');
    const p = await loadProject(root, file);
    expect(p.errors).toEqual([]);
    expect(p.built?.classes.ToolAgent?.package).toBe("tools");
    expect(p.built?.classes.HumanGate?.package).toBe("std");
  });
});
