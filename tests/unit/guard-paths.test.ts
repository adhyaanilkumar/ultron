import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { canonical, isWithin, relKey } from "../../src/guard/paths.js";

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
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(isWithin(c.key, canonical(base, join(base, "own dir")).key)).toBe(true);
    expect(c.abs.endsWith("new file.md")).toBe(true);
  });

  it("follows a directory link in the existing prefix, then appends the missing tail", () => {
    const c = canonical(base, join(base, "own dir", "link", "private", "new", "x.md"));
    const other = canonical(base, join(base, "other"));
    expect(c.ok && other.ok).toBe(true);
    expect(isWithin(c.key, other.key)).toBe(true);
  });

  it("does not treat a sibling with a shared string prefix as inside", () => {
    const a = canonical(base, join(base, "other"));
    const b = canonical(base, join(base, "other2", "x"));
    expect(isWithin(b.key, a.key)).toBe(false);
    expect(isWithin(a.key, a.key)).toBe(true);
  });

  it("gives forward-slash relative keys", () => {
    const a = canonical(base, base);
    const b = canonical(base, join(base, "other", "private", "s.md"));
    expect(relKey(b.key, a.key)).toBe("other/private/s.md");
    expect(relKey(a.key, a.key)).toBe("");
  });

  it("rejects empty paths and, on Windows, stream names and device paths", () => {
    expect(canonical(base, "").ok).toBe(false);
    if (process.platform !== "win32") return;
    expect(canonical(base, join(base, "other", "private", "s.md:hidden")).ok).toBe(false);
    expect(canonical(base, "\\\\.\\C:\\x").ok).toBe(false);
  });

  it("on Windows, folds case and strips trailing dots so they cannot dodge the guard", () => {
    if (process.platform !== "win32") return;
    const a = canonical(base, join(base, "other", "private"));
    const b = canonical(base, join(base, "OTHER", "Private."));
    expect(a.ok && b.ok && a.key === b.key).toBe(true);
    const c = canonical(base, join(base, "other", "private.", "new.md"));
    expect(c.ok && isWithin(c.key, a.key)).toBe(true);
  });
});
