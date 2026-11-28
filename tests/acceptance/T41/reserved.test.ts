// T41 acceptance tests: `main` is a reserved word. Independent tester, round 1. Developers never edit this folder.
//
// Pinned (task text: "a fn, agent, type or variable named main elsewhere in the file is an error with a one-line
// hint, so the entry point is never ambiguous"):
// - Refused, in any file (new form, old `program` form, or a library with no entry point), exit 2 from
//   `ultron check`, with an error line at the offending line (`<file>:<line>:<col>: error: ...`) and a one-line
//   hint: a stderr line that says `main` is reserved. Names counted: a `fn`; an `agent`; every type-like declaration
//   (`type`, `enum`, `doc`, `interface`); every variable (`let`, a `for` item, a param of a `fn`, of `main` or of a
//   `program`); an enum case (a bare enum value is written like a variable, so `main` would be ambiguous).
// - Allowed (tester decision; the task lists only fn, agent, type and variable): a METHOD named `main` on an agent
//   (always called as `obj.main()`), an object-literal key `main:`, the string "main", names that merely contain
//   main (`mainly`, `domain`), and `Main` (reserved words are case-sensitive).
import { afterEach, describe, expect, it } from "vitest";
import { cleanupProjects, cli, errorLines, expectExit, expectOk, fake, project, resultOf, show } from "./helpers.js";

const T = 60_000;
afterEach(cleanupProjects);

const AGENT = (name: string) => `agent ${name} {\n  model: "haiku"\n  tools: []\n  hi() -> text """Hi."""\n}\n`;

/** [what, source, line of the offending `main`] */
const REFUSED: [string, string, number][] = [
  ["a fn named main inside main", `main() {\n  fn main() -> text {\n    return "x"\n  }\n  return 1\n}\n`, 2],
  [
    "a fn named main inside an old-form program",
    `program P() {\n  fn main() -> text {\n    return "x"\n  }\n  return 1\n}\n`,
    2,
  ],
  ["an agent named main", `\n\n${AGENT("main")}\nmain() {\n  return 1\n}\n`, 3],
  ["an agent named main next to a program", `${AGENT("main")}program P() {\n  return 1\n}\n`, 1],
  ["an agent named main in a library file with no entry point", `\n${AGENT("main")}`, 2],
  ["a type named main", `type main {\n  a: text\n}\nmain() {\n  return 1\n}\n`, 1],
  ["an enum named main", `\nenum main { a, b }\nmain() {\n  return 1\n}\n`, 2],
  ["a doc named main", `\n\ndoc main {\n  a: text\n}\nprogram P() {\n  return 1\n}\n`, 3],
  ["an interface named main", `interface main {\n  go() -> text\n}\nmain() {\n  return 1\n}\n`, 1],
  ["an enum case named main", `enum Kind { a, main, b }\nmain() {\n  return 1\n}\n`, 1],
  ["a let named main in main", `main() {\n  let x = 1\n  let main = 2\n  return main\n}\n`, 3],
  ["a let named main in a program", `program P() {\n  let main = 2\n  return main\n}\n`, 2],
  ["a let named main inside a nested block", `main() {\n  if true {\n    let main = 1\n  }\n  return 0\n}\n`, 3],
  ["a for item named main", `main() {\n  let xs = [1, 2]\n  for main in xs {\n    let y = 1\n  }\n  return 0\n}\n`, 3],
  ["a param of main named main", `main(main: text) {\n  return main\n}\n`, 1],
  ["a param of a program named main", `program P(x: text, main: text) {\n  return x\n}\n`, 1],
  [
    "a param of a fn named main",
    `main() {\n  fn f(main: text) -> text {\n    return main\n  }\n  return f(main: "a")\n}\n`,
    2,
  ],
];

describe("T41 [repeated] `main` is reserved everywhere else in the file", () => {
  for (const [what, src, line] of REFUSED) {
    it(
      `${what}: exit 2, an error on line ${line}, a one-line hint that main is reserved`,
      async () => {
        const p = project();
        const f = p.write("r.ult", src);
        const r = await cli(p.root, ["check", f]);
        expectExit(r, 2);
        expect(r.out).not.toMatch(/^ok: /m);
        expect(r.err).not.toMatch(/Internal|undefined|\[object Object\]/);
        expect(
          errorLines(r).some((l) => l.startsWith(`${f}:${line}:`)),
          `an error line at ${f}:${line}:\n${show(r)}`,
        ).toBe(true);
        const hint = r.err.split("\n").some((l) => /\bmain\b/.test(l) && /reserved/i.test(l));
        expect(hint, `a line saying main is reserved\n${show(r)}`).toBe(true);
      },
      T,
    );
  }

  it(
    "[consumer] the same refusals with CRLF line endings report the same lines",
    async () => {
      for (const [, src, line] of REFUSED.slice(0, 4)) {
        const p = project();
        const f = p.write("crlf.ult", src.replaceAll("\n", "\r\n"));
        const r = await cli(p.root, ["check", f]);
        expectExit(r, 2);
        expect(
          errorLines(r).some((l) => l.startsWith(`${f}:${line}:`)),
          show(r),
        ).toBe(true);
      }
    },
    T,
  );

  it(
    "[indirection] an agent named main in an imported file: exit 2, the error names the imported file and line 2",
    async () => {
      const p = project();
      const lib = p.write("lib/x.ult", `\n${AGENT("main")}`);
      const f = p.write("app.ult", `import "lib/x.ult"\n\nmain() {\n  return 1\n}\n`);
      const r = await cli(p.root, ["check", f]);
      expectExit(r, 2);
      expect(
        errorLines(r).some((l) => l.startsWith(`${lib}:2:`)),
        show(r),
      ).toBe(true);
      const run = await cli(p.root, ["run", f, ...fake(p)]);
      expectExit(run, 2);
    },
    T,
  );

  it(
    "[nested] the reserved-name error column is the name's (a let main at 3:7)",
    async () => {
      const p = project();
      const f = p.write("c.ult", `main() {\n  let x = 1\n  let main = 2\n  return x\n}\n`);
      const r = await cli(p.root, ["check", f]);
      expectExit(r, 2);
      expect(r.err, show(r)).toContain(`${f}:3:7: error:`);
    },
    T,
  );
});

describe("T41 [consumer] names that are not the reserved word stay allowed (no over-refusal)", () => {
  it(
    "a method named main on an agent, called as obj.main(): checks and runs",
    async () => {
      const p = project();
      const src = `agent Tool {\n  model: "haiku"\n  tools: []\n  main() -> text """Say hi."""\n}\n\nmain() {\n  let t = new Tool()\n  return t.main()\n}\n`;
      const f = p.write("m.ult", src);
      expectOk(await cli(p.root, ["check", f]), f);
      const r = await cli(p.root, ["run", f, ...fake(p, { "Tool.init": [[]], "Tool.main": [[{ structured: "hi" }]] })]);
      expectExit(r, 0);
      expect(resultOf(r)).toBe("hi");
    },
    T,
  );

  it(
    'an object key main, the string "main", names containing main, and Main: all fine',
    async () => {
      const p = project();
      const src = `${AGENT("Main")}\nmain(domain: text) {\n  fn remain(x: text) -> text {\n    return x\n  }\n  let mainly = "main"\n  return { main: mainly, d: remain(x: domain) }\n}\n`;
      const f = p.write("ok.ult", src);
      expectOk(await cli(p.root, ["check", f]), f);
      const r = await cli(p.root, ["run", f, ...fake(p), "--arg", "domain=z"]);
      expectExit(r, 0);
      expect(resultOf(r)).toEqual({ main: "main", d: "z" });
    },
    T,
  );
});
