// T41 tester round 1, verify pass against the developer's code (4ea112a). Independent tester; developers never
// edit this folder. Probes the soft keyword `main` used elsewhere, more reserved spots, imports and resume.
//
// Pinned decisions (tester, from the task text):
// - `program main(...)` is not one of the two forms (`main(...)` or `program Name(...)` with a real name), and the
//   name main is reserved for the plain entry point: exit 2, with an error on that line, never an internal error.
// - An `escalate (main)` error variable is a variable: reserved, like `let main`.
// - Where `main` is not a name in the file's scope it stays allowed: a type field, a state field, a method param
//   on an agent, a named arg `main:` to a method, an object key, a string, a comment, an import path.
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
  show,
} from "./helpers.js";

const T = 60_000;
afterEach(cleanupProjects);

function expectRefusedAt(r: { code: number; out: string; err: string }, file: string, line: number): void {
  expectExit(r, 2);
  expect(r.err).not.toMatch(/Internal|undefined|\[object Object\]/);
  expect(
    errorLines(r).some((l) => l.startsWith(`${file}:${line}:`)),
    `an error at ${file}:${line}:\n${show(r)}`,
  ).toBe(true);
}

describe("T41 verify [consumer] `main` as an identifier where it is not a name in scope stays allowed", () => {
  it(
    "a type field, a state field, a method param, a named arg main:, an object key, a string, a comment",
    async () => {
      const p = project();
      const src = [
        "// main() is the entry point below; main is mentioned in this comment",
        "type Box {",
        "  main: text",
        "}",
        "agent Tool {",
        '  model: "haiku"',
        "  tools: []",
        "  private state main: markdown",
        '  go(main: text) -> Box """Wrap {{main}}."""',
        "}",
        "main() {",
        "  let t = new Tool()",
        '  let b = t.go(main: "main")',
        '  return { main: b.main, s: "main()" }',
        "}",
        "",
      ].join("\n");
      const f = p.write("ok.ult", src);
      expectOk(await cli(p.root, ["check", f]), f);
      const r = await cli(p.root, [
        "run",
        f,
        ...fake(p, { "Tool.init": [[]], "Tool.go": [[{ structured: { main: "boxed" } }]] }),
      ]);
      expectExit(r, 0);
      expect(resultOf(r)).toEqual({ main: "boxed", s: "main()" });
    },
    T,
  );

  it(
    "an import path main.ult (a library of agents) is fine",
    async () => {
      const p = project();
      p.write("lib/main.ult", `agent G {\n  model: "haiku"\n  tools: []\n  hi() -> text """Hi."""\n}\n`);
      const f = p.write("app.ult", `import "lib/main.ult"\nmain() {\n  let g = new G()\n  return g.hi()\n}\n`);
      expectOk(await cli(p.root, ["check", f]), f);
    },
    T,
  );
});

describe("T41 verify [repeated] more places a name main is refused", () => {
  it(
    "`program main(...)`: exit 2 at line 2",
    async () => {
      const p = project();
      const f = p.write("pm.ult", `\nprogram main() {\n  return 1\n}\n`);
      expectRefusedAt(await cli(p.root, ["check", f]), f, 2);
    },
    T,
  );

  it(
    "an escalate (main) error variable: reserved-name at line 5",
    async () => {
      const p = project();
      const src = [
        "main() {",
        '  let jira = new FileEscalator(project: "ESC", epic: "ESC-1")',
        "  try {",
        "    let x = 1",
        "  } escalate (main) to jira",
        "  return 1",
        "}",
        "",
      ].join("\n");
      const f = p.write("esc.ult", src);
      // Sanity: the same file with another name checks.
      const okf = p.write("esc-ok.ult", src.replace("(main)", "(e)"));
      expectOk(await cli(p.root, ["check", okf]), okf);
      const r = await cli(p.root, ["check", f]);
      expectRefusedAt(r, f, 5);
      expect(r.err, show(r)).toMatch(/reserved/i);
    },
    T,
  );

  it(
    "assigning to main, reading a bare main, and new main(): each exit 2 at its line",
    async () => {
      const p = project();
      const cases: [string, number][] = [
        ["main() {\n  let x = 1\n  main = 2\n  return x\n}\n", 3],
        ["main() {\n  return main\n}\n", 2],
        ["main() {\n  let x = new main()\n  return x\n}\n", 2],
      ];
      for (const [src, line] of cases) {
        const f = p.write(`c${line}.ult`, src);
        expectRefusedAt(await cli(p.root, ["check", f]), f, line);
      }
    },
    T,
  );

  it(
    "calling main inside a fn inside main: reserved-name at line 3",
    async () => {
      const p = project();
      const f = p.write(
        "fncall.ult",
        `main(x: text) {\n  fn f() -> text {\n    return main(x: "a")\n  }\n  return f()\n}\n`,
      );
      const r = await cli(p.root, ["check", f]);
      expectRefusedAt(r, f, 3);
      expect(r.err).toContain("[reserved-name]");
    },
    T,
  );

  it(
    "[consumer] BOM + CRLF file with two entry points: both lines named (2 and 5)",
    async () => {
      const p = project();
      const src = `${String.fromCodePoint(0xfeff)}// x\r\nmain() {\r\n  return 1\r\n}\r\nprogram P() {\r\n  return 2\r\n}\r\n`;
      const f = p.write("bc.ult", src);
      const r = await cli(p.root, ["check", f]);
      expectExit(r, 2);
      expect(mentionsLine(r.err, 2) && mentionsLine(r.err, 5), show(r)).toBe(true);
    },
    T,
  );
});

describe("T41 verify [indirection] imports and resume", () => {
  it(
    "two imported files that each have main, imported by a file with no entry point: exit 2, nothing runs",
    async () => {
      const p = project();
      p.write("a.ult", `main() {\n  return 1\n}\n`);
      p.write("b.ult", `main() {\n  return 2\n}\n`);
      const f = p.write("app.ult", `import "a.ult"\nimport "b.ult"\n`);
      expectExit(await cli(p.root, ["check", f]), 2);
      const r = await cli(p.root, ["run", f, ...fake(p)]);
      expectExit(r, 2);
      expect(r.out).not.toMatch(/^run: /m);
    },
    T,
  );

  it(
    "resume of a program-form run whose file was changed to main is refused (source changed)",
    async () => {
      const p = project();
      const ref = "ult://Author/a1/public/draft.md";
      writeDoc(p.root, ref);
      const src = `program Gated(doc: ref<Doc>) {\n  let g = new HumanGate()\n  let d = await approval(doc, by: g, ask: "Ship it?")\n  return d\n}\n`;
      const f = p.write("g.ult", src);
      const first = await cli(p.root, ["run", f, "--arg", `doc=${ref}`], "");
      expectExit(first, 75);
      const id = runIdOf(first);
      p.write("g.ult", src.replace("program Gated(doc", "main(doc"));
      const again = await cli(p.root, ["resume", id], "approve\nok\n");
      expect(again.code, show(again)).not.toBe(0);
      expect(again.out).not.toMatch(/^result: /m);
      // Changed back, it resumes.
      p.write("g.ult", src);
      const back = await cli(p.root, ["resume", id], "approve\nok\n");
      expectExit(back, 0);
    },
    T,
  );
});
