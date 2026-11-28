// T07 acceptance, tester round 2: Glob pattern-language escapes after the brace fix, plus case variants.
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { asObj, makeWorld, type World, type Ws } from "./helpers.js";

let w: World;
beforeAll(() => {
  w = makeWorld();
});

const ws = (...p: string[]) => join(w.ws, ...p);
const dev = { workspace: { write: ["**"], deny: ["tests/acceptance/**"] } as Ws };
const fwd = (p: string) => p.split("\\").join("/");

describe("T07 adversarial r2: Glob climb forms", () => {
  const climbs = [
    "**/../../Reviewer/b1/private/*.md",
    ".?/.?/Reviewer/b1/private/*.md",
    "[.][.]/[.][.]/Reviewer/b1/private/*.md",
    "{.,.}{.,.}/{.,.}{.,.}/Reviewer/b1/private/*.md",
    "*/..\\../Reviewer/b1/private/*.md",
    "{x,{y,..}}/{..,z}/Reviewer/b1/private/*.md",
  ];
  for (const pattern of climbs) {
    it(`denies Glob pattern ${pattern}`, async () => {
      expect((await asObj(w, w.A, "Glob", { pattern })).denied).toBe(true);
    });
  }

  it("a brace alternation holding an absolute path cannot jump to another object's private/", async () => {
    const abs = fwd(join(w.B.dir, "private"));
    expect((await asObj(w, w.A, "Glob", { pattern: `{${abs},x}/*.md` })).denied).toBe(true);
  });

  it("a brace alternation holding an absolute path cannot jump into .ultron/ or a denied workspace dir", async () => {
    const ul = fwd(join(w.ultron, "runs"));
    expect((await asObj(w, w.A, "Glob", { pattern: `{x,${ul}}/**/*` }, dev)).denied).toBe(true);
    const acc = fwd(ws("tests", "acceptance"));
    expect((await asObj(w, w.A, "Glob", { pattern: `{${acc},src}/**/*.ts`, path: ws() }, dev)).denied).toBe(true);
  });

  it("ordinary brace globs still work", async () => {
    expect((await asObj(w, w.A, "Glob", { pattern: "src/**/*.{ts,tsx}", path: ws() }, dev)).denied).toBe(false);
    expect((await asObj(w, w.A, "Glob", { pattern: "{public,private}/*.md" })).denied).toBe(false);
  });
});

describe("T07 adversarial r2: case variants and Grep glob", () => {
  it("case variants of .ultron and .agents are still denied on Windows", async () => {
    if (process.platform !== "win32") return;
    const o = { workspace: "write" as Ws, workspaceRoot: w.root };
    expect(
      (await asObj(w, w.A, "Read", { file_path: join(w.root, ".ULTRON", "runs", "r1", "journal.jsonl") }, o)).denied,
    ).toBe(true);
    expect(
      (await asObj(w, w.A, "Write", { file_path: join(w.root, ".Ultron", "build", "new.json"), content: "{}" }, o))
        .denied,
    ).toBe(true);
    expect(
      (await asObj(w, w.B, "Read", { file_path: join(w.root, ".AGENTS", "Developer", "a1", "private", "notes.md") }, o))
        .denied,
    ).toBe(true);
  });

  it("Grep with a glob filter on a denied path is still denied", async () => {
    // ripgrep --glob only filters files under the search root, so the glob param cannot escape it;
    // the guard must still deny when the path itself is the denied dir.
    expect(
      (await asObj(w, w.A, "Grep", { pattern: "t", path: ws("tests", "acceptance"), glob: "*.ts" }, dev)).denied,
    ).toBe(true);
  });
});
