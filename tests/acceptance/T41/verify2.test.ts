// T41 tester verify pass 2, against the developer's round 2 (473c250). Independent tester; developers never edit
// this folder. Pins the positions of the plan.md binding table that the developer only probed by hand.
//
// Pinned (decision 64 as written in round 2):
// - Refused with reserved-name at the name's line: an `escalate (main)` variable with a handler block; a `parallel
//   for main` inside a fn.
// - Allowed in one file (names reached through an owner): a named constructor `constructor main(...)` used as
//   `new G.main(...)`, a constructor param `main`, a method `main`, a state field `main` (also read in `ensures` and
//   in `{{main}}`), a method param `main`, an interface method `main` and its implementation.
// - Refused, exit 2, first error on the line (syntax or unknown-name, any wording, never internal): a `match` label
//   `main`, `bind I to main`, `bind main to C`, `raise main(...)`, a type reference `main` (`let x: main`, a fn
//   param type, `ref<main>`), `extends main`, `package main`.
import { afterEach, describe, expect, it } from "vitest";
import { cleanupProjects, cli, errorLines, expectExit, expectOk, project, show } from "./helpers.js";

const T = 60_000;
afterEach(cleanupProjects);

async function refusedAt(src: string, line: number, rule?: string): Promise<void> {
  const p = project();
  const f = p.write("r.ult", src);
  const r = await cli(p.root, ["check", f]);
  expectExit(r, 2);
  expect(r.err).not.toMatch(/Internal|undefined|\[object Object\]/);
  const first = errorLines(r)[0] ?? "";
  expect(first.startsWith(`${f}:${line}:`), `first error at ${f}:${line}:\n${show(r)}`).toBe(true);
  if (rule) expect(r.err, show(r)).toContain(`[${rule}]`);
}

const GREETER = `agent G {\n  model: "haiku"\n  tools: []\n  hi() -> text """Hi."""\n}\n`;

describe("T41 verify2 [nested] bindings the table lists, pinned", () => {
  it(
    "escalate (main) with a handler block: reserved-name at line 5",
    async () => {
      const src = [
        "main() {",
        '  let jira = new FileEscalator(project: "ESC", epic: "ESC-1")',
        "  try {",
        "    let x = 1",
        "  } escalate (main) to jira {",
        "    let y = 2",
        "  }",
        "  return 1",
        "}",
        "",
      ].join("\n");
      await refusedAt(src, 5, "reserved-name");
    },
    T,
  );

  it(
    "parallel for main inside a fn: reserved-name at line 3",
    async () => {
      const src = `main(xs: text[]) {\n  fn f(ys: text[]) -> text {\n    parallel for main in ys {\n      let z = 1\n    }\n    return "ok"\n  }\n  return f(ys: xs)\n}\n`;
      await refusedAt(src, 3, "reserved-name");
    },
    T,
  );

  it(
    "[consumer] factory, constructor param, method, state (in ensures and {{main}}), method param, interface method named main: one file checks ok",
    async () => {
      const p = project();
      const src = [
        "interface Runs {",
        "  main(main: text) -> text",
        "}",
        "agent Tool implements Runs {",
        '  model: "haiku"',
        '  tools: ["Read"]',
        '  workspace: "read"',
        "  private state main: markdown",
        '  constructor main(main: text) """Remember {{main}}."""',
        '  main(main: text) -> text ensures exists(main) """Use {{main}}."""',
        "}",
        "main() {",
        '  let t = new Tool.main(main: "a")',
        '  return t.main(main: "b")',
        "}",
        "",
      ].join("\n");
      const f = p.write("owners.ult", src);
      expectOk(await cli(p.root, ["check", f]), f);
    },
    T,
  );
});

describe("T41 verify2 [wrong type] plain-identifier positions refuse main (exit 2 at the line)", () => {
  const cases: [string, string, number][] = [
    [
      "a match label main",
      "enum K { a, b }\nmain(k: K) {\n  match k {\n    main => { return 1 }\n    _ => { return 2 }\n  }\n}\n",
      4,
    ],
    ["bind I to main", `interface I {\n  hi() -> text\n}\nmain() {\n  bind I to main\n  return 1\n}\n`, 5],
    ["bind main to C", `${GREETER}main() {\n  bind main to G\n  return 1\n}\n`, 7],
    ["raise main(...)", `main() {\n  raise main("x")\n}\n`, 2],
    ["let x: main", `main() {\n  let x: main = 1\n  return x\n}\n`, 2],
    ["a fn param type main", `main() {\n  fn f(a: main) -> text {\n    return "x"\n  }\n  return 1\n}\n`, 2],
    ["ref<main>", `\nmain(d: ref<main>) {\n  return d\n}\n`, 2],
    ["extends main", `${GREETER}agent H extends main {\n  model: "haiku"\n}\n`, 6],
    ["package main", `package main\nmain() {\n  return 1\n}\n`, 1],
  ];
  for (const [what, src, line] of cases) {
    it(`${what}: exit 2, first error on line ${line}`, async () => refusedAt(src, line), T);
  }
});
