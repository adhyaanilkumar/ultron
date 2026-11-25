// T24 developer tests: the build copy holds the working tree and its junction cleanup never reaches the target.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeBuildCopy, removeBuildCopy } from "../support/build-copy.js";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A fake working tree: a source file, an uncommitted-style edit, node_modules with a sentinel, a .git file. */
function fakeTree(): string {
  const src = mkdtempSync(join(tmpdir(), "t24-src-"));
  made.push(src);
  mkdirSync(join(src, "src", "deep", "node_modules"), { recursive: true });
  writeFileSync(join(src, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(src, "src", "deep", "node_modules", "x.js"), "nested\n");
  mkdirSync(join(src, "dist"));
  writeFileSync(join(src, "dist", "a.js"), "built\n");
  mkdirSync(join(src, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(src, "node_modules", "pkg", "sentinel.txt"), "keep me\n");
  writeFileSync(join(src, ".git"), "gitdir: elsewhere\n");
  return src;
}

describe("T24 build copy", () => {
  it("copies files (including ignored ones), skips node_modules and .git, and links node_modules back", () => {
    const src = fakeTree();
    const copy = makeBuildCopy(src);
    try {
      expect(readFileSync(join(copy.dir, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
      expect(readFileSync(join(copy.dir, "dist", "a.js"), "utf8")).toBe("built\n");
      expect(existsSync(join(copy.dir, ".git"))).toBe(false);
      expect(existsSync(join(copy.dir, "src", "deep", "node_modules"))).toBe(false);
      expect(lstatSync(join(copy.dir, "node_modules")).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(copy.dir, "node_modules", "pkg", "sentinel.txt"), "utf8")).toBe("keep me\n");
      expect(copy.dir.startsWith(src)).toBe(false);
    } finally {
      copy.cleanup();
    }
  });

  it("cleanup removes the copy and its junction but never the linked node_modules", () => {
    const src = fakeTree();
    const copy = makeBuildCopy(src);
    copy.cleanup();
    expect(existsSync(copy.dir)).toBe(false);
    expect(readFileSync(join(src, "node_modules", "pkg", "sentinel.txt"), "utf8")).toBe("keep me\n");
  });

  it("a copy whose node_modules is a real folder is refused, not deleted", () => {
    const dir = mkdtempSync(join(tmpdir(), "t24-real-nm-"));
    made.push(dir);
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", "f"), "x");
    expect(() => removeBuildCopy(dir)).toThrow(/not a link/);
    expect(existsSync(join(dir, "node_modules", "f"))).toBe(true);
  });

  it("the copy is taken at call time, so later edits in the source do not reach it", () => {
    const src = fakeTree();
    const copy = makeBuildCopy(src);
    try {
      writeFileSync(join(src, "src", "a.ts"), "changed\n");
      expect(readFileSync(join(copy.dir, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
    } finally {
      copy.cleanup();
    }
  });
});
