// T28 tester round 2 VERIFY (independent tester, never the developer). Attacks the round 2 design: loadProject
// is the only loader (one read per file, imports resolved by decision 49: relative to the importing file, else to
// the project root), and T03's checker is handed that graph (`loadedImportsOf`) and reads nothing itself.
// tasks.md T28; spec 3.1 (import, package), 5.1 checker, 5.2 data flow, 5.5 exit codes.
// Most tests run the built dist/cli/bin.js as a child process in a temp project (T16's helpers). In-process tests
// (main from src/cli/main.ts) count file-system calls through a pass-through `node:fs` mock, or inject a checker
// that wraps the real one to make a race deterministic. `run` always uses `--driver fake`.
// Kinds in titles: [missing] [repeated] [wrong type] [nested] [indirection] [consumer] [over-refusal] [toctou].
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkFile } from "../../../src/checker/index.js";
import { checkModule } from "../../../src/cli/checker.js";
import { main } from "../../../src/cli/main.js";
import { type CheckFn, loadedImportsOf } from "../../../src/cli/project.js";
import type { Module } from "../../../src/language/parse.js";
import {
  makeProject,
  type ProcResult,
  type Project,
  REPO,
  runCli,
  runIdOf,
  show,
  sink,
  writeDoc,
} from "../T16/helpers.js";
import { DOC_REF, GATED } from "../T16/sources.js";
import {
  BOM,
  type Expected,
  errorsOf,
  expectExit,
  expectNothingStarted,
  expectOnly,
  type Fx,
  fx,
  pos,
} from "./helpers.js";

// ------------------------------------------------------------------ a pass-through node:fs that logs every call

const fsLog = vi.hoisted(() => ({ calls: [] as { fn: string; path: string }[] }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const names = [
    "readFileSync",
    "statSync",
    "lstatSync",
    "existsSync",
    "openSync",
    "readSync",
    "readdirSync",
    "accessSync",
    "realpathSync",
  ] as const;
  const fake: Record<string, unknown> = {};
  for (const name of names) {
    const fn = real[name] as unknown as (...args: unknown[]) => unknown;
    const wrapped = (...args: unknown[]) => {
      fsLog.calls.push({ fn: name, path: String(args[0]) });
      return fn(...args);
    };
    if (name === "realpathSync") {
      const native = real.realpathSync.native as unknown as (...args: unknown[]) => unknown;
      Object.assign(wrapped, {
        native: (...args: unknown[]) => {
          fsLog.calls.push({ fn: "realpathSync.native", path: String(args[0]) });
          return native(...args);
        },
      });
    }
    fake[name] = wrapped;
  }
  return { ...real, ...fake, default: { ...real, ...fake } };
});

const T = 120_000;

let projects: Project[] = [];
afterEach(() => {
  for (const p of projects) p.cleanup();
  projects = [];
});

function project(): Project {
  const p = makeProject();
  projects.push(p);
  return p;
}

function cli(proj: Project, args: string[], input?: string): Promise<ProcResult> {
  return runCli(args, {
    cwd: proj.root,
    env: proj.env(),
    timeoutMs: 90_000,
    ...(input === undefined ? {} : { input }),
  });
}

function fake(proj: Project, answers: Fx): string[] {
  return ["--driver", "fake", "--fixtures", proj.fixtures("fx", answers)];
}

function expectOk(r: ProcResult, file: string): void {
  expectExit(r, 0);
  expect(r.stdout, show(r)).toContain(`ok: ${file}`);
  expect(errorsOf(r), show(r)).toEqual([]);
}

/** In-process `main` with an optional injected checker; returns exit code and the two streams. */
async function inProc(proj: Project, argv: string[], check?: CheckFn) {
  const out = sink();
  const err = sink();
  const code = await main(argv, { cwd: proj.root, stdout: out, stderr: err, env: {} }, check ? { check } : {});
  return { code, out: out.text(), err: err.text() };
}

const fold = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p).replaceAll("\\", "/");
const NUL = String.fromCodePoint(0);

const X_LIB = `agent X {\n  model: "sonnet"\n  tools: ["Read"]\n  greet() -> text """Hi."""\n}\n`;
const USES_X = (imp: string) =>
  `import "${imp}"\n\nprogram P() {\n  let x = new X()\n  let r = x.greet()\n  return r\n}\n`;
/** Class X, but with Bash: the same name as X_LIB, so a program that uses X still compiles. */
const X_BASH = X_LIB.replace('["Read"]', '["Read", "Bash"]');
const SHELL = `agent Shell {\n  model: "sonnet"\n  tools: ["Read", "Bash"]\n  greet() -> text """Hi."""\n}\n`;
const NO_PROGRAM_USE = (imps: string[]) =>
  `${imps.map((i) => `import "${i}"`).join("\n")}\n\nprogram P() {\n  return 1\n}\n`;

// ------------------------------------------------------------------ [toctou] one read per file, by the loader

describe("T28 verify2 [toctou] every project file is read once per CLI run, and only by the loader", () => {
  it(
    "[toctou][repeated] check and build of a 4-file project with a diamond and a root-fallback import: each .ult file read exactly once, never opened another way",
    async () => {
      const proj = project();
      const x = proj.write("lib/x.ult", X_LIB);
      const mid = proj.write("app/mid.ult", `import "lib/x.ult"\n`);
      const other = proj.write("app/other.ult", `import "../lib/x.ult"\n`);
      const file = proj.write("app/main.ult", USES_X("./mid.ult").replace("\n\n", `\nimport "./other.ult"\n\n`));
      for (const cmd of ["check", "build"]) {
        const from = fsLog.calls.length;
        const r = await inProc(proj, [cmd, file]);
        expect(r.code, `${cmd}\n${r.out}\n${r.err}`).toBe(0);
        const mine = fsLog.calls.slice(from).filter((c) => fold(c.path).startsWith(fold(proj.root)));
        const reads: Record<string, number> = {};
        for (const c of mine) {
          if (c.fn === "readFileSync" && c.path.endsWith(".ult")) reads[fold(c.path)] = (reads[fold(c.path)] ?? 0) + 1;
        }
        expect(reads, cmd).toEqual({ [fold(x)]: 1, [fold(mid)]: 1, [fold(other)]: 1, [fold(file)]: 1 });
        expect(
          mine.filter((c) => (c.fn === "openSync" || c.fn === "readSync") && c.path.endsWith(".ult")),
          cmd,
        ).toEqual([]);
      }
    },
    T,
  );

  it(
    "[toctou] while the checker runs (every module) no fs call of any kind is made: no read, stat, lstat, exists, open, readdir or realpath",
    async () => {
      const proj = project();
      proj.write("std/sdlc.ult", X_LIB.replace("agent X", "agent Par"));
      proj.write("lib/mid.ult", `import "std/sdlc.ult"\n`);
      const src = `import "lib/mid.ult"\n\nagent Kid extends Par {\n  tools: ["Read", "Write"]\n}\n\nprogram P() {\n  let k = new Kid()\n  let r = k.greet()\n  return r\n}\n`;
      const file = proj.write("app/main.ult", src);
      const during: { fn: string; path: string }[] = [];
      let calls = 0;
      const counting: CheckFn = (ast, f) => {
        const from = fsLog.calls.length;
        const d = checkModule(ast, f);
        during.push(...fsLog.calls.slice(from));
        calls++;
        return d;
      };
      const r = await inProc(proj, ["check", file], counting);
      expect(calls).toBe(3);
      expect(r.code, r.err).toBe(2);
      expect(r.err).toContain("[tools-widened]");
      expect(during).toEqual([]);
    },
    T,
  );

  it(
    "[toctou] an imported file replaced after the loader read it (other text, other size, Bash at another line): the line judged is the loaded text's",
    async () => {
      const proj = project();
      // Loaded: Bash on line 5 (three comment lines first). On disk at check time: Bash on line 3, and longer.
      const loaded = `// one\n// two\n// three\n${X_BASH}`;
      const lib = proj.write("lib/x.ult", loaded);
      const file = proj.write("main.ult", USES_X("./lib/x.ult"));
      let swapped = false;
      const racing: CheckFn = (ast, f) => {
        if (!swapped) {
          writeFileSync(lib, `${X_BASH}${"// padding so the size changes\n".repeat(50)}`, "utf8");
          swapped = true;
        }
        return checkModule(ast, f);
      };
      const r = await inProc(proj, ["check", file], racing);
      expect(swapped).toBe(true);
      expect(r.code, r.err).toBe(2);
      const at = pos(loaded, '"Bash"');
      expect(r.err).toContain(`${lib}:${at.line}:${at.col}: error: `);
      expect(r.err.match(/\[bash-forbidden\]/g) ?? [], r.err).toHaveLength(1);
    },
    T,
  );

  it(
    "[toctou] loaded clean, replaced on disk by a Bash version (then by a folder of the same name): build exits 0 and writes the loaded class",
    async () => {
      for (const kind of ["bash file", "folder"]) {
        const proj = project();
        const lib = proj.write("lib/x.ult", X_LIB);
        const file = proj.write("main.ult", USES_X("./lib/x.ult"));
        let swapped = false;
        const racing: CheckFn = (ast, f) => {
          if (!swapped) {
            if (kind === "folder") {
              rmSync(lib, { force: true });
              mkdirSync(lib, { recursive: true });
            } else writeFileSync(lib, X_BASH, "utf8");
            swapped = true;
          }
          return checkModule(ast, f);
        };
        const r = await inProc(proj, ["build", file], racing);
        expect(swapped, kind).toBe(true);
        expect(r.code, `${kind}\n${r.err}`).toBe(0);
        const built = readFileSync(join(proj.root, ".ultron", "build", "X.json"), "utf8");
        expect(built, kind).not.toContain("Bash");
      }
    },
    T,
  );

  it(
    "[toctou][wrong type] POSIX: an import of a named pipe (FIFO) is refused at once with an error naming it; never a hang or ok",
    async () => {
      if (process.platform === "win32") return;
      const proj = project();
      const fifo = join(proj.root, "lib", "pipe.ult");
      mkdirSync(join(proj.root, "lib"), { recursive: true });
      const made = spawnSync("mkfifo", [fifo]);
      if (made.status !== 0) return;
      const file = proj.write("main.ult", NO_PROGRAM_USE(["./lib/pipe.ult"]));
      const r = await cli(proj, ["check", file]);
      expectExit(r, 2);
      expect(r.stdout, show(r)).not.toMatch(/^ok: /m);
      expect(r.stderr, show(r)).toContain("pipe.ult");
    },
    T,
  );
});

// ------------------------------------------------------------------ [repeated] one file, many spellings

describe("T28 verify2 [repeated][indirection] the same file reached by several import spellings is one module", () => {
  it(
    "[repeated][indirection] ../x/a.ult, x/a.ult (root fallback) and ../x/./a.ult via ./mid.ult: one bash-forbidden line, at x/a.ult's own position",
    async () => {
      const proj = project();
      const a = proj.write("x/a.ult", `// a\n${SHELL}`);
      proj.write("app/mid.ult", `import "../x/./a.ult"\n`);
      const main = proj.write("app/main.ult", NO_PROGRAM_USE(["../x/a.ult", "x/a.ult", "./mid.ult"]));
      for (const cmd of ["check", "build"]) {
        const r = await cli(proj, [cmd, main]);
        expectExit(r, 2);
        expectOnly(r, [{ file: a, ...pos(`// a\n${SHELL}`, '"Bash"'), rule: "bash-forbidden" }]);
        expect(r.stderr, show(r)).not.toMatch(/duplicate-(class|enum|type|doc|interface)/);
      }
    },
    T,
  );

  it(
    "[repeated][over-refusal] the valid version: class X reached by three spellings (and, on Windows, a fourth in other letter case) checks ok with no duplicate-* line",
    async () => {
      const proj = project();
      proj.write("x/a.ult", X_LIB);
      proj.write("app/mid.ult", `import "../x/./a.ult"\n`);
      const imps = ["../x/a.ult", "x/a.ult", "./mid.ult"];
      if (process.platform === "win32") imps.push("../X/A.ULT");
      const src = `${imps.map((i) => `import "${i}"`).join("\n")}\n\nprogram P() {\n  let x = new X()\n  let r = x.greet()\n  return r\n}\n`;
      const main = proj.write("app/main.ult", src);
      const c = await cli(proj, ["check", main]);
      expectOk(c, main);
      const r = await cli(proj, ["run", main, ...fake(proj, fx(["X"], { "X.greet": "hi" }))]);
      expectExit(r, 0);
      expect(r.stdout, show(r)).toContain('result: "hi"');
    },
    T,
  );
});

// ------------------------------------------------------------------ [nested] graph shapes with errors

describe("T28 verify2 [nested] diamonds, cycles and long chains with errors", () => {
  it(
    "[nested][repeated] a diamond with errors in a side and in the shared bottom: each line once, the same order in two runs and in check vs build",
    async () => {
      const proj = project();
      const dSrc = `// d\n${SHELL.replace("Shell", "Bottom")}`;
      const bSrc = `import "../deep/d.ult"\n\n${SHELL.replace("Shell", "Side")}`;
      const d = proj.write("deep/d.ult", dSrc);
      const b = proj.write("left/b.ult", bSrc);
      proj.write("right/c.ult", `import "../deep/d.ult"\n`);
      const a = proj.write("a.ult", NO_PROGRAM_USE(["./left/b.ult", "./right/c.ult"]));
      const want: Expected[] = [
        { file: d, ...pos(dSrc, '"Bash"'), rule: "bash-forbidden" },
        { file: b, ...pos(bSrc, '"Bash"'), rule: "bash-forbidden" },
      ];
      const one = await cli(proj, ["check", a]);
      expectExit(one, 2);
      const got = errorsOf(one).map((l) => `${fold(l.file)}:${l.line}:${l.col} ${l.rule}`);
      expect(got.sort(), show(one)).toEqual(want.map((e) => `${fold(e.file)}:${e.line}:${e.col} ${e.rule}`).sort());
      const two = await cli(proj, ["check", a]);
      expect(two.stderr, "the same stderr, byte for byte, on a second run").toBe(one.stderr);
      const bld = await cli(proj, ["build", a]);
      expectExit(bld, 2);
      expect(errorsOf(bld).map((l) => l.raw)).toEqual(errorsOf(one).map((l) => l.raw));
    },
    T,
  );

  it(
    "[nested] a three-file cycle (a -> b -> c -> a) with a Bash class in c, and a file importing itself: exit 2, one import-cycle line each, never ok, no internal failure",
    async () => {
      const proj = project();
      proj.write("b.ult", `import "./c.ult"\n`);
      proj.write("c.ult", `import "./a.ult"\n\n${SHELL}`);
      const a = proj.write("a.ult", NO_PROGRAM_USE(["./b.ult"]));
      const self = proj.write("self.ult", NO_PROGRAM_USE(["./self.ult"]));
      for (const f of [a, self]) {
        const r = await cli(proj, ["check", f]);
        expectExit(r, 2);
        expect(r.stdout, show(r)).not.toMatch(/^ok: /m);
        expect(r.stderr.match(/\[import-cycle\]/g) ?? [], show(r)).toHaveLength(1);
        expect(r.stderr, show(r)).not.toContain("Internal checker failure");
      }
    },
    T,
  );

  it(
    "[nested] a chain of 200 imports with a Bash class at the bottom: one line, in the 200th file, within 15 s; the clean chain checks ok",
    async () => {
      const proj = project();
      const n = 200;
      let last = "";
      for (let i = 1; i < n; i++) {
        const body = i + 1 < n ? `import "./m${i + 1}.ult"\n\ntype T${i} {\n  v: text\n}\n` : `// bottom\n${SHELL}`;
        const f = proj.write(`chain/m${i}.ult`, body);
        if (i + 1 === n) last = f;
      }
      const top = proj.write("chain/m0.ult", NO_PROGRAM_USE(["./m1.ult"]));
      const started = Date.now();
      const r = await cli(proj, ["check", top]);
      const ms = Date.now() - started;
      expectExit(r, 2);
      expectOnly(r, [{ file: last, ...pos(`// bottom\n${SHELL}`, '"Bash"'), rule: "bash-forbidden" }]);
      expect(r.stderr, show(r)).not.toMatch(/Maximum call stack|RangeError|Internal checker failure/);
      expect(ms, `took ${ms} ms`).toBeLessThan(15_000);
      writeFileSync(last, X_LIB.replace("agent X", "agent Bottom"), "utf8");
      expectOk(await cli(proj, ["check", top]), top);
    },
    T,
  );

  it(
    "[nested] a chain of 1000 imports: no stack overflow, one line at the bottom, within 60 s",
    async () => {
      const proj = project();
      const n = 1000;
      let last = "";
      for (let i = 1; i < n; i++) {
        const body = i + 1 < n ? `import "./m${i + 1}.ult"\n` : SHELL;
        const f = proj.write(`long/m${i}.ult`, body);
        if (i + 1 === n) last = f;
      }
      const top = proj.write("long/m0.ult", NO_PROGRAM_USE(["./m1.ult"]));
      const started = Date.now();
      const r = await cli(proj, ["check", top]);
      const ms = Date.now() - started;
      expectExit(r, 2);
      expectOnly(r, [{ file: last, ...pos(SHELL, '"Bash"'), rule: "bash-forbidden" }]);
      expect(ms, `took ${ms} ms`).toBeLessThan(60_000);
    },
    T,
  );
});

// ------------------------------------------------------------------ [wrong type] odd imported files

describe("T28 verify2 [wrong type] imported files with a BOM, CRLF, a NUL byte, or a very large size", () => {
  it(
    "[wrong type] an imported file with BOM + CRLF + a Bash class behind two other imports: that file's own line and column",
    async () => {
      const proj = project();
      const src = `${BOM}// crlf\r\n// more\r\n${SHELL.replaceAll("\n", "\r\n")}`;
      const lib = proj.write("lib/deep/crlf.ult", src);
      proj.write("lib/one.ult", `import "./two.ult"\r\n`);
      proj.write("lib/two.ult", `${BOM}import "./deep/crlf.ult"\n`);
      const main = proj.write("main.ult", NO_PROGRAM_USE(["./lib/one.ult"]));
      const r = await cli(proj, ["check", main]);
      expectExit(r, 2);
      expectOnly(r, [{ file: lib, ...pos(src, '"Bash"'), rule: "bash-forbidden" }]);
    },
    T,
  );

  it(
    "[wrong type] an imported file with a NUL byte in a comment above a Bash class: exit 2, every error names that file, no ok, no internal failure",
    async () => {
      const proj = project();
      const src = `// nul ${NUL} here\n${SHELL}`;
      const lib = proj.write("lib/nul.ult", src);
      const main = proj.write("main.ult", NO_PROGRAM_USE(["./lib/nul.ult"]));
      const r = await cli(proj, ["check", main]);
      expectExit(r, 2);
      expect(r.stdout, show(r)).not.toMatch(/^ok: /m);
      expect(r.stderr, show(r)).not.toContain("Internal checker failure");
      const errs = errorsOf(r);
      expect(errs.length, show(r)).toBeGreaterThan(0);
      expect(
        errs.every((e) => fold(e.file) === fold(lib)),
        show(r),
      ).toBe(true);
    },
    T,
  );

  it(
    "[wrong type] a 4 MB imported file (100000 comment lines, then a Bash class): the exact line, once, within 60 s",
    async () => {
      const proj = project();
      const src = `${"// a long comment line to make this file large........\n".repeat(100_000)}${SHELL}`;
      const lib = proj.write("lib/big.ult", src);
      const main = proj.write("main.ult", NO_PROGRAM_USE(["./lib/big.ult"]));
      const started = Date.now();
      const r = await cli(proj, ["check", main]);
      const ms = Date.now() - started;
      expectExit(r, 2);
      expectOnly(r, [{ file: lib, line: 100_003, col: pos(SHELL, '"Bash"').col, rule: "bash-forbidden" }]);
      expect(ms, `took ${ms} ms`).toBeLessThan(60_000);
    },
    T,
  );
});

// ------------------------------------------------------------------ [indirection] decision 49 order, std/

describe("T28 verify2 [indirection] decision 49: relative first, then the project root; the project's own std/", () => {
  it(
    "[indirection] app/lib/x.ult (relative) and lib/x.ult (root) both exist: the relative one is the module checked, at the top and one level down",
    async () => {
      const proj = project();
      // Relative is clean, root has Bash: ok (the root copy is not loaded).
      const rel = proj.write("app/lib/x.ult", X_LIB);
      const rootCopy = proj.write("lib/x.ult", X_BASH);
      const top = proj.write("app/main.ult", USES_X("lib/x.ult"));
      expectOk(await cli(proj, ["check", top]), top);
      proj.write("app/mid.ult", `import "lib/x.ult"\n`);
      const viaMid = proj.write("app/via.ult", USES_X("./mid.ult"));
      expectOk(await cli(proj, ["check", viaMid]), viaMid);
      // Swap: relative has Bash, root is clean: the error is the relative file's.
      writeFileSync(rel, X_BASH, "utf8");
      writeFileSync(rootCopy, X_LIB, "utf8");
      const want = [{ file: rel, ...pos(X_BASH, '"Bash"'), rule: "bash-forbidden" }];
      for (const f of [top, viaMid]) {
        const r = await cli(proj, ["check", f]);
        expectExit(r, 2);
        expectOnly(r, want);
      }
    },
    T,
  );

  it(
    "[indirection][over-refusal] the project's std/sdlc.ult declares a class the repo's does not (Zed): ok; a Bash class in it is reported at the project's path",
    async () => {
      const proj = project();
      const own = proj.write("std/sdlc.ult", X_LIB.replace("agent X", "agent Zed"));
      proj.write("app/mid.ult", `import "std/sdlc.ult"\n`);
      const src = `import "./mid.ult"\n\nprogram P() {\n  let z = new Zed()\n  let r = z.greet()\n  return r\n}\n`;
      const file = proj.write("app/main.ult", src);
      expectOk(await cli(proj, ["check", file]), file);
      writeFileSync(own, X_BASH.replace("agent X", "agent Zed"), "utf8");
      const r = await cli(proj, ["check", file]);
      expectExit(r, 2);
      expectOnly(r, [{ file: own, ...pos(X_BASH, '"Bash"'), rule: "bash-forbidden" }]);
      expect(r.stderr, show(r)).not.toContain(join(REPO, "std", "sdlc.ult"));
    },
    T,
  );

  it(
    "[indirection][missing] a name only the repo's std/sdlc.ult declares is not visible through the project's own std/sdlc.ult",
    async () => {
      const proj = project();
      proj.write("std/sdlc.ult", X_LIB.replace("agent X", "agent Zed"));
      const src = `import "std/sdlc.ult"\n\ntype Uses {\n  t: Task\n}\n\nprogram P() {\n  return 1\n}\n`;
      const file = proj.write("main.ult", src);
      const r = await cli(proj, ["check", file]);
      expectExit(r, 2);
      expect(r.stdout, show(r)).not.toMatch(/^ok: /m);
    },
    T,
  );
});

// ------------------------------------------------------------------ [nested] module-level rules across 3 files

describe("T28 verify2 [nested] module-level rules across three files", () => {
  it(
    "[nested] extends chain A (file 1) <- B (file 2, narrows) <- C (file 3, widens back): tools-widened in file 3; narrowed, it runs",
    async () => {
      const proj = project();
      proj.write(
        "lib/a.ult",
        `agent A {\n  model: "sonnet"\n  tools: ["Read", "Glob"]\n  greet() -> text """Hi."""\n}\n`,
      );
      proj.write("lib/b.ult", `import "./a.ult"\n\nagent B extends A {\n  tools: ["Read"]\n}\n`);
      const cSrc = `import "./b.ult"\n\nagent C extends B {\n  tools: ["Read", "Glob"]\n}\n`;
      const c = proj.write("lib/c.ult", cSrc);
      const main = proj.write(
        "main.ult",
        `import "./lib/c.ult"\n\nprogram P() {\n  let c = new C()\n  let r = c.greet()\n  return r\n}\n`,
      );
      for (const cmd of ["check", "build"]) {
        const r = await cli(proj, [cmd, main]);
        expectExit(r, 2);
        expectOnly(r, [{ file: c, ...pos(cSrc, "tools"), rule: "tools-widened" }]);
      }
      const run = await cli(proj, ["run", main, ...fake(proj, fx(["C"], { "C.greet": "hi" }))]);
      expectExit(run, 2);
      expectNothingStarted(proj.root, run);
      writeFileSync(c, cSrc.replace('["Read", "Glob"]', '["Read"]'), "utf8");
      const ok = await cli(proj, ["run", main, ...fake(proj, fx(["C"], { "C.greet": "hi" }))]);
      expectExit(ok, 0);
      expect(ok.stdout, show(ok)).toContain('result: "hi"');
    },
    T,
  );

  it(
    "[nested] implements across files: interface in file 1, a class missing a method in file 2, reached through file 3: missing-interface-method at the class name in file 2",
    async () => {
      const proj = project();
      proj.write("lib/i.ult", `interface Two {\n  greet() -> text\n  stop() -> text\n}\n`);
      const wSrc = `import "./i.ult"\n\nagent W implements Two {\n  model: "sonnet"\n  tools: ["Read"]\n  greet() -> text """Hi."""\n}\n`;
      const w = proj.write("lib/w.ult", wSrc);
      proj.write("lib/hub.ult", `import "./w.ult"\n`);
      const main = proj.write("main.ult", NO_PROGRAM_USE(["./lib/hub.ult"]));
      const r = await cli(proj, ["check", main]);
      expectExit(r, 2);
      expectOnly(r, [{ file: w, ...pos(wSrc, "W"), rule: "missing-interface-method" }]);
    },
    T,
  );

  it(
    "[nested] bind I to C three files away: ok when C implements I (and it runs); bind-not-implemented in the user's file when not",
    async () => {
      const proj = project();
      proj.write("lib/i.ult", `interface Greets {\n  greet() -> text\n}\n`);
      proj.write(
        "lib/loud.ult",
        `import "./i.ult"\n\nagent Loud implements Greets {\n  model: "sonnet"\n  tools: ["Read"]\n  greet() -> text """Hi."""\n}\n`,
      );
      proj.write("lib/hub.ult", `import "./loud.ult"\n\n${X_LIB.replace("agent X", "agent Other")}`);
      const prog = (cls: string) =>
        `import "./lib/hub.ult"\n\nprogram P() {\n  bind Greets to ${cls}\n  let g: Greets = new Greets()\n  let r = g.greet()\n  return r\n}\n`;
      const good = proj.write("good.ult", prog("Loud"));
      expectOk(await cli(proj, ["check", good]), good);
      const run = await cli(proj, ["run", good, ...fake(proj, fx(["Loud"], { "Loud.greet": "HI" }))]);
      expectExit(run, 0);
      const badSrc = prog("Other");
      const bad = proj.write("bad.ult", badSrc);
      const r = await cli(proj, ["check", bad]);
      expectExit(r, 2);
      expectOnly(r, [{ file: bad, ...pos(badSrc, "Other"), rule: "bind-not-implemented" }]);
    },
    T,
  );

  it(
    "[nested] an abstract class in file 1, instantiated by a program in file 3 that the user's file only imports: abstract-new at file 3's `new`",
    async () => {
      const proj = project();
      proj.write(
        "lib/abs.ult",
        `abstract agent Base {\n  model: "sonnet"\n  tools: ["Read"]\n  abstract greet() -> text\n}\n`,
      );
      proj.write("lib/mid.ult", `import "./abs.ult"\n`);
      const progSrc = `import "./mid.ult"\n\nprogram P() {\n  let b = new Base()\n  return b\n}\n`;
      const prog = proj.write("lib/prog.ult", progSrc);
      const main = proj.write("main.ult", `import "./lib/prog.ult"\n`);
      const r = await cli(proj, ["check", main]);
      expectExit(r, 2);
      expectOnly(r, [{ file: prog, ...pos(progSrc, "new"), rule: "abstract-new" }]);
    },
    T,
  );

  it(
    "[nested] a match over an enum declared two imports away: match-not-exhaustive in the user's file; complete, it runs",
    async () => {
      const proj = project();
      proj.write("lib/color.ult", `enum Color { red, green, blue }\n`);
      proj.write(
        "lib/painter.ult",
        `import "./color.ult"\n\nagent Painter {\n  model: "sonnet"\n  tools: ["Read"]\n  paint(c: Color) -> text """Paint {{c}}."""\n}\n`,
      );
      const src = `import "./lib/painter.ult"\n\nprogram P(c: Color) {\n  let p = new Painter()\n  match c {\n    red => { return p.paint(c: c) }\n    green => { return "g" }\n  }\n}\n`;
      const file = proj.write("main.ult", src);
      const r = await cli(proj, ["check", file]);
      expectExit(r, 2);
      expectOnly(r, [{ file, ...pos(src, "match"), rule: "match-not-exhaustive" }]);
      writeFileSync(
        file,
        src.replace('green => { return "g" }', 'green => { return "g" }\n    blue => { return "b" }'),
      );
      const ok = await cli(proj, [
        "run",
        file,
        "--arg",
        "c=blue",
        ...fake(proj, fx(["Painter"], { "Painter.paint": "x" })),
      ]);
      expectExit(ok, 0);
      expect(ok.stdout, show(ok)).toContain('result: "b"');
    },
    T,
  );
});

// ------------------------------------------------------------------ [consumer] the five rule families, imported

const WIDENED = `agent Parent {\n  model: "sonnet"\n  tools: ["Read", "Glob"]\n}\n\nagent Child extends Parent {\n  tools: ["Read", "Write"]\n  greet() -> text """Say hi."""\n}\n\nprogram P() {\n  let c = new Child()\n  let r = c.greet()\n  return r\n}\n`;
const ABSTRACT = `abstract agent Base {\n  model: "sonnet"\n  tools: ["Read"]\n  abstract greet() -> text\n}\n\nprogram P() {\n  let b = new Base()\n  let r = b.greet()\n  return r\n}\n`;
const BASH = `agent Shell {\n  model: "sonnet"\n  tools: ["Read", "Bash"]\n  greet() -> text """Say hi."""\n}\n\nprogram P() {\n  let s = new Shell()\n  let r = s.greet()\n  return r\n}\n`;
const OVERLOAD = `agent Greeter {\n  model: "sonnet"\n  tools: ["Read"]\n  constructor(name: text, title?: text) """Greet {{name}}."""\n  constructor fromName(name: text) """Greet {{name}}."""\n  greet() -> text """Say hi."""\n}\n\nprogram P() {\n  let g = new Greeter.fromName(name: "Ann")\n  let r = g.greet()\n  return r\n}\n`;
const MATCH = `enum Color { red, green, blue }\n\nagent Painter {\n  model: "sonnet"\n  tools: ["Read"]\n  paint(c: Color) -> text """Paint {{c}}."""\n}\n\nprogram P(c: Color) {\n  let p = new Painter()\n  match c {\n    red => { return p.paint(c: c) }\n    green => { return "g" }\n  }\n}\n`;

const FAMILIES = [
  {
    rule: "tools-widened",
    src: WIDENED,
    token: "tools",
    k: 2,
    args: [] as string[],
    answers: fx(["Child"], { "Child.greet": "hi" }),
    fixed: WIDENED.replace('tools: ["Read", "Write"]', 'tools: ["Read"]'),
  },
  {
    rule: "abstract-new",
    src: ABSTRACT,
    token: "new",
    k: 1,
    args: [] as string[],
    answers: fx(["Base"], { "Base.greet": "hi" }),
    fixed: ABSTRACT.replace("abstract agent Base", "agent Base").replace(
      "abstract greet() -> text",
      'greet() -> text """Say hi."""',
    ),
  },
  {
    rule: "bash-forbidden",
    src: BASH,
    token: '"Bash"',
    k: 1,
    args: [] as string[],
    answers: fx(["Shell"], { "Shell.greet": "hi" }),
    fixed: BASH.replace('tools: ["Read", "Bash"]', 'tools: ["Read"]'),
  },
  {
    rule: "ambiguous-overload",
    src: OVERLOAD,
    token: "fromName",
    k: 1,
    args: [] as string[],
    answers: { ...fx(["Greeter"], { "Greeter.greet": "hi" }), "Greeter.fromName": [[]] } as Fx,
    fixed: OVERLOAD.replace("title?: text", "title: text"),
  },
  {
    rule: "match-not-exhaustive",
    src: MATCH,
    token: "match",
    k: 1,
    args: ["--arg", "c=red"],
    answers: fx(["Painter"], { "Painter.paint": "painted" }),
    fixed: MATCH.replace('green => { return "g" }', 'green => { return "g" }\n    blue => { return "b" }'),
  },
];

describe("T28 verify2 [consumer] each rule family placed in an IMPORTED file (the user's file is one import line)", () => {
  for (const f of FAMILIES) {
    it(
      `[consumer][indirection] ${f.rule}: reported at the import's own path and line by check, build and run (nothing started); repaired there, it runs`,
      async () => {
        const proj = project();
        const lib = proj.write("lib/sub dir/family.ult", `// family\n${f.src}`);
        const main = proj.write("main.ult", `import "./lib/sub dir/family.ult"\n`);
        const at = pos(`// family\n${f.src}`, f.token, f.k);
        const want: Expected = { file: lib, line: at.line, col: at.col, rule: f.rule };
        const fakeArgs = fake(proj, f.answers);
        for (const cmd of ["check", "build", "run"]) {
          const extra = cmd === "run" ? [...f.args, ...fakeArgs] : [];
          const r = await cli(proj, [cmd, main, ...extra]);
          expectExit(r, 2);
          expectOnly(r, [want]);
          expectNothingStarted(proj.root, r);
        }
        writeFileSync(lib, `// family\n${f.fixed}`, "utf8");
        expectOk(await cli(proj, ["check", main]), main);
        const ok = await cli(proj, ["run", main, ...f.args, ...fakeArgs]);
        expectExit(ok, 0);
        expect(ok.stdout, show(ok)).toMatch(/^result: /m);
      },
      T,
    );
  }
});

// ------------------------------------------------------------------ [consumer] resume, order

function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const abs = join(d, e.name);
      if (e.isDirectory()) walk(abs);
      else out[relative(dir, abs).replaceAll("\\", "/")] = readFileSync(abs, "utf8");
    }
  };
  walk(dir);
  return out;
}

describe("T28 verify2 [consumer] resume and stable output", () => {
  it(
    "[consumer] resume of a paused run whose IMPORTED file now has a Bash class: exit 2 with that file's line, run dir untouched, no result; restored, it resumes",
    async () => {
      const proj = project();
      writeDoc(proj.root, DOC_REF);
      const lib = proj.write("lib/x.ult", X_LIB);
      const file = proj.write("gated.ult", `import "./lib/x.ult"\n\n${GATED}`);
      const first = await cli(proj, ["run", file, "--arg", `doc=${DOC_REF}`], "");
      expectExit(first, 75);
      const id = runIdOf(first.stdout) as string;
      expect(id, show(first)).toBeTruthy();
      const runDir = join(proj.root, ".ultron", "runs", id);
      const before = tree(runDir);
      writeFileSync(lib, X_BASH, "utf8");
      const bad = await cli(proj, ["resume", id], "approve\nok\n");
      expectExit(bad, 2);
      expectOnly(bad, [{ file: lib, ...pos(X_BASH, '"Bash"'), rule: "bash-forbidden" }]);
      expect(bad.stdout, show(bad)).not.toMatch(/^result: /m);
      expect(tree(runDir), "the run dir is unchanged").toEqual(before);
      writeFileSync(lib, X_LIB, "utf8");
      const good = await cli(proj, ["resume", id], "approve\nok\n");
      expectExit(good, 0);
      expect(good.stdout, show(good)).toMatch(/^result: /m);
    },
    T,
  );

  it(
    "[consumer] many errors in many files: stderr is identical between two check runs and the same lines for build",
    async () => {
      const proj = project();
      const imps: string[] = [];
      for (let i = 0; i < 8; i++) {
        proj.write(`lib/f${i}.ult`, `${"// pad\n".repeat(i)}${SHELL.replace("Shell", `S${i}`)}`);
        imps.push(`./lib/f${i}.ult`);
      }
      const src = `${imps.map((i) => `import "${i}"`).join("\n")}\n\nagent Own {\n  model: "sonnet"\n  tools: ["Bash"]\n}\n\nprogram P() {\n  return 1\n}\n`;
      const file = proj.write("main.ult", src);
      const a = await cli(proj, ["check", file]);
      const b = await cli(proj, ["check", file]);
      expectExit(a, 2);
      expect(errorsOf(a), show(a)).toHaveLength(9);
      expect(b.stderr).toBe(a.stderr);
      const c = await cli(proj, ["build", file]);
      expect(errorsOf(c).map((l) => l.raw)).toEqual(errorsOf(a).map((l) => l.raw));
    },
    T,
  );
});

// ------------------------------------------------------------------ the developer's own risks

describe("T28 verify2 [over-refusal][indirection] the developer's named risks", () => {
  it(
    "[over-refusal] risk 2: a library using a name only its importer declares gets the same unknown-type from the CLI as from T03's own checkFile (T03's module rule, not new)",
    async () => {
      const proj = project();
      const libSrc = `type Box {\n  m: Mood\n}\n`;
      const lib = proj.write("lib/box.ult", libSrc);
      const file = proj.write(
        "main.ult",
        `import "./lib/box.ult"\n\nenum Mood { calm, busy }\n\nprogram P() {\n  return 1\n}\n`,
      );
      const r = await cli(proj, ["check", file]);
      expectExit(r, 2);
      const at = pos(libSrc, "Mood");
      expectOnly(r, [{ file: lib, ...at, rule: "unknown-type" }]);
      const t03 = (await checkFile(lib)).map((d) => `${d.line}:${d.column} ${d.code}`);
      expect(t03).toEqual([`${at.line}:${at.col} unknown-type`]);
    },
    T,
  );

  it(
    "[indirection] risk 1: a COPY of a loaded AST (spread) handed to checkModule fails closed (unknown-type, never ok); the original AST has the graph",
    async () => {
      const proj = project();
      proj.write("lib/x.ult", X_LIB);
      const file = proj.write("main.ult", USES_X("./lib/x.ult"));
      const verdicts: string[][] = [];
      const copying: CheckFn = (ast, f) => {
        expect(loadedImportsOf(ast), "the loader's AST has a graph").toBeDefined();
        const copy = { ...(ast as Module) } as Module;
        expect(loadedImportsOf(copy)).toBeUndefined();
        const d = checkModule(copy, f);
        verdicts.push(d.map((x) => x.code));
        return d;
      };
      const r = await inProc(proj, ["check", file], copying);
      expect(r.code).toBe(2);
      expect(verdicts.flat()).toContain("unknown-type");
      const plain = await inProc(proj, ["check", file]);
      expect(plain.code, plain.err).toBe(0);
    },
    T,
  );
});
