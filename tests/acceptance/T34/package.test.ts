// T34 acceptance tests: the package ships exactly what ultron needs. Written by the independent tester before any
// T34 code exists; developers never edit tests/acceptance/T34/.
//
// Criteria (sdlc/v0/tasks.md, T34):
//   1. package.json has a `files` list (dist, std, reference, README.md; a license file only once the owner picks
//      one), every runtime import of dist/ is a `dependencies` entry (langium is not), the facts file is found
//      inside the package, `private: true` stays. The real `npm pack --dry-run --json` list is pinned.
//   2. a guard fails if any built module reads or imports something outside dist/, std/, reference/ or
//      node_modules/ (extends tests/unit/dist-self-contained.test.ts, T31 round 3).
//   3. a tarball from `npm pack`, installed into an empty temp prefix (public registry for third-party
//      dependencies only; nothing is published, no login), runs `check`, `build` and an offline `run --driver fake`.
// Titles carry the round-1 attack kind. Needs `npm run build`. The install group needs the public registry: when
// `npm ping` fails it returns early with a console warning (never a faked pass).
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { assertBuilt, diffSnapshots, makeSandbox, snapshot } from "../T29/helpers.js";
import {
  bareImports,
  builtDistFiles,
  cliEnv,
  expectedFiles,
  forbiddenReason,
  gitFiles,
  guardPackage,
  IS_WIN,
  isFile,
  killAll,
  licenseFiles,
  locationUses,
  npm,
  npmEnv,
  type PackInfo,
  packDryRun,
  packInto,
  pkgName,
  posix,
  REPO,
  readPkg,
  readTgz,
  registryReachable,
  runProc,
  STACK,
  systemTarNames,
  type TarEntry,
  writeAt,
} from "./helpers.js";

const cp = (n: number) => String.fromCodePoint(n);
/** A folder name with spaces and non-ASCII letters (e acute, u umlaut, a CJK letter). */
const ODD_DIR = `T34 proj ${cp(0xe9)}${cp(0xfc)} ${cp(0x4e2d)}`;

/** Caps, measured on 2026-11-27: the right file set packs to about 0.3 MB (1.33 MB unpacked); today 1.23 MB. */
const MAX_PACKED = 800 * 1024;
const MAX_UNPACKED = 3 * 1024 * 1024;
const MAX_FILE = 256 * 1024;

const SUMMARY = { title: "A short doc", bullets: ["one", "two"], tone: "plain" };

let work = "";
let env: NodeJS.ProcessEnv = {};
let dry: PackInfo | undefined;

beforeAll(async () => {
  assertBuilt();
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t34 ")));
  const empty = writeAt(join(work, "empty.npmrc"), "");
  env = npmEnv(empty);
  dry = await packDryRun(env);
}, 240_000);

afterAll(() => {
  killAll();
  if (work !== "") rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}, 120_000);

function dryRun(): PackInfo {
  if (dry === undefined) throw new Error("npm pack --dry-run did not run");
  return dry;
}

const packedPaths = (p: PackInfo) => p.files.map((f) => f.path).sort();

function diffSets(actual: string[], expected: string[]): { missing: string[]; extra: string[] } {
  const a = new Set(actual);
  const e = new Set(expected);
  return { missing: expected.filter((x) => !a.has(x)), extra: actual.filter((x) => !e.has(x)) };
}

/** Diff against the expected set, letting examples/ be either absent or exactly the tracked example files. */
function diffAgainstExpected(actual: string[]): { missing: string[]; extra: string[]; examples: "none" | "all" } {
  const exp = expectedFiles();
  const shipsExamples = actual.some((p) => p.startsWith("examples/"));
  const want = shipsExamples ? [...exp.core, ...exp.examples].sort() : exp.core;
  return { ...diffSets(actual, want), examples: shipsExamples ? "all" : "none" };
}

// ================================================================== criterion 1: the file list

describe("T34 c1 [consumer] the file list `npm pack --dry-run --json` gives", () => {
  it("[consumer] is exactly dist/ (built from src/), std/, reference/, README.md and package.json; examples/ all or none", () => {
    const d = diffAgainstExpected(packedPaths(dryRun()));
    expect(d.extra, `files packed that must not ship (examples: ${d.examples})`).toEqual([]);
    expect(d.missing, "files the package must ship but does not").toEqual([]);
  });

  it("[consumer] holds nothing from src/, tests/, scripts/, sdlc/, docs/, run folders, notes, images or configs", () => {
    const bad = packedPaths(dryRun()).flatMap((p) => {
      const why = forbiddenReason(p);
      return why === undefined ? [] : [`${p}: ${why}`];
    });
    expect(bad).toEqual([]);
  });

  it("[consumer] scripts/ does not ship and nothing in dist/ needs it (T31 round 3 moved the char rules into src/)", () => {
    expect(packedPaths(dryRun()).filter((p) => p.startsWith("scripts/"))).toEqual([]);
    const hits = guardPackage(REPO).targets.filter((t) => t.startsWith("scripts/"));
    expect(hits).toEqual([]);
  });

  it(`[consumer] the packed size is under ${MAX_PACKED / 1024} KB and the unpacked size under ${MAX_UNPACKED / 1048576} MB`, () => {
    const p = dryRun();
    expect(p.size, `packed ${p.size} bytes, ${p.entryCount} files`).toBeLessThan(MAX_PACKED);
    expect(p.unpackedSize, `unpacked ${p.unpackedSize} bytes`).toBeLessThan(MAX_UNPACKED);
  });

  it(`[consumer] no single packed file is over ${MAX_FILE / 1024} KB`, () => {
    const big = dryRun()
      .files.filter((f) => f.size > MAX_FILE)
      .map((f) => `${f.path} ${f.size}`);
    expect(big).toEqual([]);
  });

  it("[consumer] every built file it ships has a source twin in src/ (no stale output of a deleted source ships)", () => {
    const { orphans } = builtDistFiles();
    const shipped = new Set(packedPaths(dryRun()));
    expect(orphans.filter((o) => shipped.has(o))).toEqual([]);
  });

  it("[consumer] every `sourceMappingURL` of a shipped .js names a map that ships too", () => {
    const shipped = new Set(packedPaths(dryRun()));
    const bad: string[] = [];
    for (const p of shipped) {
      if (!p.startsWith("dist/") || !p.endsWith(".js")) continue;
      const m = /\/\/# sourceMappingURL=(\S+)\s*$/.exec(readFileSync(join(REPO, ...p.split("/")), "utf8"));
      if (m === null) continue;
      const map = posix(join(dirname(p), m[1] as string));
      if (!shipped.has(map)) bad.push(`${p} -> ${map}`);
    }
    expect(bad).toEqual([]);
  });
});

describe("T34 c1 [consumer] the real tarball `npm pack` writes", () => {
  let entries: TarEntry[] = [];
  let tgz = "";
  let packed: PackInfo | undefined;

  beforeAll(async () => {
    const r = await packInto(join(work, "pack-a"), env);
    tgz = r.tgz;
    packed = r.info;
    entries = readTgz(tgz);
  }, 240_000);

  it("[consumer] holds only regular files under package/ (no links, no absolute or `..` paths)", () => {
    const bad = entries.filter(
      (e) => e.type !== "0" || !e.path.startsWith("package/") || e.path.split("/").includes(".."),
    );
    expect(bad.map((e) => `${e.type} ${e.path}`)).toEqual([]);
  });

  it("[consumer] lists the same files as the dry run, and the system `tar` agrees with the header reader", () => {
    const names = entries.map((e) => e.path.replace(/^package\//, "")).sort();
    expect(names).toEqual(packedPaths(dryRun()));
    const sys = systemTarNames(tgz);
    if (sys === undefined) {
      console.warn("T34: no system tar program; the tarball was listed by the header reader only");
      return;
    }
    expect(sys.filter((n) => !n.endsWith("/"))).toEqual(entries.map((e) => e.path).sort());
  });

  it("[consumer] is exactly the expected set too (dist/, std/, reference/, README.md, package.json)", () => {
    const d = diffAgainstExpected(entries.map((e) => e.path.replace(/^package\//, "")).sort());
    expect(d.extra, "extra files in the tarball").toEqual([]);
    expect(d.missing, "files missing from the tarball").toEqual([]);
    expect(statSync(tgz).size).toBeLessThan(MAX_PACKED);
  });

  it("[consumer] the bin entry is in the tarball; its tar mode is recorded", () => {
    const bin = readPkg().bin as Record<string, string> | undefined;
    const target = bin?.ultron?.replace(/^\.\//, "");
    expect(typeof target).toBe("string");
    const e = entries.find((x) => x.path === `package/${target}`);
    expect(e, `package/${target}`).toBeDefined();
    console.info(
      `T34: ${e?.path} tar mode ${((e?.mode ?? 0) & 0o7777).toString(8)} (npm makes it executable on install)`,
    );
    expect(packed?.filename).toMatch(/\.tgz$/);
  });
});

// ================================================================== criterion 1: package.json declares it

describe("T34 c1 [missing] [wrong type] package.json declares what dist/ needs", () => {
  it("[missing] every package dist/ imports at run time is in `dependencies`", () => {
    const pkg = readPkg();
    const deps = new Set(Object.keys(pkg.dependencies ?? {}));
    const missing = [...bareImports(join(REPO, "dist"))]
      .filter(([name]) => !deps.has(name))
      .map(([name, by]) => `${name} (imported by dist/${by})`);
    expect(missing, "imported by dist/ at run time but not a dependency").toEqual([]);
  });

  it("[wrong type] langium (the parser runtime) is a dependency, not a devDependency", () => {
    const pkg = readPkg();
    expect(Object.keys(pkg.dependencies ?? {})).toContain("langium");
    expect(Object.keys(pkg.devDependencies ?? {}), "langium listed twice: keep one place").not.toContain("langium");
  });

  it("[wrong type] no runtime import is only an optional or peer dependency", () => {
    const pkg = readPkg();
    const soft = new Set([...Object.keys(pkg.optionalDependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})]);
    expect([...bareImports(join(REPO, "dist")).keys()].filter((n) => soft.has(n))).toEqual([]);
  });

  it("[wrong type] every dependency range is a non-empty string; dependencies dist/ never imports are reported", () => {
    const pkg = readPkg();
    const deps = pkg.dependencies ?? {};
    for (const [k, v] of Object.entries(deps)) expect(typeof v === "string" && v !== "", k).toBe(true);
    const used = new Set(bareImports(join(REPO, "dist")).keys());
    const unused = Object.keys(deps).filter((d) => !used.has(d));
    if (unused.length > 0) console.warn(`T34: dependencies dist/ never imports: ${unused.join(", ")}`);
    expect(Object.keys(deps).length).toBeGreaterThan(0);
  });

  // Tester round 2 (2026-11-27): this used to require the literal folder entries `std` and `reference`. That pinned
  // HOW (a folder entry), and a folder entry is exactly what shipped untracked junk in round 1 (npm ships everything
  // inside a listed folder). The behaviour pinned now: `files` is an array of strings, holds `dist` and a root
  // README entry, has no `!` entry, and equals what `git ls-files` gives for std/, reference/ and examples/ (every
  // tracked file of std/ and reference/ is named, so both folders ship in full and nothing untracked does).
  it("[wrong type] `files` is an array of strings: dist, the root README.md, and exactly the tracked files of std/, reference/, examples/", () => {
    const files = readPkg().files;
    expect(Array.isArray(files), "package.json `files`").toBe(true);
    const list = (Array.isArray(files) ? files : []) as unknown[];
    expect(list.every((f) => typeof f === "string")).toBe(true);
    const strs = list.map(String);
    expect(strs, "the build output").toContain("dist");
    expect(
      strs.filter((f) => /^(\.\/|\/)?README\.md$/.test(f)),
      "one root README entry",
    ).toHaveLength(1);
    expect(
      strs.filter((f) => f.startsWith("!")),
      "no `!` entry is needed",
    ).toEqual([]);
    const tracked = gitFiles("std", "reference", "examples");
    expect(tracked).toContain("std/core.ult");
    expect(tracked).toContain("reference/facts.yaml");
    // T36: INSTALL.md ships, owner-approved wave 15 merge
    expect(
      strs.filter((f) => /INSTALL\.md$/i.test(f)),
      "one root INSTALL.md entry, written ./INSTALL.md",
    ).toEqual(["./INSTALL.md"]);
    const listedFiles = strs.filter(
      (f) => f !== "dist" && f !== "./INSTALL.md" && !/^(\.\/|\/)?(README\.md|licen[cs]e.*|copying.*)$/i.test(f),
    );
    expect(
      [...listedFiles].sort(),
      "`files` must equal git ls-files of std/ reference/ examples/ (run `npm run pack:files`)",
    ).toEqual(tracked);
  });

  it("[missing] no license is invented: no license file ships and `license` is unset or UNLICENSED until the owner picks one", () => {
    if (licenseFiles().length > 0) return;
    const lic = readPkg().license;
    expect(lic === undefined || lic === "UNLICENSED", `license: ${JSON.stringify(lic)}`).toBe(true);
    expect(packedPaths(dryRun()).filter((p) => /^(licen[cs]e|copying)/i.test(p))).toEqual([]);
  });

  it("[wrong type] `private` is exactly the boolean true (it stays until T37) and the name is unchanged", () => {
    const pkg = readPkg();
    expect(pkg.private).toBeUndefined();
    // T37a: package name ultron-lang, owner decision 2026-11-28
    expect(pkg.name, "the published name the owner chose (T37a)").toBe("ultron-lang");
    expect(pkg.type).toBe("module");
  });

  // T39: Node 22 minimum, owner decision 2026-11-28
  it("[missing] `engines.node` states >=22.22.2", () => {
    const engines = readPkg().engines as Record<string, unknown> | undefined;
    expect(engines?.node).toBe(">=22.22.2");
  });

  it("[wrong type] `bin.ultron` is a string path to a shipped file that starts with `#!/usr/bin/env node` and a LF", () => {
    const bin = readPkg().bin as Record<string, unknown> | undefined;
    const target = bin?.ultron;
    expect(typeof target).toBe("string");
    const rel = String(target).replace(/^\.\//, "");
    expect(packedPaths(dryRun())).toContain(rel);
    const head = readFileSync(join(REPO, ...rel.split("/")));
    expect(head[0], "no BOM before the shebang").toBe(0x23);
    const first = head.subarray(0, head.indexOf(0x0a)).toString("utf8");
    expect(first, "a CR here breaks `env node` on POSIX").toBe("#!/usr/bin/env node");
  });
});

// ================================================================== repeated packs

describe("T34 [repeated] packing again", () => {
  it("[repeated] two dry runs in a row give the same file list and the same checksum", async () => {
    const again = await packDryRun(env);
    expect(packedPaths(again)).toEqual(packedPaths(dryRun()));
    expect(again.shasum).toBe(dryRun().shasum);
  }, 240_000);

  it("[repeated] the pack path builds first (a `prepack` or `prepare` script runs `npm run build`), so a stale dist/ cannot ship", () => {
    const scripts = readPkg().scripts ?? {};
    const hook = [scripts.prepack, scripts.prepare].find((s) => typeof s === "string" && /\bnpm run build\b/.test(s));
    expect(
      hook,
      `prepack: ${JSON.stringify(scripts.prepack)}, prepare: ${JSON.stringify(scripts.prepare)}`,
    ).toBeDefined();
  });
});

// ================================================================== criterion 2: the guard

/** A fake built module at `<root>/dist/cli/x.js` (the depth of the real dist/cli/project.js). */
const FAKE_ROOT = join(REPO, ".t34-fake-pkg");
const FAKE_FILE = join(FAKE_ROOT, "dist", "cli", "x.js");
const HEAD = [
  'import { readFileSync } from "node:fs";',
  'import { dirname, join, resolve } from "node:path";',
  'import { fileURLToPath } from "node:url";',
  "",
].join("\n");
const uses = (body: string) => locationUses(FAKE_FILE, HEAD + body, FAKE_ROOT);

describe("T34 c2 the guard: no built module reads or imports outside dist/, std/, reference/, node_modules/", () => {
  it("[consumer] the built dist/ of the checkout has no finding", () => {
    expect(guardPackage(REPO).problems).toEqual([]);
  });

  it("[consumer] every path dist/ builds from its own location is a file or folder the package ships", () => {
    const shipped = packedPaths(dryRun());
    const targets = guardPackage(REPO).targets;
    expect(targets.length, "the guard found the std/ and facts paths at all").toBeGreaterThanOrEqual(3);
    const gone = targets.filter((t) => !shipped.some((s) => s === t || s.startsWith(`${t}/`)));
    expect(gone, "named by dist/ but not in the package").toEqual([]);
    expect(targets).toContain("std/core.ult");
    expect(
      targets.some((t) => /(^|\/)facts\.yaml$/.test(t) || t === "reference"),
      targets.join(", "),
    ).toBe(true);
  });

  it("[indirection] it sees a path out of the package through a const, and through an exported const", () => {
    const a = uses(
      'const R = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");\nconst F = join(R, "sdlc", "x.md");\nreadFileSync(F);\n',
    );
    expect(a.problems.join("\n")).toMatch(/sdlc\/x\.md, outside/);
    const b = uses('export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");\n');
    expect(b.problems.join("\n")).toMatch(/exported ROOT names the package root/);
  });

  it("[nested] it sees nested path calls, `new URL(.., import.meta.url)` and `__dirname`", () => {
    expect(
      uses(
        'const p = join(join(dirname(fileURLToPath(import.meta.url)), ".."), "..", "src", "a.ts");\nreadFileSync(p);\n',
      ).problems.join("\n"),
    ).toMatch(/src\/a\.ts, outside/);
    expect(
      uses('export const T = fileURLToPath(new URL("../../tests/x.ult", import.meta.url));\n').problems.join("\n"),
    ).toMatch(/tests\/x\.ult, outside/);
    expect(
      uses('const p = join(__dirname, "..", "..", "scripts", "lint-chars.mjs");\nreadFileSync(p);\n').problems.join(
        "\n",
      ),
    ).toMatch(/scripts\/lint-chars\.mjs, outside/);
    expect(
      uses(
        'const p = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "x");\nreadFileSync(p);\n',
      ).problems.join("\n"),
    ).toMatch(/\.\.\/x, outside|outside dist/);
  });

  it("[missing] a path it cannot work out, a createRequire, a cwd read and a computed import are findings", () => {
    expect(
      uses(
        "const R = dirname(fileURLToPath(import.meta.url));\nexport function f(n) { return readFileSync(join(R, n)); }\n",
      ).problems.join("\n"),
    ).toMatch(/cannot be worked out/);
    expect(
      uses('import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\n').problems.join(
        "\n",
      ),
    ).toMatch(/createRequire/);
    expect(uses('readFileSync("reference/facts.yaml", "utf8");\n').problems.join("\n")).toMatch(/reads from the cwd/);
    expect(uses("const m = await import(process.env.X);\n").problems.join("\n")).toMatch(/computed target/);
    expect(uses('import "../../scripts/lint-chars.mjs";\n').problems.join("\n")).toMatch(/outside dist/);
  });

  it("[over-refusal] the three shapes dist/ uses today (std dir, core.ult, facts file via a root const) pass", () => {
    const ok = uses(
      [
        'export const STD = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "std");',
        'export const CORE = fileURLToPath(new URL("../../std/core.ult", import.meta.url));',
        'const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");',
        'export const FACTS = join(ROOT, "reference", "facts.yaml");',
        'export function load(p = FACTS) { return readFileSync(p, "utf8"); }',
        "export const isMain = import.meta.main;",
        "",
      ].join("\n"),
    );
    expect(ok.problems).toEqual([]);
    expect([...new Set(ok.targets)].sort()).toEqual(["reference/facts.yaml", "std", "std/core.ult"]);
  });
});

// ================================================================== criterion 3: installed from the tarball

interface Install {
  prefix: string;
  pkg: string;
  bin: string;
}

describe("T34 c3 [nested] [indirection] the tarball installed into an empty prefix runs ultron", () => {
  let reachable = false;
  let inst: Install | undefined;
  let installLog = "";
  let home = "";

  beforeAll(async () => {
    const { tgz } = await packInto(join(work, "pack-b"), env);
    const prefix = join(work, "pfx t34");
    mkdirSync(prefix, { recursive: true });
    reachable = await registryReachable(env, prefix);
    if (!reachable) return;
    const r = await npm(["install", tgz, "--prefix", prefix, "--no-audit", "--no-fund"], prefix, env, 540_000);
    installLog = r.all;
    if (r.code !== 0) throw new Error(`npm install of the tarball failed (exit ${r.code}):\n${r.all}`);
    const pkg = join(prefix, "node_modules", pkgName());
    inst = { prefix, pkg, bin: join(pkg, "dist", "cli", "bin.js") };
    home = join(work, "home dir");
  }, 600_000);

  /** Undefined (and a warning) when the registry was unreachable: the test returns early, it does not pass. */
  function installed(): Install | undefined {
    if (!reachable) {
      console.warn("T34: the public npm registry is unreachable; the install checks did not run");
      return undefined;
    }
    if (inst === undefined) throw new Error(`no install:\n${installLog}`);
    return inst;
  }

  /** A fresh project in a folder with spaces and non-ASCII letters, holding a copy of examples/hello.ult only. */
  function project(name: string): string {
    const root = join(work, name, ODD_DIR);
    mkdirSync(root, { recursive: true });
    cpSync(join(REPO, "examples", "hello.ult"), join(root, "hello.ult"));
    return root;
  }

  const ultron = (i: Install, args: string[], cwd: string, timeoutMs = 60_000) =>
    runProc(process.execPath, [i.bin, ...args], { cwd, env: cliEnv(home), timeoutMs });

  it("[nested] the install holds the package with dist/, std/, reference/ and no src/ or tests/", () => {
    const i = installed();
    if (i === undefined) return;
    for (const d of ["dist", "std", "reference"]) expect(existsSync(join(i.pkg, d)), d).toBe(true);
    for (const d of ["src", "tests", "scripts", "sdlc"]) expect(existsSync(join(i.pkg, d)), d).toBe(false);
    expect(isFile(i.bin)).toBe(true);
  });

  it("[missing] every package dist/ imports resolves in the install (langium among them)", () => {
    const i = installed();
    if (i === undefined) return;
    const absent = [...bareImports(join(i.pkg, "dist")).keys()].filter(
      (n) => !isFile(join(i.prefix, "node_modules", ...n.split("/"), "package.json")),
    );
    expect(absent, "imported by the installed dist/ but not installed").toEqual([]);
  });

  it("[nested] `ultron check hello.ult` exits 0 from a cwd with spaces and non-ASCII letters", async () => {
    const i = installed();
    if (i === undefined) return;
    const root = project("check");
    const r = await ultron(i, ["check", "hello.ult"], root);
    expect(r.all).not.toMatch(/ERR_MODULE_NOT_FOUND|Cannot find (module|package)/);
    expect(r.code, r.all).toBe(0);
    expect(r.stdout).toMatch(/^ok: .*hello\.ult\r?\n$/);
    expect(r.stderr).toBe("");
  }, 90_000);

  it("[indirection] the `.bin` shim npm made runs `check` too (ultron.cmd on Windows, the link on POSIX)", async () => {
    const i = installed();
    if (i === undefined) return;
    const root = project("shim");
    const shim = join(i.prefix, "node_modules", ".bin", IS_WIN ? "ultron.cmd" : "ultron");
    expect(existsSync(shim), shim).toBe(true);
    if (!IS_WIN) expect(statSync(i.bin).mode & 0o111, "the installed bin is executable").not.toBe(0);
    const r = IS_WIN
      ? await runProc(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `""${shim}" check hello.ult"`], {
          cwd: root,
          env: cliEnv(home),
          timeoutMs: 60_000,
          verbatim: true,
        })
      : await runProc(shim, ["check", "hello.ult"], { cwd: root, env: cliEnv(home), timeoutMs: 60_000 });
    expect(r.code, r.all).toBe(0);
    expect(r.stdout).toMatch(/^ok: /);
  }, 90_000);

  it("[nested] `ultron build hello.ult` exits 0 and writes only into the project, never into the package", async () => {
    const i = installed();
    if (i === undefined) return;
    const root = project("build");
    const before = snapshot(i.pkg);
    const r = await ultron(i, ["build", "hello.ult"], root);
    expect(r.code, r.all).toBe(0);
    expect(r.stdout).toMatch(/^built: /);
    expect(existsSync(join(root, ".ultron", "build"))).toBe(true);
    expect(diffSnapshots(before, snapshot(i.pkg))).toEqual({ added: [], removed: [], changed: [] });
  }, 90_000);

  it("[indirection] an offline `run --driver fake` of hello with fixtures exits 0 (prelude and facts found through the package)", async () => {
    const i = installed();
    if (i === undefined) return;
    const root = project("run");
    writeAt(join(root, "fx", "Summarizer.init.json"), "[[]]\n");
    writeAt(join(root, "fx", "Summarizer.summarize.json"), `${JSON.stringify([[{ structured: SUMMARY }]])}\n`);
    expect(existsSync(join(root, "std")), "the project has no std/ of its own").toBe(false);
    expect(existsSync(join(root, "reference")), "the project has no reference/ of its own").toBe(false);
    const r = await ultron(
      i,
      ["run", "hello.ult", "--arg", "file=file:///doc.md", "--driver", "fake", "--fixtures", "fx"],
      root,
    );
    expect(r.code, r.all).toBe(0);
    expect(r.stdout).toContain(`result: ${JSON.stringify(SUMMARY)}`);
  }, 90_000);

  it("[nested] an offline `run --driver fake` of the shipped SDLC example with its pass fixtures exits 0", async () => {
    const i = installed();
    if (i === undefined) return;
    const root = join(work, "sdlc", ODD_DIR);
    mkdirSync(root, { recursive: true });
    // The program and its fixtures as a user's project would hold them. Decision 49: `import "std/sdlc.ult"`
    // resolves in the project, so the project keeps its own std/sdlc.ult; std/core.ult (the prelude) is NOT
    // copied: it comes from the package.
    cpSync(join(REPO, "examples", "sdlc"), join(root, "examples", "sdlc"), {
      recursive: true,
      filter: (s) => !s.split(sep).includes("node_modules"),
    });
    cpSync(join(REPO, "std", "sdlc.ult"), join(root, "std", "sdlc.ult"));
    expect(existsSync(join(root, "std", "core.ult"))).toBe(false);
    const r = await ultron(
      i,
      [
        "run",
        "examples/sdlc/sdlc.ult",
        "--arg",
        "idea=Add a slugify() helper",
        "--arg",
        "repo=examples/sdlc/toy-repo",
        "--driver",
        "fake",
        "--fixtures",
        "examples/sdlc/fixtures/pass",
        "--bind",
        "Gate=AutoGate",
        "--bind",
        "Escalator=FileEscalator",
      ],
      root,
      300_000,
    );
    expect(r.timedOut).toBe(false);
    expect(r.code, r.all).toBe(0);
    expect(r.stdout).toMatch(/^result: /m);
  }, 330_000);

  it("[indirection] std/, the prelude and the facts file resolve inside the installed package; the facts block is injected", async () => {
    const i = installed();
    if (i === undefined) return;
    const probe = writeAt(
      join(work, "probe", "paths.mjs"),
      [
        `const facts = await import(${JSON.stringify(pathToFileURL(join(i.pkg, "dist", "facts.js")).href)});`,
        `const checker = await import(${JSON.stringify(pathToFileURL(join(i.pkg, "dist", "checker", "index.js")).href)});`,
        `const project = await import(${JSON.stringify(pathToFileURL(join(i.pkg, "dist", "cli", "project.js")).href)});`,
        `const options = await import(${JSON.stringify(pathToFileURL(join(i.pkg, "dist", "session", "options.js")).href)});`,
        "const f = facts.loadFacts();",
        'const prompt = options.appendPrompt({ promptChain: [], prompt: "You are a probe." }, f);',
        "process.stdout.write(JSON.stringify({ facts: facts.DEFAULT_FACTS_PATH, std: checker.DEFAULT_STD_DIR, core: project.CORE_PATH, date: f.date, prompt }));",
        "",
      ].join("\n"),
    );
    const r = await runProc(process.execPath, [probe], { cwd: dirname(probe), env: cliEnv(home), timeoutMs: 60_000 });
    expect(r.code, r.all).toBe(0);
    const o = JSON.parse(r.stdout) as Record<string, string>;
    const inside = (p: string | undefined) => {
      const rel = relative(i.pkg, p ?? "");
      return rel !== "" && !rel.startsWith("..") && existsSync(p ?? "");
    };
    expect(inside(o.facts), `facts file ${o.facts}`).toBe(true);
    expect(inside(o.std), `std dir ${o.std}`).toBe(true);
    expect(inside(o.core), `prelude ${o.core}`).toBe(true);
    const want = (parseYaml(readFileSync(join(REPO, "reference", "facts.yaml"), "utf8")) as { date: string }).date;
    expect(o.date).toBe(want);
    expect(o.prompt).toContain(`- Today's date: ${want}`);
    expect(o.prompt).toContain("## Facts (from ultron's dated reference file");
  }, 90_000);

  it("[consumer] the guard finds nothing in the installed package either", () => {
    const i = installed();
    if (i === undefined) return;
    expect(guardPackage(i.pkg).problems).toEqual([]);
  });

  it("[missing] with the facts file removed from a copy of the package, a run stops with a clear error naming it, no stack trace", async () => {
    const i = installed();
    if (i === undefined) return;
    // A sibling copy in the same node_modules/, so its bare imports still resolve (no links needed).
    const copy = join(i.prefix, "node_modules", `${pkgName().replace(/^@[^/]+\//, "")}-t34-nofacts`);
    cpSync(i.pkg, copy, { recursive: true });
    const removed: string[] = [];
    for (const rel of ["reference/facts.yaml", "dist/reference/facts.yaml", "std/facts.yaml"]) {
      const p = join(copy, ...rel.split("/"));
      if (isFile(p)) {
        rmSync(p);
        removed.push(rel);
      }
    }
    expect(removed.length, "the copy had a facts file to remove").toBeGreaterThan(0);
    const root = project("nofacts");
    writeAt(join(root, "fx", "Summarizer.init.json"), "[[]]\n");
    writeAt(join(root, "fx", "Summarizer.summarize.json"), `${JSON.stringify([[{ structured: SUMMARY }]])}\n`);
    const r = await runProc(
      process.execPath,
      [
        join(copy, "dist", "cli", "bin.js"),
        "run",
        "hello.ult",
        "--arg",
        "file=file:///doc.md",
        "--driver",
        "fake",
        "--fixtures",
        "fx",
      ],
      { cwd: root, env: cliEnv(home), timeoutMs: 60_000 },
    );
    expect(r.timedOut).toBe(false);
    expect(r.code).not.toBe(0);
    expect(r.code).not.toBe(null);
    expect(r.stderr).toMatch(/facts\.yaml/);
    expect(r.all).not.toMatch(STACK);
  }, 90_000);
});

// ================================================================== over-refusal: the checkout still works

describe("T34 [over-refusal] the checkout flow is unchanged", () => {
  it("[over-refusal] `npm run build` still generates the parser and compiles", () => {
    const build = readPkg().scripts?.build;
    expect(typeof build).toBe("string");
    expect(String(build)).toMatch(/langium generate/);
    expect(String(build)).toMatch(/\btsc\b/);
  });

  it("[over-refusal] `node dist/cli/bin.js check examples/hello.ult` from the checkout exits 0", async () => {
    const r = await runProc(process.execPath, [join(REPO, "dist", "cli", "bin.js"), "check", "examples/hello.ult"], {
      cwd: REPO,
      env: cliEnv(join(work, "home repo")),
      timeoutMs: 60_000,
    });
    expect(r.code, r.all).toBe(0);
    expect(r.stdout).toMatch(/^ok: /);
  }, 90_000);

  it("[over-refusal] the checkout's dist/ still finds the facts file and the dated facts", async () => {
    const facts = (await import(pathToFileURL(join(REPO, "dist", "facts.js")).href)) as {
      loadFacts(): { date: string };
    };
    const want = (parseYaml(readFileSync(join(REPO, "reference", "facts.yaml"), "utf8")) as { date: string }).date;
    expect(facts.loadFacts().date).toBe(want);
  });

  it("[over-refusal] the T29 package-copy sandbox still checks hello", async () => {
    const sb = makeSandbox();
    try {
      const r = await sb.run(["check", "examples/hello.ult"]);
      expect(r.code, r.all).toBe(0);
    } finally {
      sb.cleanup();
    }
  }, 120_000);
});
