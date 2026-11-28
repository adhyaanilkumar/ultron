// T41 acceptance tests: a plain `main(params) { ... }` entry point next to `program Name(params) { ... }`.
// Written by the independent tester (round 1) before any T41 code exists. Developers never edit this folder.
//
// What these tests pin (from sdlc/v0/tasks.md T41 and sdlc/backlog/program-entry-name.md):
// - `main(params) { binds fns stmts }` is a top-level entry point, written plainly: no type before it, no `->` after
//   it. Params are typed and filled from `--arg`, exactly as for `program`. The result is the value the body returns.
// - `ultron run | check | build | resume` (here the in-process CLI `src/cli/main.ts`, plus the real binary in
//   examples.test.ts) accept either form. The compiled program's name is `main`: in `.ultron/build/program.json`,
//   in `.ultron/runs/<id>/run.json` (`program`) and in messages (e.g. "Bad program args for main: ...").
// - A file has exactly one entry point: `main` + `program`, or two `main`s, is an error (exit 2) naming both lines
//   (as `<file>:<line>:` or `line <n>`).
// - The typed spellings `Summary main(...)` and `main(...) -> Summary` are NOT part of the language: exit 2.
// - The old `program Name(...)` form behaves exactly as before (same results, same messages with its own name).
// - Imports (tester decision, matching today's `program`): an imported file's entry point counts like today's
//   imported `program`. Two entry points across the import set is an error (exit 2), as program + program is
//   today; a file with no entry point that imports a file with `main` behaves exactly as when that file has a
//   `program` instead (same exit code and result).
// - Reserved-word tests are in reserved.test.ts; examples/main/ and the "no Vision" scan in examples.test.ts.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { writeDoc } from "../T16/helpers.js";
import {
  cleanupProjects,
  cli,
  errorLines,
  expectExit,
  expectOk,
  fake,
  mentionsLine,
  project,
  resultOf,
  runIdOf,
  runJson,
  show,
} from "./helpers.js";

const T = 60_000;
afterEach(cleanupProjects);

const SUMMARY = { title: "Notes", bullets: ["one", "two"], tone: "plain" };
const HELLO_FX = {
  "Summarizer.init": [[]],
  "Summarizer.summarize": [[{ structured: SUMMARY }]],
};
const HELLO_DECLS = `enum Tone { plain, formal }

type Summary {
  title: text
  bullets: text[]
  tone: Tone
}

agent Summarizer {
  model: "sonnet"
  tools: ["Read"]
  workspace: "read"
  prompt: """You summarise documents for a busy reader."""
  private state notes: markdown

  constructor(tone: Tone) """Remember the tone {{tone}} for all summaries."""

  summarize(path: uri) -> Summary
    """Read {{path}} and summarise it in at most five bullets."""
}
`;
const HELLO_MAIN = `${HELLO_DECLS}
main(file: uri) {
  let s = new Summarizer(tone: plain)
  return s.summarize(path: file)
}
`;
const HELLO_PROGRAM = `${HELLO_DECLS}
program Hello(file: uri) {
  let s = new Summarizer(tone: plain)
  return s.summarize(path: file)
}
`;

const GATED_MAIN = `main(doc: ref<Doc>) {
  let g = new HumanGate()
  let d = await approval(doc, by: g, ask: "Ship it?")
  return d
}
`;
const DOC_REF = "ult://Author/a1/public/draft.md";

function noRuns(root: string): void {
  let runs: string[] = [];
  try {
    runs = readdirSync(join(root, ".ultron", "runs"));
  } catch {
    runs = [];
  }
  expect(runs, "nothing may run").toEqual([]);
}

// ------------------------------------------------------------------ [consumer] the new form works end to end

describe("T41 [consumer] `main(...)` runs, checks and builds", () => {
  it(
    "main() with zero params runs; result is the returned value; run.json names the program main",
    async () => {
      const p = project();
      const f = p.write("app.ult", `main() {\n  return "hi"\n}\n`);
      const r = await cli(p.root, ["run", f, ...fake(p)]);
      expectExit(r, 0);
      expect(resultOf(r)).toBe("hi");
      expect(runJson(p.root, runIdOf(r)).program, show(r)).toBe("main");
    },
    T,
  );

  it(
    "typed params are filled from --arg (two text params); the result is an object the body returns",
    async () => {
      const p = project();
      const f = p.write("app.ult", `main(a: text, b: text) {\n  return { a: a, b: b }\n}\n`);
      const r = await cli(p.root, ["run", f, ...fake(p), "--arg", "a=x y", "--arg", "b=2"]);
      expectExit(r, 0);
      expect(resultOf(r)).toEqual({ a: "x y", b: "2" });
    },
    T,
  );

  it(
    "the hello program in the new form runs on the fake driver and returns the agent's Summary",
    async () => {
      const p = project();
      const f = p.write("hello.ult", HELLO_MAIN);
      p.write("notes.md", "# notes\n");
      const uri = pathToFileURL(join(p.root, "notes.md")).href;
      const r = await cli(p.root, ["run", f, ...fake(p, HELLO_FX), "--arg", `file=${uri}`]);
      expectExit(r, 0);
      expect(resultOf(r)).toEqual(SUMMARY);
      expect(runJson(p.root, runIdOf(r)).program).toBe("main");
    },
    T,
  );

  it(
    "[consumer] main and program forms of the same file give the same result; only the recorded name differs",
    async () => {
      const p = project();
      p.write("notes.md", "# notes\n");
      const uri = pathToFileURL(join(p.root, "notes.md")).href;
      const a = await cli(p.root, ["run", p.write("m.ult", HELLO_MAIN), ...fake(p, HELLO_FX), "--arg", `file=${uri}`]);
      const b = await cli(p.root, [
        "run",
        p.write("p.ult", HELLO_PROGRAM),
        ...fake(p, HELLO_FX),
        "--arg",
        `file=${uri}`,
      ]);
      expectExit(a, 0);
      expectExit(b, 0);
      expect(resultOf(a)).toEqual(resultOf(b));
      expect(runJson(p.root, runIdOf(a)).program).toBe("main");
      expect(runJson(p.root, runIdOf(b)).program, "the old form keeps its own name").toBe("Hello");
    },
    T,
  );

  it(
    "check says ok; build writes program.json named main with the declared params",
    async () => {
      const p = project();
      const f = p.write("hello.ult", HELLO_MAIN);
      expectOk(await cli(p.root, ["check", f]), f);
      const b = await cli(p.root, ["build", f]);
      expectExit(b, 0);
      const prog = JSON.parse(readFileSync(join(p.root, ".ultron", "build", "program.json"), "utf8")) as {
        name: string;
        params: { name: string }[];
      };
      expect(prog.name).toBe("main");
      expect(prog.params.map((x) => x.name)).toEqual(["file"]);
      expect(readFileSync(join(p.root, ".ultron", "build", "Summarizer.json"), "utf8")).toContain("Summarizer");
    },
    T,
  );

  it(
    "main may come first in the file, before the agent and types it uses",
    async () => {
      const p = project();
      const src = `main(file: uri) {\n  let s = new Summarizer(tone: plain)\n  return s.summarize(path: file)\n}\n\n${HELLO_DECLS}`;
      const f = p.write("first.ult", src);
      expectOk(await cli(p.root, ["check", f]), f);
      const r = await cli(p.root, ["run", f, ...fake(p, HELLO_FX), "--arg", "file=file:///x.md"]);
      expectExit(r, 0);
      expect(resultOf(r)).toEqual(SUMMARY);
    },
    T,
  );

  it(
    "fns inside main work as inside a program",
    async () => {
      const p = project();
      const src = `main(x: text) {\n  fn twice(s: text) -> text {\n    return s\n  }\n  let y = twice(s: x)\n  return [x, y]\n}\n`;
      const f = p.write("fns.ult", src);
      const r = await cli(p.root, ["run", f, ...fake(p), "--arg", "x=a"]);
      expectExit(r, 0);
      expect(resultOf(r)).toEqual(["a", "a"]);
    },
    T,
  );

  it(
    "a body that returns nothing gives the same result line as the program form",
    async () => {
      const p = project();
      const a = await cli(p.root, ["run", p.write("a.ult", `main() {\n  let x = 1\n}\n`), ...fake(p)]);
      const b = await cli(p.root, ["run", p.write("b.ult", `program B() {\n  let x = 1\n}\n`), ...fake(p)]);
      expectExit(b, 0);
      expect(a.code, show(a)).toBe(b.code);
      expect(resultOf(a)).toEqual(resultOf(b));
    },
    T,
  );

  it(
    "[consumer] a wrong --arg type: same exit code and message as the program form, with the name main",
    async () => {
      const p = project();
      const a = await cli(p.root, [
        "run",
        p.write("a.ult", `main(n: number) {\n  return n\n}\n`),
        ...fake(p),
        "--arg",
        "n=3",
      ]);
      const b = await cli(p.root, [
        "run",
        p.write("b.ult", `program Num(n: number) {\n  return n\n}\n`),
        ...fake(p),
        "--arg",
        "n=3",
      ]);
      expect(b.code, show(b)).not.toBe(0);
      expect(a.code, show(a)).toBe(b.code);
      expect(b.err).toContain("Num");
      expect(a.err, show(a)).toBe(b.err.replaceAll("Num", "main"));
    },
    T,
  );

  it(
    "[missing] a missing --arg and an unknown --arg fail as for the program form, naming main",
    async () => {
      const p = project();
      const m = p.write("a.ult", `main(x: text) {\n  return x\n}\n`);
      const g = p.write("b.ult", `program Echo(x: text) {\n  return x\n}\n`);
      for (const extra of [[], ["--arg", "x=1", "--arg", "zz=2"]]) {
        const a = await cli(p.root, ["run", m, ...fake(p), ...extra]);
        const b = await cli(p.root, ["run", g, ...fake(p), ...extra]);
        expect(b.code, show(b)).not.toBe(0);
        expect(a.code, show(a)).toBe(b.code);
        expect(a.err, show(a)).toBe(b.err.replaceAll("Echo", "main"));
      }
    },
    T,
  );

  it(
    "resume: a run started by main pauses at a gate (75), run.json says main, and resumes to its result",
    async () => {
      const p = project();
      writeDoc(p.root, DOC_REF);
      const f = p.write("gated.ult", GATED_MAIN);
      const first = await cli(p.root, ["run", f, "--arg", `doc=${DOC_REF}`], "");
      expectExit(first, 75);
      const id = runIdOf(first);
      const rec = runJson(p.root, id);
      expect(rec.program).toBe("main");
      expect(rec.status).toBe("paused");
      expect(first.out).toContain(`ultron resume ${id}`);
      const again = await cli(p.root, ["resume", id], "approve\nok\n");
      expectExit(again, 0);
      expect(again.out, show(again)).toMatch(/^result: /m);
      expect(runJson(p.root, id).status).toBe("finished");
      expect(runJson(p.root, id).program).toBe("main");
    },
    T,
  );

  it(
    "resume of a main run whose file was changed to the program form is refused like any source change",
    async () => {
      // A paused run resumes only with the same source (decision 42). Renaming the entry point changes the compiled
      // program (its name), so the journal must not be replayed against it.
      const p = project();
      writeDoc(p.root, DOC_REF);
      const f = p.write("gated.ult", GATED_MAIN);
      const first = await cli(p.root, ["run", f, "--arg", `doc=${DOC_REF}`], "");
      expectExit(first, 75);
      const id = runIdOf(first);
      writeFileSync(f, GATED_MAIN.replace("main(doc", "program Gated(doc"), "utf8");
      const again = await cli(p.root, ["resume", id], "approve\nok\n");
      expect(again.code, show(again)).not.toBe(0);
      expect(again.out).not.toMatch(/^result: /m);
    },
    T,
  );

  it(
    "[consumer] Windows CRLF line endings: a main file checks and runs",
    async () => {
      const p = project();
      const f = p.write("crlf.ult", HELLO_MAIN.replaceAll("\n", "\r\n"));
      expectOk(await cli(p.root, ["check", f]), f);
      const r = await cli(p.root, ["run", f, ...fake(p, HELLO_FX), "--arg", "file=file:///x.md"]);
      expectExit(r, 0);
      expect(resultOf(r)).toEqual(SUMMARY);
    },
    T,
  );

  it(
    "[consumer] a file that starts with a BOM and a comment line: main still checks",
    async () => {
      const p = project();
      const f = p.write("bom.ult", `${String.fromCodePoint(0xfeff)}// entry\nmain() {\n  return 1\n}\n`);
      expectOk(await cli(p.root, ["check", f]), f);
    },
    T,
  );

  it(
    "a doc comment on main is accepted, as on program",
    async () => {
      const p = project();
      const f = p.write("doc.ult", `/// The entry point.\nmain() {\n  return 1\n}\n`);
      expectOk(await cli(p.root, ["check", f]), f);
    },
    T,
  );
});

// ------------------------------------------------------------------ [repeated] exactly one entry point

function expectBothLines(r: { code: number; out: string; err: string }, a: number, b: number): void {
  expectExit(r, 2);
  expect(mentionsLine(r.err, a), `line ${a} named\n${show(r)}`).toBe(true);
  expect(mentionsLine(r.err, b), `line ${b} named\n${show(r)}`).toBe(true);
  expect(r.err).not.toMatch(/Internal/);
}

describe("T41 [repeated] a file has exactly one entry point", () => {
  it(
    "program (line 4) then main (line 9) in one file: exit 2 naming both lines, nothing runs",
    async () => {
      const p = project();
      const src = `// two entry points\n\n\nprogram P() {\n  return 1\n}\n\n\nmain() {\n  return 2\n}\n`;
      const f = p.write("both.ult", src);
      const c = await cli(p.root, ["check", f]);
      expectBothLines(c, 4, 9);
      expect(c.err).toMatch(/\bmain\b/);
      expect(c.err).toMatch(/\bprogram\b/);
      const r = await cli(p.root, ["run", f, ...fake(p)]);
      expectBothLines(r, 4, 9);
      noRuns(p.root);
      const b = await cli(p.root, ["build", f]);
      expectBothLines(b, 4, 9);
    },
    T,
  );

  it(
    "main (line 2) then program (line 6): exit 2 naming both lines",
    async () => {
      const p = project();
      const src = `\nmain() {\n  return 2\n}\n\nprogram Later() {\n  return 1\n}\n`;
      expectBothLines(await cli(p.root, ["check", p.write("both2.ult", src)]), 2, 6);
    },
    T,
  );

  it(
    "two mains (lines 1 and 5), even with different params: exit 2 naming both lines",
    async () => {
      const p = project();
      const src = `main() {\n  return 1\n}\n\nmain(x: text) {\n  return x\n}\n`;
      expectBothLines(await cli(p.root, ["check", p.write("two.ult", src)]), 1, 5);
    },
    T,
  );

  it(
    "[consumer] two entry points in a CRLF file: the lines named are still right (1 and 5)",
    async () => {
      const p = project();
      const src = `main() {\r\n  return 1\r\n}\r\n\r\nprogram Q() {\r\n  return 2\r\n}\r\n`;
      expectBothLines(await cli(p.root, ["check", p.write("crlf2.ult", src)]), 1, 5);
    },
    T,
  );

  it(
    "two programs stay an error (exit 2), as before",
    async () => {
      const p = project();
      const r = await cli(p.root, [
        "check",
        p.write("pp.ult", `program A() {\n  return 1\n}\nprogram B() {\n  return 2\n}\n`),
      ]);
      expectExit(r, 2);
    },
    T,
  );
});

// ------------------------------------------------------------------ [wrong type] spellings that are not the language

describe("T41 [wrong type] typed and malformed entry points are refused", () => {
  const cases: [string, string, number][] = [
    ["a type before main", `type Summary {\n  title: text\n}\n\nSummary main(x: text) {\n  return x\n}\n`, 5],
    ["an arrow type after main", `type Summary {\n  title: text\n}\n\nmain(x: text) -> Summary {\n  return x\n}\n`, 5],
    ["a primitive before main", `\ntext main() {\n  return "a"\n}\n`, 2],
    ["an arrow primitive after main", `\nmain() -> text {\n  return "a"\n}\n`, 2],
    ["main without parentheses", `\n\nmain {\n  return 1\n}\n`, 3],
    ["a param without a type", `main(x) {\n  return x\n}\n`, 1],
    ["main without a body", `\nmain(x: text)\n`, 2],
  ];
  for (const [what, src, line] of cases) {
    it(
      `${what}: exit 2 with an error on line ${line}`,
      async () => {
        const p = project();
        const f = p.write("bad.ult", src);
        const r = await cli(p.root, ["check", f]);
        expectExit(r, 2);
        expect(r.out).not.toMatch(/^ok: /m);
        expect(r.err).not.toMatch(/Internal/);
        // The first error points at the entry line (or the line right after it, where the parser noticed).
        const first = errorLines(r)[0] ?? "";
        expect(mentionsLine(first, line) || mentionsLine(first, line + 1), show(r)).toBe(true);
      },
      T,
    );
  }

  it(
    "an unknown param type: exit 2, the message names main and the position is the type's (1:9)",
    async () => {
      const p = project();
      const f = p.write("u.ult", `main(a: Nope) {\n  return a\n}\n`);
      const r = await cli(p.root, ["check", f]);
      expectExit(r, 2);
      expect(r.err, show(r)).toContain(`${f}:1:9: error:`);
      expect(r.err).toContain("Nope");
      expect(r.err, "the compiled name in messages is main").toMatch(/\bmain\b/);
    },
    T,
  );

  it(
    "[repeated] a duplicate param: exit 2, duplicate-name at the second one (1:15)",
    async () => {
      const p = project();
      const f = p.write("d.ult", `main(a: text, a: text) {\n  return a\n}\n`);
      const r = await cli(p.root, ["check", f]);
      expectExit(r, 2);
      expect(r.err, show(r)).toContain(`${f}:1:15: error:`);
      expect(r.err).toContain("[duplicate-name]");
    },
    T,
  );

  it(
    "the checker's rules apply inside main as inside a program (a typo is unknown-name at its position)",
    async () => {
      const p = project();
      const f = p.write("typo.ult", `main(x: text) {\n  return y\n}\n`);
      const r = await cli(p.root, ["check", f]);
      expectExit(r, 2);
      expect(r.err, show(r)).toContain(`${f}:2:10: error:`);
      expect(r.err).toContain("[unknown-name]");
    },
    T,
  );
});

// ------------------------------------------------------------------ [nested] main where it does not belong

describe("T41 [nested] main is a top-level declaration only", () => {
  it(
    "a main block inside a program body: exit 2",
    async () => {
      const p = project();
      const r = await cli(p.root, [
        "check",
        p.write("n.ult", `program P() {\n  main() {\n    return 1\n  }\n  return 2\n}\n`),
      ]);
      expectExit(r, 2);
      expect(
        errorLines(r).some((l) => mentionsLine(l, 2) || mentionsLine(l, 3)),
        show(r),
      ).toBe(true);
    },
    T,
  );

  it(
    "a main block inside a fn inside main: exit 2",
    async () => {
      const p = project();
      const src = `main() {\n  fn f() {\n    main() {\n      return 1\n    }\n  }\n  return 2\n}\n`;
      const r = await cli(p.root, ["check", p.write("n2.ult", src)]);
      expectExit(r, 2);
    },
    T,
  );

  it(
    "calling main from its own body is an error at check time (line 2), not at run time",
    async () => {
      const p = project();
      const f = p.write("rec.ult", `main(x: text) {\n  let y = main(x: x)\n  return y\n}\n`);
      const r = await cli(p.root, ["check", f]);
      expectExit(r, 2);
      expect(
        errorLines(r).some((l) => mentionsLine(l, 2)),
        show(r),
      ).toBe(true);
      const run = await cli(p.root, ["run", f, ...fake(p), "--arg", "x=1"]);
      expectExit(run, 2);
      noRuns(p.root);
    },
    T,
  );
});

// ------------------------------------------------------------------ [indirection] imports

const LIB_AGENT = `agent Greeter {\n  model: "haiku"\n  tools: []\n  greet() -> text """Say hi."""\n}\n`;

describe("T41 [indirection] entry points across imports", () => {
  it(
    "a main file importing a library of agents checks and runs",
    async () => {
      const p = project();
      p.write("lib/greeter.ult", LIB_AGENT);
      const f = p.write(
        "app.ult",
        `import "lib/greeter.ult"\n\nmain() {\n  let g = new Greeter()\n  return g.greet()\n}\n`,
      );
      expectOk(await cli(p.root, ["check", f]), f);
      const r = await cli(p.root, [
        "run",
        f,
        ...fake(p, { "Greeter.init": [[]], "Greeter.greet": [[{ structured: "hi" }]] }),
      ]);
      expectExit(r, 0);
      expect(resultOf(r)).toBe("hi");
    },
    T,
  );

  it(
    "main in the file and main in an imported file: exit 2 (two entry points, like program + program today)",
    async () => {
      const p = project();
      p.write("lib.ult", `main() {\n  return 1\n}\n`);
      const f = p.write("app.ult", `import "lib.ult"\nmain() {\n  return 2\n}\n`);
      const r = await cli(p.root, ["check", f]);
      expectExit(r, 2);
      expect(r.err).toMatch(/\bmain\b/);
      const run = await cli(p.root, ["run", f, ...fake(p)]);
      expectExit(run, 2);
      noRuns(p.root);
    },
    T,
  );

  it(
    "program in the file and main in an imported file (and the other way round): exit 2",
    async () => {
      const p = project();
      p.write("libm.ult", `main() {\n  return 1\n}\n`);
      p.write("libp.ult", `program Lib() {\n  return 1\n}\n`);
      const a = await cli(p.root, ["check", p.write("a.ult", `import "libm.ult"\nprogram App() {\n  return 2\n}\n`)]);
      expectExit(a, 2);
      const b = await cli(p.root, ["check", p.write("b.ult", `import "libp.ult"\nmain() {\n  return 2\n}\n`)]);
      expectExit(b, 2);
    },
    T,
  );

  it(
    "[consumer] a file with no entry point importing a file with main behaves exactly as when that file has a program",
    async () => {
      const p = project();
      p.write("m/lib.ult", `main() {\n  return 1\n}\n`);
      p.write("q/lib.ult", `program Lib() {\n  return 1\n}\n`);
      const fm = p.write("m/app.ult", `import "lib.ult"\n`);
      const fq = p.write("q/app.ult", `import "lib.ult"\n`);
      for (const cmd of ["check", "run"]) {
        const extra = cmd === "run" ? fake(p) : [];
        const a = await cli(p.root, [cmd, fm, ...extra]);
        const b = await cli(p.root, [cmd, fq, ...extra]);
        expect(a.code, `${cmd}\n${show(a)}\n${show(b)}`).toBe(b.code);
        if (cmd === "run" && b.code === 0) expect(resultOf(a)).toEqual(resultOf(b));
      }
    },
    T,
  );

  it(
    "running a library file that has main directly works (it is an entry point like any other)",
    async () => {
      const p = project();
      mkdirSync(join(p.root, "lib"), { recursive: true });
      const f = p.write("lib/tool.ult", `${LIB_AGENT}\nmain() {\n  return "lib main"\n}\n`);
      const r = await cli(p.root, ["run", f, ...fake(p)]);
      expectExit(r, 0);
      expect(resultOf(r)).toBe("lib main");
    },
    T,
  );
});
