// T37a acceptance (tester, 2026-11-28), criteria 1 and 2: the package is `ultron-lang` under MIT, the command stays
// `ultron`, and the guides name the new tarball. Owner decisions 2026-11-28: npm name `ultron-lang` (`ultron` and
// `ultron-cli` are taken on npm by unrelated packages), license MIT with the holder line
// `Copyright (c) 2026 The ultron authors`, `private: true` stays until the owner's go-ahead at publish time.
// Cheap checks only (no build); the pack WITH scripts is publish-gate.test.ts. Developers never edit this folder.
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { loadCli, sink } from "../T16/helpers.js";
import { gitFiles, npm, npmEnv, readPkg } from "../T34/helpers.js";
import { fakeWorld, freshDir, installModule, stepLines, tmpGroup } from "../T36/helpers.js";
import { MIT_TEXT, PKG_NAME, packList, REPO, words } from "./helpers.js";

const GROUP = "t37a-package";
afterAll(() => {
  rmSync(tmpGroup(GROUP), { recursive: true, force: true, maxRetries: 5 });
});

const text = (rel: string) => readFileSync(join(REPO, ...rel.split("/")), "utf8").replace(/\r\n/g, "\n");
const VERSION = String(readPkg().version);
const TGZ = `${PKG_NAME}-${VERSION}.tgz`;

// ================================================================== criterion 1: package.json and LICENSE

describe("T37a c1 package.json: name, license, private, bin, engines, prepublishOnly", () => {
  it("[wrong type] `name` is exactly the string ultron-lang", () => {
    expect(readPkg().name).toBe(PKG_NAME);
  });

  it("[wrong type] `license` is exactly the SPDX id MIT (not an object, not UNLICENSED)", () => {
    expect(readPkg().license).toBe("MIT");
  });

  it("[missing] `private` is still exactly true (removed only on the owner's go-ahead at publish time)", () => {
    expect(readPkg().private).toBe(true);
  });

  it("[consumer] the command a user types stays `ultron`: bin is exactly { ultron: dist/cli/bin.js }", () => {
    expect(readPkg().bin).toEqual({ ultron: "dist/cli/bin.js" });
  });

  it("[repeated] engines unchanged: node >=22.22.2, npm >=9", () => {
    expect(readPkg().engines).toEqual({ node: ">=22.22.2", npm: ">=9" });
  });

  it("[missing] `files` lists ./LICENSE exactly once, as a rooted entry", () => {
    const files = (readPkg().files ?? []) as unknown[];
    expect(files.filter((f) => typeof f === "string" && /licen[cs]e/i.test(f))).toEqual(["./LICENSE"]);
  });

  it("[indirection] package-lock.json carries the same name (npm rewrites it on the next install otherwise)", () => {
    const lock = JSON.parse(text("package-lock.json")) as {
      name?: string;
      packages?: Record<string, { name?: string }>;
    };
    expect(lock.name).toBe(PKG_NAME);
    expect(lock.packages?.[""]?.name).toBe(PKG_NAME);
  });

  it("[missing] scripts.prepublishOnly exists and runs the pack check (with scripts on)", () => {
    const s = readPkg().scripts?.prepublishOnly;
    expect(typeof s).toBe("string");
    expect(String(s)).toMatch(/pack:check|scripts\/pack-files\.mjs/);
    expect(String(s)).not.toMatch(/ignore-scripts/);
    expect(readPkg().scripts?.prepack, "prepack stays the fresh-build pack").toBe(
      "node scripts/pack-files.mjs prepack npm run build",
    );
  });
});

describe("T37a c1 LICENSE: the standard MIT text, tracked, no personal name", () => {
  it("[missing] exactly one root license file, named LICENSE, and git tracks it", () => {
    const root = readdirSync(REPO).filter((n) => /^(licen[cs]e|copying)/i.test(n));
    expect(root).toEqual(["LICENSE"]);
    expect(gitFiles("LICENSE")).toEqual(["LICENSE"]);
  });

  it("[wrong type] it is the standard MIT text, word for word (wrapping aside)", () => {
    expect(words(text("LICENSE"))).toBe(words(MIT_TEXT));
  });

  it("[consumer] the holder line is its own line: `Copyright (c) 2026 The ultron authors`", () => {
    const lines = text("LICENSE")
      .split("\n")
      .map((l) => l.trim());
    expect(lines).toContain("Copyright (c) 2026 The ultron authors");
    expect(lines[0]).toBe("MIT License");
  });

  it("[consumer] npm would pack LICENSE (`npm pack --dry-run`), and `npm run pack:check` passes", async () => {
    const tmp = freshDir("dry", GROUP);
    const rc = join(tmp, "npmrc");
    writeFileSync(rc, "", "utf8");
    const env = npmEnv(rc);
    const dry = await npm(["pack", "--dry-run", "--json", "--ignore-scripts"], REPO, env, 180_000);
    expect(dry.code, dry.all).toBe(0);
    const info = packList(dry.stdout);
    expect(info?.filename).toBe(TGZ);
    expect(info?.files.map((f) => f.path)).toContain("LICENSE");
    const check = await npm(["run", "pack:check"], REPO, env, 180_000);
    expect(check.code, check.all).toBe(0);
    expect(check.all).toMatch(/pack:check: ok: \d+ files/);
  }, 300_000);
});

// ================================================================== criterion 2: the tarball name in tools and guides

const GUIDES = ["README.md", "INSTALL.md", "examples/demo/DEMO.md"];

describe("T37a c2 the guides name ultron-lang and its tarball; the command stays ultron", () => {
  it("[repeated] no guide names the old tarball (ultron-0.0.1.tgz, ultron-<version>.tgz)", () => {
    for (const g of GUIDES) {
      const t = text(g);
      expect(t.match(/\bultron-(\d+\.\d+\.\d+|<version>)\.tgz/g) ?? [], g).toEqual([]);
    }
  });

  it("[consumer] every tarball INSTALL.md names is ultron-lang-<ver>.tgz, and the install block installs this one", () => {
    const t = text("INSTALL.md");
    const named = t.match(/[\w.<>-]+\.tgz/g) ?? [];
    expect(named.length).toBeGreaterThan(0);
    for (const n of named) expect(n, n).toMatch(/(^|\/)ultron-lang-(\d+\.\d+\.\d+|<version>)\.tgz$/);
    const block = /```sh install\n([\s\S]*?)```/.exec(t)?.[1] ?? "";
    expect(block, "the ```sh install block").toContain(TGZ);
  });

  it("[indirection] no guide tells a user to install the bare name `ultron` from the registry (an unrelated package)", () => {
    for (const g of GUIDES) {
      const bad = text(g)
        .split("\n")
        .filter((l) =>
          /\b(npm\s+(i|install|add)(\s+-[-\w]+)*|npx|pnpm\s+add|yarn\s+(global\s+)?add)\s+ultron(@[\w.^~-]+)?(?![\w-])/.test(
            l,
          ),
        );
      expect(bad, g).toEqual([]);
    }
  });

  it("[consumer] INSTALL.md says the installed package folder is `ultron-lang`, and README names the package", () => {
    const t = text("INSTALL.md");
    expect(t).toContain("`ultron-lang`");
    expect(t, "the old folder sentence").not.toMatch(/the `ultron` folder/);
    expect(text("README.md")).toContain("ultron-lang");
  });

  it("[consumer] the command in the guides is still `ultron` (the install section checks `ultron --version`)", () => {
    expect(text("INSTALL.md")).toMatch(/```sh run\nultron --version\n```/);
    expect(text("INSTALL.md")).not.toMatch(/^ultron-lang\s/m);
  });

  it("[consumer] `ultron --version` prints `ultron <version>` and `--help` never calls the command ultron-lang", async () => {
    const api = await loadCli();
    const run = async (argv: string[]) => {
      const out = sink();
      const err = sink();
      const code = await api.main(argv, { stdout: out, stderr: err, stdin: Readable.from([]), cwd: REPO, env: {} });
      return { code, out: out.text(), err: err.text() };
    };
    const v = await run(["--version"]);
    expect(v.code).toBe(0);
    expect(v.out.trim()).toBe(`ultron ${VERSION}`);
    const h = await run(["--help"]);
    expect(h.code).toBe(0);
    expect(`${h.out}${h.err}`).not.toContain("ultron-lang");
    expect(h.out).toMatch(/\bultron\b/);
  });

  it("[consumer] `npm run test:install` (fake npm) packs ultron-lang-<ver>.tgz, installs that file and checks `ultron <ver>`", async () => {
    const m = await installModule();
    const w = fakeWorld({ tempRoot: freshDir("ti", GROUP) });
    const out = await m.testInstall(w.deps, []);
    expect(out.exitCode, out.report).toBe(0);
    expect(stepLines(out.report, "pack")[0]).toContain(TGZ);
    const inst = w.calls.filter((c) => c.kind === "npm-install");
    expect(inst[0]?.words.some((x) => x.endsWith(TGZ))).toBe(true);
    expect(stepLines(out.report, "version")[0]).toContain(`ultron ${VERSION}`);
    expect(stepLines(out.report, "version")[0]).not.toContain("ultron-lang");
  });

  it("[indirection] scripts/test-install.mjs hard-codes no package name or tarball name", () => {
    const s = text("scripts/test-install.mjs");
    expect(s).not.toMatch(/ultron-\d+\.\d+\.\d+\.tgz|ultron-lang-\d/);
    expect(s).not.toMatch(/node_modules["'`], ["'`]ultron(-lang)?["'`]/);
  });
});
