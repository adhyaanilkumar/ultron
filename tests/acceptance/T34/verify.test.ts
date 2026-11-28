// T34 tester round 1 VERIFY (independent tester, never the developer). Attacks the developer's fix: package.json
// `files` = dist, std, reference, examples, README.md plus `!` exclusions; langium in `dependencies`; `prepack` =
// clean + build; a clear missing-facts error.
//
// The rule the consumer sees (tasks.md T34: "no src/, tests/, .agents, .ultron or scratch files in the tarball"):
// the tarball holds nothing that `git ls-files` plus a fresh build of dist/ would not produce. Each probe plants files
// in a scratch copy of the tracked tree (never in the checkout) and runs `npm pack --dry-run --json`.
// Titles carry the attack kind. Needs `npm run build`. The clean-clone group needs the public registry (or the npm
// cache) for `npm ci` and the install: when neither works it returns early with a console warning, never a fake pass.
// Nothing is published; no login; the npm user config is an empty file.
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { assertBuilt } from "../T29/helpers.js";
import {
  cliEnv,
  expectedFiles,
  gitFiles,
  isFile,
  killAll,
  npm,
  npmEnv,
  type PackInfo,
  parsePackJson,
  pkgName,
  REPO,
  readPkg,
  registryReachable,
  runProc,
  STACK,
  writeAt,
} from "./helpers.js";

const cp = (n: number) => String.fromCodePoint(n);
const ODD = `T34 v ${cp(0xe9)}${cp(0xfc)} ${cp(0x4e2d)}`;

let work = "";
let env: NodeJS.ProcessEnv = {};
let home = "";

beforeAll(() => {
  assertBuilt();
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t34v ")));
  env = npmEnv(writeAt(join(work, "empty.npmrc"), ""));
  home = join(work, "home");
}, 60_000);

afterAll(() => {
  killAll();
  if (work !== "") rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}, 180_000);

/** A copy of the checkout's tracked files (working-tree content) at `dest`, plus the built dist/ when asked. */
function copyTracked(dest: string, withDist: boolean): string {
  for (const rel of gitFiles()) {
    const from = join(REPO, ...rel.split("/"));
    if (!isFile(from)) continue;
    const to = join(dest, ...rel.split("/"));
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to);
  }
  if (withDist) cpSync(join(REPO, "dist"), join(dest, "dist"), { recursive: true });
  return dest;
}

const dryRunIn = async (root: string): Promise<PackInfo> =>
  parsePackJson(await npm(["pack", "--dry-run", "--json", "--ignore-scripts"], root, env, 180_000));

/** What may ship: the tracked files of the listed folders, the fresh build of dist/, README.md, package.json. */
function allowedSet(): Set<string> {
  const e = expectedFiles();
  return new Set([...e.core, ...e.examples]);
}

const plant = (root: string, rel: string, data: string | Buffer = "x\n") => {
  const p = join(root, ...rel.split("/"));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, data);
  return rel;
};

// ================================================================== unwanted file classes inside listed folders

/** Planted per class; `npmDrops` are those npm's own defaults or the developer's `!` entries already leave out. */
const CLASSES: Record<string, { kind: string; files: [string, string | Buffer][] }> = {
  "OS junk (Thumbs.db, desktop.ini, .DS_Store, ._ forks)": {
    kind: "[nested]",
    files: [
      ["examples/Thumbs.db", "x"],
      ["std/desktop.ini", "[.ShellClassInfo]\n"],
      ["examples/.DS_Store", "x"],
      ["examples/._hello.ult", "x"],
    ],
  },
  "editor leftovers (.vscode/, .idea/, *~, *.rej, *.bak, *.orig, .*.swp)": {
    kind: "[nested]",
    files: [
      ["examples/.vscode/settings.json", "{}\n"],
      ["examples/.idea/workspace.xml", "<x/>\n"],
      ["examples/hello.ult~", "x"],
      ["examples/hello.ult.rej", "x"],
      ["reference/facts.yaml.bak", "x"],
      ["examples/hello.ult.orig", "x"],
      ["examples/.hello.ult.swp", "x"],
    ],
  },
  "agent and tool settings (.claude/, CLAUDE.md, .npmrc, .mcp.json, .env*)": {
    kind: "[nested]",
    files: [
      ["examples/.claude/settings.local.json", "{}\n"],
      ["examples/sdlc/toy-repo/CLAUDE.md", "# notes\n"],
      ["examples/.npmrc", "x=1\n"],
      ["examples/.mcp.json", "{}\n"],
      ["std/.env.local", "A=1\n"],
    ],
  },
  "keys and credentials (id_rsa, *.pem, credentials.json)": {
    kind: "[nested]",
    files: [
      ["examples/id_rsa", "x"],
      ["examples/key.pem", "x"],
      ["reference/credentials.json", "{}\n"],
    ],
  },
  "binaries, images and archives (2 MB .bin, .png, .zip, .tgz, .pdf)": {
    kind: "[wrong type]",
    files: [
      ["examples/big.bin", Buffer.alloc(2 * 1024 * 1024, 7)],
      ["examples/shot.png", "x"],
      ["examples/a.zip", "x"],
      ["examples/a.tgz", "x"],
      ["examples/a.pdf", "x"],
    ],
  },
  "scratch files (odd names, hidden folder, nested lock file, notes, logs)": {
    kind: "[nested]",
    files: [
      ["examples/scratch.ult", "x"],
      ["examples/notes with space.md", "x"],
      [`examples/caf${cp(0xe9)}.ult`, "x"],
      ["examples/.hidden/a.txt", "x"],
      ["examples/sdlc/toy-repo/package-lock.json", "{}\n"],
      ["examples/x.local.md", "x"],
      ["examples/run.log", "x"],
      ["examples/sdlc/.agents/A/b/object.json", "{}\n"],
      ["std/.ultron/build/x.json", "{}\n"],
      ["examples/sdlc/toy-repo/node_modules/x/index.js", "x"],
    ],
  },
  "git metadata (.git file, .git folder, nested .gitignore)": {
    kind: "[nested]",
    files: [
      ["examples/.git", "gitdir: ../x\n"],
      ["std/.git/HEAD", "ref: x\n"],
      ["examples/.gitignore", "nothing\n"],
    ],
  },
};

describe("T34 verify: files that a tool, an editor or the OS leaves inside dist/, std/, reference/, examples/", () => {
  let root = "";
  let packed: string[] = [];

  beforeAll(async () => {
    root = copyTracked(join(work, "plant"), true);
    for (const c of Object.values(CLASSES)) for (const [rel, data] of c.files) plant(root, rel, data);
    packed = (await dryRunIn(root)).files.map((f) => f.path).sort();
  }, 300_000);

  for (const [name, c] of Object.entries(CLASSES)) {
    it(`${c.kind} ${name}: none ships`, () => {
      const planted = new Set(c.files.map(([rel]) => rel));
      const through = packed.filter((p) => planted.has(p));
      expect(through, "planted, untracked files that the tarball would ship").toEqual([]);
    });
  }

  it("[consumer] the whole tarball of the planted tree is the clean set: nothing git ls-files + the build would not make", () => {
    const ok = allowedSet();
    expect(packed.filter((p) => !ok.has(p))).toEqual([]);
  });

  it("[indirection] a symlink or a junction inside examples/ does not pull its target into the tarball", async () => {
    const r2 = copyTracked(join(work, "links"), true);
    // Targets live inside the scratch copy only, so a cleanup that followed a link could only delete scratch files.
    plant(r2, "outside/secret.txt", "s\n");
    try {
      symlinkSync(join(r2, "outside"), join(r2, "examples", "linkdir"), "junction");
    } catch (e) {
      console.warn(`T34 verify: no junction could be made (${(e as Error).message}); the link probe did not run`);
      return;
    }
    let fileLink = true;
    try {
      symlinkSync(join(r2, "outside", "secret.txt"), join(r2, "examples", "link.txt"), "file");
    } catch {
      fileLink = false;
      console.warn("T34 verify: no file symlink without privilege; only the junction was probed");
    }
    const list = (await dryRunIn(r2)).files.map((f) => f.path);
    expect(list.filter((p) => p.startsWith("examples/linkdir") || p === "examples/link.txt")).toEqual([]);
    if (!fileLink) expect(existsSync(join(r2, "examples", "link.txt"))).toBe(false);
  }, 300_000);

  // Tester round 2 (2026-11-27): this probe planted the plugin files UNTRACKED in a copy with no git and expected
  // them to ship. By the rule of T34 (the tarball is the tracked files + the build) an untracked file never ships,
  // and the probe could not tell T40's folder from `std/desktop.ini`. What the consumer needs is that the folder
  // ships once T40 TRACKS it: so the copy is now a git work tree, the files are `git add`ed, `npm run pack:files`
  // regenerates the list, and they ship; an untracked file next to them still does not.
  it("[over-refusal] a TRACKED dot folder under std/ (T40's std/plugins/<name>/.claude-plugin/) ships after `npm run pack:files`; an untracked file next to it does not", async () => {
    const r3 = copyTracked(join(work, "plugin"), true);
    const g = (...a: string[]) => {
      const r = spawnSync("git", ["-C", r3, "-c", "core.autocrlf=false", ...a], {
        encoding: "utf8",
        windowsHide: true,
      });
      if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
    };
    g("init", "-q");
    g("add", "-A");
    plant(r3, "std/plugins/ultron-context/.claude-plugin/plugin.json", '{"name":"ultron-context"}\n');
    plant(r3, "std/plugins/ultron-context/hooks/hooks.json", '{"modules":["./register.ts"]}\n');
    g("add", "std/plugins");
    plant(r3, "std/plugins/ultron-context/hooks/untracked.json", "{}\n");
    const w = spawnSync(process.execPath, [join(r3, "scripts", "pack-files.mjs"), "write"], {
      cwd: r3,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(w.status, w.stderr).toBe(0);
    const list = (await dryRunIn(r3)).files.map((f) => f.path);
    expect(list).toContain("std/plugins/ultron-context/.claude-plugin/plugin.json");
    expect(list).toContain("std/plugins/ultron-context/hooks/hooks.json");
    expect(list).not.toContain("std/plugins/ultron-context/hooks/untracked.json");
  }, 300_000);
});

// ================================================================== a documented run leaves its output in examples/

describe("T34 verify [consumer] [toctou] the README's offline SDLC run, then a pack, from the same tree", () => {
  it("[toctou] after `ultron run examples/sdlc/sdlc.ult ... --driver fake` the tarball is still the clean set", async () => {
    const root = copyTracked(join(work, "sdlc-run"), true);
    const before = (await dryRunIn(root)).files.map((f) => f.path).sort();
    const r = await runProc(
      process.execPath,
      [
        join(REPO, "dist", "cli", "bin.js"),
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
      { cwd: root, env: cliEnv(home), timeoutMs: 300_000 },
    );
    expect(r.code, r.all).toBe(0);
    const after = (await dryRunIn(root)).files.map((f) => f.path).sort();
    const added = after.filter((p) => !before.includes(p));
    expect(added, "files the run wrote into a shipped folder, now in the tarball").toEqual([]);
  }, 600_000);
});

// ================================================================== `files` negation: which npm honours it

// Tester round 2 (2026-11-27): this group pinned round 1's mechanism (the `!` entries were what kept run folders
// out, so removing them had to let a planted `.agents/` ship). Round 2 has no `!` entry: `files` names tracked files
// only, so run folders stay out whatever npm does with negations (npm 7 and 8 ignore them). The behaviour pinned now:
// there is no `!` entry, and planted run folders stay out both as committed and with any `!` entry stripped.
describe("T34 verify [indirection] run folders stay out without any `!` entry (not by .gitignore, not by negation)", () => {
  it("[indirection] `files` has no `!` entry, and planted examples/.agents/ and std/.ultron/ do not ship, before or after stripping `!` entries", async () => {
    const root = copyTracked(join(work, "neg"), true);
    plant(root, "examples/.agents/A/b/object.json", "{}\n");
    plant(root, "std/.ultron/runs/r/run.log.txt", "x\n");
    const withNeg = (await dryRunIn(root)).files.map((f) => f.path);
    expect(withNeg.filter((p) => p.includes("/.agents/") || p.includes("/.ultron/"))).toEqual([]);
    const pj = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { files: string[] };
    expect(
      pj.files.filter((f) => f.startsWith("!")),
      "no negation entry: npm 7 and 8 would ignore it",
    ).toEqual([]);
    pj.files = pj.files.filter((f) => !f.startsWith("!"));
    writeFileSync(join(root, "package.json"), `${JSON.stringify(pj, null, 2)}\n`);
    const noNeg = (await dryRunIn(root)).files.map((f) => f.path);
    expect(noNeg.filter((p) => p.includes("/.agents/") || p.includes("/.ultron/"))).toEqual([]);
  }, 300_000);

  it("[wrong type] the npm that packs honours `!` in `files` (npm 6 and npm 9+; npm 7 and 8 ignore it, npm/cli#2441)", async () => {
    const r = await npm(["--version"], work, env, 60_000);
    expect(r.code, r.all).toBe(0);
    const major = Number(r.stdout.trim().split(".")[0]);
    console.info(`T34 verify: npm ${r.stdout.trim()} packs here; engines.node >=22.22.2 bundles npm 10 or newer`);
    expect(major === 6 || major >= 9, `npm ${r.stdout.trim()}`).toBe(true);
    const engines = readPkg().engines as Record<string, unknown> | undefined;
    if (engines?.npm === undefined) {
      console.warn("T34 verify: package.json pins no engines.npm; a pack on npm 7 or 8 would ignore the `!` entries");
    }
  }, 90_000);
});

// ================================================================== the clean-clone flow, scripts enabled

describe("T34 verify [missing] [repeated] a clean clone: npm ci, npm pack WITH scripts, install, run", () => {
  let clone = "";
  let ok = false;
  let packOut = "";
  let packErr = "";
  let tgz = "";
  let pkg = "";
  let installLog = "";

  beforeAll(async () => {
    clone = copyTracked(join(work, "clone"), false);
    const ci = await npm(["ci", "--prefer-offline", "--no-audit", "--no-fund"], clone, env, 540_000);
    if (ci.code !== 0) {
      if (!(await registryReachable(env, clone))) return;
      throw new Error(`npm ci failed with the registry reachable (exit ${ci.code}):\n${ci.all}`);
    }
    // A stale dist/: an orphan of a deleted source, a build-info file, and a source change the old dist lacks.
    plant(clone, "dist/zz-orphan.js", "export const stale = 1;\n");
    plant(clone, "dist/tsconfig.tsbuildinfo", "{}\n");
    appendFileSync(join(clone, "src", "facts.ts"), "\nexport const T34_VERIFY_MARK = 34;\n");
    const dest = join(work, "clone-pack");
    mkdirSync(dest, { recursive: true });
    const p = await npm(["pack", "--json", "--pack-destination", dest], clone, env, 540_000);
    packOut = p.stdout;
    packErr = p.stderr;
    if (p.code !== 0) throw new Error(`npm pack with scripts failed (exit ${p.code}):\n${p.all}`);
    const name = readdirSync(dest).find((n) => n.endsWith(".tgz"));
    if (name === undefined) throw new Error(`no tarball:\n${p.all}`);
    tgz = join(dest, name);
    const prefix = join(work, `pfx ${ODD}`);
    mkdirSync(prefix, { recursive: true });
    const inst = await npm(
      ["install", tgz, "--prefix", prefix, "--prefer-offline", "--no-audit", "--no-fund"],
      prefix,
      env,
      540_000,
    );
    installLog = inst.all;
    if (inst.code !== 0) {
      if (!(await registryReachable(env, prefix))) return;
      throw new Error(`npm install of the clone's tarball failed (exit ${inst.code}):\n${inst.all}`);
    }
    pkg = join(prefix, "node_modules", pkgName());
    ok = true;
  }, 900_000);

  function ready(): boolean {
    if (!ok)
      console.warn("T34 verify: npm ci or the install could not reach the registry or the cache; skipped by return");
    return ok;
  }

  it("[repeated] `prepack` really ran: the packed list equals the checkout's clean set (examples included)", () => {
    if (!ready()) return;
    expect(packErr).toMatch(/prepack/);
    const names = tarEntries(tgz)
      .map((e) => e.path.replace(/^package\//, ""))
      .sort();
    const want = [...allowedSet()].sort();
    expect(
      names.filter((n) => !want.includes(n)),
      "extra",
    ).toEqual([]);
    expect(
      want.filter((n) => !names.includes(n)),
      "missing",
    ).toEqual([]);
  });

  it("[toctou] a stale dist/ does not ship: no orphan, no build info, and the packed dist/ is built from today's src/", () => {
    if (!ready()) return;
    const names = tarEntries(tgz).map((e) => e.path);
    expect(names).not.toContain("package/dist/zz-orphan.js");
    expect(names).not.toContain("package/dist/tsconfig.tsbuildinfo");
    expect(readFileSync(join(pkg, "dist", "facts.js"), "utf8")).toContain("T34_VERIFY_MARK");
  });

  it("[consumer] `npm pack --json` with scripts enabled prints only JSON on stdout (the build log must not corrupt it)", () => {
    if (!ready()) return;
    let parsed: unknown;
    let err = "";
    try {
      parsed = JSON.parse(packOut);
    } catch (e) {
      err = (e as Error).message;
    }
    const firstLine = packOut.split(/\r?\n/, 1)[0] ?? "";
    expect(
      err,
      `stdout is not JSON; its first line has ${firstLine.length} chars and starts with ${JSON.stringify(firstLine.slice(0, 16))}`,
    ).toBe("");
    expect(Array.isArray(parsed)).toBe(true);
  });

  it("[nested] check, build and an offline fake run of hello work from the clone's install, in a folder with odd letters", async () => {
    if (!ready()) return;
    const root = join(work, "proj", ODD);
    mkdirSync(join(root, "fx"), { recursive: true });
    cpSync(join(pkg, "examples", "hello.ult"), join(root, "hello.ult"));
    writeFileSync(join(root, "notes.md"), "# notes\n");
    writeFileSync(join(root, "fx", "Summarizer.init.json"), "[[]]\n");
    const sum = { title: "T", bullets: ["a"], tone: "plain" };
    writeFileSync(join(root, "fx", "Summarizer.summarize.json"), `${JSON.stringify([[{ structured: sum }]])}\n`);
    const bin = join(pkg, "dist", "cli", "bin.js");
    const run = (args: string[]) =>
      runProc(process.execPath, [bin, ...args], { cwd: root, env: cliEnv(home), timeoutMs: 120_000 });
    const c = await run(["check", "hello.ult"]);
    expect(c.code, c.all).toBe(0);
    const b = await run(["build", "hello.ult"]);
    expect(b.code, b.all).toBe(0);
    const url = pathToFileURL(join(root, "notes.md")).href;
    const r = await run(["run", "hello.ult", "--arg", `file=${url}`, "--driver", "fake", "--fixtures", "fx"]);
    expect(r.code, r.all).toBe(0);
    expect(r.stdout).toContain(`result: ${JSON.stringify(sum)}`);
    expect(r.all).not.toMatch(STACK);
  }, 400_000);

  it("[consumer] every shipped example checks from the install as documented: exit 0, and exit 2 for each *-refused.ult", async () => {
    if (!ready()) return;
    const root = join(work, "ex", ODD);
    mkdirSync(root, { recursive: true });
    const bin = join(pkg, "dist", "cli", "bin.js");
    const ults = readdirSync(join(pkg, "examples"), { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".ult") && !f.includes("sdlc"));
    expect(ults.length).toBeGreaterThan(10);
    const wrong: string[] = [];
    for (const f of ults) {
      const target = join(root, basename(f));
      cpSync(join(pkg, "examples", f), target);
      const r = await runProc(process.execPath, [bin, "check", basename(f)], {
        cwd: root,
        env: cliEnv(home),
        timeoutMs: 60_000,
      });
      const want = /-refused\.ult$/.test(f) ? 2 : 0;
      if (r.code !== want) wrong.push(`${f}: exit ${r.code}, want ${want}`);
      rmSync(target);
    }
    expect(wrong).toEqual([]);
    const noFixtures = ults.filter((f) => !/-refused\.ult$/.test(f) && f !== "hello.ult");
    console.info(
      `T34 verify: ${noFixtures.length} shipped examples have no fixtures, so they run only live (not offline from an install): ${noFixtures.join(", ")}`,
    );
  }, 600_000);

  it("[toctou] a pack whose build fails exits non-zero and writes no tarball (prepack deleted dist/ first)", async () => {
    if (!ready()) return;
    appendFileSync(join(clone, "src", "facts.ts"), "\nexport const = ;\n");
    const dest = join(work, "broken-pack");
    mkdirSync(dest, { recursive: true });
    const p = await npm(["pack", "--json", "--pack-destination", dest], clone, env, 540_000);
    expect(p.code).not.toBe(0);
    expect(readdirSync(dest).filter((n) => n.endsWith(".tgz"))).toEqual([]);
    if (!existsSync(join(clone, "dist"))) {
      console.warn("T34 verify: after a failed pack the clone has no dist/ until the next good build (plan risk)");
    }
  }, 600_000);

  it("[missing] the lock was only de-flagged: npm ci installed langium at the locked version, not a newer one", () => {
    if (!ready()) return;
    const lock = JSON.parse(readFileSync(join(REPO, "package-lock.json"), "utf8")) as {
      packages: Record<string, { version?: string; dev?: boolean }>;
    };
    const locked = lock.packages["node_modules/langium"];
    expect(locked?.dev, "langium is no longer a dev-only package in the lock").toBeUndefined();
    const got = JSON.parse(readFileSync(join(clone, "node_modules", "langium", "package.json"), "utf8")) as {
      version: string;
    };
    expect(got.version).toBe(locked?.version);
    expect(installLog).not.toMatch(/ERESOLVE|peer dep/i);
  });
});

// ================================================================== personal-data preview (reports, never fails)

interface TarFile {
  path: string;
  data: Buffer;
}

/** Entries of a .tgz with their bytes (ustar prefix and pax `path`). */
function tarEntries(file: string): TarFile[] {
  const buf = gunzipSync(readFileSync(file));
  const out: TarFile[] = [];
  let off = 0;
  let paxPath: string | undefined;
  const str = (b: Buffer) => {
    const z = b.indexOf(0);
    return b.subarray(0, z < 0 ? b.length : z).toString("utf8");
  };
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const size = Number.parseInt(str(h.subarray(124, 136)).trim() || "0", 8);
    const type = str(h.subarray(156, 157)) || "0";
    const prefix = str(h.subarray(257, 263)).startsWith("ustar") ? str(h.subarray(345, 500)) : "";
    const data = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      const m = /\d+ path=([^\n]*)\n/.exec(data.toString("utf8"));
      paxPath = m?.[1];
      continue;
    }
    if (type !== "0") continue;
    const name = str(h.subarray(0, 100));
    out.push({ path: paxPath ?? (prefix !== "" ? `${prefix}/${name}` : name), data });
    paxPath = undefined;
  }
  return out;
}

describe("T34 verify [consumer] personal-data preview of the tarball for the T37 publish gate", () => {
  it("[consumer] scans every packed file and reports FILE / CATEGORY / COUNT (never the matched text); never fails on a hit", async () => {
    const dest = join(work, "pd-pack");
    mkdirSync(dest, { recursive: true });
    const info = parsePackJson(
      await npm(["pack", "--json", "--ignore-scripts", "--pack-destination", dest], REPO, env, 180_000),
    );
    const files = tarEntries(join(dest, info.filename));
    expect(files.length, "the scan saw the tarball").toBe(info.entryCount);
    // Name words come from this machine and this repo at run time, so no name is written into this file.
    const words = new Set<string>();
    const addWords = (s: string) => {
      for (const w of s.split(/[^A-Za-z]+/)) if (w.length >= 4) words.add(w.toLowerCase());
    };
    addWords(basename(homedir()));
    try {
      addWords(userInfo().username);
    } catch {
      /* no user */
    }
    const authors = spawnSync("git", ["-C", REPO, "log", "--format=%an", "-n", "200"], {
      encoding: "utf8",
      windowsHide: true,
    });
    for (const a of new Set((authors.stdout ?? "").split(/\r?\n/))) addWords(a);
    for (const w of ["claude", "noreply", "anthropic", "user", "users", "admin", "runner"]) words.delete(w);
    const facts = parseYaml(readFileSync(join(REPO, "reference", "facts.yaml"), "utf8")) as {
      jira?: { site?: string };
    };
    const site = facts.jira?.site ?? "";
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const cats: [string, RegExp][] = [
      ["email (non-example domain)", /[A-Za-z0-9._%+-]+@(?!example\.(com|org|net)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
      ["email (example.com)", /[A-Za-z0-9._%+-]+@example\.(com|org|net)\b/g],
      ["owner name", words.size > 0 ? new RegExp([...words].map(esc).join("|"), "gi") : /$^/g],
      ["home path", /[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}[^\\/\s"']+|\/home\/[a-z][^/\s"']*|\/Users\/[A-Za-z][^/\s"']*/g],
      ["site/org name", site !== "" ? new RegExp(`${esc(site)}|atlassian\\.net`, "gi") : /atlassian\.net/gi],
      [
        "token or key",
        /sk-ant-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY/g,
      ],
      ["long base64 (40+)", /(?<![A-Za-z0-9+/=._-])[A-Za-z0-9+]{40,}={0,2}(?![A-Za-z0-9+/=])/g],
    ];
    const rows: string[] = [];
    for (const f of files) {
      const rel = f.path.replace(/^package\//, "");
      if (/\.local\.md$/i.test(rel)) rows.push(`${rel}\t.local.md note\t1`);
      const text = f.data.toString("utf8");
      for (const [cat, re] of cats) {
        const n = (text.match(re) ?? []).length;
        if (n > 0) rows.push(`${rel}\t${cat}\t${n}`);
      }
    }
    console.info(
      `T34 verify personal-data preview (${files.length} files; a hit is a T37 checklist item, not a T34 failure):\n${rows.length > 0 ? rows.join("\n") : "(no hits)"}`,
    );
    expect(Array.isArray(rows)).toBe(true);
  }, 240_000);
});

// ================================================================== the missing-facts error from the checkout

describe("T34 verify [missing] [consumer] a missing facts file, seen from the checkout's built loader", () => {
  it("[missing] loadFacts on a missing path throws one line naming the path and reference/facts.yaml, with the errno code", async () => {
    const facts = (await import(pathToFileURL(join(REPO, "dist", "facts.js")).href)) as {
      loadFacts(p?: string): unknown;
    };
    const gone = join(work, `no facts ${ODD}`, "facts.yaml");
    let msg = "";
    try {
      facts.loadFacts(gone);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain(gone);
    expect(msg).toMatch(/ENOENT/);
    expect(msg).toMatch(/reference\/facts\.yaml/);
    expect(msg.includes("\n")).toBe(false);
  });

  it("[wrong type] a facts path that is a folder gives the 'cannot be read' error with its code, not a raw Node error", async () => {
    const facts = (await import(pathToFileURL(join(REPO, "dist", "facts.js")).href)) as {
      loadFacts(p?: string): unknown;
    };
    const dir = join(work, "facts-dir");
    mkdirSync(dir, { recursive: true });
    let msg = "";
    try {
      facts.loadFacts(dir);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/^the facts file cannot be read \(E[A-Z]+\): /);
    expect(msg).toContain(dir);
  });
});
