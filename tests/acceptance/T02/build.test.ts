// T02 acceptance, criterion 3: generated Langium code is gitignored and produced by `npm run build`.
// Written by the independent tester. Expected layout (langium-config.json, spec 5.6):
//   grammar   src/language/vision.langium   (committed)
//   generated src/language/generated/       (ast.ts, grammar.ts, module.ts; never committed)
//   `npm run build` runs `langium generate` before `tsc`.
// Tests may call git; the no-git rule applies to src/ only.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BuildCopy, makeBuildCopy } from "../../support/build-copy.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const repoRoot = root;
const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });

describe("T02 criterion 3: generated code is gitignored and produced by npm run build", () => {
  // T24: the build runs in a temp copy of the working tree, never in the repo, because other test files import
  // dist/ and src/language/generated/ while this runs.
  let copy: BuildCopy | undefined;
  beforeAll(() => {
    copy = makeBuildCopy(repoRoot);
  }, 60_000);
  afterAll(() => copy?.cleanup());

  it("the grammar file exists and is tracked by git", () => {
    expect(existsSync(join(root, "src/language/vision.langium"))).toBe(true);
    expect(git("ls-files", "--error-unmatch", "src/language/vision.langium").status).toBe(0);
  });

  it("the grammar has no `trusted` keyword (decision 20) and has `package` and `parallel`", () => {
    const g = readFileSync(join(root, "src/language/vision.langium"), "utf8");
    expect(g).not.toMatch(/'trusted'/);
    expect(g).toMatch(/'package'/);
    expect(g).toMatch(/'parallel'/);
  });

  it("src/language/generated/ is gitignored", () => {
    const res = git("check-ignore", "-q", "src/language/generated/ast.ts");
    expect(res.status, res.stderr).toBe(0);
  });

  it("no generated file is committed", () => {
    expect(git("ls-files", "src/language/generated").stdout.trim()).toBe("");
  });

  it("the build script runs `langium generate` before tsc", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    const build = pkg.scripts.build ?? "";
    const gen = build.indexOf("langium generate");
    expect(gen, build).toBeGreaterThanOrEqual(0);
    expect(build.indexOf("tsc")).toBeGreaterThan(gen);
  });

  it("npm run build exits 0 and produces the generated files and dist/language/parse.js", () => {
    const root = copy?.dir ?? "";
    const res = spawnSync("npm run build", { cwd: root, encoding: "utf8", shell: true, timeout: 180_000 });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    for (const f of ["ast.ts", "grammar.ts", "module.ts"]) {
      expect(existsSync(join(root, "src/language/generated", f)), f).toBe(true);
    }
    expect(existsSync(join(root, "dist/language/parse.js"))).toBe(true);
  }, 200_000);

  it("after a build, git status shows nothing under src/language/generated", () => {
    expect(git("status", "--porcelain", "--", "src/language/generated").stdout.trim()).toBe("");
  });
});
