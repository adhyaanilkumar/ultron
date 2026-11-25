// T03 developer unit tests (the tester's acceptance suite is tests/acceptance/T03).
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { check, checkFile, type Diagnostic } from "../../src/checker/index.js";
import { parseString } from "../../src/language/parse.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const stdDir = join(root, "tests", "fixtures", "check", "std");
const tmpRoot = mkdtempSync(join(tmpdir(), "T03 unit "));
let n = 0;

function write(files: Record<string, string>): string {
  const dir = join(tmpRoot, `c ${n++}`);
  for (const [name, src] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), src);
  }
  return dir;
}

const codes = (ds: Diagnostic[]) => ds.map((d) => d.code);
async function run(src: string): Promise<Diagnostic[]> {
  const dir = write({ "main.vis": src });
  return checkFile(join(dir, "main.vis"), { stdDir });
}

describe("checker unit", () => {
  it("an empty module is clean, and check() works without options", () => {
    expect(check(parseString("").ast)).toEqual([]);
  });

  it("a cyclic extends chain terminates", async () => {
    const ds = await run(`agent A extends B {\n  model: "sonnet"\n}\nagent B extends A {\n  model: "sonnet"\n}\n`);
    expect(Array.isArray(ds)).toBe(true);
  });

  it("an inherited abstract method implemented by a middle class is not missing", async () => {
    const ds = await run(`abstract agent A {
  model: "sonnet"
  abstract go() -> text
}
abstract agent B extends A {
  override go() -> text """Go."""
}
agent C extends B {
}
`);
    expect(ds).toEqual([]);
  });

  it("an interface method left abstract in a concrete child is missing-abstract-method only", async () => {
    const ds = await run(`interface I {
  go() -> text
}
abstract agent A implements I {
  model: "sonnet"
  abstract go() -> text
}
agent C extends A {
}
`);
    expect(codes(ds)).toEqual(["missing-abstract-method"]);
  });

  it("tools are inherited from the grandparent when the parent sets none", async () => {
    const ds = await run(`agent A {
  model: "sonnet"
  tools: ["Read"]
}
agent B extends A {
}
agent C extends B {
  tools: ["Read", "Write"]
}
`);
    expect(codes(ds)).toEqual(["tools-widened"]);
    expect(ds[0]?.line).toBe(8);
  });

  it("an unnamed later constructor reports ambiguity at its `constructor` keyword", async () => {
    const ds = await run(`agent G {
  model: "sonnet"
  constructor fromName(name: text) """A."""
  /// doc
  constructor(name: text) """B."""
}
`);
    expect(ds.map((d) => [d.code, d.line, d.column])).toEqual([["ambiguous-overload", 5, 3]]);
  });

  it("an unknown named arg value and an unknown fn are unknown-name", async () => {
    const ds = await run(`program P() {
  let a = nothing(x: 1)
  return a
}
`);
    expect(ds.map((d) => [d.code, d.line, d.column])).toEqual([["unknown-name", 2, 11]]);
  });

  it("assigning to an undeclared variable is unknown-name", async () => {
    const ds = await run(`program P() {\n  z = 1\n}\n`);
    expect(codes(ds)).toEqual(["unknown-name"]);
  });

  it("the escalate handler sees its error name; the try body does not", async () => {
    const ok = await run(`program P() {
  let j = new FileEscalator(project: "ESC", epic: "ESC-1")
  try {
    let a = 1
  } escalate (err) to j {
    let b = err
  }
}
`);
    expect(ok).toEqual([]);
    const bad = await run(`program P() {
  let j = new FileEscalator(project: "ESC", epic: "ESC-1")
  try {
    let a = err
  } escalate (err) to j
}
`);
    expect(codes(bad)).toEqual(["unknown-name"]);
  });

  it("protected state is readable from a subclass's ensures", async () => {
    const ds = await run(`agent A {
  model: "sonnet"
  protected state notes: markdown
}
agent B extends A {
  go() -> text ensures exists(notes) """Go."""
}
`);
    expect(ds).toEqual([]);
  });

  it("a diagnostic from an imported file with syntax errors carries that file", async () => {
    const dir = write({ "main.vis": `import "bad.vis"\n`, "bad.vis": "agent {\n" });
    const ds = await checkFile(join(dir, "main.vis"), { stdDir });
    expect(ds.length).toBeGreaterThan(0);
    expect(ds.every((d) => d.code === "syntax" && d.file === join(dir, "bad.vis"))).toBe(true);
  });

  it("checkFile on a missing file gives one diagnostic, not a throw", async () => {
    const ds = await checkFile(join(tmpRoot, "nope.vis"), { stdDir });
    expect(ds.length).toBe(1);
  });

  it("comparing an enum value of another enum is type-mismatch", async () => {
    const ds = await run(`enum Color { red, green }
program P(d: Decision) {
  if d.verdict == red {
    return 1
  }
  return d
}
`);
    expect(codes(ds)).toEqual(["type-mismatch"]);
  });
});

describe("checker unit, round 2", () => {
  it.each(["Bash", "bash", " BASH ", "Bash(npm test)", "Bash(*)", "bash:*"])(
    "tool %j is bash-forbidden",
    async (tool) => {
      const ds = await run(`agent A {
  model: "sonnet"
  tools: ["Read", ${JSON.stringify(tool)}]
}
`);
      expect(codes(ds)).toEqual(["bash-forbidden"]);
    },
  );

  it("a tool merely starting with the letters bash is allowed", async () => {
    const ds = await run(`agent A {
  model: "sonnet"
  tools: ["Bashful"]
}
`);
    expect(ds).toEqual([]);
  });

  it("override with no parent or interface method is override-without-parent at the method name", async () => {
    const ds = await run(`agent A {
  model: "sonnet"
  override go() -> text """Go."""
}
`);
    expect(ds.map((d) => [d.code, d.line, d.column])).toEqual([["override-without-parent", 3, 12]]);
  });

  it("override of an interface method is allowed", async () => {
    const ds = await run(`interface I {
  go() -> text
}
agent A implements I {
  model: "sonnet"
  override go() -> text """Go."""
}
`);
    expect(ds).toEqual([]);
  });

  it("bind I to C where C does not implement I is bind-not-implemented at C", async () => {
    const ds = await run(`interface I {
  go() -> text
}
agent C {
  model: "sonnet"
}
program P() {
  bind I to C
}
`);
    expect(ds.map((d) => [d.code, d.line, d.column])).toEqual([["bind-not-implemented", 8, 13]]);
  });

  it("bind I to C where an ancestor implements I is clean", async () => {
    const ds = await run(`interface I {
  go() -> text
}
agent B implements I {
  model: "sonnet"
  go() -> text """Go."""
}
agent C extends B {
}
program P() {
  bind I to C
}
`);
    expect(ds).toEqual([]);
  });

  it("a cycle is reported once, and a class extending into a cycle is not itself a cycle", async () => {
    const ds = await run(`agent A extends B {
  model: "sonnet"
}
agent B extends A {
}
agent D extends A {
}
`);
    expect(ds.filter((d) => d.code === "inheritance-cycle").map((d) => [d.line, d.column])).toEqual([[1, 17]]);
  });

  it("a 2000-class chain checks (parsing excluded) in well under 2 s", () => {
    let src = `agent C0 {
  model: "sonnet"
  tools: ["Read"]
}
`;
    for (let i = 1; i < 2000; i++)
      src += `agent C${i} extends C${i - 1} {
  tools: ["Read"]
}
`;
    const { ast, diagnostics } = parseString(src);
    expect(diagnostics).toEqual([]);
    const t = Date.now();
    const ds = check(ast, { stdDir });
    expect(ds).toEqual([]);
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe("checker unit, round 3", () => {
  it.each([
    ["tools", `"Bash"`, ["bad-setting", "bash-forbidden"]],
    ["tools", `[["Bash"]]`, ["bad-setting", "bash-forbidden"]],
    ["tools", `{ a: "Bash" }`, ["bad-setting", "bash-forbidden"]],
    ["tools", `["Read", 3]`, ["bad-setting"]],
    ["skills", `"x"`, ["bad-setting"]],
    ["mcps", `[["x"]]`, ["bad-setting"]],
    ["hooks", `{ a: "x" }`, ["bad-setting"]],
  ])("%s: %s gives %j", async (key, value, expected) => {
    const ds = await run(`agent A {\n  model: "sonnet"\n  ${key}: ${value}\n}\n`);
    expect([...new Set(ds.map((d) => d.code))].sort()).toEqual(expected);
  });

  it("bad-setting points at the setting value", async () => {
    const ds = await run(`agent A {\n  model: "sonnet"\n  skills: "x"\n}\n`);
    expect(ds.map((d) => [d.code, d.line, d.column])).toEqual([["bad-setting", 3, 11]]);
  });

  it("flat string lists for tools, skills, mcps and hooks are clean", async () => {
    const ds = await run(`agent A {
  model: "sonnet"
  tools: ["Read"]
  skills: ["s"]
  mcps: ["m"]
  hooks: []
}
`);
    expect(ds).toEqual([]);
  });

  it("new I() through a bind to an abstract class is abstract-new at `new`; new I() with a concrete bind is clean", async () => {
    const bad = await run(`interface I {
  a() -> text
}
abstract agent C implements I {
  model: "sonnet"
  abstract a() -> text
}
program Q() {
  bind I to C
  let x = new I()
}
`);
    expect(bad.map((d) => [d.code, d.line, d.column])).toEqual([["abstract-new", 10, 11]]);
    const ok = await run(`interface I {
  a() -> text
}
agent C implements I {
  model: "sonnet"
  a() -> text """a"""
}
program Q() {
  bind I to C
  fn f() -> I {
    return new I()
  }
  return f()
}
`);
    expect(ok).toEqual([]);
  });

  it("the bind applies inside the program's fns too", async () => {
    const ds = await run(`interface I {
  a() -> text
}
abstract agent C implements I {
  model: "sonnet"
  abstract a() -> text
}
program Q() {
  bind I to C
  fn f() -> I {
    return new I()
  }
  return f()
}
`);
    expect(ds.map((d) => d.code)).toEqual(["abstract-new"]);
  });
});

describe("checker unit, round 4 (ESC-11: a setting written twice)", () => {
  const KEYS: [string, string][] = [
    ["model", `"sonnet"`],
    ["tools", `["Read"]`],
    ["skills", `["s"]`],
    ["mcps", `["m"]`],
    ["hooks", `[]`],
    ["workspace", `"w"`],
    ["commands", `{ t: "npm test" }`],
    ["maxTurns", `3`],
    ["budget", `1`],
    ["prompt", `"p"`],
  ];

  it.each(KEYS)("%s written twice is duplicate-setting at the second key", async (key, value) => {
    const ds = await run(`agent A {
  ${key}: ${value}
  ${key}: ${value}
}
`);
    expect(ds.map((d) => [d.code, d.severity, d.line, d.column])).toEqual([["duplicate-setting", "error", 3, 3]]);
  });

  it("a setting written three times is reported at the second and the third", async () => {
    const ds = await run(`agent A {
  model: "a"
  model: "b"
  model: "c"
}
`);
    expect(ds.map((d) => [d.code, d.line])).toEqual([
      ["duplicate-setting", 3],
      ["duplicate-setting", 4],
    ]);
  });

  it("the same setting in a parent and its child is not a duplicate", async () => {
    const ds = await run(`agent P {
  model: "sonnet"
  tools: ["Read"]
}
agent C extends P {
  model: "haiku"
  tools: ["Read"]
}
`);
    expect(ds).toEqual([]);
  });

  it("Bash is found in every tools line, whichever comes first", async () => {
    const second = await run(`agent A {
  tools: ["Read"]
  tools: ["Bash"]
}
`);
    expect(second.filter((d) => d.code === "bash-forbidden").map((d) => [d.line, d.column])).toEqual([[3, 11]]);
    const third = await run(`agent A {
  tools: ["Read"]
  model: "m"
  tools: []
  tools: ["Read", "bash(ls)"]
}
`);
    expect(third.filter((d) => d.code === "bash-forbidden").map((d) => [d.line, d.column])).toEqual([[5, 19]]);
    const both = await run(`agent A {
  tools: ["Bash"]
  tools: ["Bash"]
}
`);
    expect(both.filter((d) => d.code === "bash-forbidden").map((d) => d.line)).toEqual([2, 3]);
  });

  it("every tools line of a class has its shape checked", async () => {
    const ds = await run(`agent A {
  tools: ["Read"]
  tools: "Read"
}
`);
    expect(codes(ds).sort()).toEqual(["bad-setting", "duplicate-setting"]);
  });

  it("a child's later tools line that widens the parent's is tools-widened at that line", async () => {
    const ds = await run(`agent P {
  tools: ["Read"]
}
agent C extends P {
  tools: ["Read"]
  tools: ["Read", "Write"]
}
`);
    expect(ds.filter((d) => d.code === "tools-widened").map((d) => [d.line, d.column])).toEqual([[6, 3]]);
  });

  it("a child may not use a tool that only one of the parent's tools lines allows", async () => {
    const src = (first: string, second: string) => `agent P {
  tools: ${first}
  tools: ${second}
}
agent C extends P {
  tools: ["Write"]
}
`;
    for (const [a, b] of [
      [`["Read", "Write"]`, `["Read"]`],
      [`["Read"]`, `["Read", "Write"]`],
    ]) {
      const ds = await run(src(a as string, b as string));
      expect(ds.filter((d) => d.code === "tools-widened").map((d) => d.line)).toEqual([6]);
    }
  });
});

describe("checker unit, round 4 (merge of v0-lang: qualified case labels, decision 38)", () => {
  const src = (cases: string) => `enum Verdict { approve, reject }
program Q(v: Verdict) {
  match v {
${cases}
  }
}
`;

  it("qualified labels cover the enum", async () => {
    expect(
      await run(
        src(`    Verdict.approve => { }
    Verdict.reject => { }`),
      ),
    ).toEqual([]);
    expect(
      await run(
        src(`    Verdict.approve => { }
    reject => { }`),
      ),
    ).toEqual([]);
  });

  it("a missing value is still match-not-exhaustive with qualified labels", async () => {
    expect(codes(await run(src(`    Verdict.approve => { }`)))).toEqual(["match-not-exhaustive"]);
  });

  it("a label qualified with another name, or an unknown value, is unknown-name", async () => {
    expect(
      codes(
        await run(
          src(`    Other.approve => { }
    _ => { }`),
        ),
      ),
    ).toEqual(["unknown-name"]);
    expect(
      codes(
        await run(
          src(`    Verdict.maybe => { }
    _ => { }`),
        ),
      ),
    ).toEqual(["unknown-name"]);
  });
});
