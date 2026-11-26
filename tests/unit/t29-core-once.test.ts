// T29 developer unit tests: the prelude std/core.ult is recognised by real file identity (src/cli/identity.ts) and
// loaded once by loadProject, whether it is the user's file or imported; copies of it are still user files.
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, relative, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sameFile } from "../../src/cli/identity.js";
import { CORE_PATH, loadProject } from "../../src/cli/project.js";
import { parseString } from "../../src/language/parse.js";

const IS_WIN = process.platform === "win32";
const DECL_TYPES = new Set(["Enum", "TypeDecl", "DocDecl", "Interface", "Agent"]);
const CORE_AST = parseString(readFileSync(CORE_PATH, "utf8"), CORE_PATH).ast;
/** Every top-level declaration of core (the module the checker sees when the user's file is core). */
const CORE_DECLS = CORE_AST.decls.length;
/** The names checkDuplicates compares. */
const CORE_NAMES = CORE_AST.decls.filter((d) => DECL_TYPES.has(d.$type)).map((d) => (d as { name: string }).name);

const dups = (lines: string[]) => lines.filter((l) => /\[duplicate-[a-z]+\]/.test(l));

let base: string;
let root: string;
const links: string[] = [];
beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "t29 unit ")));
  root = join(base, "proj");
  mkdirSync(root, { recursive: true });
});
afterAll(() => {
  // Every link points inside `base`; remove the links first anyway, so the recursive delete never walks one.
  for (const l of links) {
    try {
      unlinkSync(l);
    } catch {
      rmSync(l, { force: true });
    }
  }
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function write(rel: string, text: string): string {
  const abs = join(root, ...rel.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
  return abs;
}

function tryLink(target: string, at: string, type: "junction" | "file"): boolean {
  mkdirSync(dirname(at), { recursive: true });
  try {
    symlinkSync(target, at, type);
  } catch {
    return false;
  }
  links.push(at);
  return true;
}

describe("sameFile: real file identity", () => {
  it("is true for the same file in other spellings", () => {
    const f = write("a/x.ult", "enum A { a }\n");
    expect(sameFile(f, f)).toBe(true);
    expect(sameFile(join(root, "a", "..", "a", "x.ult"), f)).toBe(true);
    expect(sameFile(join(root, "a", ".", "x.ult"), f)).toBe(true);
    expect(sameFile(f.split(sep).join("/"), f)).toBe(true);
    expect(sameFile(relative(process.cwd(), f), f)).toBe(true);
  });

  it("is false for a copy with identical bytes, a missing file and a different file", () => {
    const f = write("b/x.ult", "enum B { b }\n");
    const copy = join(root, "b", "copy.ult");
    copyFileSync(f, copy);
    expect(sameFile(copy, f)).toBe(false);
    expect(sameFile(join(root, "b", "nope.ult"), f)).toBe(false);
    expect(sameFile(f, join(root, "b", "nope.ult"))).toBe(false);
    expect(sameFile(join(root, "b", "nope.ult"), join(root, "b", "nope.ult"))).toBe(false);
    expect(sameFile(write("b/y.ult", "enum B { b }\n"), f)).toBe(false);
  });

  it("follows a junction (directory link) and a file symlink, and treats a hard link as the same file", () => {
    const f = write("c/x.ult", "enum C { c }\n");
    if (tryLink(join(root, "c"), join(root, "clink"), "junction")) {
      expect(sameFile(join(root, "clink", "x.ult"), f)).toBe(true);
    }
    if (tryLink(f, join(root, "c-file-link.ult"), "file")) {
      expect(sameFile(join(root, "c-file-link.ult"), f)).toBe(true);
    }
    const hard = join(root, "c-hard.ult");
    try {
      linkSync(f, hard);
    } catch {
      return; // no hard links on this volume
    }
    expect(sameFile(hard, f)).toBe(true);
  });

  it("on Windows: drive letter case, name case, back slashes and the long-path prefix", () => {
    if (!IS_WIN) return;
    const f = write("d/Name.ult", "enum D { d }\n");
    const d = f.charAt(0);
    const flipped = (d === d.toUpperCase() ? d.toLowerCase() : d.toUpperCase()) + f.slice(1);
    expect(sameFile(flipped, f)).toBe(true);
    expect(sameFile(join(root, "D", "NAME.ULT"), f)).toBe(true);
    const bs = String.fromCodePoint(0x5c);
    expect(sameFile(`${bs}${bs}?${bs}${f}`, f)).toBe(true);
    expect(sameFile(f.split(sep).join("/"), f.split("/").join(bs))).toBe(true);
  });
});

describe("loadProject loads std/core.ult once", () => {
  it("the prelude as the user's file: no errors, every core name once", async () => {
    const p = await loadProject(root, CORE_PATH);
    expect(p.errors).toEqual([]);
    expect(p.built).toBeDefined();
    expect(Object.keys(p.built?.enums ?? {}).length).toBeGreaterThan(0);
  });

  it("another spelling of the prelude path is the prelude too", async () => {
    const spelled = join(dirname(CORE_PATH), "..", "std", "core.ult").split(sep).join("/");
    expect((await loadProject(root, spelled)).errors).toEqual([]);
  });

  it("the checker runs on the prelude module with the user's path", async () => {
    const seen: string[] = [];
    const p = await loadProject(root, CORE_PATH, (ast, file) => {
      seen.push(`${file}:${ast.decls.length}`);
      return [];
    });
    expect(p.errors).toEqual([]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(`${CORE_PATH}:${CORE_DECLS}`);
  });

  // The project root must contain both the user's file (in the temp dir) and the prelude (in this checkout), so
  // these use the filesystem root as the project root; skipped when the two are on different drives.
  const fsRoot = parse(CORE_PATH).root;
  const sharesRoot = () => parse(base).root.toLowerCase() === fsRoot.toLowerCase();
  const fwd = (p: string) => p.split(sep).join("/");

  it("an explicit import of the prelude (absolute and relative spellings) is skipped", async () => {
    if (!sharesRoot()) return;
    const f = write("imp/imp.ult", "");
    const rel = fwd(relative(dirname(f), CORE_PATH));
    writeFileSync(f, `import "${fwd(CORE_PATH)}"\nimport "${rel}"\nenum Mood { calm }\n`);
    const p = await loadProject(fsRoot, f);
    expect(p.errors).toEqual([]);
    expect(p.built?.enums.Mood).toEqual(["calm"]);
  });

  it("importing the prelude and redeclaring one core name reports that one name, at the user's line", async () => {
    if (!sharesRoot()) return;
    const f = write("imp/redecl.ult", `import "${fwd(CORE_PATH)}"\nenum Verdict { yes, no }\n`);
    const d = dups((await loadProject(fsRoot, f)).errors);
    expect(d).toHaveLength(1);
    expect(d[0]).toContain("[duplicate-enum]");
    expect(d[0]).toContain("Verdict is declared more than once");
    expect(d[0]).toContain("redecl.ult:2");
  });

  it("a copy of core is a user file: every core name reported once", async () => {
    const copy = write("vendor/core.ult", readFileSync(CORE_PATH, "utf8"));
    const d = dups((await loadProject(root, copy)).errors);
    expect(d).toHaveLength(CORE_NAMES.length);
    for (const name of CORE_NAMES) {
      expect(d.filter((l) => l.includes(`: error: ${name} is declared more than once`))).toHaveLength(1);
    }
  });

  it("a program that imports a copy of core reports every core name once", async () => {
    write("lib/core.ult", readFileSync(CORE_PATH, "utf8"));
    const f = write("uses-copy.ult", 'import "lib/core.ult"\nenum Mood { calm }\n');
    expect(dups((await loadProject(root, f)).errors)).toHaveLength(CORE_NAMES.length);
  });

  it("a name declared twice in the user's file still reports it at lines 1 and 2", async () => {
    const f = write("two.ult", "enum Tone { a }\nenum Tone { b }\n");
    const d = dups((await loadProject(root, f)).errors);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatch(/two\.ult:1\b/);
    expect(d[0]).toMatch(/two\.ult:2\b/);
  });

  it("a plain user file still sees core names and has no errors", async () => {
    const f = write("plain.ult", "type Note {\n  verdict: Verdict\n}\n");
    expect((await loadProject(root, f)).errors).toEqual([]);
  });
});
