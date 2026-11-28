// T34 developer unit tests: what package.json declares matches what the built dist/ needs, and the facts file is
// found inside a package layout (or a missing one is a clear error).
//   1. the `dependencies` set is exactly the set of packages dist/ imports (no runtime import is a devDependency,
//      no dependency is dead weight);
//   2. the `files` allow list names dist, the root README and tracked files of std/, reference/ and examples/ only
//      (round 2: no folder entry, no `!` entry; the exact list and the pack checks are in t34-pack-files.test.ts);
//   3. (moved to t34-pack-files.test.ts: prepack builds a fresh dist/ and keeps the old one on a failed build);
//   4. in a copy of the package (the T29 sandbox, plus reference/), DEFAULT_FACTS_PATH is the copy's own facts file;
//   5. without the facts file, loadFacts and a CLI run stop with one clear line naming it, no stack trace.
// Needs `npm run build`. Offline: no npm command is run here.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadFacts } from "../../src/facts.js";
import { assertBuilt, killAll, makeSandbox, REPO, type Sandbox } from "../acceptance/T29/helpers.js";

interface Pkg {
  files?: unknown;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const pkg = (): Pkg => JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as Pkg;
const STACK = /^\s+at .+\(|^\s+at (file|node):|node:internal\//m;

function jsUnder(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) jsUnder(full, out);
    else if (e.isFile() && e.name.endsWith(".js")) out.push(full);
  }
  return out;
}

/** Bare package names the built dist/ imports (static, export-from and string `import()`), built-ins left out. */
function distPackages(): string[] {
  const names = new Set<string>();
  for (const file of jsUnder(join(REPO, "dist"))) {
    const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS);
    const add = (spec: string) => {
      if (spec.startsWith(".") || isAbsolute(spec) || spec.startsWith("node:") || /^file:/i.test(spec)) return;
      names.add(
        spec
          .split("/")
          .slice(0, spec.startsWith("@") ? 2 : 1)
          .join("/"),
      );
    };
    const visit = (n: ts.Node): void => {
      if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier !== undefined) {
        if (ts.isStringLiteralLike(n.moduleSpecifier)) add(n.moduleSpecifier.text);
      } else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const a = n.arguments[0];
        if (a !== undefined && ts.isStringLiteralLike(a)) add(a.text);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return [...names].sort();
}

describe("T34 unit: package.json declares exactly what dist/ needs", () => {
  beforeAll(() => assertBuilt());

  it("`dependencies` is exactly the set of packages the built dist/ imports", () => {
    expect(Object.keys(pkg().dependencies ?? {}).sort()).toEqual(distPackages());
  });

  it("no package dist/ imports is (also) a devDependency", () => {
    const dev = new Set(Object.keys(pkg().devDependencies ?? {}));
    expect(distPackages().filter((n) => dev.has(n))).toEqual([]);
  });
});

describe("T34 unit: the `files` allow list (round 2: every tracked file by name; see t34-pack-files.test.ts)", () => {
  const files = (): string[] => {
    const f = pkg().files;
    expect(Array.isArray(f), "package.json `files`").toBe(true);
    return (f as unknown[]).map(String);
  };

  it("names dist and the root README; every other entry is a file under std/, reference/ or examples/ that exists", () => {
    const [dist, readme, ...afterReadme] = files();
    expect([dist, readme]).toEqual(["dist", "./README.md"]);
    // T36: INSTALL.md ships, owner-approved wave 15 merge (exactly one ./INSTALL.md root entry, and the file exists)
    expect(afterReadme.filter((f) => /INSTALL\.md$/i.test(f))).toEqual(["./INSTALL.md"]);
    expect(statSync(join(REPO, "INSTALL.md")).isFile()).toBe(true);
    // T37a: LICENSE ships, owner decision 2026-11-28 (exactly one ./LICENSE root entry, and the file exists)
    expect(afterReadme.filter((f) => /licen[cs]e|copying/i.test(f))).toEqual(["./LICENSE"]);
    expect(statSync(join(REPO, "LICENSE")).isFile()).toBe(true);
    const rest = afterReadme.filter((f) => f !== "./INSTALL.md" && f !== "./LICENSE");
    expect(rest.length).toBeGreaterThan(10);
    for (const entry of rest) {
      expect(entry, entry).toMatch(/^(std|reference|examples)\/./);
      expect(statSync(join(REPO, ...entry.split("/"))).isFile(), `${entry} is a file, not a folder`).toBe(true);
    }
  });

  it("never names sources, tests, dev scripts, SDLC records, docs, configs or a license, and has no `!` entry", () => {
    // T37a: the MIT LICENSE ships as the one rooted entry ./LICENSE (owner decision 2026-11-28); any other
    // license-like entry is still refused.
    expect(files().filter((f) => f === "./LICENSE").length).toBeLessThanOrEqual(1);
    const bad = files().filter(
      (f) =>
        f !== "./LICENSE" &&
        /^!|^(\.\/)?(src|tests|scripts|sdlc|docs|node_modules|\.agents|\.ultron)(\/|$)|^(\.\/)?(CLAUDE\.md|biome\.json|tsconfig.*|vitest\.config\.ts|langium-config\.json|package-lock\.json)$|^(\.\/)?licen[cs]e/i.test(
          f,
        ),
    );
    expect(bad).toEqual([]);
  });
});

describe("T34 unit: loadFacts reports a missing or unreadable facts file clearly", () => {
  let tmp = "";
  beforeAll(() => {
    tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t34 unit ")));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it("a missing file: one message naming the path and reference/facts.yaml, not Node's raw ENOENT text", () => {
    const missing = join(tmp, "nope", "facts.yaml");
    // The errno code stays, before the path (T31 verify3 pins `ENOENT ... reference/facts.yaml`).
    expect(() => loadFacts(missing)).toThrow(`the facts file is missing (ENOENT): ${missing}`);
    expect(() => loadFacts(missing)).toThrow(/reference\/facts\.yaml in its package/);
    expect(() => loadFacts(missing)).not.toThrow(/no such file or directory/);
  });

  it("a folder in its place: `cannot be read`, naming the path", () => {
    expect(() => loadFacts(tmp)).toThrow(`the facts file cannot be read (EISDIR): ${tmp}`);
  });
});

describe("T34 unit: the facts file in a copy of the package", () => {
  let sb: Sandbox;
  beforeAll(() => {
    sb = makeSandbox();
  }, 120_000);
  afterAll(() => {
    killAll();
    sb?.cleanup();
  }, 60_000);

  const fixtures = (dir: string) => {
    sb.write(`${dir}/Summarizer.init.json`, "[[]]\n");
    sb.write(
      `${dir}/Summarizer.summarize.json`,
      `${JSON.stringify([[{ structured: { title: "t", bullets: ["a"], tone: "plain" } }]])}\n`,
    );
  };
  const runHello = (fx: string) =>
    sb.run(["run", "examples/hello.ult", "--arg", "file=file:///doc.md", "--driver", "fake", "--fixtures", fx]);

  it("without reference/: a fake run stops with exit 1 and one `error:` line naming the facts file, no stack", async () => {
    fixtures("fx-a");
    const r = await runHello("fx-a");
    expect(r.code, r.all).toBe(1);
    const errors = r.stderr.split(/\r?\n/).filter((l) => l !== "");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`the facts file is missing (ENOENT): ${join(sb.root, "reference", "facts.yaml")}`);
    expect(r.all).not.toMatch(STACK);
    expect(r.all).not.toMatch(/no such file or directory/);
  }, 90_000);

  it("with reference/facts.yaml copied in: DEFAULT_FACTS_PATH is the copy's own file and the same run exits 0", async () => {
    const facts = sb.write("reference/facts.yaml", readFileSync(join(REPO, "reference", "facts.yaml"), "utf8"));
    const probe = sb.write(
      "probe-facts.mjs",
      [
        `const m = await import(${JSON.stringify(pathToFileURL(join(sb.root, "dist", "facts.js")).href)});`,
        "process.stdout.write(JSON.stringify({ path: m.DEFAULT_FACTS_PATH, date: m.loadFacts().date }));",
        "",
      ].join("\n"),
    );
    const r = spawnSync(process.execPath, [probe], { cwd: tmpdir(), encoding: "utf8", timeout: 60_000 });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    const o = JSON.parse(r.stdout) as { path: string; date: string };
    expect(o.path).toBe(facts);
    expect(o.date).toBe(loadFacts().date);
    fixtures("fx-b");
    const run = await runHello("fx-b");
    expect(run.code, run.all).toBe(0);
  }, 90_000);
});
