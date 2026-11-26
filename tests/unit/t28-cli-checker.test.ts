// T28 developer unit tests (in-process, no child processes): the CLI runs T03's checker on every loaded module,
// with the imports the loader resolved, and `main` uses it by default. The acceptance tests (child processes of
// dist/cli/bin.js) are the tester's, in tests/acceptance/T28/.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkModule } from "../../src/cli/checker.js";
import { main } from "../../src/cli/main.js";
import { type CheckDiagnostic, CORE_PATH, loadedImportsOf, loadProject } from "../../src/cli/project.js";
import { type Module, parseString } from "../../src/language/parse.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
function tmp(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t28 ")));
  dirs.push(d);
  return d;
}
function write(root: string, rel: string, text: string): string {
  const abs = join(root, ...rel.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text, "utf8");
  return abs;
}
const same = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

const SHELL = `agent Shell {\n  model: "sonnet"\n  tools: ["Read", "Bash"]\n  greet() -> text """Hi."""\n}\n`;
const HELPER = `agent Helper {\n  model: "sonnet"\n  tools: ["Read"]\n  help() -> text """Help."""\n}\n`;
const USE_SHELL = `program P() {\n  let s = new Shell()\n  let r = s.greet()\n  return r\n}\n`;
const USE_HELPER = `program P() {\n  let h = new Helper()\n  let r = h.help()\n  return r\n}\n`;

describe("checkModule (the T03 adapter)", () => {
  it("returns T03's diagnostic with its rule id and the module's own line and column", () => {
    const ast = parseString(SHELL, "shell.ult").ast;
    const d = checkModule(ast, join(tmp(), "shell.ult"));
    expect(d.map((x) => [x.severity, x.code, x.line, x.column])).toEqual([["error", "bash-forbidden", 3, 19]]);
    expect(d[0]?.message).not.toBe("");
  });

  it("returns nothing for a clean module", () => {
    expect(checkModule(parseString(HELPER, "h.ult").ast, join(tmp(), "h.ult"))).toEqual([]);
  });
});

describe("loadProject checks every loaded module", () => {
  it("a violation in an imported file names that file and its own line; the user's file is clean", async () => {
    const root = tmp();
    const lib = write(root, "lib/shell.ult", `// lib\n${SHELL}`);
    const file = write(root, "main.ult", `import "./lib/shell.ult"\n\n${USE_SHELL}`);
    const l = await loadProject(root, file, checkModule);
    expect(l.built).toBeUndefined();
    expect(l.errors).toEqual([`${lib}:4:19: error: ${messageOf(SHELL)} [bash-forbidden]`]);
  });

  it("calls check once per loaded module (a diamond once), dependencies first, never on the implicit std/core.ult", async () => {
    const root = tmp();
    const lib = write(root, "lib/shell.ult", SHELL);
    const a = write(root, "a.ult", `import "./lib/shell.ult"\n`);
    const b = write(root, "b.ult", `import "./lib/shell.ult"\n`);
    const file = write(root, "main.ult", `import "./a.ult"\nimport "./b.ult"\n\n${USE_SHELL}`);
    const seen: string[] = [];
    await loadProject(root, file, (_ast, f) => {
      seen.push(f);
      return [];
    });
    expect(seen.map((s) => s.toLowerCase())).toEqual([lib, a, b, file].map((s) => s.toLowerCase()));
    expect(seen.some((s) => same(s, CORE_PATH))).toBe(false);
  });

  // Round 2 (plan.md): replaces round 1's "hands check the absolute import paths the loader resolved". Rewriting
  // one module's import paths was the mechanism that failed; the contract is the loader's graph, not a path.
  it("hands check the parsed AST unchanged; loadedImportsOf gives the modules the loader resolved", async () => {
    const root = tmp();
    const lib = write(root, "lib/helper.ult", HELPER);
    const file = write(root, "sub/main.ult", `import "lib/helper.ult"\n\n${USE_HELPER}`);
    const seen: Module[] = [];
    const l = await loadProject(root, file, (ast) => {
      seen.push(ast);
      return [];
    });
    expect(l.errors).toEqual([]);
    expect(seen).toHaveLength(2);
    const [helper, own] = seen as [Module, Module];
    // The import text is the source's own (found through the project-root fallback, decision 49).
    expect((own.imports ?? []).map((i) => i.path)).toEqual(["lib/helper.ult"]);
    const loaded = loadedImportsOf(own);
    expect(loaded?.imports.map((m) => m.file.toLowerCase())).toEqual([lib.toLowerCase()]);
    // The resolved module is the very object the loader parsed and handed to check: one read, one AST per file.
    expect(loaded?.imports[0]?.ast).toBe(helper);
    expect(loaded?.prelude.file).toBe(CORE_PATH);
    expect(loadedImportsOf(helper)?.imports).toEqual([]);
    // A module the loader did not load has no graph.
    expect(loadedImportsOf(parseString(HELPER, "h.ult").ast)).toBeUndefined();
    expect(l.built?.result).toBeDefined();
  });

  it("[over-refusal] an import found only through the project-root fallback is not an unresolved import", async () => {
    const root = tmp();
    write(root, "lib/helper.ult", HELPER);
    const file = write(root, "sub/main.ult", `import "lib/helper.ult"\n\n${USE_HELPER}`);
    const l = await loadProject(root, file, checkModule);
    expect(l.errors).toEqual([]);
    expect(l.built).toBeDefined();
  });

  it("a project's own std/<x>.ult is the file checked (not the repo's std/), and its violation names it", async () => {
    const root = tmp();
    const lib = write(root, "std/t28local.ult", SHELL);
    const file = write(root, "main.ult", `import "std/t28local.ult"\n\n${USE_SHELL}`);
    const l = await loadProject(root, file, checkModule);
    expect(l.errors).toEqual([`${lib}:3:19: error: ${messageOf(SHELL)} [bash-forbidden]`]);
  });

  it("a checker line repeated across modules (same file, line and rule) is printed once", async () => {
    const root = tmp();
    const lib = write(root, "lib/helper.ult", HELPER);
    const file = write(root, "main.ult", `import "./lib/helper.ult"\n\n${USE_HELPER}`);
    const d: CheckDiagnostic = { severity: "error", code: "probe", message: "m", line: 2, column: 3, file: lib };
    const l = await loadProject(root, file, () => [d]);
    expect(l.errors).toEqual([`${lib}:2:3: error: m [probe]`]);
  });

  it("[over-refusal] the shipped examples and std/sdlc.ult check clean", async () => {
    for (const rel of ["examples/hello.ult", "examples/reviewers.ult", "examples/sdlc/sdlc.ult", "std/sdlc.ult"]) {
      const l = await loadProject(REPO, join(REPO, ...rel.split("/")), checkModule);
      expect(l.errors, rel).toEqual([]);
      expect(l.built, rel).toBeDefined();
    }
  });
});

describe("main runs the checker by default", () => {
  function io(root: string) {
    let out = "";
    let err = "";
    return {
      io: {
        stdout: { write: (s: string) => (out += s) },
        stderr: { write: (s: string) => (err += s) },
        stdin: Readable.from([]),
        cwd: root,
        env: {},
      },
      out: () => out,
      err: () => err,
    };
  }

  it("check and build exit 2 on a checker error with no deps.check, and build writes nothing", async () => {
    const root = tmp();
    const file = write(root, "bash.ult", `${SHELL}\n${USE_SHELL}`);
    for (const cmd of ["check", "build"]) {
      const o = io(root);
      expect(await main([cmd, file], o.io)).toBe(2);
      expect(o.err()).toContain(`${file}:3:19: error: `);
      expect(o.err()).toContain("[bash-forbidden]");
      expect(o.out()).not.toMatch(/^(ok|built): /m);
    }
    expect(existsSync(join(root, ".ultron"))).toBe(false);
  });

  it("an injected deps.check still replaces the default", async () => {
    const root = tmp();
    const file = write(root, "bash.ult", `${SHELL}\n${USE_SHELL}`);
    const o = io(root);
    expect(await main(["check", file], o.io, { check: () => [] })).toBe(0);
    expect(o.out()).toMatch(/^ok: /m);
  });
});

/** T03's message for the first Bash entry of `src` (read from the checker, so this test pins the wiring only). */
function messageOf(src: string): string {
  return checkModule(parseString(src, "x.ult").ast, join(tmpdir(), "x.ult"))[0]?.message ?? "";
}
