// T34 round 2 developer unit tests: the pack rule. A tarball holds exactly the files of `git ls-files` inside the
// shipped folders (std/, reference/, examples/), the fresh build of dist/, README.md and package.json.
//   - `scripts/pack-files.mjs write` generates package.json `files` from git (no folder entry but dist, no `!`);
//   - `check` and `prepack` refuse a list that differs from git, and a pack list that differs from the expected set;
//   - `prepack` writes nothing to stdout, builds a fresh dist/ and keeps the old one when the build fails.
// Each group works in a temp package with a real git index and a copy of the script (the script finds its package
// from its own location, as in the repo). npm runs with an empty user config; `npm pack` never reaches a registry.
// Nothing is published. Needs `npm run build` only for the last group (the real package).
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BACKUP_DIR, filesList, packedByNpm, trackedFiles } from "../../scripts/pack-files.mjs";
import { killAll, npm, npmEnv, REPO, readTgz, writeAt } from "../acceptance/T34/helpers.js";

const SCRIPT = join(REPO, "scripts", "pack-files.mjs");
const cp = (n: number) => String.fromCodePoint(n);
const CAFE = `examples/caf${cp(0xe9)}.ult`;
const T = 120_000;

/** What the fixture package tracks inside its shipped folders (a dot folder, a space and a non-ASCII letter too). */
const TRACKED = [
  "examples/hello.ult",
  "examples/notes with space.md",
  "examples/sdlc/toy-repo/README.md",
  "examples/sdlc/toy-repo/package.json",
  CAFE,
  "reference/facts.yaml",
  "std/core.ult",
  "std/plugins/ultron-context/.claude-plugin/plugin.json",
  "std/plugins/ultron-context/hooks/hooks.json",
].sort();
const BUILT = ["dist/cli/bin.js", "dist/index.js"];
const EXPECTED = [...TRACKED, ...BUILT, "README.md", "package.json"].sort();

/** The fixture's build: prints on stdout, fails (after writing a partial dist/) when a FAIL_BUILD file exists. */
const BUILD_MJS = [
  'import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";',
  'console.log("BUILD-STDOUT-LINE");',
  'mkdirSync("dist/cli", { recursive: true });',
  'if (existsSync("FAIL_BUILD")) {',
  '  writeFileSync("dist/partial.js", "// half a build\\n");',
  '  console.error("BUILD-FAILED-LINE");',
  "  process.exit(3);",
  "}",
  'const mark = JSON.stringify(readFileSync("src/mark.txt", "utf8"));',
  'writeFileSync("dist/index.js", "export const mark = " + mark + ";\\n");',
  'writeFileSync("dist/cli/bin.js", "#!/usr/bin/env node\\n");',
  "",
].join("\n");

let work = "";
let env: NodeJS.ProcessEnv = {};

beforeAll(() => {
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t34 pack ")));
  env = npmEnv(writeAt(join(work, "empty.npmrc"), ""));
});

afterAll(() => {
  killAll();
  if (work !== "") rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}, T);

const put = (root: string, rel: string, data: string | Buffer = "x\n") => {
  const p = join(root, ...rel.split("/"));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, data);
  return p;
};

function git(root: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

interface Fixture {
  root: string;
  /** Runs the fixture's copy of the script. */
  run(...args: string[]): { code: number | null; stdout: string; stderr: string };
  pkg(): { files: string[]; scripts: Record<string, string> } & Record<string, unknown>;
  dist(): Record<string, string>;
}

/** A package with a real git index. `files` starts empty; `write` fills it unless `listed` is false. */
function fixture(name: string, o: { gitRepo?: boolean; listed?: boolean } = {}): Fixture {
  const root = join(work, name);
  put(
    root,
    "package.json",
    `${JSON.stringify(
      {
        name: "t34-fixture",
        version: "0.0.1",
        private: true,
        type: "module",
        bin: { fx: "dist/cli/bin.js" },
        files: [],
        scripts: { build: "node build.mjs", prepack: "node scripts/pack-files.mjs prepack npm run build" },
      },
      null,
      2,
    )}\n`,
  );
  put(root, "README.md", "# fixture\n");
  put(root, "build.mjs", BUILD_MJS);
  put(root, "src/mark.txt", "one");
  put(root, ".gitignore", `dist/\n${BACKUP_DIR}/\nFAIL_BUILD\n`);
  for (const rel of TRACKED) put(root, rel, rel.endsWith(".json") ? "{}\n" : `${rel}\n`);
  cpSync(SCRIPT, put(root, "scripts/pack-files.mjs", ""));
  const fx: Fixture = {
    root,
    run: (...args) => {
      const r = spawnSync(process.execPath, [join(root, "scripts", "pack-files.mjs"), ...args], {
        cwd: root,
        env,
        encoding: "utf8",
        windowsHide: true,
        timeout: T,
      });
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    },
    pkg: () => JSON.parse(readFileSync(join(root, "package.json"), "utf8")),
    dist: () => {
      const out: Record<string, string> = {};
      const dir = join(root, "dist");
      if (!existsSync(dir)) return out;
      for (const rel of readdirSync(dir, { recursive: true }).map(String)) {
        const p = join(dir, rel);
        if (!isDir(p)) out[rel.split("\\").join("/")] = readFileSync(p, "utf8");
      }
      return out;
    },
  };
  if (o.gitRepo !== false) {
    git(root, "init", "-q");
    git(root, "add", "-A");
  }
  if (o.listed !== false) {
    if (o.gitRepo === false) {
      const pkg = fx.pkg();
      pkg.files = ["dist", "./README.md", ...TRACKED];
      writeFileSync(join(root, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
    } else {
      const w = fx.run("write");
      if (w.code !== 0) throw new Error(`write failed: ${w.stderr}`);
      git(root, "add", "package.json");
    }
  }
  return fx;
}

/** True when `p` is a folder. */
function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// ================================================================== the expected set comes from git ls-files

describe("T34 r2 unit: the expected set is `git ls-files` of the shipped folders", () => {
  let fx: Fixture;
  beforeAll(() => {
    fx = fixture("set", { listed: false });
  }, T);

  it("trackedFiles lists exactly the tracked files of std/, reference/ and examples/ (dot folder, space, non-ASCII)", () => {
    put(fx.root, "examples/scratch.ult");
    put(fx.root, "std/.env.local");
    const t = trackedFiles(fx.root);
    expect(t.git).toBe(true);
    if (!t.git) return;
    expect(t.shipped).toEqual(TRACKED);
    expect(t.rootExtras).toEqual([]);
    expect(t.refused).toEqual([]);
  });

  it("filesList is dist, the root README (rooted, so no nested README matches) and every tracked file: no folder, no `!`", () => {
    const list = filesList({ shipped: TRACKED, rootExtras: [] });
    expect(list).toEqual(["dist", "./README.md", ...TRACKED]);
    expect(list.filter((f) => f.startsWith("!"))).toEqual([]);
  });

  it("`write` puts that list into package.json, changes nothing else, and prints nothing on stdout", () => {
    const before = fx.pkg();
    const r = fx.run("write");
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe("");
    const after = fx.pkg();
    expect(after.files).toEqual(["dist", "./README.md", ...TRACKED]);
    expect({ ...after, files: [] }).toEqual({ ...before, files: [] });
    expect(readFileSync(join(fx.root, "package.json"), "utf8").endsWith("}\n")).toBe(true);
    // A second write is a no-op.
    const text = readFileSync(join(fx.root, "package.json"), "utf8");
    expect(fx.run("write").code).toBe(0);
    expect(readFileSync(join(fx.root, "package.json"), "utf8")).toBe(text);
  });

  it("a tracked root license file is listed (rooted); an untracked one is not", () => {
    put(fx.root, "LICENSE", "MIT\n");
    let t = trackedFiles(fx.root);
    expect(t.git && t.rootExtras).toEqual([]);
    git(fx.root, "add", "LICENSE");
    t = trackedFiles(fx.root);
    expect(t.git && t.rootExtras).toEqual(["LICENSE"]);
    expect(filesList({ shipped: ["std/core.ult"], rootExtras: ["LICENSE"] })).toEqual([
      "dist",
      "./README.md",
      "./LICENSE",
      "std/core.ult",
    ]);
    git(fx.root, "rm", "-q", "--cached", "LICENSE");
    rmSync(join(fx.root, "LICENSE"));
  });

  it("a tracked name with a glob character is refused by name (npm reads `files` entries as patterns)", () => {
    put(fx.root, "examples/a[1].ult");
    git(fx.root, "add", "examples/a[1].ult");
    const text = readFileSync(join(fx.root, "package.json"), "utf8");
    const r = fx.run("write");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("examples/a[1].ult");
    expect(r.stdout).toBe("");
    expect(readFileSync(join(fx.root, "package.json"), "utf8")).toBe(text);
    git(fx.root, "rm", "-q", "--cached", "examples/a[1].ult");
    rmSync(join(fx.root, "examples", "a[1].ult"));
  });

  it("a tracked symlink inside a shipped folder is refused by name (staged through the index, so it works on Windows)", () => {
    const blob = spawnSync("git", ["-C", fx.root, "hash-object", "-w", "--stdin"], {
      input: "../outside/secret.txt",
      encoding: "utf8",
      windowsHide: true,
    }).stdout.trim();
    git(fx.root, "update-index", "--add", "--cacheinfo", `120000,${blob},examples/link.txt`);
    const t = trackedFiles(fx.root);
    expect(t.git && t.refused.join("\n")).toContain("examples/link.txt");
    const r = fx.run("check");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("examples/link.txt");
    git(fx.root, "rm", "-q", "--cached", "examples/link.txt");
  });
});

// ================================================================== planted junk, one case per class

const CLASSES: Record<string, [string, string | Buffer][]> = {
  "OS junk": [
    ["examples/Thumbs.db", "x"],
    ["std/desktop.ini", "[.ShellClassInfo]\n"],
    ["examples/.DS_Store", "x"],
    ["examples/._hello.ult", "x"],
  ],
  "editor leftovers": [
    ["examples/.vscode/settings.json", "{}\n"],
    ["examples/.idea/workspace.xml", "<x/>\n"],
    ["examples/hello.ult~", "x"],
    ["examples/hello.ult.rej", "x"],
    ["reference/facts.yaml.bak", "x"],
    ["examples/hello.ult.orig", "x"],
    ["examples/.hello.ult.swp", "x"],
  ],
  "agent and tool settings": [
    ["examples/.claude/settings.local.json", "{}\n"],
    ["examples/sdlc/toy-repo/CLAUDE.md", "# notes\n"],
    ["examples/.npmrc", "x=1\n"],
    ["examples/.mcp.json", "{}\n"],
    ["std/.env.local", "A=1\n"],
  ],
  "keys and credentials": [
    ["examples/id_rsa", "x"],
    ["examples/key.pem", "x"],
    ["reference/credentials.json", "{}\n"],
  ],
  "binaries, images and archives": [
    ["examples/big.bin", Buffer.alloc(256 * 1024, 7)],
    ["examples/shot.png", "x"],
    ["examples/a.zip", "x"],
    ["examples/a.tgz", "x"],
    ["examples/a.pdf", "x"],
  ],
  "scratch files": [
    ["examples/scratch.ult", "x"],
    ["examples/more notes with space.md", "x"],
    [`examples/th${cp(0xe9)}.ult`, "x"],
    ["examples/.hidden/a.txt", "x"],
    ["examples/sdlc/toy-repo/package-lock.json", "{}\n"],
    ["examples/x.local.md", "x"],
    ["examples/run.log", "x"],
  ],
  "run folders and the README's SDLC run output": [
    ["examples/sdlc/.agents/A/b/object.json", "{}\n"],
    ["std/.ultron/build/x.json", "{}\n"],
    ["examples/sdlc/toy-repo/node_modules/x/index.js", "x"],
    ["examples/sdlc/toy-repo/src/slugify.js", "x"],
    ["examples/sdlc/toy-repo/tests/acceptance/slugify.test.js", "x"],
  ],
  "an untracked plugin, a nested README and twins of shipped names in other folders": [
    ["std/plugins/other/.claude-plugin/plugin.json", "{}\n"],
    ["std/README.md", "x"],
    ["examples/README.md", "x"],
    ["examples/std/core.ult", "x"],
    ["examples/dist/index.js", "x"],
    ["src/hello.ult", "x"],
  ],
};

describe("T34 r2 unit: untracked files inside the shipped folders never ship, with scripts off and no `!` entry", () => {
  let fx: Fixture;
  let packed: string[] = [];

  beforeAll(() => {
    fx = fixture("junk");
    expect(fx.run("prepack", "npm", "run", "build").code).toBe(0);
    for (const files of Object.values(CLASSES)) for (const [rel, data] of files) put(fx.root, rel, data);
    packed = packedByNpm(fx.root, env);
  }, T);

  for (const [name, files] of Object.entries(CLASSES)) {
    it(`${name}: none ships`, () => {
      const planted = new Set(files.map(([rel]) => rel));
      expect(packed.filter((p) => planted.has(p))).toEqual([]);
    });
  }

  it("the pack list is exactly the tracked files, the build, README.md and package.json", () => {
    expect([...packed].sort()).toEqual(EXPECTED);
  });

  it("[over-refusal] a tracked dot folder, a name with a space and a non-ASCII name ship", () => {
    expect(packed).toContain("std/plugins/ultron-context/.claude-plugin/plugin.json");
    expect(packed).toContain("examples/notes with space.md");
    expect(packed).toContain(CAFE);
  });

  it("[over-refusal] `check` and `prepack` still pass in that dirty tree: untracked files are not asked about", () => {
    const c = fx.run("check");
    expect(c.code, c.stderr).toBe(0);
    expect(c.stdout).toBe("");
    const p = fx.run("prepack", "npm", "run", "build");
    expect(p.code, p.stderr).toBe(0);
    expect([...packedByNpm(fx.root, env)].sort()).toEqual(EXPECTED);
  });
});

// ================================================================== refusals: one clear message

describe("T34 r2 unit: a list that differs from git, or a pack list that differs from the expected set, refuses the pack", () => {
  let fx: Fixture;
  beforeAll(() => {
    fx = fixture("refuse");
    expect(fx.run("prepack", "npm", "run", "build").code).toBe(0);
  }, T);

  it("a tracked file that is not listed: `check` and `prepack` exit 1, name it and the fix; the build does not run", () => {
    put(fx.root, "examples/new.ult");
    git(fx.root, "add", "examples/new.ult");
    const before = fx.dist();
    for (const r of [fx.run("check"), fx.run("prepack", "npm", "run", "build")]) {
      expect(r.code).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("examples/new.ult");
      expect(r.stderr).toContain("npm run pack:files");
      expect(r.stderr).not.toContain("BUILD-STDOUT-LINE");
    }
    expect(fx.dist()).toEqual(before);
    expect(fx.run("write").code).toBe(0);
    expect(fx.run("check").code).toBe(0);
  });

  it("a listed file that is no longer tracked is named too", () => {
    git(fx.root, "rm", "-q", "--cached", "examples/new.ult");
    const r = fx.run("check");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("examples/new.ult");
    expect(r.stderr).toMatch(/not tracked/);
    rmSync(join(fx.root, "examples", "new.ult"));
    expect(fx.run("write").code).toBe(0);
  });

  it("a folder entry or a `!` entry added by hand is refused", () => {
    const text = readFileSync(join(fx.root, "package.json"), "utf8");
    for (const extra of ["examples", "!**/*.log"]) {
      const pkg = fx.pkg();
      pkg.files = [...pkg.files, extra];
      writeFileSync(join(fx.root, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
      const r = fx.run("check");
      expect(r.code, extra).toBe(1);
      expect(r.stderr).toContain(extra);
    }
    writeFileSync(join(fx.root, "package.json"), text);
    expect(fx.run("check").code).toBe(0);
  });

  it("an untracked root file npm adds by itself (README.old.md, LICENSE.draft) refuses the pack by name", () => {
    put(fx.root, "README.old.md");
    put(fx.root, "LICENSE.draft");
    for (const r of [fx.run("check"), fx.run("prepack", "npm", "run", "build")]) {
      expect(r.code).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("README.old.md");
      expect(r.stderr).toContain("LICENSE.draft");
      expect(r.stderr).toMatch(/not tracked/);
    }
    rmSync(join(fx.root, "README.old.md"));
    rmSync(join(fx.root, "LICENSE.draft"));
    expect(fx.run("check").code).toBe(0);
  });

  it("a tracked file deleted from the working tree refuses the pack: it would not ship", () => {
    const p = join(fx.root, "reference", "facts.yaml");
    const text = readFileSync(p, "utf8");
    rmSync(p);
    const r = fx.run("check");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("reference/facts.yaml");
    expect(r.stderr).toMatch(/would not ship/);
    writeFileSync(p, text);
    expect(fx.run("check").code).toBe(0);
  });

  it("anything but `npm run <script>` after `prepack`, and an unknown command, exit 2 and touch nothing", () => {
    const before = fx.dist();
    for (const args of [["prepack"], ["prepack", "node", "build.mjs"], ["prepack", "npm", "run"], ["nope"], []]) {
      const r = fx.run(...args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.stdout).toBe("");
    }
    expect(fx.dist()).toEqual(before);
  });
});

// ================================================================== prepack: stdout, fresh dist, failed build

describe("T34 r2 unit: prepack keeps stdout clean, ships a fresh dist/ and never leaves dist/ deleted", () => {
  let fx: Fixture;
  beforeAll(() => {
    fx = fixture("prepack");
  }, T);

  it("a good build: stdout is empty though the build prints; a stale dist/ is replaced; no backup is left", () => {
    put(fx.root, "dist/zz-orphan.js", "// stale\n");
    put(fx.root, "dist/index.js", "// old\n");
    const r = fx.run("prepack", "npm", "run", "build");
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("BUILD-STDOUT-LINE");
    expect(r.stderr).toMatch(/^prepack: /m);
    expect(Object.keys(fx.dist()).sort()).toEqual(["cli/bin.js", "index.js"]);
    expect(fx.dist()["index.js"]).toContain('"one"');
    expect(existsSync(join(fx.root, BACKUP_DIR))).toBe(false);
  });

  it(
    "`npm pack --json` with scripts on prints only JSON on stdout, and the tarball is the expected set",
    async () => {
      writeFileSync(join(fx.root, "src", "mark.txt"), "two");
      put(fx.root, "examples/scratch.ult");
      const dest = join(work, "prepack-out");
      mkdirSync(dest, { recursive: true });
      const p = await npm(["pack", "--json", "--pack-destination", dest], fx.root, env, T);
      expect(p.code, p.all).toBe(0);
      const info = JSON.parse(p.stdout) as { filename: string }[];
      expect(Array.isArray(info)).toBe(true);
      expect(p.stderr).toMatch(/prepack/);
      expect(p.stderr).toContain("BUILD-STDOUT-LINE");
      const names = readTgz(join(dest, info[0]?.filename ?? ""))
        .map((e) => e.path.replace(/^package\//, ""))
        .sort();
      expect(names).toEqual(EXPECTED);
      expect(fx.dist()["index.js"]).toContain('"two"');
    },
    T,
  );

  it("a failed build: non-zero exit, stdout empty, and dist/ is the old one, byte for byte (no partial output)", () => {
    const before = fx.dist();
    expect(Object.keys(before).length).toBe(2);
    put(fx.root, "FAIL_BUILD");
    const r = fx.run("prepack", "npm", "run", "build");
    expect(r.code).not.toBe(0);
    expect(r.code).not.toBe(null);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("BUILD-FAILED-LINE");
    expect(r.stderr).toMatch(/^prepack: .*dist\/ is unchanged/m);
    expect(fx.dist()).toEqual(before);
    expect(existsSync(join(fx.root, BACKUP_DIR))).toBe(false);
  });

  it(
    "a failed build under `npm pack`: non-zero exit, no tarball, stdout has no build log, dist/ is the old one",
    async () => {
      const before = fx.dist();
      const dest = join(work, "prepack-fail-out");
      mkdirSync(dest, { recursive: true });
      const p = await npm(["pack", "--json", "--pack-destination", dest], fx.root, env, T);
      expect(p.code).not.toBe(0);
      expect(readdirSync(dest)).toEqual([]);
      expect(p.stdout).not.toContain("BUILD-STDOUT-LINE");
      expect(fx.dist()).toEqual(before);
    },
    T,
  );

  it("a failed build with no dist/ before leaves no half-built dist/ behind", () => {
    rmSync(join(fx.root, "dist"), { recursive: true, force: true });
    const r = fx.run("prepack", "npm", "run", "build");
    expect(r.code).not.toBe(0);
    expect(existsSync(join(fx.root, "dist"))).toBe(false);
    expect(existsSync(join(fx.root, BACKUP_DIR))).toBe(false);
  });

  it("a pack killed mid-build (a backup and a half dist/ on disk) is repaired by the next run, pass or fail", () => {
    put(fx.root, "dist/index.js", "// good old build\n");
    const good = fx.dist();
    // What a kill leaves: the old dist/ under the backup name and a partial dist/.
    renameSync(join(fx.root, "dist"), join(fx.root, BACKUP_DIR));
    put(fx.root, "dist/partial.js", "// half\n");
    const failed = fx.run("prepack", "npm", "run", "build");
    expect(failed.code).not.toBe(0);
    expect(fx.dist()).toEqual(good);
    expect(existsSync(join(fx.root, BACKUP_DIR))).toBe(false);

    renameSync(join(fx.root, "dist"), join(fx.root, BACKUP_DIR));
    put(fx.root, "dist/partial.js", "// half\n");
    rmSync(join(fx.root, "FAIL_BUILD"));
    const ok = fx.run("prepack", "npm", "run", "build");
    expect(ok.code, ok.stderr).toBe(0);
    expect(Object.keys(fx.dist()).sort()).toEqual(["cli/bin.js", "index.js"]);
    expect(existsSync(join(fx.root, BACKUP_DIR))).toBe(false);
  });
});

// ================================================================== without git

describe("T34 r2 unit: a copy that is not a git work tree packs by the committed list", () => {
  it(
    "no git: trackedFiles says so; `check` and `prepack` pass, say so on stderr, and planted junk does not ship",
    () => {
      const fx = fixture("nogit", { gitRepo: false });
      const t = trackedFiles(fx.root);
      expect(t.git).toBe(false);
      put(fx.root, "examples/scratch.ult");
      put(fx.root, "std/desktop.ini");
      const p = fx.run("prepack", "npm", "run", "build");
      expect(p.code, p.stderr).toBe(0);
      expect(p.stdout).toBe("");
      expect(p.stderr).toMatch(/^prepack: .*git/m);
      expect([...packedByNpm(fx.root, env)].sort()).toEqual(EXPECTED);
      const c = fx.run("check");
      expect(c.code, c.stderr).toBe(0);
      // The pack-list check still runs without git.
      put(fx.root, "README.old.md");
      const bad = fx.run("check");
      expect(bad.code).toBe(1);
      expect(bad.stderr).toContain("README.old.md");
      // `write` needs git: it refuses instead of emptying the list.
      const text = readFileSync(join(fx.root, "package.json"), "utf8");
      const w = fx.run("write");
      expect(w.code).toBe(1);
      expect(readFileSync(join(fx.root, "package.json"), "utf8")).toBe(text);
    },
    T,
  );

  it(
    "a package folder inside another repo (a build copy) does not take that repo's index for its own",
    () => {
      const outer = join(work, "outer");
      mkdirSync(outer, { recursive: true });
      git(outer, "init", "-q");
      const fx = fixture("outer/pkg", { gitRepo: false });
      put(fx.root, "examples/scratch.ult");
      git(outer, "add", "-A");
      const t = trackedFiles(fx.root);
      expect(t.git).toBe(false);
      const c = fx.run("check");
      expect(c.code, c.stderr).toBe(0);
      expect(packedByNpm(fx.root, env)).not.toContain("examples/scratch.ult");
    },
    T,
  );
});

// ================================================================== the real package

describe("T34 r2 unit: the real package.json", () => {
  const pkg = () =>
    JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as {
      files: string[];
      scripts: Record<string, string>;
      engines: Record<string, string>;
    };

  it("`files` equals the list generated from git ls-files (when it differs: `npm run pack:files`, then commit)", () => {
    const t = trackedFiles(REPO);
    expect(t.git, "the checkout is a git work tree").toBe(true);
    if (!t.git) return;
    expect(t.refused).toEqual([]);
    expect(pkg().files, "run `npm run pack:files` and commit package.json").toEqual(filesList(t));
  });

  it("only dist is a folder entry; the README entry is rooted; there is no `!` entry", () => {
    const files = pkg().files;
    expect(files.slice(0, 2)).toEqual(["dist", "./README.md"]);
    expect(files.filter((f) => f.startsWith("!"))).toEqual([]);
    const folders = files.slice(1).filter((f) => isDir(join(REPO, ...f.split("/"))));
    expect(folders).toEqual([]);
    expect(files).toContain("std/core.ult");
    expect(files).toContain("reference/facts.yaml");
    expect(files).toContain("examples/hello.ult");
  });

  it("prepack is the checked build, `npm run build` is unchanged, and npm 9 or newer is asked for", () => {
    const p = pkg();
    expect(p.scripts.prepack).toBe("node scripts/pack-files.mjs prepack npm run build");
    expect(p.scripts["pack:files"]).toBe("node scripts/pack-files.mjs write");
    expect(p.scripts["pack:check"]).toBe("node scripts/pack-files.mjs check");
    expect(p.scripts.build).toBe("langium generate && tsc -p tsconfig.json");
    // T39: Node 22 minimum, owner decision 2026-11-28
    expect(p.engines).toEqual({ node: ">=22.22.2", npm: ">=9" });
    const lock = JSON.parse(readFileSync(join(REPO, "package-lock.json"), "utf8")) as {
      packages: Record<string, { engines?: Record<string, string> }>;
    };
    expect(lock.packages[""]?.engines).toEqual(p.engines);
  });

  it("the backup folder name is gitignored, and the script imports only Node built-ins (it runs from any copy)", () => {
    expect(readFileSync(join(REPO, ".gitignore"), "utf8").split(/\r?\n/)).toContain(`${BACKUP_DIR}/`);
    const imports = [...readFileSync(SCRIPT, "utf8").matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter((s) => !s?.startsWith("node:"))).toEqual([]);
  });

  it(
    "`pack:check` passes in the checkout and prints nothing on stdout",
    () => {
      const r = spawnSync(process.execPath, [SCRIPT, "check"], {
        cwd: REPO,
        env,
        encoding: "utf8",
        windowsHide: true,
        timeout: T,
      });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe("");
    },
    T,
  );
});
