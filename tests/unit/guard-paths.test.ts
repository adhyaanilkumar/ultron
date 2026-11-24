import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { type Canon, canonical, isWithin, relKey } from "../../src/guard/paths.js";

function key(c: Canon): string {
  if (!c.ok) throw new Error(c.reason);
  return c.key;
}

let base: string;
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "guard paths "));
  mkdirSync(join(base, "own dir", "private"), { recursive: true });
  mkdirSync(join(base, "other", "private"), { recursive: true });
  writeFileSync(join(base, "other", "private", "s.md"), "s");
  symlinkSync(join(base, "other"), join(base, "own dir", "link"), process.platform === "win32" ? "junction" : "dir");
});

describe("canonical", () => {
  it("resolves relative paths against cwd and keeps spaces", () => {
    const c = canonical(join(base, "own dir"), "private/new file.md");
    expect(isWithin(key(c), key(canonical(base, join(base, "own dir"))))).toBe(true);
    expect(c.ok && c.abs.endsWith("new file.md")).toBe(true);
  });

  it("follows a directory link in the existing prefix, then appends the missing tail", () => {
    const c = canonical(base, join(base, "own dir", "link", "private", "new", "x.md"));
    expect(isWithin(key(c), key(canonical(base, join(base, "other"))))).toBe(true);
  });

  it("does not treat a sibling with a shared string prefix as inside", () => {
    const a = key(canonical(base, join(base, "other")));
    const b = key(canonical(base, join(base, "other2", "x")));
    expect(isWithin(b, a)).toBe(false);
    expect(isWithin(a, a)).toBe(true);
  });

  it("gives forward-slash relative keys", () => {
    const a = key(canonical(base, base));
    const b = key(canonical(base, join(base, "other", "private", "s.md")));
    expect(relKey(b, a)).toBe("other/private/s.md");
    expect(relKey(a, a)).toBe("");
  });

  it("rejects empty paths and, on Windows, stream names and device paths", () => {
    expect(canonical(base, "").ok).toBe(false);
    if (process.platform !== "win32") return;
    expect(canonical(base, join(base, "other", "private", "s.md:hidden")).ok).toBe(false);
    expect(canonical(base, "\\\\.\\C:\\x").ok).toBe(false);
  });

  it("on Windows, folds case and strips trailing dots so they cannot dodge the guard", () => {
    if (process.platform !== "win32") return;
    const a = key(canonical(base, join(base, "other", "private")));
    expect(key(canonical(base, join(base, "OTHER", "Private.")))).toBe(a);
    expect(isWithin(key(canonical(base, join(base, "other", "private.", "new.md"))), a)).toBe(true);
  });
});
