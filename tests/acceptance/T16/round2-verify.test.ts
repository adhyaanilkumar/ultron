// T16 round 2 verification probes (independent tester), after the developer's e9afda4: separate modules with
// `import`, `package` lines, and the escaped `result:` line. Developers never edit this folder. No network, no SDK.
import { mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { loadCli, makeProject, type ProcResult, type Project, resultOf, runCli, show, sink } from "./helpers.js";
import { ECHO } from "./sources.js";

const T = 90_000;
const WIN = process.platform === "win32";
let p: Project | undefined;
afterEach(() => {
  p?.cleanup();
  p = undefined;
});

function project(): Project {
  p = makeProject();
  return p;
}

interface Ran {
  code: number;
  out: string;
  err: string;
}

async function main(argv: string[]): Promise<Ran> {
  const api = await loadCli();
  const out = sink();
  const err = sink();
  const code = await api.main(
    argv,
    { stdout: out, stderr: err, stdin: Readable.from([]), cwd: (p as Project).root, env: {} },
    {
      sdkDriver: () => ({
        // biome-ignore lint/correctness/useYield: a trap driver that fails before yielding anything
        async *run() {
          throw new Error("round2: no SDK session may start in this test");
        },
      }),
    },
  );
  return { code, out: out.text(), err: err.text() };
}

const shown = (r: Ran) => `exit ${r.code}\n--- stdout\n${r.out}\n--- stderr\n${r.err}`;

function exit(r: ProcResult, code: number): void {
  expect(r.timedOut, show(r)).toBe(false);
  expect(r.code, show(r)).toBe(code);
}

const RETURN_RED = `program P() {
  return red
}
`;

describe("r2: imports resolve relative to the importing file", () => {
  it(
    "nested: main -> a/lib.vis -> ../b/types.vis; the imported enum value is usable",
    async () => {
      const proj = project();
      proj.write("b/types.ult", "enum Color { red, blue }\n");
      proj.write("a/lib.ult", 'import "../b/types.ult"\nagent Rec {\n  native note(x: text) -> text\n}\n');
      const file = proj.write("main.ult", `import "a/lib.ult"\n${RETURN_RED}`);
      const r = await main(["run", file]);
      expect(r.code, shown(r)).toBe(0);
      expect(resultOf(r.out)).toBe("red");
    },
    T,
  );

  it(
    "the same file imported twice (directly and through a diamond) loads once: no duplicate errors",
    async () => {
      const proj = project();
      proj.write("types.ult", "enum Color { red, blue }\n");
      proj.write("x.ult", 'import "types.ult"\n');
      proj.write("y.ult", 'import "./types.ult"\n');
      const file = proj.write(
        "main.ult",
        `import "types.ult"\nimport "types.ult"\nimport "x.ult"\nimport "y.ult"\n${RETURN_RED}`,
      );
      const r = await main(["run", file]);
      expect(r.code, shown(r)).toBe(0);
      expect(resultOf(r.out)).toBe("red");
    },
    T,
  );

  it.skipIf(!WIN)(
    "(Windows only) a case variant of an imported path is the same file, loaded once",
    async () => {
      const proj = project();
      proj.write("Lib Dir/types.ult", "enum Color { red, blue }\n");
      const file = proj.write("main.ult", `import "Lib Dir/types.ult"\nimport "lib dir/TYPES.ULT"\n${RETURN_RED}`);
      const r = await main(["check", file]);
      expect(r.code, shown(r)).toBe(0);
    },
    T,
  );

  it(
    "a cycle (a -> b -> a) and a self-import are refused with exit 2 and import-cycle",
    async () => {
      const proj = project();
      proj.write("a.ult", 'import "b.ult"\n');
      proj.write("b.ult", 'import "a.ult"\n');
      let r = await main(["check", proj.write("main.ult", `import "a.ult"\n${ECHO}`)]);
      expect(r.code, shown(r)).toBe(2);
      expect(r.err).toContain("import-cycle");
      r = await main(["check", proj.write("self.ult", `import "self.ult"\n${ECHO}`)]);
      expect(r.code, shown(r)).toBe(2);
      expect(r.err).toContain("import-cycle");
    },
    T,
  );

  it(
    "../ outside the root, an absolute path outside it, and a junction pointing outside are refused",
    async () => {
      const proj = project();
      proj.write("../outside dir/o.ult", "enum Color { red, blue }\n");
      const outside = join(proj.root, "..", "outside dir");
      let r = await main(["check", proj.write("m1.ult", `import "../outside dir/o.ult"\n${ECHO}`)]);
      expect(r.code, shown(r)).toBe(2);
      expect(r.err).toContain("import-outside-root");
      const abs = join(outside, "o.ult").split("\\").join("/");
      r = await main(["check", proj.write("m2.ult", `import "${abs}"\n${ECHO}`)]);
      expect(r.code, shown(r)).toBe(2);
      mkdirSync(join(proj.root, "inner"), { recursive: true });
      symlinkSync(outside, join(proj.root, "inner", "link"), "junction");
      r = await main(["check", proj.write("m3.ult", `import "inner/link/o.ult"\n${ECHO}`)]);
      expect(r.code, shown(r)).toBe(2);
      expect(r.err).toContain("import-outside-root");
    },
    T,
  );

  it(
    "a missing import and a directory import are exit 2, naming the path",
    async () => {
      const proj = project();
      let r = await main(["check", proj.write("m.ult", `import "nope/gone.ult"\n${ECHO}`)]);
      expect(r.code, shown(r)).toBe(2);
      expect(r.err).toContain("gone.ult");
      mkdirSync(join(proj.root, "d.ult"));
      r = await main(["check", proj.write("m2.ult", `import "d.ult"\n${ECHO}`)]);
      expect(r.code, shown(r)).toBe(2);
    },
    T,
  );

  it(
    "a parse error in an imported file names that file and its own line",
    async () => {
      const proj = project();
      proj.write("lib/bad lib.ult", "// one\n// two\nprogram Q(x: text) {\n  let y = x;\n  return y\n}\n");
      const r = await main(["check", proj.write("main.ult", `import "lib/bad lib.ult"\n${ECHO}`)]);
      expect(r.code, shown(r)).toBe(2);
      expect(r.err, shown(r)).toMatch(/bad lib\.ult:4:\d+: error: /);
      expect(r.err).not.toMatch(/main\.ult:4:/);
    },
    T,
  );
});

describe("r2: name collisions are never silent", () => {
  const cases: [string, string][] = [
    ["an enum named like std's Verdict", "enum Verdict { yes, no }\n"],
    ["a type named like std's Decision", "type Decision {\n  ok: bool\n}\n"],
    ["an agent named like std's HumanGate", "agent HumanGate {\n  native ping() -> text\n}\n"],
  ];
  for (const [name, decl] of cases) {
    it(
      `${name} is a check error (exit 2)`,
      async () => {
        const proj = project();
        const r = await main(["check", proj.write("main.ult", `${decl}${ECHO}`)]);
        expect(r.code, shown(r)).toBe(2);
      },
      T,
    );
  }

  it(
    "two imported files declaring the same type is a check error (exit 2)",
    async () => {
      const proj = project();
      proj.write("a.ult", "type T {\n  a: text\n}\n");
      proj.write("b.ult", "type T {\n  b: number\n}\n");
      const r = await main(["check", proj.write("main.ult", `import "a.ult"\nimport "b.ult"\n${ECHO}`)]);
      expect(r.code, shown(r)).toBe(2);
    },
    T,
  );
});

describe("r2: package lines and imports across packages", () => {
  function pkgOf(proj: Project, cls: string): string {
    return (JSON.parse(readFileSync(join(proj.root, ".ultron", "build", `${cls}.json`), "utf8")) as { package: string })
      .package;
  }

  it(
    "each module keeps its own package: lib's class is in `lib`, main's in `app`, std's in neither",
    async () => {
      const proj = project();
      proj.write("lib.ult", "package lib\nagent LibAgent {\n  native ping() -> text\n}\n");
      const file = proj.write(
        "main.ult",
        `package app\nimport "lib.ult"\nagent AppAgent {\n  native pong() -> text\n}\n${ECHO}`,
      );
      const r = await main(["build", file]);
      expect(r.code, shown(r)).toBe(0);
      expect(pkgOf(proj, "AppAgent")).toBe("app");
      expect(pkgOf(proj, "LibAgent"), "protected access is per package (decision 19)").toBe("lib");
      expect(pkgOf(proj, "HumanGate")).not.toBe("app");
    },
    T,
  );

  it(
    "a module without a package line takes its own folder, not the importing file's",
    async () => {
      const proj = project();
      proj.write("tools/lib.ult", "agent ToolAgent {\n  native ping() -> text\n}\n");
      const file = proj.write("main.ult", `import "tools/lib.ult"\n${ECHO}`);
      const r = await main(["build", file]);
      expect(r.code, shown(r)).toBe(0);
      expect(pkgOf(proj, "ToolAgent")).toBe("tools");
    },
    T,
  );
});

describe("r2: the escaped result line", () => {
  function cp(...cps: number[]): string {
    return String.fromCodePoint(...cps);
  }

  it(
    "astral characters and ordinary non-ASCII text are printed as they are (not escaped) and round-trip",
    async () => {
      const proj = project();
      const file = proj.write("echo.ult", ECHO);
      const v = `${cp(0x1f600)} ${cp(0x1d11e)} é café नमस्ते 日本`;
      const r = await runCli(["run", file, "--arg", `x=${v}`], { cwd: proj.root, env: proj.env(), timeoutMs: 60_000 });
      exit(r, 0);
      expect(resultOf(r.stdout)).toBe(v);
      expect(r.stdout).toContain(v);
    },
    T,
  );

  it(
    "U+2028, U+2029, bidi and invisible characters are escaped: never raw in the output, exact after JSON.parse",
    async () => {
      const proj = project();
      const file = proj.write("echo.ult", ECHO);
      const specials = [0x2028, 0x2029, 0x202e, 0x2066, 0x200b, 0x200d, 0xfeff, 0x00ad, 0x061c];
      const v = `x${specials.map((c) => cp(c)).join("y")}z`;
      const r = await runCli(["run", file, "--arg", `x=${v}`], { cwd: proj.root, env: proj.env(), timeoutMs: 60_000 });
      exit(r, 0);
      expect(resultOf(r.stdout)).toBe(v);
      for (const c of specials) expect(r.stdout.includes(cp(c)), c.toString(16)).toBe(false);
    },
    T,
  );

  it(
    "a lone surrogate (only possible in-process) round-trips through JSON's own escape",
    async () => {
      const proj = project();
      const file = proj.write("echo.ult", ECHO);
      const lone = String.fromCharCode(0xd800);
      const r = await main(["run", file, "--arg", `x=a${lone}b`]);
      expect(r.code, shown(r)).toBe(0);
      expect(resultOf(r.out)).toBe(`a${lone}b`);
      expect(r.out.includes(lone)).toBe(false);
    },
    T,
  );

  it(
    "nested values (objects and lists) keep every character",
    async () => {
      const proj = project();
      const file = proj.write("obj.ult", `program O(x: text) {\n  return { a: [x, x], b: { c: x } }\n}\n`);
      const v = `${cp(0x2028)}${cp(0x1f600)}`;
      const r = await main(["run", file, "--arg", `x=${v}`]);
      expect(r.code, shown(r)).toBe(0);
      expect(resultOf(r.out)).toEqual({ a: [v, v], b: { c: v } });
    },
    T,
  );
});
