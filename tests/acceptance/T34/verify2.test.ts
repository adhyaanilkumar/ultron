// T34 tester round 2 VERIFY (independent tester, never the developer). Attacks the round 2 design: package.json
// `files` is generated from `git ls-files` (`npm run pack:files`), `prepack` checks the list against git, builds a
// fresh dist/ (the old one kept aside in .dist-prepack-backup) and compares npm's own pack list with the expected set.
//
// The rule the consumer sees: the tarball is exactly the tracked files of std/, reference/ and examples/, a fresh
// build of dist/, README.md and package.json. Nothing untracked ships, nothing tracked is missing, and when that
// cannot hold the pack refuses by file name and says what to do.
//
// Every probe works in a scratch COPY under the OS temp folder (some made git work trees with `git init`; the
// checkout's own files and git index are never written). A fake build script stands in for `npm run build` in the
// copies, so the prepack logic is exercised without tsc. Titles carry the attack kind. Needs `npm run build`. The
// install probe needs the public registry or the npm cache: when neither works it returns early with a console
// warning, never a fake pass. Nothing is published; no login; the npm user config is an empty file.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertBuilt } from "../T29/helpers.js";
import {
  filesUnder,
  gitFiles,
  IS_WIN,
  isFile,
  killAll,
  npm,
  npmEnv,
  type PackInfo,
  parsePackJson,
  posix,
  REPO,
  readPkg,
  readTgz,
  registryReachable,
  writeAt,
} from "./helpers.js";

const cp = (n: number) => String.fromCodePoint(n);
const ODD = `T34 v2 ${cp(0xe9)}${cp(0xfc)} ${cp(0x4e2d)}`;
const nfc = (s: string) => s.normalize("NFC");

let work = "";
let env: NodeJS.ProcessEnv = {};
const held: ChildProcess[] = [];

beforeAll(() => {
  assertBuilt();
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t34v2 ")));
  env = npmEnv(writeAt(join(work, "empty.npmrc"), ""));
}, 60_000);

afterAll(() => {
  for (const c of held) killTree(c);
  killAll();
  if (work !== "") rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}, 180_000);

function killTree(c: ChildProcess): void {
  if (c.pid === undefined || c.exitCode !== null) return;
  if (IS_WIN) spawnSync("taskkill", ["/pid", String(c.pid), "/T", "/F"], { windowsHide: true });
  else {
    try {
      process.kill(-c.pid, "SIGKILL");
    } catch {
      c.kill("SIGKILL");
    }
  }
}

function git(root: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", root, "-c", "core.autocrlf=false", ...args], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

/** The checkout's tracked files (working-tree content) and its built dist/ copied to `dest`; no git. */
function copyTracked(dest: string, withDist = true): string {
  for (const rel of gitFiles()) {
    const from = join(REPO, ...rel.split("/"));
    if (!isFile(from)) continue;
    const to = join(dest, ...rel.split("/"));
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to);
  }
  if (withDist) cpSync(join(REPO, "dist"), join(dest, "dist"), { recursive: true, filter: () => true });
  return dest;
}

/** A tracked copy made a git work tree of its own: `git init` and `git add -A` (dist/ stays ignored). */
function gitCopy(name: string, withDist = true): string {
  const root = copyTracked(join(work, name), withDist);
  git(root, "init", "-q");
  git(root, "add", "-A");
  return root;
}

const plant = (root: string, rel: string, data = "x\n") => {
  writeAt(join(root, ...rel.split("/")), data);
  return rel;
};

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** `node <root>/scripts/pack-files.mjs <args>` in `root` (the script finds its package from its own location). */
function script(root: string, args: string[], extra: NodeJS.ProcessEnv = {}, path?: string): Run {
  const e = { ...env, ...extra };
  if (path !== undefined) {
    for (const k of Object.keys(e)) if (k.toLowerCase() === "path") delete e[k];
    e.PATH = path;
  }
  const r = spawnSync(process.execPath, [join(root, "scripts", "pack-files.mjs"), ...args], {
    cwd: root,
    env: e,
    encoding: "utf8",
    windowsHide: true,
    timeout: 300_000,
  });
  return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

const dryRunIn = async (root: string, extraArgs: string[] = ["--ignore-scripts"]): Promise<PackInfo> =>
  parsePackJson(await npm(["pack", "--dry-run", "--json", ...extraArgs], root, env, 300_000));

const paths = (p: PackInfo) => p.files.map((f) => nfc(f.path)).sort();

/** The fake build: writes dist/ files and prints to stdout; T34_FAKE=fail writes a partial file and exits 3,
 * T34_FAKE=slow writes a partial file and then waits (to be killed). */
const FAKE_BUILD = [
  'import { mkdirSync, writeFileSync } from "node:fs";',
  "const mode = process.env.T34_FAKE ?? 'ok';",
  "mkdirSync('dist/cli', { recursive: true });",
  "process.stdout.write('FAKE BUILD LOG ON STDOUT\\n');",
  "if (mode === 'fail') { writeFileSync('dist/partial.js', 'half\\n'); process.exit(3); }",
  "if (mode === 'slow') { writeFileSync('dist/partial.js', 'half\\n'); setTimeout(() => {}, 120000); }",
  "else { writeFileSync('dist/cli/bin.js', '#!/usr/bin/env node\\nexport const fresh = 2;\\n'); writeFileSync('dist/fresh.js', 'export const fresh = 1;\\n'); }",
  "",
].join("\n");

/** Points `npm run build` of a copy at the fake build (only `scripts.build` changes; `files` is untouched). */
function useFakeBuild(root: string): void {
  writeFileSync(join(root, "fakebuild.mjs"), FAKE_BUILD);
  const file = join(root, "package.json");
  const pkg = JSON.parse(readFileSync(file, "utf8")) as { scripts: Record<string, string> };
  pkg.scripts.build = "node fakebuild.mjs";
  writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
}

function treeHash(dir: string): string[] {
  return filesUnder(dir)
    .map((f) => `${posix(relative(dir, f))}:${readFileSync(f).toString("base64")}`)
    .sort();
}

// ================================================================== the equality rule in the checkout

describe("T34 v2 [consumer] the equality rule, read from the checkout", () => {
  it("[consumer] `files` is exactly dist, ./README.md, then every tracked file of examples/, reference/, std/ in code-unit order", () => {
    const tracked = gitFiles("std", "reference", "examples");
    const rootLicense = gitFiles()
      .filter((f) => !f.includes("/") && /^(licen[cs]e|copying)(\.[^/]*)?$/i.test(f))
      .map((f) => `./${f}`);
    // T36: INSTALL.md ships, owner-approved wave 15 merge (a tracked root extra, sorted with any license file)
    const rootExtras = [...rootLicense, "./INSTALL.md"].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(readPkg().files).toEqual(["dist", "./README.md", ...rootExtras, ...tracked]);
  });

  it("[consumer] outside dist/, the scripts-off pack list of the checkout is exactly the tracked files + README.md + package.json", async () => {
    const list = paths(await dryRunIn(REPO)).filter((p) => !p.startsWith("dist/"));
    // T36: INSTALL.md ships, owner-approved wave 15 merge
    // T37a: LICENSE ships, owner decision 2026-11-28
    const want = [...gitFiles("std", "reference", "examples"), "README.md", "INSTALL.md", "LICENSE", "package.json"]
      .map(nfc)
      .sort();
    expect(list).toEqual(want);
  }, 300_000);

  it("[over-refusal] `npm run pack:check` passes in the checkout and writes nothing on stdout", () => {
    const r = script(REPO, ["check"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/pack:check: ok: \d+ files/);
  });
});

// ================================================================== drift between the list and git

describe("T34 v2 [missing] [repeated] the list drifts from git: the pack refuses by name", () => {
  let root = "";
  beforeAll(() => {
    root = gitCopy("drift");
  }, 300_000);

  it("[missing] a tracked file added under examples/ without `npm run pack:files`: check and prepack exit 1 naming it and the fix; stdout stays empty", async () => {
    plant(root, "examples/added-later.ult", "agent A {}\n");
    git(root, "add", "examples/added-later.ult");
    try {
      const c = script(root, ["check"]);
      expect(c.code).toBe(1);
      expect(c.stdout).toBe("");
      expect(c.stderr).toMatch(/tracked but not listed \(1\): examples\/added-later\.ult/);
      expect(c.stderr).toContain("npm run pack:files");
      const p = await npm(["pack", "--dry-run", "--json"], root, env, 300_000);
      expect(p.code).not.toBe(0);
      expect(p.stderr).toMatch(/prepack: [^\n]*does not match git ls-files/);
      expect(p.stderr).toContain("examples/added-later.ult");
    } finally {
      git(root, "rm", "-q", "--cached", "examples/added-later.ult");
      rmSync(join(root, "examples", "added-later.ult"));
    }
  }, 300_000);

  it("[missing] a tracked file removed from git: check exits 1 naming it as listed but not tracked", () => {
    git(root, "rm", "-q", "--cached", "examples/reviewers.ult");
    try {
      const c = script(root, ["check"]);
      expect(c.code).toBe(1);
      expect(c.stderr).toMatch(/listed but not tracked \(1\): examples\/reviewers\.ult/);
      expect(c.stderr).toContain("npm run pack:files");
    } finally {
      git(root, "add", "examples/reviewers.ult");
    }
  });

  it("[repeated] `write` on the committed list changes no byte; after a change, two writes give byte-identical package.json with the same key order", () => {
    const file = join(root, "package.json");
    const before = readFileSync(file);
    const w0 = script(root, ["write"]);
    expect(w0.code, w0.stderr).toBe(0);
    expect(w0.stdout).toBe("");
    expect(readFileSync(file).equals(before), "write on an up-to-date list rewrites nothing").toBe(true);
    plant(root, "examples/z-new.ult", "agent Z {}\n");
    git(root, "add", "examples/z-new.ult");
    try {
      expect(script(root, ["write"]).code).toBe(0);
      const once = readFileSync(file);
      expect(script(root, ["write"]).code).toBe(0);
      expect(readFileSync(file).equals(once), "a second write is a no-op").toBe(true);
      const keys = (b: Buffer) => Object.keys(JSON.parse(b.toString("utf8")) as object);
      expect(keys(once)).toEqual(keys(before));
      expect(once.includes(0x0d), "no CR is introduced into an LF package.json").toBe(false);
      expect((JSON.parse(once.toString("utf8")) as { files: string[] }).files).toContain("examples/z-new.ult");
      expect(script(root, ["check"]).code).toBe(0);
    } finally {
      git(root, "rm", "-q", "--cached", "examples/z-new.ult");
      rmSync(join(root, "examples", "z-new.ult"));
      writeFileSync(file, before);
    }
  });
});

// ================================================================== a dirty checkout

describe("T34 v2 [nested] [over-refusal] a dirty checkout: untracked files are ignored, forced root extras refuse", () => {
  let root = "";
  let list: string[] = [];
  const junk = [
    "examples/scratch.ult",
    "examples/sdlc/toy-repo/src/slugify.js",
    "examples/sdlc/toy-repo/tests/acceptance/slugify.test.js",
    "examples/.vscode/settings.json",
    "std/.agents/A/a1/object.json",
    "reference/credentials.json",
    "examples/README.md",
    "std/LICENSE",
  ];

  beforeAll(async () => {
    root = gitCopy("dirty");
    for (const j of junk) plant(root, j, "{}\n");
    list = paths(await dryRunIn(root));
  }, 300_000);

  it("[over-refusal] `check` passes with untracked files inside std/, reference/, examples/ (the README's own SDLC output among them)", () => {
    const r = script(root, ["check"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("[nested] none of them ships, even with scripts off (the list itself keeps them out; a nested README.md or LICENSE too)", () => {
    expect(list.filter((p) => junk.includes(p))).toEqual([]);
  });

  it("[missing] an untracked root README.old.md, LICENSE or COPYING that npm forces in refuses the pack by name", () => {
    // T37a: LICENSE ships, owner decision 2026-11-28 (LICENSE is tracked now; an untracked LICENCE.md stands in)
    for (const extra of ["README.old.md", "LICENCE.md", "COPYING.txt"]) {
      plant(root, extra);
      try {
        const r = script(root, ["check"]);
        expect(r.code, extra).toBe(1);
        expect(r.stderr).toMatch(new RegExp(`would ship but is not tracked \\(1\\): ${extra.replace(/\./g, "\\.")}`));
      } finally {
        rmSync(join(root, extra));
      }
    }
  });

  it("[consumer] RISK for T37, reported: a scripts-off pack (`--ignore-scripts`) ships a stale dist/ orphan and a root README.old.md, since prepack never runs", async () => {
    plant(root, "dist/zz-orphan.js", "export const stale = 1;\n");
    plant(root, "README.old.md");
    try {
      const l = paths(await dryRunIn(root));
      const risky = l.filter((p) => p === "dist/zz-orphan.js" || p === "README.old.md");
      console.warn(
        `T34 v2: a pack with --ignore-scripts ships what prepack would refuse: ${risky.join(", ") || "(none)"}; T37 must publish with scripts enabled`,
      );
      // What still holds without scripts: nothing untracked inside the shipped folders.
      expect(l.filter((p) => junk.includes(p))).toEqual([]);
      const r = script(root, ["check"]);
      expect(r.code, "pack:check catches the root extra even without a build").toBe(1);
    } finally {
      rmSync(join(root, "dist", "zz-orphan.js"));
      rmSync(join(root, "README.old.md"));
    }
  }, 300_000);
});

// ================================================================== names: special, glob, links, case twins

describe("T34 v2 [wrong type] [consumer] tracked files with special names", () => {
  const SPECIAL = [
    "examples/odd/with space.ult",
    "examples/odd/hash#1.ult",
    "examples/odd/pct%20.ult",
    "examples/odd/semi;colon,comma=eq.ult",
    `examples/odd/caf${cp(0xe9)}.ult`,
    `examples/odd/${cp(0x4e2d)}${cp(0x6587)}.ult`,
    "examples/odd/.dotfile",
    "examples/odd/.dotdir/x.json",
    "examples/odd/deep/a/b/c/d/e.ult",
  ];
  let root = "";
  let tgz = "";

  beforeAll(async () => {
    root = gitCopy("special");
    for (const f of SPECIAL) plant(root, f, "agent X {}\n");
    git(root, "add", "examples/odd");
    const w = script(root, ["write"]);
    if (w.code !== 0) throw new Error(`write failed: ${w.stderr}`);
    const dest = join(work, "special-pack");
    mkdirSync(dest, { recursive: true });
    const info = parsePackJson(
      await npm(["pack", "--json", "--ignore-scripts", "--pack-destination", dest], root, env, 300_000),
    );
    tgz = join(dest, info.filename);
  }, 300_000);

  it("[wrong type] spaces, #, %, ;,= , non-ASCII, a dotfile, a dot folder and a deep path are listed, pass `check`, and are in the real tarball", () => {
    const r = script(root, ["check"]);
    expect(r.code, r.stderr).toBe(0);
    const names = readTgz(tgz).map((e) => nfc(e.path.replace(/^package\//, "")));
    expect(SPECIAL.map(nfc).filter((f) => !names.includes(f))).toEqual([]);
  });

  it("[consumer] they install with their names intact into a prefix whose path has spaces and non-ASCII letters", async () => {
    const prefix = join(work, `pfx ${ODD}`);
    mkdirSync(prefix, { recursive: true });
    const inst = await npm(
      ["install", tgz, "--prefix", prefix, "--prefer-offline", "--ignore-scripts", "--no-audit", "--no-fund"],
      prefix,
      env,
      540_000,
    );
    if (inst.code !== 0) {
      if (!(await registryReachable(env, prefix))) {
        console.warn("T34 v2: the registry and the npm cache are unreachable; the install probe did not run");
        return;
      }
      throw new Error(`npm install failed (exit ${inst.code}):\n${inst.stdout}${inst.stderr}`);
    }
    // T37a: package name ultron-lang, owner decision 2026-11-28
    const pkg = join(prefix, "node_modules", "ultron-lang");
    expect(SPECIAL.filter((f) => !isFile(join(pkg, ...f.split("/"))))).toEqual([]);
  }, 600_000);

  it("[wrong type] tracked names with `[` or `{` and a tracked symlink: write and check refuse, naming each file; package.json is untouched", () => {
    const id = git(root, "hash-object", "-w", join(root, "examples", "hello.ult")).trim();
    const staged = ["examples/g/a[1].ult", "examples/g/b{1}.ult"];
    for (const n of staged) git(root, "update-index", "--add", "--cacheinfo", `100644,${id},${n}`);
    git(root, "update-index", "--add", "--cacheinfo", `120000,${id},examples/g/link.ult`);
    const file = join(root, "package.json");
    const before = readFileSync(file);
    try {
      const w = script(root, ["write"]);
      expect(w.code).toBe(1);
      const c = script(root, ["check"]);
      expect(c.code).toBe(1);
      for (const r of [w, c]) {
        expect(r.stderr).toMatch(/examples\/g\/a\[1\]\.ult: a glob character/);
        expect(r.stderr).toMatch(/examples\/g\/b\{1\}\.ult: a glob character/);
        expect(r.stderr).toMatch(/examples\/g\/link\.ult: a tracked symlink/);
      }
      expect(readFileSync(file).equals(before)).toBe(true);
    } finally {
      git(root, "rm", "-q", "--cached", ...staged, "examples/g/link.ult");
    }
  });

  it("[nested] a tracked case twin (examples/Hello.ult next to examples/hello.ult) refuses the pack by name", () => {
    const id = git(root, "hash-object", "-w", join(root, "examples", "hello.ult")).trim();
    git(root, "update-index", "--add", "--cacheinfo", `100644,${id},examples/Hello.ult`);
    try {
      expect(script(root, ["write"]).code).toBe(0);
      const c = script(root, ["check"]);
      expect(c.code, c.stderr).toBe(1);
      expect(c.stderr).toContain("examples/Hello.ult");
    } finally {
      git(root, "rm", "-q", "--cached", "examples/Hello.ult");
      script(root, ["write"]);
    }
  });
});

// ================================================================== prepack: stdout, backup, failures, kills, locks

describe("T34 v2 [toctou] [consumer] prepack keeps stdout clean and never loses or ships the old dist/", () => {
  let root = "";
  beforeAll(() => {
    root = gitCopy("prepack");
    useFakeBuild(root);
  }, 300_000);

  const backup = () => join(root, ".dist-prepack-backup");

  it("[consumer] `npm pack --json` with scripts enabled: stdout is only JSON though the build prints; the fresh dist/ ships, the stale one does not; no backup is left", async () => {
    plant(root, "dist/zz-stale.js", "export const stale = 1;\n");
    const dest = join(work, "prepack-pack");
    mkdirSync(dest, { recursive: true });
    const p = await npm(["pack", "--json", "--pack-destination", dest], root, env, 300_000);
    expect(p.code, p.stderr).toBe(0);
    expect(() => JSON.parse(p.stdout)).not.toThrow();
    expect(p.stdout).not.toContain("FAKE BUILD LOG");
    expect(p.stderr).toContain("FAKE BUILD LOG");
    const info = parsePackJson(p);
    const names = readTgz(join(dest, info.filename)).map((e) => e.path.replace(/^package\//, ""));
    expect(names.filter((n) => n.startsWith("dist/")).sort()).toEqual(["dist/cli/bin.js", "dist/fresh.js"]);
    expect(names.filter((n) => n.includes("prepack-backup"))).toEqual([]);
    expect(existsSync(backup())).toBe(false);
  }, 300_000);

  it("[toctou] a failed build: exit non-zero, dist/ is the old one byte for byte, no partial file, no backup, a plain message", () => {
    const before = treeHash(join(root, "dist"));
    const r = script(root, ["prepack", "npm", "run", "build"], { T34_FAKE: "fail" });
    expect(r.code).not.toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/the build failed \(exit 3\); dist\/ is unchanged/);
    expect(treeHash(join(root, "dist"))).toEqual(before);
    expect(existsSync(backup())).toBe(false);
  }, 300_000);

  it("[toctou] a pack killed mid-build leaves the old dist/ in the backup; a scripts-off pack never ships the backup; the next prepack restores it and cleans up", async () => {
    const before = treeHash(join(root, "dist"));
    const child = spawn(process.execPath, [join(root, "scripts", "pack-files.mjs"), "prepack", "npm", "run", "build"], {
      cwd: root,
      env: { ...env, T34_FAKE: "slow" },
      stdio: "ignore",
      windowsHide: true,
      detached: !IS_WIN,
    });
    held.push(child);
    const t0 = Date.now();
    while (!isFile(join(root, "dist", "partial.js")) && Date.now() - t0 < 120_000) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(isFile(join(root, "dist", "partial.js")), "the slow build started").toBe(true);
    killTree(child);
    await new Promise((r) => setTimeout(r, 1000));
    expect(existsSync(backup()), "the old dist/ waits in the backup after a kill").toBe(true);
    expect(treeHash(backup())).toEqual(before);
    const l = paths(await dryRunIn(root));
    expect(l.filter((p) => p.includes("prepack-backup"))).toEqual([]);
    const half = l.filter((p) => p === "dist/partial.js").length;
    console.warn(
      `T34 v2: after a killed pack, a scripts-off pack would ship ${half} half-built dist/ file(s) (a scripts-on pack repairs it first)`,
    );
    const r = script(root, ["prepack", "npm", "run", "build"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toMatch(/an earlier pack stopped mid-build/);
    expect(existsSync(backup())).toBe(false);
    expect(isFile(join(root, "dist", "partial.js"))).toBe(false);
    expect(isFile(join(root, "dist", "fresh.js"))).toBe(true);
  }, 300_000);

  it("[toctou] a file of dist/ held open without sharing (Windows): the pack stops before anything changes, with a plain message", async () => {
    if (!IS_WIN) {
      console.warn("T34 v2: the locked-dist probe is Windows only (POSIX renames open folders)");
      return;
    }
    const before = treeHash(join(root, "dist"));
    const target = join(root, "dist", "fresh.js").replace(/'/g, "''");
    const ps = spawn(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `$f=[System.IO.File]::Open('${target}','Open','Read','None'); Write-Output ready; Start-Sleep 60`,
      ],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    held.push(ps);
    await new Promise<void>((done) => {
      ps.stdout?.on("data", (d: Buffer) => {
        if (d.toString().includes("ready")) done();
      });
      setTimeout(done, 30_000);
    });
    try {
      const r = script(root, ["prepack", "npm", "run", "build"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/cannot set dist\/ aside \(E[A-Z]+\): is a program using it\? Nothing was changed\./);
    } finally {
      killTree(ps);
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(treeHash(join(root, "dist"))).toEqual(before);
    expect(existsSync(backup())).toBe(false);
  }, 300_000);
});

// ================================================================== where git cannot be asked, or only partly

describe("T34 v2 [indirection] [over-refusal] no git, shallow and sparse clones", () => {
  it("[indirection] git missing from PATH: `check` trusts the committed list and says so on stderr; `write` refuses and changes nothing", () => {
    const nodeDir = dirname(process.execPath);
    const gitThere = readdirSync(nodeDir).some((n) => /^git(\.exe)?$/i.test(n));
    if (gitThere) {
      console.warn("T34 v2: git sits next to node here, so PATH cannot hide it; the no-git probe did not run");
      return;
    }
    const root = gitCopy("nogit");
    const before = readFileSync(join(root, "package.json"));
    const c = script(root, ["check"], {}, nodeDir);
    expect(c.code, c.stderr).toBe(0);
    expect(c.stderr).toMatch(/git cannot be asked, so the committed "files" list is trusted/);
    const w = script(root, ["write"], {}, nodeDir);
    expect(w.code).toBe(1);
    expect(w.stderr).toMatch(/cannot generate the list/);
    expect(readFileSync(join(root, "package.json")).equals(before)).toBe(true);
  }, 300_000);

  it("[over-refusal] a shallow clone of the branch passes `check`", () => {
    const dest = join(work, "shallow");
    const r = spawnSync("git", ["clone", "-q", "--depth", "1", `file://${posix(REPO)}`, dest], {
      encoding: "utf8",
      windowsHide: true,
    });
    expect(r.status, r.stderr).toBe(0);
    const c = script(dest, ["check"]);
    expect(c.code, c.stderr).toBe(0);
  }, 300_000);

  it("[nested] a sparse checkout that leaves examples/ out refuses, naming the missing tracked files", () => {
    const dest = join(work, "sparse");
    const r = spawnSync("git", ["clone", "-q", "--sparse", "--no-hardlinks", REPO, dest], {
      encoding: "utf8",
      windowsHide: true,
    });
    expect(r.status, r.stderr).toBe(0);
    git(dest, "sparse-checkout", "set", "scripts", "src", "std", "reference");
    expect(existsSync(join(dest, "examples"))).toBe(false);
    const c = script(dest, ["check"]);
    expect(c.code).toBe(1);
    // T38: examples/demo exists, so the first name is no longer examples/hello.ult. The pin stays strict: the count
    // is every tracked file under examples/, and the list starts with the first of them in code-unit order.
    const tracked = git(dest, "ls-files", "examples")
      .split(/\r?\n/)
      .filter((f) => f !== "")
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(tracked.length).toBeGreaterThan(0);
    const m = /tracked or built but would not ship \((\d+)\): (examples\/[^\s,]+)/.exec(c.stderr);
    expect(m, c.stderr).not.toBeNull();
    expect(Number(m?.[1]), c.stderr).toBe(tracked.length);
    expect(m?.[2], c.stderr).toBe(tracked[0]);
  }, 300_000);
});
