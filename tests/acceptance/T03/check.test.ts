// T03 acceptance: the ultron checker (tasks.md T03; spec 3.1-3.3, 4, 5.1, 6.2; decisions 19, 20, 23).
// Written by the independent tester before any implementation exists. Developers never edit this file.
//
// ---------------------------------------------------------------------------------------------
// Assumed public API (implement to this contract), module `src/checker/index.ts`:
//
//   export interface Diagnostic {
//     code: string;                  // stable, kebab-case; the list below
//     message: string;               // human text, non-empty
//     line: number;                  // 1-based line of the offending token's start
//     column: number;                // 1-based column of the offending token's start
//     severity: "error" | "warning";
//     file?: string;                 // set when the diagnostic is in an imported file
//   }
//   export interface CheckOptions {
//     path?: string;    // path of the module being checked: its directory resolves relative imports and is
//                       // the default `package` (spec 3.1)
//     stdDir?: string;  // directory that `import "std/<x>.vis"` resolves against; `<stdDir>/core.vis` is the
//                       // implicit prelude (spec 3.1). Default: the repo's `std/`.
//   }
//   export function check(ast: Module, options?: CheckOptions): Diagnostic[];   // synchronous, pure over the
//                       // AST plus the imported files it reads; NEVER throws, for any AST `parse()` returns
//   export function checkFile(file: string, options?: { stdDir?: string }): Promise<Diagnostic[]>;
//                       // parse + check; parse errors come back as diagnostics with code "syntax"
//
// Import paths starting with `std/` resolve against `stdDir`; any other path is relative to the importing
// file's directory. Import cycles must terminate.
//
// Stable codes and where each diagnostic points (the start of that token):
//   unknown-type              a type reference, `new X`, `extends X`, `implements X`, `bind X to Y` naming nothing
//                             -> the unknown name
//   unknown-name              a variable / value name that resolves to nothing -> the name
//   unresolved-import         `import "x.vis"` whose file does not exist -> the `import` keyword
//   abstract-new              `new C(...)` where C is abstract -> the `new` keyword
//   tools-widened             child `tools:` not a subset of the parent's -> the child's `tools` key
//   state-retyped             child redeclares a parent state field with another type -> the child's state name
//   state-access-changed      child redeclares a parent state field with another access -> the child's state name
//                             (removing a state field cannot be written in the grammar, so it has no fixture)
//   missing-interface-method  concrete class lacks a method of an interface it implements -> the class name
//   missing-abstract-method   concrete class lacks an inherited abstract method -> the class name
//   signature-mismatch        override or interface method with a different signature -> the method name
//   ambiguous-overload        two constructors with the same required-name set -> the later constructor's name
//                             (the unnamed constructor's position is its `constructor` keyword)
//   bash-forbidden            any class (abstract too) listing "Bash" in `tools:` -> the "Bash" string
//   match-not-exhaustive      `match` on an enum missing values and no `_` -> the `match` keyword
//   positional-args           positional args in a free call other than `exists` / `valid` -> the called name
//   duplicate-name            duplicate declaration, field, state, method, param or enum value -> the later name
//   type-mismatch             comparison whose sides have decidably different types -> the left operand's start
//   access-denied             reading `x.f` where f is protected state of a class in another package, or private
//                             state -> the receiver's start (the `o` in `o.notes`)
//
// Fixtures: tests/fixtures/bad/check-*.vis and tests/fixtures/check/pkg/**. A first line
// `// expect: <code> @<token>[#k]` names the code and the k-th occurrence (default 1, whole word for
// identifiers) of <token> after that line, where the diagnostic must point. Every error a fixture produces
// must carry that code (no cascades). tests/fixtures/check/std/ holds stubs of std/core.vis and std/sdlc.vis
// (the real ones land with T14 and T17).
// ---------------------------------------------------------------------------------------------
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse, parseString } from "../../../src/language/parse.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const badDir = join(root, "tests", "fixtures", "bad");
const checkDir = join(root, "tests", "fixtures", "check");
const stdDir = join(checkDir, "std");
const pkgDir = join(checkDir, "pkg");
const examples = ["hello.vis", "reviewers.vis", join("sdlc", "sdlc.vis")].map((f) => join(root, "examples", f));

type Diag = { code: string; message: string; line: number; column: number; severity: string; file?: string };
type CheckerModule = {
  check: (ast: unknown, options?: { path?: string; stdDir?: string }) => Diag[];
  checkFile: (file: string, options?: { stdDir?: string }) => Promise<Diag[]>;
};

// Loaded by path at run time so this file type-checks (npm run lint) before src/checker exists.
const CHECKER = join(root, "src", "checker", "index.ts");
const checker = async () => (await import(/* @vite-ignore */ CHECKER)) as CheckerModule;

const errors = (ds: Diag[]) => ds.filter((d) => d.severity === "error");
const show = (ds: Diag[]) => ds.map((d) => `${d.line}:${d.column} ${d.code} ${d.message}`).join("\n");

function visFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...visFiles(p));
    else if (e.name.endsWith(".vis")) out.push(p);
  }
  return out;
}

interface Expectation {
  file: string;
  code: string;
  line: number;
  column: number;
}

/** Reads `// expect: <code> @<token>[#k]` from line 1 and finds the token's position after that line. */
function expectation(file: string): Expectation | undefined {
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  const m = /^\/\/ expect: ([a-z-]+) @(\S+?)(?:#(\d+))?$/.exec(lines[0] ?? "");
  if (!m) return undefined;
  const [, code = "", token = "", k = "1"] = m;
  const word = /^\w+$/.test(token);
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(word ? `\\b${esc}\\b` : esc, "g");
  let seen = 0;
  for (let i = 1; i < lines.length; i++) {
    for (const hit of (lines[i] ?? "").matchAll(re)) {
      seen++;
      if (seen === Number(k)) return { file, code, line: i + 1, column: (hit.index ?? 0) + 1 };
    }
  }
  throw new Error(`${file}: token ${token}#${k} not found`);
}

const badFixtures = readdirSync(badDir)
  .filter((f) => /^check-.*\.vis$/.test(f))
  .map((f) => join(badDir, f));
const pkgFixtures = visFiles(pkgDir);
const expected = [...badFixtures, ...pkgFixtures].map(expectation).filter((e): e is Expectation => !!e);
const cleanPkg = pkgFixtures.filter((f) => !expectation(f));

const tmpRoot = mkdtempSync(join(tmpdir(), "T03 check "));
let tmpN = 0;
/** Writes `files` (name -> source) into a fresh temp dir (its path has spaces) and returns the dir. */
function tmpFiles(files: Record<string, string>): string {
  const dir = join(tmpRoot, `case ${tmpN++}`);
  for (const [name, src] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), src);
  }
  return dir;
}
async function checkSource(src: string): Promise<Diag[]> {
  const dir = tmpFiles({ "main.vis": src });
  return (await checker()).checkFile(join(dir, "main.vis"), { stdDir });
}

describe("T03 fixtures are well-formed (sanity for this file's own helpers)", () => {
  it("there is one bad fixture per rule, covering every required code", () => {
    const codes = new Set(expected.map((e) => e.code));
    for (const c of [
      "unknown-type",
      "unknown-name",
      "unresolved-import",
      "abstract-new",
      "tools-widened",
      "state-retyped",
      "state-access-changed",
      "missing-interface-method",
      "missing-abstract-method",
      "signature-mismatch",
      "ambiguous-overload",
      "bash-forbidden",
      "match-not-exhaustive",
      "positional-args",
      "duplicate-name",
      "type-mismatch",
      "access-denied",
    ]) {
      expect(codes.has(c), c).toBe(true);
    }
    expect(
      badFixtures.every((f) => expectation(f)),
      "every bad/check-*.vis has an expect header",
    ).toBe(true);
  });

  it.each([...badFixtures, ...pkgFixtures, ...examples, ...visFiles(stdDir)].map((f) => [relative(root, f), f]))(
    "%s parses with zero syntax diagnostics",
    async (_name, f) => {
      const res = await parse(f);
      expect(res.diagnostics).toEqual([]);
    },
  );
});

describe("T03 criterion 1: one bad program per rule gives its Diagnostic.code at the right line/column", () => {
  it.each(expected.map((e) => [relative(root, e.file), e.code, e]))("%s -> %s", async (_name, _code, e) => {
    const ds = await (await checker()).checkFile(e.file, { stdDir });
    const errs = errors(ds);
    const hit = errs.find((d) => d.code === e.code);
    expect(hit, `expected ${e.code}; got:\n${show(ds)}`).toBeDefined();
    expect({ line: hit?.line, column: hit?.column }, show(ds)).toEqual({ line: e.line, column: e.column });
    expect(hit?.message.length).toBeGreaterThan(0);
    expect(
      errs.filter((d) => d.code !== e.code),
      `no other errors expected:\n${show(ds)}`,
    ).toEqual([]);
  });
});

describe("T03 criterion 2: the three examples check clean", () => {
  it.each(examples.map((f) => [relative(root, f), f]))("%s has zero diagnostics", async (_name, f) => {
    const ds = await (await checker()).checkFile(f, { stdDir });
    expect(ds, show(ds)).toEqual([]);
  });

  it("check(ast, {path, stdDir}) is synchronous and agrees with checkFile on reviewers.vis", async () => {
    const f = examples[1] as string;
    const { check } = await checker();
    const res = check((await parse(f)).ast, { path: f, stdDir });
    expect(Array.isArray(res)).toBe(true);
    expect(res).toEqual([]);
  });
});

describe("T03 packages and access (spec 3.1, 4; decision 19)", () => {
  it.each(cleanPkg.map((f) => [relative(root, f), f]))("%s checks clean", async (_name, f) => {
    const ds = await (await checker()).checkFile(f, { stdDir });
    expect(ds, show(ds)).toEqual([]);
  });

  it("covers default package (directory), explicit package across directories, and an explicit package that leaves its directory", () => {
    const names = pkgFixtures.map((f) => relative(pkgDir, f).replaceAll("\\", "/")).sort();
    expect(names).toEqual(
      expect.arrayContaining([
        "a/owner.vis",
        "a/same-package.vis",
        "a/private-same-package.vis",
        "a/explicit-other.vis",
        "b/public-other-package.vis",
        "b/team-member.vis",
        "c/team-owner.vis",
      ]),
    );
  });
});

describe("T03 rule edges (inline programs)", () => {
  const ENUM_PROGRAM = (cases: string) => `enum Color { red, green, blue }
program P(c: Color) {
  match c {
${cases}
  }
}
`;

  it("a match covering every enum value is clean", async () => {
    const ds = await checkSource(
      ENUM_PROGRAM("    red => { return 1 }\n    green => { return 2 }\n    blue => { return 3 }"),
    );
    expect(errors(ds), show(ds)).toEqual([]);
  });

  it("a match with `_` is clean", async () => {
    const ds = await checkSource(ENUM_PROGRAM("    red => { return 1 }\n    _ => { return 2 }"));
    expect(errors(ds), show(ds)).toEqual([]);
  });

  it("a match case naming a value outside the enum is unknown-name", async () => {
    const ds = await checkSource(
      ENUM_PROGRAM("    red => { return 1 }\n    purple => { return 2 }\n    _ => { return 3 }"),
    );
    expect(errors(ds).map((d) => d.code)).toContain("unknown-name");
    expect(errors(ds).find((d) => d.code === "unknown-name")?.line).toBe(5);
  });

  it("exists(x) and valid(x) take positional args; a program fn called with named args is clean", async () => {
    const ds = await checkSource(`agent A {
  model: "sonnet"
  public state notes: markdown
  go() -> text ensures exists(notes), valid(notes) """Go."""
}
program P(n: number) {
  fn double(x: number) -> number {
    return x
  }
  return double(x: n)
}
`);
    expect(errors(ds), show(ds)).toEqual([]);
  });

  it("positional args on `exists` with an unknown name still report unknown-name, not positional-args", async () => {
    const ds = await checkSource(`agent A {
  model: "sonnet"
  go() -> text ensures exists(nothing) """Go."""
}
`);
    expect(errors(ds).map((d) => d.code)).toEqual(["unknown-name"]);
  });

  it("`lastError` is defined inside a try block only", async () => {
    const ok = await checkSource(`program P(n: number) {
  let jira = new FileEscalator(project: "ESC", epic: "ESC-1")
  try (rounds: 2) {
    let e = lastError
  } escalate (err) to jira
}
`);
    expect(errors(ok), show(ok)).toEqual([]);
    const bad = await checkSource(`program P(n: number) {
  return lastError
}
`);
    expect(errors(bad).map((d) => d.code)).toEqual(["unknown-name"]);
  });

  it("comparing an enum field with a bare name outside the enum is an error", async () => {
    const ds = await checkSource(`program P(d: Decision) {
  if d.verdict == maybe {
    return 1
  }
  return d
}
`);
    const codes = errors(ds).map((d) => d.code);
    expect(codes.length).toBe(1);
    expect(["unknown-name", "type-mismatch"]).toContain(codes[0]);
  });

  it("comparisons of the same type, and number ordering, are clean", async () => {
    const ds = await checkSource(`program P(n: number, s: text, d: Decision) {
  if n < 3 and s == "x" and d.verdict != reject and not (n >= -1) {
    return 1
  }
  return d
}
`);
    expect(errors(ds), show(ds)).toEqual([]);
  });

  it("text compared with < against a number is type-mismatch", async () => {
    const ds = await checkSource(`program P(s: text) {
  if s < 3 {
    return 1
  }
  return s
}
`);
    expect(errors(ds).map((d) => d.code)).toEqual(["type-mismatch"]);
  });

  it("Bash in a concrete child of a clean parent is bash-forbidden", async () => {
    const ds = await checkSource(`agent Parent {
  model: "sonnet"
  tools: ["Read", "Bash"]
}
agent Child extends Parent {
  tools: ["Bash"]
}
`);
    const codes = errors(ds).map((d) => d.code);
    expect(codes.filter((c) => c === "bash-forbidden").length).toBe(2);
    expect(codes.every((c) => c === "bash-forbidden")).toBe(true);
  });

  it("unknown extends / implements / bind targets are unknown-type", async () => {
    const ds = await checkSource(`agent A extends Ghost implements Phantom {
  model: "sonnet"
}
program P() {
  bind Spirit to A
}
`);
    const unknown = errors(ds).filter((d) => d.code === "unknown-type");
    expect(unknown.map((d) => [d.line, d.column])).toEqual([
      [1, 17],
      [1, 34],
      [5, 8],
    ]);
  });

  it("two constructors with different required-name sets are not ambiguous", async () => {
    const ds = await checkSource(`agent G {
  model: "sonnet"
  constructor(rules: text) """R {{rules}}."""
  constructor fromFile(rulesFile: uri, strict?: bool) """F {{rulesFile}}."""
}
`);
    expect(errors(ds), show(ds)).toEqual([]);
  });

  it("duplicate params and duplicate state are duplicate-name", async () => {
    const params = await checkSource(`agent A {
  model: "sonnet"
  go(x: text, x: text) -> text """Go."""
}
`);
    expect(errors(params).map((d) => d.code)).toEqual(["duplicate-name"]);
    const state = await checkSource(`agent A {
  model: "sonnet"
  public state notes: markdown
  private state notes: markdown
}
`);
    expect(errors(state).map((d) => d.code)).toEqual(["duplicate-name"]);
  });

  it("the implicit prelude is used without an import; an explicit std import resolves against stdDir", async () => {
    const ds = await checkSource(`import "std/sdlc.vis"
program P(d: Decision, t: TaskList) {
  return d
}
`);
    expect(ds, show(ds)).toEqual([]);
  });
});

describe("T03 robustness: the checker never throws", () => {
  const all = [...examples, ...visFiles(join(root, "tests", "fixtures")).filter((f) => f.endsWith(".vis"))];

  it.each(all.map((f) => [relative(root, f), f]))("check() on %s returns diagnostics", async (_name, f) => {
    const { check } = await checker();
    const res = check((await parse(f)).ast, { path: f, stdDir });
    expect(Array.isArray(res)).toBe(true);
    for (const d of res) {
      expect(typeof d.code).toBe("string");
      expect(d.line).toBeGreaterThanOrEqual(1);
      expect(d.column).toBeGreaterThanOrEqual(1);
    }
  });

  it("check() on every line-prefix of each example (recovered, partial ASTs) never throws", async () => {
    const { check } = await checker();
    for (const f of examples) {
      const lines = readFileSync(f, "utf8").split(/\r?\n/);
      for (let n = 0; n <= lines.length; n++) {
        const src = lines.slice(0, n).join("\n");
        const { ast } = parseString(src, f);
        let res: unknown;
        expect(
          () => {
            res = check(ast, { path: f, stdDir });
          },
          `${relative(root, f)} first ${n} lines`,
        ).not.toThrow();
        expect(Array.isArray(res)).toBe(true);
      }
    }
  });

  it("an import cycle terminates without throwing", async () => {
    const dir = tmpFiles({
      "a.vis": `import "b.vis"\ntype A { b: B }\n`,
      "b.vis": `import "a.vis"\ntype B { a: text }\n`,
    });
    const ds = await (await checker()).checkFile(join(dir, "a.vis"), { stdDir });
    expect(errors(ds), show(ds)).toEqual([]);
  });

  it("an import of a file with syntax errors gives a diagnostic, not a throw", async () => {
    const dir = tmpFiles({ "main.vis": `import "broken.vis"\nenum E { a }\n`, "broken.vis": "agent {{{\n" });
    const ds = await (await checker()).checkFile(join(dir, "main.vis"), { stdDir });
    expect(errors(ds).length).toBeGreaterThan(0);
  });

  it("checkFile on a file with syntax errors returns code `syntax` diagnostics", async () => {
    const ds = await (await checker()).checkFile(join(badDir, "syntax-missing-brace.vis"), { stdDir });
    expect(ds.some((d) => d.code === "syntax")).toBe(true);
  });
});
