// T38 round 4 verify (ESC-14): `ensures exists("<glob>")` by real paths (developer round 4, 6e884ed). More link
// and spelling attacks on checkWorkspaceFile, plus over-refusal checks (a legitimate match must still count).
// Written by the tester; developers never edit tests/acceptance/T38/. Pinned: a hard link inside the root is a
// regular file there and counts (it has no other "real" place); a link to a file never counts; a junction or
// symlinked folder is never entered, whatever it points at; a root given through a link works as the real root.
// Out of scope: a link created between the check and the match (a race).
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkWorkspaceFile } from "../../../src/session/contracts.js";

const WIN = process.platform === "win32";
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function root(): string {
  const r = realpathSync.native(mkdtempSync(join(tmpdir(), "t38-r4-")));
  roots.push(r);
  return r;
}
function file(r: string, rel: string, text = "x\n"): string {
  const abs = join(r, ...rel.split("/"));
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text, "utf8");
  return abs;
}
/** A folder link (a junction on Windows); false when this machine cannot make one. */
function dirLink(target: string, at: string): boolean {
  try {
    symlinkSync(target, at, WIN ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}
const ok = (glob: string, r: string) => checkWorkspaceFile(glob, r) === undefined;

describe("T38 round 4: exists by real paths", () => {
  it("[indirection] a junction chain (link to link to outside) is never entered, in the prefix or by **", () => {
    const r = root();
    const outside = root();
    file(outside, "far/a.txt");
    mkdirSync(join(r, "out"), { recursive: true });
    if (!dirLink(join(outside, "far"), join(outside, "hop"))) return;
    if (!dirLink(join(outside, "hop"), join(r, "out", "chain"))) return;
    expect(ok("out/chain/a.txt", r)).toBe(false);
    expect(ok("out/chain/*.txt", r)).toBe(false);
    expect(ok("out/**/a.txt", r)).toBe(false);
  });

  it("[nested] a junction to a parent of the root (a loop) is not entered and the walk ends", () => {
    const r = root();
    file(r, "out/a.txt");
    if (!dirLink(join(r, ".."), join(r, "out", "up"))) return;
    const t = Date.now();
    expect(checkWorkspaceFile("out/**/zzz.txt", r)).toMatch(/failed: no file matches/);
    expect(Date.now() - t).toBeLessThan(5_000);
    expect(ok("out/**/a.txt", r)).toBe(true);
  });

  it("[consumer] the root itself given through a link: a real file inside still counts (no over-refusal)", () => {
    const real = root();
    file(real, "out/a.txt");
    const holder = root();
    const via = join(holder, "via");
    if (!dirLink(real, via)) return;
    expect(ok("out/a.txt", via)).toBe(true);
    expect(ok("out/*.txt", via)).toBe(true);
    expect(ok("**/a.txt", via)).toBe(true);
  });

  it("[indirection] a file symlink to a file outside never counts", () => {
    const r = root();
    const outside = root();
    const target = file(outside, "secret.txt");
    mkdirSync(join(r, "out"), { recursive: true });
    try {
      symlinkSync(target, join(r, "out", "s.txt"), "file");
    } catch {
      return; // no symlink privilege here (Windows without developer mode)
    }
    expect(ok("out/*.txt", r)).toBe(false);
    expect(ok("out/s.txt", r)).toBe(false);
  });

  it("[repeated] a hard link inside the root is a regular file there and counts (pinned)", () => {
    const r = root();
    const outside = root();
    const target = file(outside, "h.txt");
    mkdirSync(join(r, "out"), { recursive: true });
    try {
      linkSync(target, join(r, "out", "h.txt"));
    } catch {
      return; // the temp folders are on different volumes
    }
    expect(ok("out/h.txt", r)).toBe(true);
  });

  it("[wrong type] case variants and long-path, device and trailing-dot spellings never reach .agents", () => {
    const r = root();
    file(r, ".agents/X/o-1/public/a.md");
    for (const p of [
      ".Agents/X/*/public/*.md",
      "**/.agents/**/*.md",
      "**/public/*.md",
      "//?/x/*.md",
      "\\\\?\\x\\*.md",
      ".agents./X/*/public/*.md",
      "X/../.agents/X/*/public/*.md",
    ]) {
      expect(ok(p, r), p).toBe(false);
    }
    // a junction at the root that points at .agents is not a way in either
    if (dirLink(join(r, ".agents"), join(r, "door"))) {
      expect(ok("door/X/*/public/*.md", r)).toBe(false);
      expect(ok("**/a.md", r)).toBe(false);
    }
  });

  it("[consumer] ordinary matches still count: nested **, a plain file at the root, a folder named .agents deeper down", () => {
    const r = root();
    file(r, "top.txt");
    file(r, "out/x/y/z.test.js");
    file(r, "out/.agents/n.md");
    expect(ok("top.txt", r)).toBe(true);
    expect(ok("*.txt", r)).toBe(true);
    expect(ok("out/**/*.test.js", r)).toBe(true);
    expect(ok("out/x/y/z.test.js", r)).toBe(true);
    expect(ok("out/.agents/n.md", r)).toBe(true);
  });
});
