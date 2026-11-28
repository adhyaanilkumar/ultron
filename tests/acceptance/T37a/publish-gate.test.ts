// T37a acceptance (tester, 2026-11-28): the publish gate, run in a tracked-only copy of the checkout (helpers.ts).
//   criterion 1: `prepublishOnly` refuses a drifted `files` list and leaves no stale dist/ to publish.
//   criteria 1-3: `npm pack` WITH scripts (as prepack and npm publish run it) makes `ultron-lang-<version>.tgz`,
//   holding LICENSE, and EVERY file in it passes the personal-data scan (scan.ts). Today the scan finds the owner's
//   Jira site in reference/facts.yaml (criterion 4 moves the site to ULTRON_JIRA_SITE).
// Nothing is published; no `npm publish` is run, not even a dry run. No network: pack needs no registry.
// Developers never edit tests/acceptance/T37a/.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { type Copy, PKG_NAME, packList, readJson, trackedCopy } from "./helpers.js";
import { formatFindings, readTarball, scanEntry, type TarFile } from "./scan.js";

let copy: Copy;
let pkgText = "";

beforeAll(() => {
  copy = trackedCopy();
  pkgText = readFileSync(join(copy.dir, "package.json"), "utf8");
}, 120_000);

afterAll(() => {
  copy?.cleanup();
});

const show = (r: { code: number | null; stdout: string; stderr: string }) =>
  `exit ${r.code}\n--- stdout\n${r.stdout.slice(-3000)}\n--- stderr\n${r.stderr.slice(-3000)}`;

describe("T37a c1 prepublishOnly: a drifted list or a stale dist/ cannot be published", () => {
  it("[missing] package.json has a prepublishOnly script that runs the pack check, with scripts on", () => {
    const s = (JSON.parse(pkgText) as { scripts?: Record<string, unknown> }).scripts?.prepublishOnly;
    expect(typeof s, "scripts.prepublishOnly").toBe("string");
    expect(String(s)).toMatch(/pack:check|scripts\/pack-files\.mjs/);
    expect(String(s), "a check that skips scripts checks nothing").not.toMatch(/ignore-scripts/);
  });

  it("[wrong type] a `files` list that drifted from git (one tracked file left out): prepublishOnly exits non-zero and says so", async () => {
    const pkg = JSON.parse(pkgText) as { files: string[] };
    const drifted = { ...pkg, files: pkg.files.filter((f) => f !== "examples/hello.ult") };
    expect(drifted.files.length, "the fixture removed one entry").toBe(pkg.files.length - 1);
    writeFileSync(join(copy.dir, "package.json"), `${JSON.stringify(drifted, null, 2)}\n`, "utf8");
    try {
      const r = await copy.run(["run", "prepublishOnly"]);
      expect(r.code, show(r)).not.toBe(0);
      expect(`${r.stdout}${r.stderr}`, "the refusal names the list problem").toMatch(
        /does not match git ls-files|tracked but not listed/,
      );
      expect(`${r.stdout}${r.stderr}`).toContain("examples/hello.ult");
    } finally {
      writeFileSync(join(copy.dir, "package.json"), pkgText, "utf8");
    }
  }, 300_000);

  it("[nested] a stale dist/ (an orphan file no source builds, an old bin): after prepublishOnly exits 0, neither is left", async () => {
    mkdirSync(join(copy.dir, "dist", "cli"), { recursive: true });
    writeFileSync(join(copy.dir, "dist", "t37a-stale-orphan.js"), "export const stale = 1;\n", "utf8");
    writeFileSync(join(copy.dir, "dist", "cli", "bin.js"), "#!/usr/bin/env node\n// T37A-STALE-BIN\n", "utf8");
    const r = await copy.run(["run", "prepublishOnly"]);
    expect(r.code, show(r)).toBe(0);
    expect(existsSync(join(copy.dir, "dist", "t37a-stale-orphan.js")), "the orphan is gone (a fresh build)").toBe(
      false,
    );
    const bin = readFileSync(join(copy.dir, "dist", "cli", "bin.js"), "utf8");
    expect(bin, "dist/cli/bin.js is rebuilt from src/").not.toContain("T37A-STALE-BIN");
    expect(existsSync(join(copy.dir, "dist", "facts.js"))).toBe(true);
  }, 300_000);
});

describe("T37a c1-c3 the real tarball, packed WITH scripts (prepack), scanned file by file", () => {
  let files: TarFile[] = [];
  let filename = "";
  let packed: string[] = [];

  beforeAll(async () => {
    const dest = `${copy.dir}-out`;
    mkdirSync(dest, { recursive: true });
    const r = await copy.run(["pack", "--json", "--pack-destination", dest]);
    if (r.code !== 0) throw new Error(`npm pack (scripts on) failed:\n${show(r)}`);
    const info = packList(r.stdout);
    if (info === undefined) throw new Error(`npm pack printed no list:\n${show(r)}`);
    filename = info.filename;
    packed = info.files.map((f) => f.path.split("\\").join("/"));
    files = readTarball(readFileSync(join(dest, filename)));
  }, 600_000);

  it("[consumer] the tarball is ultron-lang-<version>.tgz and its package.json keeps private, bin `ultron` and engines", () => {
    const version = readJson<{ version: string }>(join(copy.dir, "package.json")).version;
    expect(filename).toBe(`${PKG_NAME}-${version}.tgz`);
    const inner = files.find((f) => f.path === "package/package.json");
    expect(inner, "package/package.json").toBeDefined();
    const p = JSON.parse(String(inner?.data)) as Record<string, unknown>;
    expect(p.name).toBe(PKG_NAME);
    expect(p.license).toBe("MIT");
    expect(p.private).toBeUndefined();
    expect(p.bin).toEqual({ ultron: "dist/cli/bin.js" });
    expect(p.engines).toEqual({ node: ">=22.22.2", npm: ">=9" });
  });

  it("[missing] LICENSE is in the tarball (npm's list and the tar itself), at the package root", () => {
    expect(packed).toContain("LICENSE");
    expect(files.map((f) => f.path)).toContain("package/LICENSE");
  });

  it("[consumer] the shipped reference/facts.yaml holds the placeholder site, not the owner's", () => {
    const f = files.find((x) => x.path === "package/reference/facts.yaml");
    const facts = parseYaml(String(f?.data)) as { jira?: { site?: string; project?: string; epic?: string } };
    expect(facts.jira?.site).toBe("example.atlassian.net");
  });

  it("[consumer] the pre-publish scan: no file in the tarball holds personal data, a token, or a forbidden path", () => {
    expect(files.length, "every packed file was read from the tar").toBe(packed.length);
    expect(files.length).toBeGreaterThan(300);
    const findings = files.flatMap((f) => scanEntry(f.path.replace(/^package\//, ""), f.data));
    expect(formatFindings(findings)).toEqual([]);
  });
});
