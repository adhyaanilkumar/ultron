// T16 round 2 developer unit tests: separate modules (std/core.vis, imports, the user's file) and the escaped
// `result:` line.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resultLine } from "../../src/cli/output.js";
import { loadProject } from "../../src/cli/project.js";
import { compile, compileModules } from "../../src/compiler/index.js";
import { parseString } from "../../src/language/parse.js";

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
function tmp(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron cli mods ")));
  dirs.push(d);
  return d;
}
function write(root: string, rel: string, text: string): string {
  const abs = join(root, ...rel.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text, "utf8");
  return abs;
}

const cp = (n: number) => String.fromCodePoint(n);
const BS = cp(0x5c);

describe("compileModules", () => {
  it("compiles several modules as one; the last module's package and file name the build", () => {
    const lib = parseString("type T {\n  a: text\n}\n", "lib.vis").ast;
    const main = parseString("package demo\nprogram P(t: T) {\n  return t\n}\n", "main.vis").ast;
    const r = compileModules([lib, main]);
    expect(r.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(r.program?.name).toBe("P");
    expect(compile(main).diagnostics.some((d) => d.severity === "error")).toBe(true);
  });
});

describe("loadProject with separate modules", () => {
  it("a `package` first line is valid, and the checker still sees only the user's module", async () => {
    const root = tmp();
    const file = write(root, "pkg.vis", "package demo\n\nprogram E(x: text) {\n  return x\n}\n");
    let names: string[] = [];
    const p = await loadProject(root, file, (ast) => {
      names = ast.decls.map((d) => d.name);
      return [];
    });
    expect(p.errors).toEqual([]);
    expect(p.built?.program?.name).toBe("E");
    expect(names).toEqual(["E"]);
    expect(Object.keys(p.built?.classes ?? {})).toContain("HumanGate");
  });

  it("imports resolve relative to the importing file, recursively; a diamond loads once", async () => {
    const root = tmp();
    write(root, "lib/base.vis", "type Base {\n  a: text\n}\n");
    write(root, "lib/mid.vis", 'import "base.vis"\ntype Mid {\n  b: Base\n}\n');
    write(root, "lib/other.vis", 'import "./base.vis"\nenum Colour { red, blue }\n');
    const file = write(
      root,
      "app.vis",
      'import "lib/mid.vis"\nimport "lib/other.vis"\nprogram A(m: Mid) {\n  return m\n}\n',
    );
    const p = await loadProject(root, file);
    expect(p.errors).toEqual([]);
    expect(p.built?.enums.Colour).toEqual(["red", "blue"]);
    expect(p.built?.schemas.types.Mid).toBeDefined();
  });

  it("a parse error in an imported file names that file and its own line", async () => {
    const root = tmp();
    const lib = write(root, "lib.vis", "type T {\n  a: text;\n}\n");
    const file = write(root, "app.vis", 'import "lib.vis"\nprogram A() {\n  return 1\n}\n');
    const p = await loadProject(root, file);
    expect(p.errors.join("\n")).toContain(`${lib}:2:`);
  });

  it("refuses an import cycle, a missing import and one outside the project root", async () => {
    const root = tmp();
    write(root, "a.vis", 'import "b.vis"\ntype A {\n  x: text\n}\n');
    write(root, "b.vis", 'import "a.vis"\ntype B {\n  y: text\n}\n');
    const cyc = write(root, "main.vis", 'import "a.vis"\nprogram M() {\n  return 1\n}\n');
    expect((await loadProject(root, cyc)).errors.join("\n")).toContain("import-cycle");
    const miss = write(root, "miss.vis", 'import "nope.vis"\nprogram M() {\n  return 1\n}\n');
    expect((await loadProject(root, miss)).errors.join("\n")).toContain("nope.vis");
    const outside = tmp();
    write(outside, "x.vis", "type X {\n  x: text\n}\n");
    const out = write(
      root,
      "out.vis",
      `import "${join(outside, "x.vis").split(BS).join("/")}"\nprogram M() {\n  return 1\n}\n`,
    );
    expect((await loadProject(root, out)).errors.join("\n")).toContain("import-outside-root");
    const up = write(root, "up.vis", 'import "../x.vis"\nprogram M() {\n  return 1\n}\n');
    expect((await loadProject(root, up)).errors.join("\n")).toContain("import-outside-root");
  });
});

describe("resultLine", () => {
  it("is JSON, plain ASCII-safe text, and escapes invisible, bidi, separator and control characters", () => {
    const v = `a${cp(0x200b)}b${cp(0x2028)}c${cp(0x202e)}d${cp(0x1b)}[31m${cp(0x85)}${cp(0x7f)}é日本`;
    const line = resultLine(v);
    expect(line.startsWith("result: ")).toBe(true);
    const json = line.slice("result: ".length);
    expect(JSON.parse(json)).toBe(v);
    expect(json).toContain(`${BS}u200b`);
    expect(json).toContain(`${BS}u2028`);
    expect(json).toContain(`${BS}u202e`);
    expect(json).toContain("é日本");
    for (const ch of json) {
      const c = ch.codePointAt(0) ?? 0;
      expect(c < 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f) || c === 0x200b || c === 0x202e).toBe(false);
    }
  });

  it("null for no value; nested values keep their shape", () => {
    expect(resultLine(undefined)).toBe("result: null");
    expect(JSON.parse(resultLine({ a: [cp(0xfeff)] }).slice(8))).toEqual({ a: [cp(0xfeff)] });
  });
});
