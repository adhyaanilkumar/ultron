// T29 tester round 1 VERIFY (tasks.md T29). Written by the independent tester after the developer's fix e7b7be8.
// Developers never edit tests/acceptance/T29/. Probes what core-twice.test.ts did not: near-copies, hard links,
// links outside the root, several spellings in one run, cwd placement, a locked prelude, identity on odd inputs,
// and every tracked .ult file's result against the v0-lang baseline (recorded by running both binaries).
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sameFile } from "../../../src/cli/identity.js";
import { main } from "../../../src/cli/main.js";
import { CORE_PATH, isPrelude, loadProject } from "../../../src/cli/project.js";
import {
  codeLines,
  declsOf,
  dupLines,
  IS_WIN,
  killAll,
  linesOf,
  makeSandbox,
  REPO,
  REPO_CORE,
  type Sandbox,
} from "./helpers.js";

const T = 60_000;
const CORE_DECLS = declsOf(REPO_CORE);

let sb: Sandbox;
/** A temp folder OUTSIDE the sandbox project root (for links and copies that live elsewhere). */
let outside: string;
const extraLinks: string[] = [];
beforeAll(() => {
  sb = makeSandbox();
  outside = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t29 verify ")));
}, 120_000);
afterAll(() => {
  killAll();
  for (const l of extraLinks.reverse()) {
    try {
      rmSync(l, { force: true });
    } catch {
      /* gone */
    }
  }
  rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  sb?.cleanup();
}, 60_000);

const noTrace = (all: string) => linesOf(all).filter((l) => /^\s+at\s/.test(l));

function expectOk(r: { code: number | null; stdout: string; stderr: string; all: string }, abs: string): void {
  expect(dupLines(r.all), r.all).toEqual([]);
  expect(r.code, r.all).toBe(0);
  expect(r.stdout).toBe(`ok: ${abs}\n`);
  expect(r.stderr).toBe("");
}

/** Every core declaration reported exactly once (a real redeclaration of the whole prelude). */
function expectAllCoreDups(all: string): void {
  for (const d of CORE_DECLS) {
    const hits = codeLines(all, `duplicate-${d.kind}`).filter((l) => l.includes(`: error: ${d.name} is declared`));
    expect(hits, `${d.kind} ${d.name}\n${all}`).toHaveLength(1);
  }
  expect(dupLines(all)).toHaveLength(CORE_DECLS.length);
}

function tryJunction(target: string, at: string): boolean {
  try {
    symlinkSync(target, at, "junction");
    extraLinks.push(at);
    return true;
  } catch {
    return false;
  }
}

// ======================================================================= near-copies are user files

describe("T29 verify [repeated] a near-copy of core is a different file and reports duplicates", () => {
  it(
    "[repeated] a copy with ONE byte changed (Verdict -> Verdicu): every other core name reported, Verdict not",
    async () => {
      const text = readFileSync(sb.core, "utf8");
      expect(text).toContain("enum Verdict");
      sb.write("onebyte.ult", text.replace("enum Verdict", "enum Verdicu"));
      const r = await sb.run(["check", "onebyte.ult"]);
      expect(r.code, r.all).toBe(2);
      const others = CORE_DECLS.filter((d) => d.name !== "Verdict");
      expect(dupLines(r.all)).toHaveLength(others.length);
      expect(r.all).not.toContain("Verdict is declared more than once");
      expect(noTrace(r.all)).toEqual([]);
    },
    T,
  );

  it(
    "[repeated] a copy with a BOM prefix, and one with CRLF line ends: each reports every core name once",
    async () => {
      const text = readFileSync(sb.core, "utf8").replace(new RegExp(`^${String.fromCodePoint(0xfeff)}`), "");
      sb.write("bom-copy.ult", `${String.fromCodePoint(0xfeff)}${text}`);
      const a = await sb.run(["check", "bom-copy.ult"]);
      expect(a.code, a.all).toBe(2);
      expectAllCoreDups(a.all);
      sb.write("crlf-copy.ult", text.replace(/\r?\n/g, "\r\n"));
      const b = await sb.run(["check", "crlf-copy.ult"]);
      expect(b.code, b.all).toBe(2);
      expectAllCoreDups(b.all);
    },
    T,
  );

  it(
    "[consumer] another project's own <cwd>/std/core.ult (a byte copy; the prelude is the install's): duplicates",
    async () => {
      const proj = join(outside, "other proj");
      mkdirSync(join(proj, "std"), { recursive: true });
      writeFileSync(join(proj, "std", "core.ult"), readFileSync(sb.core));
      const r = await sb.run(["check", "std/core.ult"], proj);
      expect(r.code, r.all).toBe(2);
      expectAllCoreDups(r.all);
    },
    T,
  );

  it(
    "[over-refusal] another project's own std/core.ult with its own content (enum Mood) is a normal file: ok",
    async () => {
      const proj = join(outside, "own core proj");
      mkdirSync(join(proj, "std"), { recursive: true });
      const f = join(proj, "std", "core.ult");
      writeFileSync(f, "enum Mood { calm }\n");
      expectOk(await sb.run(["check", "std/core.ult"], proj), f);
    },
    T,
  );
});

// ======================================================================= the same file through links

describe("T29 verify [indirection] the same file through hard links and links outside the root", () => {
  it(
    "[indirection] a hard link to core inside the project root is core: ok, exit 0",
    async () => {
      const hl = join(sb.root, "hard-core.ult");
      try {
        linkSync(sb.core, hl);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EPERM" || (e as NodeJS.ErrnoException).code === "EXDEV") return;
        throw e;
      }
      expectOk(await sb.run(["check", "hard-core.ult"]), hl);
    },
    T,
  );

  it(
    "[indirection] a hard link to core OUTSIDE the project root is core (package std, not package-outside-root)",
    async () => {
      const hl = join(outside, "hl-core.ult");
      try {
        linkSync(sb.core, hl);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EPERM" || (e as NodeJS.ErrnoException).code === "EXDEV") return;
        throw e;
      }
      expectOk(await sb.run(["check", hl]), hl);
      expect(sameFile(hl, sb.core)).toBe(true);
    },
    T,
  );

  it(
    "[indirection] a directory symlink (not a junction) to std: check <link>/core.ult is ok (EPERM: skipped)",
    async () => {
      const at = join(sb.root, "std-dirsym");
      try {
        symlinkSync(join(sb.root, "std"), at, "dir");
        extraLinks.push(at);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EPERM") return;
        throw e;
      }
      expectOk(await sb.run(["check", "std-dirsym/core.ult"]), join(at, "core.ult"));
    },
    T,
  );

  it(
    "[indirection] a junction OUTSIDE the root pointing at std, and a junction to that junction: both are core",
    async () => {
      if (!IS_WIN) return;
      const j1 = join(outside, "j1");
      const j2 = join(outside, "j2");
      expect(tryJunction(join(sb.root, "std"), j1)).toBe(true);
      expect(tryJunction(j1, j2)).toBe(true);
      expectOk(await sb.run(["check", join(j1, "core.ult")]), join(j1, "core.ult"));
      expectOk(await sb.run(["check", join(j2, "core.ult")]), join(j2, "core.ult"));
    },
    T,
  );

  it(
    "[repeated] one file imports core by four spellings (plain, .. segment, hard link, junction): ok, exit 0",
    async () => {
      const hl = join(sb.root, "hl4", "core-hl.ult");
      mkdirSync(join(sb.root, "hl4"), { recursive: true });
      let haveHl = true;
      try {
        linkSync(sb.core, hl);
      } catch {
        haveHl = false;
      }
      const haveJ = IS_WIN && sb.link("jstd4", join(sb.root, "std"), "junction");
      const imports = ['import "std/core.ult"', 'import "./std/../std/core.ult"'];
      if (haveHl) imports.push('import "hl4/core-hl.ult"');
      if (haveJ) imports.push('import "jstd4/core.ult"');
      const f = sb.write("four.ult", `${imports.join("\n")}\n\nenum Mood { calm }\n`);
      expectOk(await sb.run(["check", "four.ult"]), f);
    },
    T,
  );

  it(
    "[nested] lib.ult imports core and redeclares Verdict; main.ult imports lib.ult and core: exactly one duplicate",
    async () => {
      sb.write("nest/lib.ult", 'import "../std/core.ult"\n\nenum Verdict { yes, no }\n');
      sb.write("nest/main.ult", 'import "lib.ult"\nimport "../std/core.ult"\n\nenum Mood { calm }\n');
      const r = await sb.run(["check", "nest/main.ult"]);
      expect(r.code, r.all).toBe(2);
      const d = dupLines(r.all);
      expect(d, r.all).toHaveLength(1);
      expect(d[0]).toContain("Verdict is declared more than once");
      expect(d[0]).toContain("[duplicate-enum]");
      expect(d[0]).toMatch(/lib\.ult:3\b/);
    },
    T,
  );

  it(
    "[repeated] importing core AND a byte copy of core: every core name reported once (the copy), not twice",
    async () => {
      sb.copyCore("cc/copy.ult");
      sb.write("cc/main.ult", 'import "../std/core.ult"\nimport "copy.ult"\n\nenum Mood { calm }\n');
      const r = await sb.run(["check", "cc/main.ult"]);
      expect(r.code, r.all).toBe(2);
      expectAllCoreDups(r.all);
    },
    T,
  );
});

// ======================================================================= cwd placement, build, run

describe("T29 verify [consumer] where the cwd is, and what build and run do", () => {
  it(
    "[consumer] check core with the cwd inside std, at a folder outside the root, and at the drive root: ok each",
    async () => {
      expectOk(await sb.run(["check", "core.ult"], join(sb.root, "std")), sb.core);
      expectOk(await sb.run(["check", sb.core], outside), sb.core);
      expectOk(await sb.run(["check", sb.core], parse(sb.root).root), sb.core);
    },
    T,
  );

  it(
    "[consumer] build of the checkout's std/core.ult from a temp cwd writes only <cwd>/.ultron/build; git status unchanged",
    async () => {
      const git = () =>
        spawnSync("git", ["-C", REPO, "status", "--porcelain", "--untracked-files=all"], {
          encoding: "utf8",
          windowsHide: true,
        }).stdout;
      const before = git();
      const cwd = join(outside, "build cwd");
      mkdirSync(cwd, { recursive: true });
      const r = await cliIn(["build", REPO_CORE], cwd);
      expect(dupLines(r.all)).toEqual([]);
      expect(r.code, r.all).toBe(0);
      expect(r.stdout).toBe(`built: ${join(cwd, ".ultron", "build")}\n`);
      expect(git()).toBe(before);
    },
    T,
  );

  it(
    "[consumer] run std/core.ult says exactly what run says for any file without a program",
    async () => {
      const fx = join(sb.root, "fx-verify");
      mkdirSync(fx, { recursive: true });
      const plain = sb.write("noprog.ult", "enum Mood { calm }\n");
      const a = await sb.run(["run", "noprog.ult", "--driver", "fake", "--fixtures", fx]);
      const b = await sb.run(["run", "std/core.ult", "--driver", "fake", "--fixtures", fx]);
      expect(a.code, a.all).toBe(2);
      expect(b.code, b.all).toBe(a.code);
      expect(a.stderr).toBe(`${plain}: error: the file has no program to run.\n`);
      expect(b.stderr).toBe(`${sb.core}: error: the file has no program to run.\n`);
      expect(b.stdout).toBe(a.stdout);
    },
    T,
  );

  it(
    "[wrong type] check core.ult plus another file: one-file usage error, nothing checked",
    async () => {
      for (const args of [
        ["check", "std/core.ult", "examples/hello.ult"],
        ["build", "examples/hello.ult", "std/core.ult"],
      ]) {
        const r = await sb.run(args);
        expect(r.code).toBe(2);
        expect(r.stderr).toContain(`takes exactly one file, got 2.`);
        expect(dupLines(r.all)).toEqual([]);
        expect(r.stdout).toBe("");
      }
    },
    T,
  );

  it(
    "[consumer] performance: check std/core.ult finishes in under 5 s (child process, cold)",
    async () => {
      const t0 = Date.now();
      expectOk(await sb.run(["check", "std/core.ult"]), sb.core);
      expect(Date.now() - t0).toBeLessThan(5_000);
    },
    T,
  );
});

// ======================================================================= odd inputs to the identity test

describe("T29 verify [missing] [wrong type] sameFile / isPrelude never throw and only say same for the same file", () => {
  it(
    "[missing] non-existent paths, empty string, a NUL byte, a folder: false, no throw",
    () => {
      const nope = join(outside, "does-not-exist.ult");
      for (const p of [nope, "", "a\0b.ult", join(REPO, "std"), join(REPO, "std", "core.ult", "x")]) {
        expect(() => isPrelude(p), JSON.stringify(p)).not.toThrow();
        expect(isPrelude(p), JSON.stringify(p)).toBe(false);
        expect(sameFile(p, p), JSON.stringify(p)).toBe(false);
      }
      expect(isPrelude(CORE_PATH)).toBe(true);
      expect(sameFile(join(REPO, "std", "sdlc.ult"), CORE_PATH)).toBe(false);
    },
    T,
  );

  it(
    "[wrong type] the std folder and a junction to it are never 'the prelude' (folders are not files)",
    () => {
      expect(isPrelude(join(REPO, "std"))).toBe(false);
      if (!IS_WIN) return;
      const j = join(outside, "jfold");
      expect(tryJunction(join(REPO, "std"), j)).toBe(true);
      expect(isPrelude(j)).toBe(false);
      expect(isPrelude(join(j, "core.ult"))).toBe(true);
    },
    T,
  );

  it(
    "[toctou] the user's file vanishes after the CLI resolved it: loadProject never returns a clean build",
    async () => {
      const gone = join(outside, "gone.ult");
      let res: Awaited<ReturnType<typeof loadProject>> | undefined;
      let threw = false;
      try {
        res = await loadProject(outside, gone);
      } catch {
        threw = true;
      }
      expect(threw || (res !== undefined && res.errors.length > 0 && res.built === undefined)).toBe(true);
    },
    T,
  );

  it(
    "[toctou] a copy of core that is replaced by a hard link of core between two loads: the second load is ok",
    async () => {
      const f = join(outside, "swap", "core.ult");
      mkdirSync(join(outside, "swap"), { recursive: true });
      writeFileSync(f, readFileSync(CORE_PATH));
      const first = await loadProject(join(outside, "swap"), f);
      expect(dupLines(first.errors.join("\n")).length).toBe(CORE_DECLS.length);
      rmSync(f);
      try {
        linkSync(CORE_PATH, f);
      } catch {
        return;
      }
      const second = await loadProject(join(outside, "swap"), f);
      expect(second.errors, second.errors.join("\n")).toEqual([]);
      // And back: a copy again reports every name (no stale "this path is core" cache).
      rmSync(f);
      writeFileSync(f, readFileSync(CORE_PATH));
      const third = await loadProject(join(outside, "swap"), f);
      expect(dupLines(third.errors.join("\n")).length).toBe(CORE_DECLS.length);
    },
    T,
  );
});

// ======================================================================= a locked prelude

/** Holds `file` open with FileShare None (Windows PowerShell) until killed; resolves once the lock is held. */
function lockFile(file: string): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const ps = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$f=[System.IO.File]::Open($env:T29_LOCK,'Open','Read','None'); 'locked'; Start-Sleep 30; $f.Close()`,
      ],
      { env: { ...process.env, T29_LOCK: file }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    const timer = setTimeout(() => {
      ps.kill("SIGKILL");
      reject(new Error(`lock not taken: ${out}`));
    }, 20_000);
    ps.stdout.setEncoding("utf8");
    ps.stdout.on("data", (d: string) => {
      out += d;
      if (out.includes("locked")) {
        clearTimeout(timer);
        resolve(ps);
      }
    });
    ps.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

describe("T29 verify [toctou] the prelude locked by another process", () => {
  it(
    "[toctou] Windows: core held with FileShare None: check core / check a user file give a clean error, exit != 0, never ok, no stack",
    async () => {
      if (!IS_WIN) return;
      const user = sb.write("lockuser.ult", "enum Mood { calm }\n");
      const ps = await lockFile(sb.core);
      try {
        for (const args of [
          ["check", "std/core.ult"],
          ["check", user],
          ["build", "std/core.ult"],
        ]) {
          const r = await sb.run(args);
          expect(r.code, r.all).not.toBe(0);
          expect(r.code, r.all).not.toBeNull();
          expect(r.stdout).not.toMatch(/^ok: /);
          expect(r.stdout).not.toMatch(/^built: /);
          expect(noTrace(r.all), r.all).toEqual([]);
          expect(dupLines(r.all)).toEqual([]);
          expect(r.stderr).toMatch(/EBUSY|locked|cannot|error/i);
        }
      } finally {
        ps.kill("SIGKILL");
      }
      await new Promise((res) => setTimeout(res, 500));
      expectOk(await sb.run(["check", "std/core.ult"]), sb.core);
    },
    T,
  );
});

// ======================================================================= over-refusal: every tracked .ult file

interface InProc {
  code: number;
  stdout: string;
  stderr: string;
  all: string;
}

async function cliIn(argv: string[], cwd: string): Promise<InProc> {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    stdout: { write: (t: string) => (stdout += t) },
    stderr: { write: (t: string) => (stderr += t) },
    stdin: Readable.from([]),
    cwd,
    env: { NO_COLOR: "1" },
  });
  return { code, stdout, stderr, all: stdout + stderr };
}

/**
 * Exit codes of `ultron check <file>` (cwd = the repo) on v0-lang 779188a, recorded by the tester with both
 * binaries side by side (every output identical after the root path, except std/core.ult). Files not listed: 0.
 */
const BASELINE_EXIT_2 = new Set([
  "tests/fixtures/bad/check-duplicate-decl.ult",
  "tests/fixtures/bad/check-missing-abstract-method.ult",
  "tests/fixtures/bad/check-missing-interface-method.ult",
  "tests/fixtures/bad/check-unknown-type.ult",
  "tests/fixtures/bad/check-unresolved-import.ult",
  "tests/fixtures/check/std/core.ult",
]);
/** Files whose baseline output had duplicate lines (a real duplicate; a byte-different core lookalike). */
const BASELINE_DUPS: Record<string, number> = {
  "tests/fixtures/bad/check-duplicate-decl.ult": 1,
  "tests/fixtures/check/std/core.ult": 11,
};

const tracked = spawnSync("git", ["-C", REPO, "ls-files", "*.ult"], { encoding: "utf8", windowsHide: true })
  .stdout.split(/\r?\n/)
  .filter((l) => l.endsWith(".ult"));

describe("T29 verify [over-refusal] every tracked .ult file checks as on v0-lang (std/core.ult now ok)", () => {
  it("[over-refusal] the repo has its .ult files (examples, std, fixtures)", () => {
    expect(tracked.length).toBeGreaterThanOrEqual(40);
    for (const f of [
      "examples/hello.ult",
      "examples/reviewers.ult",
      "examples/sdlc/sdlc.ult",
      "std/core.ult",
      "std/sdlc.ult",
    ]) {
      expect(tracked).toContain(f);
    }
  });

  for (const rel of tracked) {
    it(
      `[over-refusal] check ${rel}`,
      async () => {
        const r = await cliIn(["check", rel], REPO);
        const abs = join(REPO, ...rel.split("/"));
        const syntax = /\/syntax-[^/]+\.ult$/.test(rel);
        const want = syntax || BASELINE_EXIT_2.has(rel) ? 2 : 0;
        expect(r.code, r.all).toBe(want);
        expect(dupLines(r.all), r.all).toHaveLength(BASELINE_DUPS[rel] ?? 0);
        expect(noTrace(r.all)).toEqual([]);
        if (want === 0) expect(r.stdout).toBe(`ok: ${abs}\n`);
        // Diagnostic lines are the user's lines: never past the file's own last line.
        const lines = readFileSync(abs, "utf8").split("\n").length;
        for (const l of linesOf(r.all)) {
          const m = new RegExp(`${abs.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(\\d+):`).exec(l);
          if (m) expect(Number(m[1]), l).toBeLessThanOrEqual(lines);
        }
      },
      T,
    );
  }
});
