// T28 round 2 developer unit tests (in-process, no child processes): ONE loader. loadProject is the only code
// that reads a project file or resolves an import (relative to the importing file, else to the project root,
// decision 49); T03's checker is handed the modules the loader loaded and reads nothing. Round 1 resolved only
// each module's own imports and let T03 re-read and re-resolve everything below: sdlc/v0/tasks/T28/plan.md.
// `node:fs` is the real one behind a counter (readFileSync and statSync calls made by src/ code and this file).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { check, type LoadedModule } from "../../src/checker/index.js";
import { checkModule } from "../../src/cli/checker.js";
import { type CheckFn, CORE_PATH, loadProject } from "../../src/cli/project.js";
import { parseString } from "../../src/language/parse.js";

const fsCalls = vi.hoisted(() => ({ reads: [] as string[], stats: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const counted = (name: "readFileSync" | "statSync", log: string[]) => {
    const fn = real[name] as (...args: unknown[]) => unknown;
    return (...args: unknown[]) => {
      log.push(String(args[0]));
      return fn(...args);
    };
  };
  const fake = { readFileSync: counted("readFileSync", fsCalls.reads), statSync: counted("statSync", fsCalls.stats) };
  return { ...real, ...fake, default: { ...real, ...fake } };
});

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
function tmp(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t28r2 ")));
  dirs.push(d);
  return d;
}
function write(root: string, rel: string, text: string): string {
  const abs = join(root, ...rel.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text, "utf8");
  return abs;
}
const fold = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);

/** How often each file below `root` was read (readFileSync) since `from`, by folded path. */
function readsBelow(root: string, from = 0): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of fsCalls.reads.slice(from)) {
    if (fold(p).startsWith(fold(root))) out[fold(p)] = (out[fold(p)] ?? 0) + 1;
  }
  return out;
}

const X_LIB = `agent X {\n  model: "sonnet"\n  tools: ["Read"]\n  greet() -> text """Hi."""\n}\n`;
const USES_X = (imp: string) =>
  `import "${imp}"\n\nprogram P() {\n  let x = new X()\n  let r = x.greet()\n  return r\n}\n`;
const SHELL = `agent Shell {\n  model: "sonnet"\n  tools: ["Read", "Bash"]\n  greet() -> text """Hi."""\n}\n`;
const PARENT = (name: string) =>
  `agent ${name} {\n  model: "sonnet"\n  tools: ["Read"]\n  greet() -> text """Hi."""\n}\n`;
const KID = (parent: string, tools: string) =>
  `agent Kid extends ${parent} {\n  tools: ${tools}\n}\n\nprogram P() {\n  let k = new Kid()\n  let r = k.greet()\n  return r\n}\n`;
const WIDE = `["Read", "Write"]`;

/** Line and column (1-based) of the first `token` in `src`. */
function at(src: string, token: string): string {
  const lines = src.split("\n");
  const line = lines.findIndex((l) => l.includes(token));
  return `${line + 1}:${(lines[line] ?? "").indexOf(token) + 1}`;
}

describe("T28 round 2: every project file is read once, by the loader", () => {
  it("main -> ./mid -> lib/x (root fallback), with a diamond: each file is read exactly once", async () => {
    const root = tmp();
    const x = write(root, "lib/x.ult", X_LIB);
    const mid = write(root, "app/mid.ult", `import "lib/x.ult"\n`);
    const other = write(root, "app/other.ult", `import "lib/x.ult"\n`);
    const file = write(root, "app/main.ult", USES_X("./mid.ult").replace("\n\n", `\nimport "./other.ult"\n\n`));
    const from = fsCalls.reads.length;
    const l = await loadProject(root, file, checkModule);
    expect(l.errors).toEqual([]);
    expect(readsBelow(root, from)).toEqual({ [fold(x)]: 1, [fold(mid)]: 1, [fold(other)]: 1, [fold(file)]: 1 });
  });

  it("the checker makes no readFileSync or statSync call: the loader gave it everything (std/core.ult too)", async () => {
    const root = tmp();
    write(root, "lib/par.ult", PARENT("Par"));
    const src = `import "./lib/par.ult"\n\n${KID("Par", WIDE)}`;
    const file = write(root, "main.ult", src);
    let reads = 0;
    let stats = 0;
    let calls = 0;
    const counting: CheckFn = (ast, f) => {
      const r = fsCalls.reads.length;
      const s = fsCalls.stats.length;
      const d = checkModule(ast, f);
      reads += fsCalls.reads.length - r;
      stats += fsCalls.stats.length - s;
      calls++;
      return d;
    };
    const l = await loadProject(root, file, counting);
    expect(calls).toBe(2);
    expect(l.errors.map((e) => e.replace(/: error: .* \[/, " ["))).toEqual([
      `${file}:${at(src, "tools")} [tools-widened]`,
    ]);
    expect({ reads, stats }).toEqual({ reads: 0, stats: 0 });
  });

  it("[toctou] the project deleted from disk before the checker runs: the verdict is the loaded program's", async () => {
    for (const [tools, want] of [
      [`["Read"]`, []],
      [WIDE, ["tools-widened"]],
    ] as const) {
      const root = tmp();
      write(root, "lib/par.ult", PARENT("Par"));
      write(root, "app/mid.ult", `import "lib/par.ult"\n`);
      const file = write(root, "app/main.ult", `import "./mid.ult"\n\n${KID("Par", tools)}`);
      let gone = false;
      const l = await loadProject(root, file, (ast, f) => {
        if (!gone) {
          rmSync(join(root, "lib"), { recursive: true, force: true });
          rmSync(join(root, "app"), { recursive: true, force: true });
          gone = true;
        }
        return checkModule(ast, f);
      });
      expect(gone).toBe(true);
      expect(
        l.errors.map((e) => /\[([a-z-]+)\]$/.exec(e)?.[1]),
        l.errors.join("\n"),
      ).toEqual(want);
    }
  });

  it("[toctou] a parent rewritten on disk after the loader read it does not change the verdict", async () => {
    const root = tmp();
    const par = write(root, "lib/par.ult", PARENT("Par"));
    const src = `import "./lib/par.ult"\n\n${KID("Par", WIDE)}`;
    const file = write(root, "main.ult", src);
    const l = await loadProject(root, file, (ast, f) => {
      // On disk the parent now allows Write (and has another size); the loaded, compiled parent does not.
      writeFileSync(par, PARENT("Par").replace(`["Read"]`, `["Read", "Write"]  `), "utf8");
      return checkModule(ast, f);
    });
    expect(l.built).toBeUndefined();
    expect(l.errors.map((e) => e.replace(/: error: .* \[/, " ["))).toEqual([
      `${file}:${at(src, "tools")} [tools-widened]`,
    ]);
  });

  it("checkModule on an AST the loader did not load has nothing loaded: no file call, and it fails closed", () => {
    // The files are really there, next to the path given: a second loader would find them. There is none.
    const root = tmp();
    write(root, "lib/par.ult", PARENT("Par"));
    const src = `import "./lib/par.ult"\n\n${KID("Par", `["Read"]`)}`;
    const file = write(root, "main.ult", src);
    const reads = fsCalls.reads.length;
    const stats = fsCalls.stats.length;
    const own = checkModule(parseString(src, file).ast, file);
    const core = checkModule(parseString(`type T {\n  v: Verdict\n}\n`, file).ast, file);
    const bash = checkModule(parseString(SHELL, file).ast, file);
    expect([fsCalls.reads.length - reads, fsCalls.stats.length - stats]).toEqual([0, 0]);
    // A refusal, never a verdict about files the loader did not load.
    expect(own.map((d) => d.code)).toContain("unknown-type");
    expect(own.map((d) => d.code)).not.toContain("unresolved-import");
    expect(core.map((d) => d.code)).toEqual(["unknown-type"]);
    // Its own rules still apply.
    expect(bash.map((d) => d.code)).toEqual(["bash-forbidden"]);
  });
});

describe("T28 round 2: the checker judges the files the loader resolved (decision 49)", () => {
  it('[over-refusal] main -> ./mid.ult -> "lib/x.ult" (found only at the project root) is clean', async () => {
    const root = tmp();
    write(root, "lib/x.ult", X_LIB);
    write(root, "app/mid.ult", `import "lib/x.ult"\n`);
    const file = write(root, "app/main.ult", USES_X("./mid.ult"));
    const l = await loadProject(root, file, checkModule);
    expect(l.errors).toEqual([]);
    expect(l.built?.program).toBeDefined();
  });

  it("[over-refusal] the project's own std/foo.ult reached through ./mid.ult is clean", async () => {
    const root = tmp();
    write(root, "std/foo.ult", X_LIB);
    write(root, "app/mid.ult", `import "std/foo.ult"\n`);
    const file = write(root, "app/main.ult", USES_X("./mid.ult"));
    const l = await loadProject(root, file, checkModule);
    expect(l.errors).toEqual([]);
    expect(l.built?.program).toBeDefined();
  });

  it("the project's own std/sdlc.ult is the parent judged: tools-widened through ./mid.ult and directly", async () => {
    const root = tmp();
    write(root, "std/sdlc.ult", PARENT("WaveLog"));
    write(root, "app/mid.ult", `import "std/sdlc.ult"\n`);
    for (const [name, imp] of [
      ["direct.ult", "std/sdlc.ult"],
      ["main.ult", "./mid.ult"],
    ] as const) {
      const src = `import "${imp}"\n\n${KID("WaveLog", WIDE)}`;
      const file = write(root, `app/${name}`, src);
      const l = await loadProject(root, file, checkModule);
      expect(l.built, name).toBeUndefined();
      expect(
        l.errors.map((e) => e.replace(/: error: .* \[/, " [")),
        name,
      ).toEqual([`${file}:${at(src, "tools")} [tools-widened]`]);
    }
  });

  it("a Bash class behind a nested root-fallback import: exactly one line, in that file", async () => {
    const root = tmp();
    const shell = write(root, "lib/shell.ult", SHELL);
    write(root, "app/mid.ult", `import "lib/shell.ult"\n`);
    const file = write(
      root,
      "app/main.ult",
      `import "./mid.ult"\n\nprogram P() {\n  let s = new Shell()\n  let r = s.greet()\n  return r\n}\n`,
    );
    const l = await loadProject(root, file, checkModule);
    expect(l.errors.map((e) => e.replace(/: error: .* \[/, " ["))).toEqual([
      `${shell}:${at(SHELL, '"Bash"')} [bash-forbidden]`,
    ]);
  });
});

describe("T28 round 2: check(ast, { imports, prelude }) uses only the modules it is given", () => {
  // Nothing below this folder exists: a checker that looks at the disk finds no file.
  const ghost = join(tmpdir(), "ultron t28r2 ghost (never created)");
  const mod = (rel: string, text: string, imports: LoadedModule[] = []): LoadedModule => {
    const file = join(ghost, ...rel.split("/"));
    return { file, ast: parseString(text, file).ast, imports };
  };
  const codes = (m: LoadedModule, prelude?: LoadedModule) =>
    check(m.ast, { path: m.file, imports: m.imports, ...(prelude ? { prelude } : {}) }).map((d) => d.code);

  it("an import the caller resolved is not looked up again (no unresolved-import, the names are visible)", () => {
    const x = mod("lib/x.ult", X_LIB);
    const mid = mod("app/mid.ult", `import "lib/x.ult"\n`, [x]);
    expect(codes(mod("app/main.ult", USES_X("./mid.ult"), [mid]))).toEqual([]);
    expect(codes(mid)).toEqual([]);
    // Without the module the name is unknown: the import line alone gives the checker nothing.
    expect(codes(mod("app/alone.ult", USES_X("./mid.ult"), []))).toContain("unknown-type");
  });

  it("the given std/sdlc.ult is the parent, never the repo's std/sdlc.ult", () => {
    const sdlc = mod("std/sdlc.ult", PARENT("WaveLog"));
    const src = `import "std/sdlc.ult"\n\n${KID("WaveLog", WIDE)}`;
    expect(codes(mod("app/main.ult", src, [sdlc]))).toEqual(["tools-widened"]);
    expect(codes(mod("app/narrow.ult", src.replace(WIDE, `["Read"]`), [sdlc]))).toEqual([]);
  });

  it("the given prelude is every module's prelude; the repo's std/core.ult is not read", () => {
    const prelude = mod("std/core.ult", PARENT("Base"));
    const kid = `${KID("Base", `["Read"]`)}`;
    expect(codes(mod("a.ult", kid, []), prelude)).toEqual([]);
    expect(codes(mod("b.ult", kid, []))).toContain("unknown-type");
    // `Verdict` is declared only in the real std/core.ult.
    const usesCore = `type T {\n  v: Verdict\n}\n`;
    expect(codes(mod("c.ult", usesCore, []), prelude)).toEqual(["unknown-type"]);
    expect(codes(mod("d.ult", usesCore, []))).toEqual(["unknown-type"]);
    const real = {
      file: CORE_PATH,
      ast: parseString("enum Verdict { approve, reject }\n", CORE_PATH).ast,
      imports: [],
    };
    expect(codes(mod("e.ult", usesCore, []), real)).toEqual([]);
  });

  it("a prelude that is the checked module itself is skipped (checking std/core.ult)", () => {
    const core = mod("std/core.ult", `enum Verdict { approve, reject }\n\ntype T {\n  v: Verdict\n}\n`);
    expect(codes(core, core)).toEqual([]);
  });

  it("a cycle and a diamond in the given graph terminate, and names two imports away are visible", () => {
    const d = mod("d.ult", X_LIB);
    const b = mod("b.ult", "", [d]);
    const c = mod("c.ult", "", [d]);
    const a = mod("a.ult", "", [b, c]);
    (b.imports as LoadedModule[]).push(a);
    (d.imports as LoadedModule[]).push(d, a);
    expect(codes(mod("main.ult", USES_X("./a.ult"), [a, a]))).toEqual([]);
    expect(codes(a)).toEqual([]);
  });

  it("without `imports` nothing changes: the module's imports are read from disk, T03's own way", () => {
    const root = tmp();
    write(root, "lib/x.ult", X_LIB);
    const file = write(root, "main.ult", USES_X("./lib/x.ult"));
    const ast = parseString(USES_X("./lib/x.ult"), file).ast;
    expect(check(ast, { path: file })).toEqual([]);
    const miss = parseString(USES_X("./lib/nope.ult"), file).ast;
    expect(check(miss, { path: file }).map((d) => d.code)).toContain("unresolved-import");
  });
});
