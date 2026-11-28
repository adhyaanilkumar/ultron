// T28 tester round 1 VERIFY (independent tester, never the developer). Attacks the developer's fix: T03's
// checker in the real `ultron check | build | run | resume` (tasks.md T28; spec 5.1 checker, 5.2 data flow,
// 5.5 exit codes; decision 49: an import resolves relative to the importing file, else to the project root).
// Most tests run the built dist/cli/bin.js as a child process in a temp project (T16's helpers). The in-process
// tests (main from src/cli/main.ts) only inject a checker that wraps the real one, to make a race deterministic
// or to compare `build` output with the pre-T28 behaviour (no checker). `run` always uses `--driver fake`.
// Kinds in titles: [missing] [repeated] [wrong type] [nested] [indirection] [consumer] [over-refusal] [toctou].
import { appendFileSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkModule } from "../../../src/cli/checker.js";
import { main } from "../../../src/cli/main.js";
import type { CheckFn } from "../../../src/cli/project.js";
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
import { BOM, errorsOf, expectExit, expectNothingStarted, expectOnly, type Fx, fx, pos, samePath } from "./helpers.js";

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
    timeoutMs: 60_000,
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

const X_LIB = `agent X {\n  model: "sonnet"\n  tools: ["Read"]\n  greet() -> text """Hi."""\n}\n`;
const USES_X = (imp: string) =>
  `import "${imp}"\n\nprogram P() {\n  let x = new X()\n  let r = x.greet()\n  return r\n}\n`;
const SHELL = `agent Shell {\n  model: "sonnet"\n  tools: ["Read", "Bash"]\n  greet() -> text """Hi."""\n}\n`;

// ------------------------------------------------------------------ [indirection] loader vs checker resolution

describe("T28 verify [indirection] the checker sees the same files the loader loaded (decision 49)", () => {
  it(
    "[indirection][over-refusal] a valid import found through the project-root fallback ONE LEVEL DOWN (main -> ./mid -> lib/x.ult) checks, builds and runs",
    async () => {
      // app/mid.ult says `import "lib/x.ult"`: app/lib/x.ult does not exist, so the loader finds <root>/lib/x.ult
      // (decision 49). The program compiles. The checker must not report unresolved-import / unknown-type.
      const proj = project();
      proj.write("lib/x.ult", X_LIB);
      proj.write("app/mid.ult", `import "lib/x.ult"\n`);
      const main = proj.write("app/main.ult", USES_X("./mid.ult"));
      expectOk(await cli(proj, ["check", main]), main);
      expectExit(await cli(proj, ["build", main]), 0);
      const r = await cli(proj, ["run", main, ...fake(proj, fx(["X"], { "X.greet": "hi" }))]);
      expectExit(r, 0);
      expect(r.stdout, show(r)).toContain('result: "hi"');
    },
    T,
  );

  it(
    "[indirection][over-refusal] a project's own std/<x>.ult reached through an intermediate file checks ok",
    async () => {
      // app/mid.ult: `import "std/foo.ult"` -> <root>/std/foo.ult (the project's, decision 49). T03 alone would
      // look in the repo's std/, which has no foo.ult.
      const proj = project();
      proj.write("std/foo.ult", X_LIB);
      proj.write("app/mid.ult", `import "std/foo.ult"\n`);
      const main = proj.write("app/main.ult", USES_X("./mid.ult"));
      expectOk(await cli(proj, ["check", main]), main);
    },
    T,
  );

  it(
    "[indirection][missing] FALSE NEGATIVE: tools widened against a parent in the project's std/sdlc.ult, reached through an intermediate file, exits 2",
    async () => {
      // The loader (and so the compiled, runnable program) uses <root>/std/sdlc.ult, whose WaveLog has
      // tools ["Read"]. Kid widens it with Write: a T03 tools-widened error. The same program with the import
      // written directly in main.ult is refused; through ./mid.ult it must be refused too.
      const proj = project();
      proj.write(
        "std/sdlc.ult",
        `agent WaveLog {\n  model: "sonnet"\n  tools: ["Read"]\n  greet() -> text """Hi."""\n}\n`,
      );
      proj.write("app/mid.ult", `import "std/sdlc.ult"\n`);
      const body = `\n\nagent Kid extends WaveLog {\n  tools: ["Read", "Write"]\n}\n\nprogram P() {\n  let k = new Kid()\n  let r = k.greet()\n  return r\n}\n`;
      const viaMidSrc = `import "./mid.ult"${body}`;
      const directSrc = `import "std/sdlc.ult"${body}`;
      const direct = proj.write("app/direct.ult", directSrc);
      const viaMid = proj.write("app/main.ult", viaMidSrc);
      const d = await cli(proj, ["check", direct]);
      expectExit(d, 2);
      expectOnly(d, [{ file: direct, ...pos(directSrc, "tools"), rule: "tools-widened" }]);
      const c = await cli(proj, ["check", viaMid]);
      expectExit(c, 2);
      expectOnly(c, [{ file: viaMid, ...pos(viaMidSrc, "tools"), rule: "tools-widened" }]);
      const r = await cli(proj, ["run", viaMid, ...fake(proj, fx(["Kid"], { "Kid.greet": "hi" }))]);
      expectExit(r, 2);
      expectNothingStarted(proj.root, r);
    },
    T,
  );

  it(
    "[nested] a Bash class in a file reached only through a nested root-fallback import: exactly that one line",
    async () => {
      const proj = project();
      const shell = proj.write("lib/shell.ult", SHELL);
      proj.write("app/mid.ult", `import "lib/shell.ult"\n`);
      const main = proj.write(
        "app/main.ult",
        `import "./mid.ult"\n\nprogram P() {\n  let s = new Shell()\n  let r = s.greet()\n  return r\n}\n`,
      );
      const c = await cli(proj, ["check", main]);
      expectExit(c, 2);
      expectOnly(c, [{ file: shell, ...pos(SHELL, '"Bash"'), rule: "bash-forbidden" }]);
    },
    T,
  );

  it(
    "[nested] a Bash class in a file found through the root fallback DIRECTLY from the user's file: that file's line",
    async () => {
      const proj = project();
      const shell = proj.write("lib/shell.ult", SHELL);
      const main = proj.write("app/main.ult", `import "lib/shell.ult"\n\nprogram P() {\n  return 1\n}\n`);
      const c = await cli(proj, ["check", main]);
      expectExit(c, 2);
      expectOnly(c, [{ file: shell, ...pos(SHELL, '"Bash"'), rule: "bash-forbidden" }]);
    },
    T,
  );

  it(
    "[indirection] through `..`: tools widened against a parent in ../lib is reported in the child's file; narrowing passes",
    async () => {
      const proj = project();
      proj.write("lib/par.ult", X_LIB.replace("agent X", "agent Par"));
      const wideSrc = `import "../lib/par.ult"\n\nagent Kid extends Par {\n  tools: ["Read", "Write"]\n}\n\nprogram P() {\n  let k = new Kid()\n  let r = k.greet()\n  return r\n}\n`;
      const wide = proj.write("sub dir/wide.ult", wideSrc);
      const narrow = proj.write("sub dir/narrow.ult", wideSrc.replace('["Read", "Write"]', '["Read"]'));
      const w = await cli(proj, ["check", wide]);
      expectExit(w, 2);
      expectOnly(w, [{ file: wide, ...pos(wideSrc, "tools"), rule: "tools-widened" }]);
      expectOk(await cli(proj, ["check", narrow]), narrow);
    },
    T,
  );

  it(
    "[indirection] `bind I to C` with I and C in different files: ok when C implements I, bind-not-implemented when not",
    async () => {
      const proj = project();
      proj.write("lib/i.ult", `interface Greets {\n  greet() -> text\n}\n`);
      proj.write(
        "lib/loud.ult",
        `import "./i.ult"\n\nagent Loud implements Greets {\n  model: "sonnet"\n  tools: ["Read"]\n  greet() -> text """Hi."""\n}\n`,
      );
      proj.write("lib/other.ult", X_LIB.replace("agent X", "agent Other"));
      const goodSrc = `import "./lib/loud.ult"\n\nprogram P() {\n  bind Greets to Loud\n  let g: Greets = new Greets()\n  let r = g.greet()\n  return r\n}\n`;
      const badSrc = `import "./lib/i.ult"\nimport "./lib/other.ult"\n\nprogram P() {\n  bind Greets to Other\n  let g: Greets = new Greets()\n  let r = g.greet()\n  return r\n}\n`;
      const good = proj.write("good.ult", goodSrc);
      const bad = proj.write("bad.ult", badSrc);
      expectOk(await cli(proj, ["check", good]), good);
      const r = await cli(proj, ["run", good, ...fake(proj, fx(["Loud"], { "Loud.greet": "HI" }))]);
      expectExit(r, 0);
      const b = await cli(proj, ["check", bad]);
      expectExit(b, 2);
      expectOnly(b, [{ file: bad, ...pos(badSrc, "Other"), rule: "bind-not-implemented" }]);
    },
    T,
  );

  it(
    "[indirection] `new` on an abstract class declared two imports away: the user's `new` is flagged",
    async () => {
      const proj = project();
      proj.write(
        "lib/abs.ult",
        `abstract agent Base {\n  model: "sonnet"\n  tools: ["Read"]\n  abstract greet() -> text\n}\n`,
      );
      proj.write("lib/mid.ult", `import "./abs.ult"\n`);
      const src = `import "./lib/mid.ult"\n\nprogram P() {\n  let b = new Base()\n  return b\n}\n`;
      const file = proj.write("main.ult", src);
      const c = await cli(proj, ["check", file]);
      expectExit(c, 2);
      expectOnly(c, [{ file, ...pos(src, "new"), rule: "abstract-new" }]);
    },
    T,
  );
});

// ------------------------------------------------------------------ [nested] / [repeated] graph shapes

describe("T28 verify [nested][repeated] graph shapes and duplicates", () => {
  it(
    "[nested][repeated] diamond in subfolders (A -> B, C; B, C -> D) with the error in D: one line, D's own position",
    async () => {
      const proj = project();
      const d = proj.write("deep/d d.ult", `// d\n${SHELL}`);
      proj.write("left/b.ult", `import "../deep/d d.ult"\n`);
      proj.write("right/c.ult", `import "../deep/d d.ult"\n`);
      const a = proj.write("a.ult", `import "./left/b.ult"\nimport "./right/c.ult"\n\nprogram P() {\n  return 1\n}\n`);
      for (const cmd of ["check", "build"]) {
        const r = await cli(proj, [cmd, a]);
        expectExit(r, 2);
        expectOnly(r, [{ file: d, ...pos(`// d\n${SHELL}`, '"Bash"'), rule: "bash-forbidden" }]);
      }
    },
    T,
  );

  it(
    "[nested] an import cycle (A -> B -> A, B has a Bash class): exit 2, one import-cycle line, never ok",
    async () => {
      const proj = project();
      proj.write("b.ult", `import "./a.ult"\n\n${SHELL}`);
      const a = proj.write("a.ult", `import "./b.ult"\n\nprogram P() {\n  return 1\n}\n`);
      const r = await cli(proj, ["check", a]);
      expectExit(r, 2);
      expect(r.stdout, show(r)).not.toMatch(/^ok: /m);
      expect(r.stderr.match(/\[import-cycle\]/g) ?? [], show(r)).toHaveLength(1);
      expect(r.stderr, show(r)).not.toContain("Internal checker failure");
    },
    T,
  );

  it(
    "[repeated] the same rule at the same line and column in two different files: two lines, not merged",
    async () => {
      const proj = project();
      const s1 = proj.write("lib/s1.ult", SHELL.replace("Shell", "S1"));
      const s2 = proj.write("lib/s2.ult", SHELL.replace("Shell", "S2"));
      const main = proj.write(
        "main.ult",
        `import "./lib/s1.ult"\nimport "./lib/s2.ult"\n\nprogram P() {\n  return 1\n}\n`,
      );
      const at = pos(SHELL, '"Bash"');
      const r = await cli(proj, ["check", main]);
      expectExit(r, 2);
      expectOnly(r, [
        { file: s1, ...at, rule: "bash-forbidden" },
        { file: s2, ...at, rule: "bash-forbidden" },
      ]);
    },
    T,
  );

  it(
    "[repeated] two violations on one line (Bash listed twice): two lines with their own columns",
    async () => {
      const proj = project();
      const src = `agent W {\n  model: "sonnet"\n  tools: ["Bash", "Bash"]\n}\n\nprogram P() {\n  return 1\n}\n`;
      const file = proj.write("w.ult", src);
      const r = await cli(proj, ["check", file]);
      expectExit(r, 2);
      expectOnly(r, [
        { file, ...pos(src, '"Bash"', 1), rule: "bash-forbidden" },
        { file, ...pos(src, '"Bash"', 2), rule: "bash-forbidden" },
      ]);
    },
    T,
  );

  it(
    "[repeated] 300 violations: exit 2, 300 lines in line order, a finite summary, quickly",
    async () => {
      const proj = project();
      let src = "";
      for (let i = 0; i < 300; i++) src += `agent C${i} {\n  model: "sonnet"\n  tools: ["Read", "Bash"]\n}\n`;
      src += "program P() {\n  return 1\n}\n";
      const file = proj.write("many.ult", src);
      const r = await cli(proj, ["check", file]);
      expectExit(r, 2);
      const lines = errorsOf(r);
      expect(lines, show(r).slice(0, 2000)).toHaveLength(300);
      expect(new Set(lines.map((l) => l.raw)).size).toBe(300);
      const nums = lines.map((l) => l.line);
      expect(nums).toEqual([...nums].sort((x, y) => x - y));
      expect(lines.every((l) => l.rule === "bash-forbidden" && samePath(l.file, file))).toBe(true);
      expect(r.stderr).toContain(`300 error(s) in ${file}`);
    },
    T,
  );
});

// ------------------------------------------------------------------ [wrong type] odd files and paths

describe("T28 verify [wrong type] odd file names, encodings and import paths", () => {
  it(
    "[wrong type] an imported file with a BOM and CRLF line endings: the line and column are that file's own",
    async () => {
      const proj = project();
      const src = `${BOM}// lib\r\n\r\n${SHELL.replaceAll("\n", "\r\n")}`;
      const lib = proj.write("lib/crlf.ult", src);
      const main = proj.write(
        "main.ult",
        `import "./lib/crlf.ult"\n\nprogram P() {\n  let s = new Shell()\n  let r = s.greet()\n  return r\n}\n`,
      );
      const r = await cli(proj, ["check", main]);
      expectExit(r, 2);
      expectOnly(r, [{ file: lib, ...pos(src, '"Bash"'), rule: "bash-forbidden" }]);
    },
    T,
  );

  it(
    "[wrong type] the user's own file with a BOM and CRLF: right line and column; a valid BOM+CRLF import checks ok",
    async () => {
      const proj = project();
      const src = `${BOM}${SHELL.replaceAll("\n", "\r\n")}program P() {\r\n  return 1\r\n}\r\n`;
      const file = proj.write("own.ult", src);
      const r = await cli(proj, ["check", file]);
      expectExit(r, 2);
      expectOnly(r, [{ file, ...pos(src, '"Bash"'), rule: "bash-forbidden" }]);
      proj.write("lib/x.ult", `${BOM}${X_LIB.replaceAll("\n", "\r\n")}`);
      const ok = proj.write("ok.ult", USES_X("./lib/x.ult"));
      expectOk(await cli(proj, ["check", ok]), ok);
    },
    T,
  );

  it(
    "[wrong type] spaces and non-ASCII characters in folder and file names (imported and user's file)",
    async () => {
      const proj = project();
      const e = String.fromCodePoint(0xe9);
      const tick = String.fromCodePoint(0x2713);
      const dev = String.fromCodePoint(0x0905, 0x0928, 0x093f, 0x0932);
      const lib = proj.write(`d${e}p ${dev}/na${String.fromCodePoint(0xef)}ve ${tick}.ult`, `// x\n${SHELL}`);
      const userSrc = `import "./d${e}p ${dev}/na${String.fromCodePoint(0xef)}ve ${tick}.ult"\n\nagent Two {\n  model: "sonnet"\n  tools: ["Bash"]\n}\n\nprogram P() {\n  return 1\n}\n`;
      const user = proj.write(`${tick} user ${e}.ult`, userSrc);
      const r = await cli(proj, ["check", user]);
      expectExit(r, 2);
      expectOnly(r, [
        { file: lib, ...pos(`// x\n${SHELL}`, '"Bash"'), rule: "bash-forbidden" },
        { file: user, ...pos(userSrc, '"Bash"'), rule: "bash-forbidden" },
      ]);
    },
    T,
  );

  it(
    "[wrong type] import paths with a trailing slash and with ./ and ../ segments still resolve and check ok",
    async () => {
      const proj = project();
      proj.write("lib/x.ult", X_LIB);
      const a = proj.write("a.ult", USES_X("./lib/x.ult/"));
      const b = proj.write("b.ult", USES_X("./lib/../lib/./x.ult"));
      expectOk(await cli(proj, ["check", a]), a);
      expectOk(await cli(proj, ["check", b]), b);
    },
    T,
  );

  it(
    "[wrong type] Windows: an import in another letter case finds the file; an error in it is reported once",
    async () => {
      if (process.platform !== "win32") return;
      const proj = project();
      proj.write("lib/x.ult", X_LIB);
      const ok = proj.write("ok.ult", USES_X("./LIB/X.ULT"));
      expectOk(await cli(proj, ["check", ok]), ok);
      proj.write("lib/shell.ult", SHELL);
      const main = proj.write(
        "main.ult",
        `import "./LIB/Shell.ULT"\nimport "./lib/shell.ult"\n\nprogram P() {\n  return 1\n}\n`,
      );
      const r = await cli(proj, ["check", main]);
      expectExit(r, 2);
      expect(
        errorsOf(r).filter((d) => d.rule === "bash-forbidden"),
        show(r),
      ).toHaveLength(1);
    },
    T,
  );

  it(
    "[missing] an import of a missing file: one error line naming it (by the loader or the checker, not both)",
    async () => {
      const proj = project();
      const file = proj.write("main.ult", `import "./lib/nope.ult"\n\nprogram P() {\n  return 1\n}\n`);
      const r = await cli(proj, ["check", file]);
      expectExit(r, 2);
      const mentions = r.stderr.split("\n").filter((l) => l.includes("nope.ult") && /error/.test(l));
      expect(mentions, show(r)).toHaveLength(1);
      expect(r.stdout, show(r)).not.toMatch(/^ok: /m);
    },
    T,
  );
});

// ------------------------------------------------------------------ [consumer] run, resume, build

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

describe("T28 verify [consumer] run, resume and build", () => {
  it(
    "[consumer] run with a checker error in an import and --fixtures: exit 2, nothing started; after the fix the same command runs",
    async () => {
      const proj = project();
      const lib = proj.write("lib/shell.ult", SHELL);
      const main = proj.write(
        "main.ult",
        `import "./lib/shell.ult"\n\nprogram P() {\n  let s = new Shell()\n  let r = s.greet()\n  return r\n}\n`,
      );
      const args = ["run", main, ...fake(proj, fx(["Shell"], { "Shell.greet": "hi" }))];
      const r = await cli(proj, args);
      expectExit(r, 2);
      expectOnly(r, [{ file: lib, ...pos(SHELL, '"Bash"'), rule: "bash-forbidden" }]);
      expectNothingStarted(proj.root, r);
      writeFileSync(lib, SHELL.replace('["Read", "Bash"]', '["Read"]'), "utf8");
      const again = await cli(proj, args);
      expectExit(again, 0);
      expect(again.stdout, show(again)).toContain('result: "hi"');
    },
    T,
  );

  it(
    "[consumer] resume of a paused run whose source now has a checker error: exit 2, journal untouched, no result; fixed back, it resumes",
    async () => {
      // Spec 5.5: resume exits "as run"; decision 42: a paused run refuses any source change. Either way the
      // checker error must stop it before anything runs.
      const proj = project();
      writeDoc(proj.root, DOC_REF);
      const file = proj.write("gated.ult", GATED);
      const first = await cli(proj, ["run", file, "--arg", `doc=${DOC_REF}`], "");
      expectExit(first, 75);
      const id = runIdOf(first.stdout) as string;
      expect(id, show(first)).toBeTruthy();
      const runDir = join(proj.root, ".ultron", "runs", id);
      const before = tree(runDir);
      appendFileSync(file, `\n${SHELL}`, "utf8");
      const bad = await cli(proj, ["resume", id], "approve\nok\n");
      expectExit(bad, 2);
      expect(
        errorsOf(bad).map((d) => d.rule),
        show(bad),
      ).toContain("bash-forbidden");
      expect(bad.stdout, show(bad)).not.toMatch(/^result: /m);
      expect(tree(runDir), "the run dir is unchanged").toEqual(before);
      writeFileSync(file, GATED, "utf8");
      const good = await cli(proj, ["resume", id], "approve\nok\n");
      expectExit(good, 0);
      expect(good.stdout, show(good)).toMatch(/^result: /m);
    },
    T,
  );

  it(
    "[consumer][over-refusal] build of a valid multi-file program writes exactly the same .ultron/build as without the checker (pre-T28 oracle)",
    async () => {
      const files: Record<string, string> = {
        "lib/par.ult": X_LIB.replace("agent X", "agent Par"),
        "main.ult": `import "./lib/par.ult"\n\nenum Mood { calm, busy }\n\nagent Kid extends Par {\n  tools: ["Read"]\n  hello(m: Mood) -> text """Say hi, {{m}}."""\n}\n\nprogram P(m: Mood) {\n  let k = new Kid()\n  let r = k.hello(m: m)\n  return r\n}\n`,
      };
      const build = async (check: CheckFn | undefined) => {
        const proj = project();
        for (const [rel, text] of Object.entries(files)) proj.write(rel, text);
        const out = sink();
        const err = sink();
        const code = await main(
          ["build", "main.ult"],
          { cwd: proj.root, stdout: out, stderr: err, env: {} },
          check ? { check } : {},
        );
        expect(code, `${out.text()}\n${err.text()}`).toBe(0);
        return tree(join(proj.root, ".ultron", "build"));
      };
      const withChecker = await build(undefined);
      const without = await build(() => []);
      expect(Object.keys(withChecker).sort()).toEqual(Object.keys(without).sort());
      expect(Object.keys(withChecker).length).toBeGreaterThan(0);
      expect(withChecker).toEqual(without);
    },
    T,
  );

  it(
    "[consumer] a checker that throws (injected) is never turned into ok: exit 1 with an error line",
    async () => {
      const proj = project();
      const file = proj.write("x.ult", USES_X("./lib/x.ult"));
      proj.write("lib/x.ult", X_LIB);
      const fixtures = proj.fixtures("fx", fx(["X"], { "X.greet": "hi" }));
      for (const cmd of ["check", "build", "run"]) {
        const out = sink();
        const err = sink();
        const argv = cmd === "run" ? [cmd, file, "--driver", "fake", "--fixtures", fixtures] : [cmd, file];
        const code = await main(
          argv,
          { cwd: proj.root, stdout: out, stderr: err, env: {} },
          {
            check: () => {
              throw new Error("checker exploded");
            },
          },
        );
        expect(code, `${cmd}\n${out.text()}\n${err.text()}`).not.toBe(0);
        expect(out.text()).not.toMatch(/^(ok|built|run|result): /m);
        expect(err.text()).toContain("checker exploded");
      }
    },
    T,
  );

  it(
    "[consumer] a user file that redeclares a core name (agent HumanGate): exit 2 with a clear line, no crash, no ok",
    async () => {
      const proj = project();
      const file = proj.write(
        "shadow.ult",
        `agent HumanGate {\n  model: "sonnet"\n  tools: ["Read"]\n}\n\nprogram P() {\n  return 1\n}\n`,
      );
      const r = await cli(proj, ["check", file]);
      expectExit(r, 2);
      expect(r.stdout, show(r)).not.toMatch(/^ok: /m);
      expect(r.stderr, show(r)).toMatch(/HumanGate/);
      expect(r.stderr, show(r)).not.toContain("Internal checker failure");
    },
    T,
  );
});

// ------------------------------------------------------------------ [toctou]

describe("T28 verify [toctou] the checked files are the built files", () => {
  it(
    "[toctou] an imported parent edited after the loader read it: the verdict is about the version that was built",
    async () => {
      // The loader reads lib/par.ult (tools ["Read"]) and compiles it; Kid widens it with Write, a T03 error.
      // The injected checker wraps the real one and, just before the user's file is checked, rewrites
      // lib/par.ult on disk (tools ["Read", "Write"], so Kid no longer widens it). The program `build`/`run`
      // would use is still the first version, so the answer must still be exit 2 with tools-widened.
      const proj = project();
      const par = proj.write("lib/par.ult", X_LIB.replace("agent X", "agent Par"));
      const src = `import "./lib/par.ult"\n\nagent Kid extends Par {\n  tools: ["Read", "Write"]\n}\n\nprogram P() {\n  let k = new Kid()\n  let r = k.greet()\n  return r\n}\n`;
      const file = proj.write("main.ult", src);
      let edited = false;
      const racing: CheckFn = (ast, f) => {
        if (!edited && samePath(f, file)) {
          writeFileSync(par, X_LIB.replace("agent X", "agent Par").replace('["Read"]', '["Read", "Write"]  '), "utf8");
          edited = true;
        }
        return checkModule(ast, f);
      };
      const out = sink();
      const err = sink();
      const code = await main(
        ["build", file],
        { cwd: proj.root, stdout: out, stderr: err, env: {} },
        { check: racing },
      );
      expect(edited).toBe(true);
      expect(code, `${out.text()}\n${err.text()}`).toBe(2);
      expect(err.text()).toContain("[tools-widened]");
    },
    T,
  );
});

// ------------------------------------------------------------------ [over-refusal] every shipped .ult file

function ultFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const abs = join(d, e.name);
      if (e.isDirectory()) walk(abs);
      else if (e.name.endsWith(".ult")) out.push(abs);
    }
  };
  walk(dir);
  return out.sort();
}

const expectLine = (f: string) => /^\/\/ expect: ([a-z-]+)/.exec(readFileSync(f, "utf8"))?.[1];
// T29's bug (core loaded twice: 13 duplicate-* lines), not T28's: std/core.ult and its T03 stub.
const T29 = new Set(["std/core.ult", "tests/fixtures/check/std/core.ult"]);

// Wave 12 merge (OOP samples): files named *-refused.ult are rejected by design with the rules their header names (tester aligned the sweep).
const isRefused = (rel: string) => rel.startsWith("examples/oop/") && rel.endsWith("-refused.ult");
/** The rule ids a refused sample's leading `//` header names (`... rule <id>.`), in order, no repeats. */
function headerRules(abs: string): string[] {
  const head: string[] = [];
  for (const l of readFileSync(abs, "utf8").split(/\r?\n/)) {
    if (!l.startsWith("//")) break;
    head.push(l);
  }
  return [...new Set([...head.join("\n").matchAll(/\brule ([a-z]+(?:-[a-z]+)+)\b/g)].map((m) => m[1] as string))];
}
/** Every `[rule-id]` that ends an output line. */
const ruleIdsOf = (text: string) => [...text.matchAll(/\[([a-z]+(?:-[a-z]+)*)\]\r?$/gm)].map((m) => m[1] as string);

const sweep = [
  ...ultFiles(join(REPO, "examples")),
  ...ultFiles(join(REPO, "std")),
  ...ultFiles(join(REPO, "tests", "fixtures")),
]
  .map((abs) => ({ abs, rel: relative(REPO, abs).replaceAll("\\", "/") }))
  .filter((f) => !T29.has(f.rel) && statSync(f.abs).isFile());

describe("T28 verify [over-refusal] ultron check on every .ult file in examples/, std/ and tests/fixtures/ (cwd = repo)", () => {
  it("[over-refusal] the sweep found the shipped examples", () => {
    const rels = sweep.map((f) => f.rel);
    for (const ex of ["examples/hello.ult", "examples/reviewers.ult", "examples/sdlc/sdlc.ult", "std/sdlc.ult"]) {
      expect(rels).toContain(ex);
    }
    // Wave 12 merge (OOP samples): files named *-refused.ult are rejected by design with the rules their header names (tester aligned the sweep).
    expect(rels.filter(isRefused)).toHaveLength(7);
    expect(rels.filter((r) => r.startsWith("examples/oop/") && !isRefused(r))).toHaveLength(11);
  });

  for (const f of sweep) {
    const code = expectLine(f.abs);
    const syntax = f.rel.startsWith("tests/fixtures/bad/syntax-");
    // Wave 12 merge (OOP samples): files named *-refused.ult are rejected by design with the rules their header names (tester aligned the sweep).
    const refused = isRefused(f.rel) ? headerRules(f.abs) : undefined;
    const valid = !code && !syntax && !refused;
    it(
      `[over-refusal] ${f.rel}: ${valid ? "ok, exit 0" : syntax ? "syntax error, exit 2" : `exit 2 with [${refused ? refused.join("] [") : code}]`}`,
      async () => {
        const proj = project();
        const r = await runCli(["check", f.abs], { cwd: REPO, env: proj.env(), timeoutMs: 60_000 });
        if (refused) {
          expect(refused.length, `${f.rel}: its header names no rule`).toBeGreaterThan(0);
          expectExit(r, 2);
          expect(r.stdout, show(r)).not.toMatch(/^ok: /m);
          const errLines = r.stderr.split(/\r?\n/).filter((l) => / error: /.test(l));
          for (const rule of refused) {
            expect(
              errLines.some((l) => l.startsWith(`${f.abs}:`) && l.endsWith(`[${rule}]`)),
              `${f.rel}: no [${rule}] line for this file\n${show(r)}`,
            ).toBe(true);
          }
          // Exactly the header's rules: no other rule id, no repeat, and every error line names this file.
          expect(ruleIdsOf(r.stdout + r.stderr).sort(), show(r)).toEqual([...refused].sort());
          for (const l of errLines) expect(l.startsWith(`${f.abs}:`), l).toBe(true);
          expect(r.stderr, show(r)).toContain(`${refused.length} error(s) in ${f.abs}`);
          return;
        }
        if (valid) {
          expectOk(r, f.abs);
          return;
        }
        expectExit(r, 2);
        expect(r.stdout, show(r)).not.toMatch(/^ok: /m);
        if (code) {
          // The loader reports a missing import itself ([import-missing]) before the checker runs.
          const want = code === "unresolved-import" ? ["unresolved-import", "import-missing"] : [code];
          expect(
            want.some((c) => r.stderr.includes(`[${c}]`)),
            show(r),
          ).toBe(true);
        }
      },
      T,
    );
  }
});
