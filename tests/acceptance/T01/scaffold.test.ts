// T01 acceptance: scaffold, config files, and the build/lint/test commands.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BuildCopy, makeBuildCopy } from "../../support/build-copy.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const repoRoot = root;

function npmRun(script: string, cwd: string) {
  // shell: true so Windows finds npm.cmd; the script name is a fixed literal.
  return spawnSync(`npm run ${script}`, { cwd, encoding: "utf8", shell: true, timeout: 180_000 });
}

describe("T01 criterion 1: npm run build / lint pass (npm test is run by the tester outside vitest)", () => {
  // T24: build and lint run in a temp copy of the working tree, never in the repo, because other test files
  // import dist/ and src/language/generated/ while this runs. `root` below is the copy.
  let copy: BuildCopy | undefined;
  let root = "";
  beforeAll(() => {
    copy = makeBuildCopy(repoRoot);
    root = copy.dir;
  }, 60_000);
  afterAll(() => copy?.cleanup());

  it("npm run build exits 0 and emits dist/index.js and dist/facts.js", () => {
    const res = npmRun("build", root);
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(existsSync(join(root, "dist", "index.js"))).toBe(true);
    expect(existsSync(join(root, "dist", "facts.js"))).toBe(true);
  }, 200_000);

  it("built dist/facts.js loads the default reference/facts.yaml", async () => {
    const mod = (await import(pathToFileURL(join(root, "dist", "facts.js")).href)) as {
      loadFacts: () => { date: string };
    };
    expect(mod.loadFacts().date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("npm run lint exits 0 and prints the lint-chars clean line", () => {
    const res = npmRun("lint", root);
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toMatch(/lint-chars: \d+ files clean/);
  }, 200_000);

  it("a smoke test exists under tests/", () => {
    expect(existsSync(join(root, "tests", "unit", "smoke.test.ts"))).toBe(true);
  });
});

describe("T01 scaffold: npm, ESM, Node 22.22.2+, toolchain", () => {
  const pkg = JSON.parse(read("package.json")) as {
    type?: string;
    engines?: { node?: string };
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    packageManager?: string;
  };
  const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };

  it("uses npm, not pnpm or yarn", () => {
    expect(existsSync(join(root, "package-lock.json"))).toBe(true);
    expect(existsSync(join(root, "pnpm-lock.yaml"))).toBe(false);
    expect(existsSync(join(root, "pnpm-workspace.yaml"))).toBe(false);
    expect(existsSync(join(root, "yarn.lock"))).toBe(false);
    expect(pkg.packageManager ?? "npm").toMatch(/^npm/);
  });

  // T39: Node 22 minimum, owner decision 2026-11-28
  it("is ESM with engines node >=22.22.2", () => {
    expect(pkg.type).toBe("module");
    expect(pkg.engines?.node).toMatch(/^>=\s*22\.22\.2$/);
  });

  it("defines build, lint and test scripts; lint runs biome, tsc and lint-chars", () => {
    expect(pkg.scripts?.build).toBeTruthy();
    expect(pkg.scripts?.test).toMatch(/vitest/);
    expect(pkg.scripts?.lint).toMatch(/biome/);
    expect(pkg.scripts?.lint).toMatch(/tsc/);
    expect(pkg.scripts?.lint).toMatch(/lint-chars/);
  });

  it("has TypeScript, Biome, Vitest, Langium dev deps and Zod, yaml", () => {
    for (const d of ["typescript", "@biomejs/biome", "vitest", "langium", "langium-cli", "zod", "yaml"]) {
      expect(allDeps, d).toHaveProperty(d);
    }
  });

  it("has the §5.6 root files", () => {
    for (const f of [
      "package.json",
      "tsconfig.json",
      "biome.json",
      "vitest.config.ts",
      "langium-config.json",
      ".gitattributes",
      "reference/facts.yaml",
      "scripts/lint-chars.mjs",
    ]) {
      expect(existsSync(join(root, f)), f).toBe(true);
    }
  });

  it("vitest picks up tests/acceptance (this file runs)", () => {
    expect(read("vitest.config.ts")).toMatch(/tests\/\*\*\/\*\.test\.ts/);
  });
});

describe("T01 scaffold: git config", () => {
  it(".gitattributes forces eol=lf for all text", () => {
    const lines = read(".gitattributes").split(/\r?\n/);
    expect(lines.some((l) => /^\*\s+.*\beol=lf\b/.test(l))).toBe(true);
  });

  it(".gitignore covers node_modules, generated, .ultron, .agents", () => {
    const lines = read(".gitignore")
      .split(/\r?\n/)
      .map((l) => l.trim());
    for (const entry of ["node_modules", "generated", ".ultron", ".agents"]) {
      expect(
        lines.some((l) => l === entry || l === `${entry}/` || l === `/${entry}/` || l === `**/${entry}/`),
        entry,
      ).toBe(true);
    }
  });

  it("git check-ignore confirms the ignore rules", () => {
    const paths = ["node_modules/x", "src/language/generated/a.ts", ".ultron/build/x.json", ".agents/A/1/object.json"];
    const res = spawnSync("git", ["check-ignore", ...paths], { cwd: root, encoding: "utf8" });
    const ignored = res.stdout.split(/\r?\n/).filter(Boolean);
    expect(ignored.sort()).toEqual([...paths].sort());
  });

  it("no tracked text file is stored with CRLF in the index", () => {
    const res = spawnSync("git", ["ls-files", "--eol"], { cwd: root, encoding: "utf8" });
    const crlf = res.stdout.split(/\r?\n/).filter((l) => /^i\/(crlf|mixed)/.test(l));
    expect(crlf).toEqual([]);
  });
});

describe("T01 scaffold: CLAUDE.md Commands section", () => {
  it("has a Commands heading listing npm run build, npm run lint, npm test", () => {
    const md = read("CLAUDE.md");
    const m = md.match(/^##+ Commands\s*$([\s\S]*?)(?=^## )/m);
    expect(m, "no '## Commands' section").not.toBeNull();
    const body = m?.[1] ?? "";
    expect(body).toContain("npm run build");
    expect(body).toContain("npm run lint");
    expect(body).toContain("npm test");
  });
});
