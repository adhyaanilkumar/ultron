// T24 developer tests: build copies live in the gitignored <repo>/.t24-build/, hold the working tree, never
// link or copy node_modules (packages resolve by walking up to the real one), and are removed afterwards.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { BUILD_DIR, makeBuildCopy, sweepBuildCopies } from "../support/build-copy.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A fake working tree: source, built output, a nested node_modules, a real node_modules package, a .git file. */
function fakeTree(): string {
  const src = mkdtempSync(join(tmpdir(), "t24-src-"));
  made.push(src);
  mkdirSync(join(src, "src", "deep", "node_modules"), { recursive: true });
  writeFileSync(join(src, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(src, "src", "deep", "node_modules", "x.js"), "nested\n");
  mkdirSync(join(src, "dist"));
  writeFileSync(join(src, "dist", "a.js"), "built\n");
  mkdirSync(join(src, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(src, "node_modules", "pkg", "package.json"), '{"name":"pkg","main":"index.js"}\n');
  writeFileSync(join(src, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
  writeFileSync(join(src, ".git"), "gitdir: elsewhere\n");
  return src;
}

const inside = (child: string, parent: string) => !relative(parent, child).startsWith("..");

describe("T24 build copy", () => {
  it("is made under <src>/.t24-build/ with the files, but without node_modules, .git or other copies", () => {
    const src = fakeTree();
    const first = makeBuildCopy(src);
    const copy = makeBuildCopy(src);
    try {
      expect(dirname(copy.dir)).toBe(join(src, BUILD_DIR));
      expect(readFileSync(join(copy.dir, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
      expect(readFileSync(join(copy.dir, "dist", "a.js"), "utf8")).toBe("built\n");
      expect(existsSync(join(copy.dir, "node_modules"))).toBe(false);
      expect(existsSync(join(copy.dir, ".git"))).toBe(false);
      expect(existsSync(join(copy.dir, "src", "deep", "node_modules"))).toBe(false);
      expect(existsSync(join(copy.dir, BUILD_DIR))).toBe(false);
    } finally {
      copy.cleanup();
      first.cleanup();
    }
  });

  it("resolves packages by walking up to the source's real node_modules", () => {
    const src = fakeTree();
    const copy = makeBuildCopy(src);
    try {
      const resolved = createRequire(join(copy.dir, "src", "a.ts")).resolve("pkg");
      expect(resolved).toBe(join(src, "node_modules", "pkg", "index.js"));
    } finally {
      copy.cleanup();
    }
  });

  it("cleanup removes the copy and leaves the source and its node_modules alone", () => {
    const src = fakeTree();
    const copy = makeBuildCopy(src);
    copy.cleanup();
    expect(existsSync(copy.dir)).toBe(false);
    expect(readFileSync(join(src, "node_modules", "pkg", "index.js"), "utf8")).toBe("module.exports = 1;\n");
    expect(readFileSync(join(src, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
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

  it("leftover copies from a crashed run are swept at the start of the next copy; fresh ones are kept", () => {
    const src = fakeTree();
    const old = join(src, BUILD_DIR, "crashed");
    mkdirSync(join(old, "src"), { recursive: true });
    writeFileSync(join(old, "src", "a.ts"), "x");
    const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(old, longAgo, longAgo);
    const fresh = join(src, BUILD_DIR, "running");
    mkdirSync(fresh);
    const copy = makeBuildCopy(src);
    try {
      expect(existsSync(old)).toBe(false);
      expect(existsSync(fresh)).toBe(true);
    } finally {
      copy.cleanup();
    }
    sweepBuildCopies(src, 0);
    expect(readdirSync(join(src, BUILD_DIR))).toEqual([]);
  });
});

describe("T24 build copy of the real repo", () => {
  it("is gitignored, skipped by Biome and lint-chars, and outside the Vitest globs", () => {
    expect(readFileSync(join(REPO, ".gitignore"), "utf8").split(/\r?\n/)).toContain(`${BUILD_DIR}/`);
    const biome = JSON.parse(readFileSync(join(REPO, "biome.json"), "utf8")) as { files: { includes: string[] } };
    expect(biome.files.includes).toContain(`!**/${BUILD_DIR}`);
    expect(readFileSync(join(REPO, "scripts", "lint-chars.mjs"), "utf8")).toMatch(
      /SKIP_DIRS = new Set\([^)]*"\.t24-build"/,
    );
    const r = spawnSync("git", ["check-ignore", "-q", `${BUILD_DIR}/x/tests/unit/a.test.ts`], { cwd: REPO });
    expect(r.status).toBe(0);
    const vitest = readFileSync(join(REPO, "vitest.config.ts"), "utf8");
    expect(vitest).toMatch(/"tests\/\*\*\/\*\.test\.ts"/);
    expect(vitest).toMatch(/"tests\/unit\/build-copy\.test\.ts"/);
  });

  it("build tools resolve to the repo's real packages, and Biome in the copy really checks files", () => {
    const copy = makeBuildCopy(REPO);
    const realNm = join(REPO, "node_modules");
    const lines = (s: string) => s.split(/\r?\n/).filter(Boolean);
    try {
      // Packages, as Node resolves them from inside the copy (ESM, like the build's own imports).
      const pkgs = ["typescript", "langium", "langium-cli", "@biomejs/biome/package.json"];
      const code = `for (const p of ${JSON.stringify(pkgs)}) console.log(import.meta.resolve(p));`;
      const mod = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
        cwd: join(copy.dir, "src"),
        encoding: "utf8",
      });
      const urls = lines(mod.stdout);
      expect(urls.length, mod.stderr).toBe(pkgs.length);
      for (const u of urls) expect(inside(fileURLToPath(u), realNm), u).toBe(true);
      // Binaries, as `npm run` finds them: the first existing node_modules/.bin on its PATH is the real one.
      writeFileSync(
        join(copy.dir, "t24-path.cjs"),
        "console.log(JSON.stringify(process.env.PATH.split(require('path').delimiter)));\n",
      );
      const npm = spawnSync('npm exec --offline -c "node t24-path.cjs"', {
        cwd: copy.dir,
        encoding: "utf8",
        shell: true,
      });
      expect(npm.status, npm.stdout + npm.stderr).toBe(0);
      const path = JSON.parse(lines(npm.stdout).pop() ?? "[]") as string[];
      const bins = path.filter(
        (p) => basename(p) === ".bin" && basename(dirname(p)) === "node_modules" && existsSync(p),
      );
      expect(bins[0]).toBe(join(realNm, ".bin"));
      // A planted format error must fail `biome check .` in the copy (Biome can exit 0 when it sees no files).
      writeFileSync(join(copy.dir, "src", "t24-planted.ts"), "export const   planted=1\n");
      const bin = join(realNm, "@biomejs", "biome", "bin", "biome");
      const res = spawnSync(process.execPath, [bin, "check", "."], { cwd: copy.dir, encoding: "utf8" });
      expect(res.status, res.stdout + res.stderr).not.toBe(0);
      expect(res.stdout + res.stderr).toMatch(/t24-planted\.ts/);
    } finally {
      copy.cleanup();
    }
    expect(existsSync(join(realNm, "typescript", "package.json"))).toBe(true);
  }, 60_000);
});
