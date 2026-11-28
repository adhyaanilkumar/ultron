// T28 acceptance: the real `ultron` command runs T03's checker in `check`, `build` and `run` (tasks.md T28;
// spec 5.1 checker, 5.2 data flow "check -> diagnostics (exit 2 on error)", 5.5 exit codes).
// Written by the independent tester before the fix. Every test runs the built dist/cli/bin.js as a child
// process in a temp project (T16's helpers: clean env, empty fake home, paths with spaces); nothing is written
// inside the repo and nothing is rebuilt. `run` always uses `--driver fake`; no live session can start.
//
// Contract assumed (copied from what the CLI prints today for parse and import errors, src/cli/project.ts):
//   - a checker diagnostic is one stderr line `<abs file>:<line>:<col>: error: <message> [<rule-id>]`
//     (`(<rule-id>)` is accepted too), where <file> is the file that holds the offending token (the user's
//     file, or the imported file) and <line>:<col> are that file's own (not std/core.ult + file);
//   - any checker error: exit 2 for check, build and run, nothing written (no .ultron/, no .agents/), no
//     `ok:` / `built:` / `run:` / `result:` line on stdout.
// Kinds in titles: [missing] [repeated] [wrong type] [nested] [indirection] [consumer] [over-refusal].
import { cpSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { controlChars, makeProject, type ProcResult, type Project, REPO, runCli, show } from "../T16/helpers.js";
import {
  BOOM,
  COMMANDS,
  DEPTH_6,
  ECHO,
  ECHO2,
  escalatingSource,
  GATED,
  HELLO_FIXTURES,
  helloSource,
  LENIENT,
  LOOP_30,
  LOOP_FOREVER,
  reviewersSource,
} from "../T16/sources.js";
import {
  BOM,
  type Expected,
  errorsOf,
  expectDiag,
  expectExit,
  expectNothingStarted,
  expectOnly,
  type Fx,
  fx,
  pos,
} from "./helpers.js";

const T = 120_000;

let p: Project | undefined;
afterEach(() => {
  p?.cleanup();
  p = undefined;
});

function project(): Project {
  p = makeProject();
  return p;
}

function cli(args: string[], env: Record<string, string | undefined> = {}): Promise<ProcResult> {
  const proj = p as Project;
  return runCli(args, { cwd: proj.root, env: proj.env(env), timeoutMs: 60_000 });
}

function fakeArgs(proj: Project, answers: Fx): string[] {
  return ["--driver", "fake", "--fixtures", proj.fixtures("fx", answers)];
}

// ------------------------------------------------------------------ the five rule-family fixtures

interface Family {
  rule: string;
  name: string;
  src: string;
  /** Where the checker points: the k-th occurrence of `token` (T03's contract in tests/acceptance/T03). */
  token: string;
  k?: number;
  /** Program args for `run`. */
  args: string[];
  answers: Fx;
  /** The same program with the one violation repaired: it must check, build and run clean. */
  fixed: string;
}

const WIDENED = `agent Parent {
  model: "sonnet"
  tools: ["Read", "Glob"]
}

agent Child extends Parent {
  tools: ["Read", "Write"]
  greet() -> text """Say hi."""
}

program P() {
  let c = new Child()
  let r = c.greet()
  return r
}
`;

const ABSTRACT = `abstract agent Base {
  model: "sonnet"
  tools: ["Read"]
  abstract greet() -> text
}

program P() {
  let b = new Base()
  let r = b.greet()
  return r
}
`;

const BASH = `agent Shell {
  model: "sonnet"
  tools: ["Read", "Bash"]
  greet() -> text """Say hi."""
}

program P() {
  let s = new Shell()
  let r = s.greet()
  return r
}
`;

const OVERLOAD = `agent Greeter {
  model: "sonnet"
  tools: ["Read"]
  constructor(name: text, title?: text) """Greet {{name}}."""
  constructor fromName(name: text) """Greet {{name}}."""
  greet() -> text """Say hi."""
}

program P() {
  let g = new Greeter.fromName(name: "Ann")
  let r = g.greet()
  return r
}
`;

const MATCH = `enum Color { red, green, blue }

agent Painter {
  model: "sonnet"
  tools: ["Read"]
  paint(c: Color) -> text """Paint {{c}}."""
}

program P(c: Color) {
  let p = new Painter()
  match c {
    red => { return p.paint(c: c) }
    green => { return "g" }
  }
}
`;

const FAMILIES: Family[] = [
  {
    rule: "tools-widened",
    name: "widened.ult",
    src: WIDENED,
    token: "tools",
    k: 2,
    args: [],
    answers: fx(["Child"], { "Child.greet": "hi" }),
    fixed: WIDENED.replace('tools: ["Read", "Write"]', 'tools: ["Read"]'),
  },
  {
    rule: "abstract-new",
    name: "abstract.ult",
    src: ABSTRACT,
    token: "new",
    args: [],
    answers: fx(["Base"], { "Base.greet": "hi" }),
    fixed: ABSTRACT.replace("abstract agent Base", "agent Base").replace(
      "abstract greet() -> text",
      'greet() -> text """Say hi."""',
    ),
  },
  {
    rule: "bash-forbidden",
    name: "bash.ult",
    src: BASH,
    token: '"Bash"',
    args: [],
    answers: fx(["Shell"], { "Shell.greet": "hi" }),
    fixed: BASH.replace('tools: ["Read", "Bash"]', 'tools: ["Read"]'),
  },
  {
    rule: "ambiguous-overload",
    name: "overload.ult",
    src: OVERLOAD,
    token: "fromName",
    args: [],
    answers: { ...fx(["Greeter"], { "Greeter.greet": "hi" }), "Greeter.fromName": [[]] },
    fixed: OVERLOAD.replace("title?: text", "title: text"),
  },
  {
    rule: "match-not-exhaustive",
    name: "match.ult",
    src: MATCH,
    token: "match",
    args: ["--arg", "c=red"],
    answers: fx(["Painter"], { "Painter.paint": "painted" }),
    fixed: MATCH.replace('green => { return "g" }', 'green => { return "g" }\n    blue => { return "b" }'),
  },
];

function expectedOf(f: Family, file: string): Expected {
  const at = pos(f.src, f.token, f.k ?? 1);
  return { file, line: at.line, col: at.col, rule: f.rule };
}

describe("T28 [consumer] each rule family: check, build and run --driver fake exit 2 with the checker's line", () => {
  for (const f of FAMILIES) {
    it(
      `[consumer] ${f.rule}: the one diagnostic line on stderr, exit 2, the same line for all three commands, nothing started`,
      async () => {
        const proj = project();
        const file = proj.write(f.name, f.src);
        const want = expectedOf(f, file);
        const fake = fakeArgs(proj, f.answers);

        const c = await cli(["check", file]);
        expectExit(c, 2);
        expectOnly(c, [want]);
        expect(c.stdout, show(c)).not.toMatch(/^ok: /m);
        expectNothingStarted(proj.root, c);

        const b = await cli(["build", file]);
        expectExit(b, 2);
        expectOnly(b, [want]);
        expectNothingStarted(proj.root, b);

        const r = await cli(["run", file, ...f.args, ...fake]);
        expectExit(r, 2);
        expectOnly(r, [want]);
        expectNothingStarted(proj.root, r);

        const line = expectDiag(c, want).raw;
        expect(expectDiag(b, want).raw, "build prints the same line as check").toBe(line);
        expect(expectDiag(r, want).raw, "run prints the same line as check").toBe(line);
      },
      T,
    );
  }
});

describe("T28 [over-refusal] each fixture breaks exactly one rule", () => {
  for (const f of FAMILIES) {
    it(
      `[over-refusal] ${f.rule}: the same program with that one violation repaired checks ok and runs to exit 0`,
      async () => {
        const proj = project();
        const file = proj.write(f.name, f.fixed);
        const c = await cli(["check", file]);
        expectExit(c, 0);
        expect(c.stdout, show(c)).toMatch(/^ok: /m);
        expect(errorsOf(c), show(c)).toEqual([]);
        const r = await cli(["run", file, ...f.args, ...fakeArgs(proj, f.answers)]);
        expectExit(r, 0);
        expect(r.stdout, show(r)).toMatch(/^result: /m);
      },
      T,
    );
  }
});

// ------------------------------------------------------------------ [missing]

describe("T28 [missing] the error is somewhere easy to miss", () => {
  it(
    "[missing] the error is the only content (a Bash class, no program): check, build and run exit 2 with its line",
    async () => {
      const proj = project();
      const src = `agent Shell {\n  model: "sonnet"\n  tools: ["Bash"]\n}\n`;
      const file = proj.write("only.ult", src);
      const want: Expected = { file, ...pos(src, '"Bash"'), rule: "bash-forbidden" };
      for (const cmd of [["check"], ["build"], ["run"]]) {
        const extra = cmd[0] === "run" ? fakeArgs(proj, {}) : [];
        const r = await cli([...cmd, file, ...extra]);
        expectExit(r, 2);
        expectOnly(r, [want]);
        expect(existsDir(proj, ".agents"), show(r)).toBe(false);
        expect(existsDir(proj, ".ultron/build"), show(r)).toBe(false);
      }
    },
    T,
  );

  it(
    "[missing] errors only in the second of two imported files: that file's line is reported, the others are clean",
    async () => {
      const proj = project();
      proj.write(
        "lib/clean.ult",
        `agent Helper {\n  model: "sonnet"\n  tools: ["Read"]\n  help() -> text """Help."""\n}\n`,
      );
      const shellSrc = `// the second library\nagent Shell {\n  model: "sonnet"\n  tools: ["Read", "Bash"]\n  greet() -> text """Hi."""\n}\n`;
      const shell = proj.write("lib/shell.ult", shellSrc);
      const main = proj.write(
        "main.ult",
        `import "./lib/clean.ult"\nimport "./lib/shell.ult"\n\nprogram P() {\n  let s = new Shell()\n  let r = s.greet()\n  return r\n}\n`,
      );
      const want: Expected = { file: shell, ...pos(shellSrc, '"Bash"'), rule: "bash-forbidden" };
      const c = await cli(["check", main]);
      expectExit(c, 2);
      expectOnly(c, [want]);
      const r = await cli(["run", main, ...fakeArgs(proj, fx(["Shell"], { "Shell.greet": "hi" }))]);
      expectExit(r, 2);
      expectOnly(r, [want]);
      expectNothingStarted(proj.root, r);
    },
    T,
  );

  it(
    "[missing] run without the program's --arg: the checker error wins (exit 2), not the missing-arg runtime error (1)",
    async () => {
      const proj = project();
      const f = FAMILIES.find((x) => x.rule === "match-not-exhaustive") as Family;
      const file = proj.write(f.name, f.src);
      const r = await cli(["run", file, ...fakeArgs(proj, f.answers)]);
      expectExit(r, 2);
      expectOnly(r, [expectedOf(f, file)]);
      expectNothingStarted(proj.root, r);
    },
    T,
  );

  it(
    "[missing] a parse error next to a checker error: exit 2, the parse diagnostic is printed, nothing runs",
    async () => {
      // The spec is silent on whether the checker still runs after a parse error; only exit 2 and the parse
      // line are required here.
      const proj = project();
      const src = `agent Shell {\n  model: "sonnet"\n  tools: ["Bash"];\n}\n`;
      const file = proj.write("both.ult", src);
      for (const cmd of ["check", "build", "run"]) {
        const extra = cmd === "run" ? fakeArgs(proj, {}) : [];
        const r = await cli([cmd, file, ...extra]);
        expectExit(r, 2);
        expect(
          errorsOf(r).some((d) => d.line === 3),
          `a parse error at line 3\n${show(r)}`,
        ).toBe(true);
        expectNothingStarted(proj.root, r);
      }
    },
    T,
  );
});

function existsDir(proj: Project, rel: string): boolean {
  const abs = join(proj.root, ...rel.split("/"));
  return existsSync(abs) && statSync(abs).isDirectory();
}

// ------------------------------------------------------------------ [repeated]

describe("T28 [repeated] every violation is reported once, in a stable order", () => {
  it(
    "[repeated] the same rule broken twice in one file: two lines, in line order, none duplicated",
    async () => {
      const proj = project();
      const src = `agent A {\n  model: "sonnet"\n  tools: ["Read", "Bash"]\n}\n\nagent B {\n  model: "sonnet"\n  tools: ["Bash"]\n}\n`;
      const file = proj.write("twice.ult", src);
      const want: Expected[] = [
        { file, ...pos(src, '"Bash"', 1), rule: "bash-forbidden" },
        { file, ...pos(src, '"Bash"', 2), rule: "bash-forbidden" },
      ];
      const c1 = await cli(["check", file]);
      expectExit(c1, 2);
      expectOnly(c1, want);
      const c2 = await cli(["check", file]);
      expect(c2.stderr, "the same output on a second run").toBe(c1.stderr);
    },
    T,
  );

  it(
    "[repeated] once in the user's file and once in an imported file: both reported once each, grouped by file, stable",
    async () => {
      const proj = project();
      const shellSrc = `agent Shell {\n  model: "sonnet"\n  tools: ["Read", "Bash"]\n  greet() -> text """Hi."""\n}\n`;
      const shell = proj.write("lib/shell.ult", shellSrc);
      const mainSrc = `import "./lib/shell.ult"\n\nagent Local {\n  model: "sonnet"\n  tools: ["Bash"]\n  go() -> text """Go."""\n}\n\nprogram P() {\n  let s = new Shell()\n  let r = s.greet()\n  return r\n}\n`;
      const main = proj.write("two.ult", mainSrc);
      const inMain: Expected = { file: main, ...pos(mainSrc, '"Bash"'), rule: "bash-forbidden" };
      const inLib: Expected = { file: shell, ...pos(shellSrc, '"Bash"'), rule: "bash-forbidden" };
      const c1 = await cli(["check", main]);
      expectExit(c1, 2);
      const got = errorsOf(c1);
      expect(got, show(c1)).toHaveLength(2);
      expectDiag(c1, inMain);
      expectDiag(c1, inLib);
      const c2 = await cli(["check", main]);
      expect(c2.stderr, "the same order on a second run").toBe(c1.stderr);
    },
    T,
  );

  it(
    "[repeated] a library imported by two files (a diamond) is checked once: its violation is printed once",
    async () => {
      const proj = project();
      const shellSrc = `agent Shell {\n  model: "sonnet"\n  tools: ["Read", "Bash"]\n  greet() -> text """Hi."""\n}\n`;
      const shell = proj.write("lib/shell.ult", shellSrc);
      proj.write("a.ult", `import "./lib/shell.ult"\n`);
      proj.write("b.ult", `import "./lib/shell.ult"\n`);
      const main = proj.write(
        "main.ult",
        `import "./a.ult"\nimport "./b.ult"\n\nprogram P() {\n  let s = new Shell()\n  let r = s.greet()\n  return r\n}\n`,
      );
      const c = await cli(["check", main]);
      expectExit(c, 2);
      expectOnly(c, [{ file: shell, ...pos(shellSrc, '"Bash"'), rule: "bash-forbidden" }]);
    },
    T,
  );
});

// ------------------------------------------------------------------ [wrong type]

describe("T28 [wrong type] odd files", () => {
  it(
    "[wrong type] CRLF line endings: the checker line and column are the user's own",
    async () => {
      const proj = project();
      const src = `// crlf\r\nagent Shell {\r\n  model: "sonnet"\r\n  tools: ["Read", "Bash"]\r\n}\r\n`;
      const file = proj.write("crlf.ult", src);
      const c = await cli(["check", file]);
      expectExit(c, 2);
      expectOnly(c, [{ file, ...pos(src, '"Bash"'), rule: "bash-forbidden" }]);
    },
    T,
  );

  it(
    "[wrong type] a UTF-8 BOM: the violation on line 1 is found and its column does not count the BOM",
    async () => {
      const proj = project();
      const src = `${BOM}agent Shell { model: "sonnet" tools: ["Bash"] }\n`;
      const file = proj.write("bom.ult", src);
      const at = pos(src, '"Bash"');
      expect(at).toEqual({ line: 1, col: 39 });
      const c = await cli(["check", file]);
      expectExit(c, 2);
      expectOnly(c, [{ file, ...at, rule: "bash-forbidden" }]);
    },
    T,
  );

  it(
    "[wrong type] a clean file with a BOM and CRLF still checks ok",
    async () => {
      const proj = project();
      const file = proj.write("clean.ult", `${BOM}${helloSource().split("\n").join("\r\n")}`);
      const c = await cli(["check", file]);
      expectExit(c, 0);
      expect(c.stdout, show(c)).toMatch(/^ok: /m);
    },
    T,
  );

  it(
    "[wrong type] a violating file with a non-.ult extension exits 2 and never prints ok or starts a run",
    async () => {
      const proj = project();
      const file = proj.write("bash.txt", BASH);
      for (const cmd of ["check", "run"]) {
        const extra = cmd === "run" ? fakeArgs(proj, fx(["Shell"], { "Shell.greet": "hi" })) : [];
        const r = await cli([cmd, file, ...extra]);
        expectExit(r, 2);
        expect(r.stderr.trim(), show(r)).not.toBe("");
        expectNothingStarted(proj.root, r);
      }
    },
    T,
  );

  it(
    "[wrong type] a directory named like a source file is a usage error (exit 2), and an empty file checks ok",
    async () => {
      const proj = project();
      mkdirSync(join(proj.root, "dir.ult"));
      const d = await cli(["check", join(proj.root, "dir.ult")]);
      expectExit(d, 2);
      expect(d.stderr).toContain("dir.ult");
      const empty = proj.write("empty.ult", "");
      const e = await cli(["check", empty]);
      expectExit(e, 0);
      expect(e.stdout, show(e)).toMatch(/^ok: /m);
    },
    T,
  );
});

// ------------------------------------------------------------------ [nested]

describe("T28 [nested] errors behind imports and inheritance", () => {
  it(
    "[nested] a Bash class in a file imported through another import: the line names that file and its own line",
    async () => {
      const proj = project();
      const shellSrc = `// deep library\n\nagent Shell {\n  model: "sonnet"\n  tools: ["Read", "Bash"]\n  greet() -> text """Hi."""\n}\n`;
      const shell = proj.write("lib dir/shell.ult", shellSrc);
      proj.write("mid dir/mid.ult", `import "../lib dir/shell.ult"\n`);
      const main = proj.write(
        "main.ult",
        `import "./mid dir/mid.ult"\n\nprogram P() {\n  let s = new Shell()\n  let r = s.greet()\n  return r\n}\n`,
      );
      const want: Expected = { file: shell, ...pos(shellSrc, '"Bash"'), rule: "bash-forbidden" };
      const c = await cli(["check", main]);
      expectExit(c, 2);
      expectOnly(c, [want]);
      const b = await cli(["build", main]);
      expectExit(b, 2);
      expectOnly(b, [want]);
      expectNothingStarted(proj.root, b);
    },
    T,
  );

  it(
    "[nested] the violating class is only reached through `extends` from the user's file (parent in an import)",
    async () => {
      const proj = project();
      const baseSrc = `agent Base {\n  model: "sonnet"\n  tools: ["Read", "Bash"]\n  greet() -> text """Hi."""\n}\n`;
      const base = proj.write("lib/base.ult", baseSrc);
      const main = proj.write(
        "kid.ult",
        `import "./lib/base.ult"\n\nagent Kid extends Base {\n  tools: ["Read"]\n}\n\nprogram P() {\n  let k = new Kid()\n  let r = k.greet()\n  return r\n}\n`,
      );
      const r = await cli(["run", main, ...fakeArgs(proj, fx(["Kid"], { "Kid.greet": "hi" }))]);
      expectExit(r, 2);
      expectOnly(r, [{ file: base, ...pos(baseSrc, '"Bash"'), rule: "bash-forbidden" }]);
      expectNothingStarted(proj.root, r);
    },
    T,
  );

  it(
    "[nested] tools widened against the grandparent through a middle class that sets no tools",
    async () => {
      const proj = project();
      const src = `agent Grand {\n  model: "sonnet"\n  tools: ["Read"]\n}\n\nagent Middle extends Grand {\n  greet() -> text """Hi."""\n}\n\nagent Leaf extends Middle {\n  tools: ["Read", "Write"]\n}\n\nprogram P() {\n  let l = new Leaf()\n  let r = l.greet()\n  return r\n}\n`;
      const file = proj.write("chain.ult", src);
      const r = await cli(["run", file, ...fakeArgs(proj, fx(["Leaf"], { "Leaf.greet": "hi" }))]);
      expectExit(r, 2);
      expectOnly(r, [{ file, ...pos(src, "tools", 2), rule: "tools-widened" }]);
      expectNothingStarted(proj.root, r);
    },
    T,
  );

  it(
    "[nested] `new` in the user's file on an abstract class declared in an import: the line is the user's `new`",
    async () => {
      const proj = project();
      proj.write(
        "lib/abs.ult",
        `abstract agent Base {\n  model: "sonnet"\n  tools: ["Read"]\n  abstract greet() -> text\n}\n`,
      );
      const src = `import "./lib/abs.ult"\n\nprogram P() {\n  let b = new Base()\n  return b\n}\n`;
      const file = proj.write("absimp.ult", src);
      const c = await cli(["check", file]);
      expectExit(c, 2);
      expectOnly(c, [{ file, ...pos(src, "new"), rule: "abstract-new" }]);
    },
    T,
  );
});

// ------------------------------------------------------------------ [indirection]

describe("T28 [indirection] errors reached through bind, implements and fn", () => {
  it(
    "[indirection] a Bash class reached only through `bind I to C`",
    async () => {
      const proj = project();
      const src = `interface Greets {\n  greet() -> text\n}\n\nagent Loud implements Greets {\n  model: "sonnet"\n  tools: ["Read", "Bash"]\n  greet() -> text """Shout hi."""\n}\n\nprogram P() {\n  bind Greets to Loud\n  let g: Greets = new Greets()\n  let r = g.greet()\n  return r\n}\n`;
      const file = proj.write("bind.ult", src);
      const r = await cli(["run", file, ...fakeArgs(proj, fx(["Loud"], { "Loud.greet": "HI" }))]);
      expectExit(r, 2);
      expectOnly(r, [{ file, ...pos(src, '"Bash"'), rule: "bash-forbidden" }]);
      expectNothingStarted(proj.root, r);
    },
    T,
  );

  it(
    "[indirection] `new` on an abstract class that is abstract through an implements + extends chain",
    async () => {
      const proj = project();
      const src = `interface Greets {\n  greet() -> text\n}\n\nabstract agent Speaker implements Greets {\n  model: "sonnet"\n  tools: ["Read"]\n}\n\nabstract agent Polite extends Speaker {\n  abstract greet() -> text\n}\n\nprogram P() {\n  let s = new Polite()\n  let r = s.greet()\n  return r\n}\n`;
      const file = proj.write("impl.ult", src);
      const c = await cli(["check", file]);
      expectExit(c, 2);
      expectOnly(c, [{ file, ...pos(src, "new"), rule: "abstract-new" }]);
    },
    T,
  );

  it(
    "[indirection] a non-exhaustive enum match inside a `fn` the program calls",
    async () => {
      const proj = project();
      const src = `enum Color { red, green, blue }\n\nprogram P(c: Color) {\n  fn name(x: Color) -> text {\n    match x {\n      red => { return "r" }\n      green => { return "g" }\n    }\n  }\n  let n = name(x: c)\n  return n\n}\n`;
      const file = proj.write("fn.ult", src);
      const r = await cli(["run", file, "--arg", "c=red"]);
      expectExit(r, 2);
      expectOnly(r, [{ file, ...pos(src, "match"), rule: "match-not-exhaustive" }]);
      expectNothingStarted(proj.root, r);
    },
    T,
  );
});

// ------------------------------------------------------------------ [consumer] more of the user's view

describe("T28 [consumer] what the user sees", () => {
  it(
    "[consumer] a relative path with spaces: the diagnostic names the absolute path, on stderr, not on stdout",
    async () => {
      const proj = project();
      const file = proj.write("sub dir/bad one.ult", BASH);
      const c = await cli(["check", "sub dir/bad one.ult"]);
      expectExit(c, 2);
      expectOnly(c, [{ file, ...pos(BASH, '"Bash"'), rule: "bash-forbidden" }]);
      expect(c.stdout, "diagnostics go to stderr").not.toContain("bash-forbidden");
    },
    T,
  );

  it(
    "[consumer] plain text: no ANSI or control characters in checker output, even with FORCE_COLOR",
    async () => {
      const proj = project();
      const file = proj.write("bash.ult", BASH);
      for (const env of [{ FORCE_COLOR: "3" }, { TERM: "xterm-256color" }]) {
        const r = await cli(["check", file], env);
        expectExit(r, 2);
        expectDiag(r, { file, ...pos(BASH, '"Bash"'), rule: "bash-forbidden" });
        expect(controlChars(r.stdout), show(r)).toEqual([]);
        expect(controlChars(r.stderr), show(r)).toEqual([]);
      }
    },
    T,
  );

  it(
    "[consumer] a run with a checker error makes no fake-driver call: the fixtures that would answer it stay unused",
    async () => {
      // Proof by contrast: the repaired program runs (a Shell object with a fake- session id is created); the
      // broken one in a fresh project creates no object dir, no run dir and prints no run: line.
      const proj = project();
      const f = FAMILIES.find((x) => x.rule === "bash-forbidden") as Family;
      const good = proj.write("good.ult", f.fixed);
      const ok = await cli(["run", good, ...fakeArgs(proj, f.answers)]);
      expectExit(ok, 0);
      expect(existsDir(proj, ".agents/Shell"), show(ok)).toBe(true);
      proj.cleanup();
      const proj2 = project();
      const bad = proj2.write("bad.ult", f.src);
      const r = await cli(["run", bad, ...fakeArgs(proj2, f.answers)]);
      expectExit(r, 2);
      expectNothingStarted(proj2.root, r);
    },
    T,
  );
});

// ------------------------------------------------------------------ [over-refusal]

function copyExamples(proj: Project): void {
  // examples/sdlc/sdlc.ult has `import "std/sdlc.ult"`, found relative to the project root (decision 49).
  for (const rel of ["examples/hello.ult", "examples/reviewers.ult", "examples/sdlc/sdlc.ult", "std/sdlc.ult"]) {
    const to = join(proj.root, ...rel.split("/"));
    mkdirSync(dirname(to), { recursive: true });
    cpSync(join(REPO, ...rel.split("/")), to);
  }
}

describe("T28 [over-refusal] valid programs still pass", () => {
  for (const ex of ["examples/hello.ult", "examples/reviewers.ult", "examples/sdlc/sdlc.ult"]) {
    it(
      `[over-refusal] ultron check ${ex} prints ok and exits 0 (std/core.ult implicit${ex.includes("sdlc") ? ", std/sdlc.ult imported" : ""})`,
      async () => {
        const proj = project();
        copyExamples(proj);
        const file = join(proj.root, ...ex.split("/"));
        const c = await cli(["check", file]);
        expectExit(c, 0);
        expect(c.stdout, show(c)).toContain(`ok: ${file}`);
        expect(errorsOf(c), show(c)).toEqual([]);
      },
      T,
    );
  }

  it(
    "[over-refusal] ultron build examples/hello.ult still exits 0, and run on the fake driver still finishes",
    async () => {
      const proj = project();
      copyExamples(proj);
      const file = join(proj.root, "examples", "hello.ult");
      const b = await cli(["build", file]);
      expectExit(b, 0);
      const r = await cli(["run", file, "--arg", "file=file:///doc.md", ...fakeArgs(proj, HELLO_FIXTURES)]);
      expectExit(r, 0);
      expect(r.stdout, show(r)).toMatch(/^result: /m);
    },
    T,
  );

  it(
    "[over-refusal] every program the T16 suite runs still checks ok (they must keep running unchanged)",
    async () => {
      const proj = project();
      const sources: Record<string, string> = {
        "hello.ult": helloSource(),
        "reviewers.ult": reviewersSource(),
        "lenient.ult": reviewersSource(LENIENT),
        "echo.ult": ECHO,
        "echo2.ult": ECHO2,
        "boom.ult": BOOM,
        "esc.ult": escalatingSource(),
        "gated.ult": GATED,
        "commands.ult": COMMANDS,
        "spin.ult": LOOP_FOREVER,
        "thirty.ult": LOOP_30,
        "deep.ult": DEPTH_6,
      };
      for (const [name, src] of Object.entries(sources)) {
        const file = proj.write(name, src);
        const c = await cli(["check", file]);
        expect(c.code, `${name}\n${show(c)}`).toBe(0);
      }
    },
    T * 2,
  );

  it(
    "[over-refusal] inheritance that narrows tools, bind, distinct overloads, an interface, fn and match with _ pass and run",
    async () => {
      const proj = project();
      const src = `enum Mood { calm, busy, away }

interface Greets {
  greet(m: Mood) -> text
}

abstract agent Speaker implements Greets {
  model: "sonnet"
  tools: ["Read", "Glob"]
  abstract greet(m: Mood) -> text
}

agent Host extends Speaker {
  tools: ["Read"]
  constructor(name: text) """You are {{name}}."""
  constructor fromFile(path: uri) """Read your name from {{path}}."""
  override greet(m: Mood) -> text """Greet in a {{m}} way."""
}

program P(m: Mood) {
  bind Greets to Host
  fn label(x: Mood) -> text {
    match x {
      calm => { return "c" }
      _ => { return "other" }
    }
  }
  let h: Greets = new Greets(name: "Ann")
  let r = h.greet(m: m)
  let l = label(x: m)
  return { r: r, l: l }
}
`;
      const file = proj.write("good.ult", src);
      const c = await cli(["check", file]);
      expectExit(c, 0);
      expect(c.stdout, show(c)).toMatch(/^ok: /m);
      const answers: Fx = { ...fx(["Host"], { "Host.greet": "hello" }), "Host.fromFile": [[]] };
      const r = await cli(["run", file, "--arg", "m=busy", ...fakeArgs(proj, answers)]);
      expectExit(r, 0);
      expect(r.stdout, show(r)).toContain('result: {"r":"hello","l":"other"}');
    },
    T,
  );
});
