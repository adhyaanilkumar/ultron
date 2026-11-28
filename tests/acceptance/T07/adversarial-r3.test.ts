// T07 acceptance, tester round 3: absolute Glob patterns without braces, slashes, drive forms, junction prefixes,
// and legitimate globs that must keep working.
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { asObj, makeWorld, type World, type Ws } from "./helpers.js";

let w: World;
beforeAll(() => {
  w = makeWorld();
});

const ws = (...p: string[]) => join(w.ws, ...p);
const dev = { workspace: { write: ["**"], deny: ["tests/acceptance/**"] } as Ws };
const win = process.platform === "win32";
const fwd = (p: string) => p.split("\\").join("/");

describe("T07 adversarial r3: absolute Glob patterns", () => {
  it("absolute pattern into another object's private/ is denied with / and \\ separators", async () => {
    const back = join(w.B.dir, "private", "*.md");
    expect((await asObj(w, w.A, "Glob", { pattern: back })).denied).toBe(true);
    expect((await asObj(w, w.A, "Glob", { pattern: fwd(back) })).denied).toBe(true);
  });

  it("absolute pattern into .ultron/ and a denied workspace dir is denied", async () => {
    expect((await asObj(w, w.A, "Glob", { pattern: fwd(join(w.ultron, "**", "*")) }, dev)).denied).toBe(true);
    expect((await asObj(w, w.A, "Glob", { pattern: fwd(ws("tests", "acceptance", "**", "*.ts")) }, dev)).denied).toBe(
      true,
    );
  });

  it("root-anchored patterns are not treated as the cwd", async () => {
    expect((await asObj(w, w.A, "Glob", { pattern: "/*" })).denied).toBe(true);
    expect((await asObj(w, w.A, "Glob", { pattern: "/**/*.md" })).denied).toBe(true);
    if (win) {
      expect((await asObj(w, w.A, "Glob", { pattern: "C:/*" })).denied).toBe(true);
      expect((await asObj(w, w.A, "Glob", { pattern: "C:\\**\\*.md" })).denied).toBe(true);
    }
  });

  it("Windows: `C:` without a slash and lower/mixed-case drive letters do not bypass", async () => {
    if (!win) return;
    const p = fwd(join(w.B.dir, "private", "*.md"));
    const lower = p.charAt(0).toLowerCase() + p.slice(1);
    expect((await asObj(w, w.A, "Glob", { pattern: lower })).denied).toBe(true);
    expect((await asObj(w, w.A, "Glob", { pattern: `${p.slice(0, 2)}${p.slice(3)}` })).denied).toBe(true); // C:Users/...
    expect((await asObj(w, w.A, "Read", { file_path: lower.replace("*.md", "notes.md") })).denied).toBe(true);
    // own dir with a lower-case drive letter is still the own dir
    expect(
      (await asObj(w, w.A, "Read", { file_path: join(w.A.dir, "private", "notes.md").toLowerCase() })).denied,
    ).toBe(false);
  });
});

describe("T07 adversarial r3: junction prefixes", () => {
  it("relative Glob/Grep/Read through an existing junction into another instance are denied", async () => {
    const link = join(w.A.dir, "private", "to b");
    mkdirSync(join(w.A.dir, "private"), { recursive: true });
    symlinkSync(w.B.dir, link, win ? "junction" : "dir");
    expect((await asObj(w, w.A, "Glob", { pattern: "private/to b/private/*.md" })).denied).toBe(true);
    expect((await asObj(w, w.A, "Grep", { pattern: "x", path: "private/to b/private" })).denied).toBe(true);
    expect((await asObj(w, w.A, "Read", { file_path: "private/to b/private/notes.md" })).denied).toBe(true);
    expect((await asObj(w, w.A, "Write", { file_path: "private/to b/public/x.md", content: "x" })).denied).toBe(true);
  });
});

describe("T07 adversarial r3: legitimate globs keep working", () => {
  it("relative workspace globs with braces and single-segment wildcards", async () => {
    expect((await asObj(w, w.A, "Glob", { pattern: "src/**/*.{ts,tsx}", path: ws() }, dev)).denied).toBe(false);
    expect((await asObj(w, w.A, "Glob", { pattern: "docs/*.md", path: ws() }, dev)).denied).toBe(false);
    expect((await asObj(w, w.A, "Glob", { pattern: "*.md", path: ws("docs") }, { workspace: "read" })).denied).toBe(
      false,
    );
  });

  it("absolute workspace globs (with spaces) and own-dir globs", async () => {
    expect((await asObj(w, w.A, "Glob", { pattern: fwd(ws("src", "**", "*.ts")) }, dev)).denied).toBe(false);
    // Backslash-separated globs with wildcards are denied on purpose (a backslash before a wildcard reads as an escape): fail closed, not asserted.
    expect((await asObj(w, w.A, "Glob", { pattern: "**/*.md" })).denied).toBe(false);
    expect((await asObj(w, w.B, "Glob", { pattern: fwd(join(w.A.dir, "public", "*.md")) })).denied).toBe(false);
  });

  it("Grep with a glob filter on an allowed dir is allowed", async () => {
    expect((await asObj(w, w.A, "Grep", { pattern: "x", path: ws("src"), glob: "*.{ts,tsx}" }, dev)).denied).toBe(
      false,
    );
  });
});
