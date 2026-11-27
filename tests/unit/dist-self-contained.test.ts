// T31 round 3 developer unit tests: the built dist/ is self-contained.
//
// Round 2 made src/chars.ts import ../scripts/lint-chars.mjs, so the built dist/chars.js imported a file outside
// dist/, and a copy of the package without scripts/ died at startup (ERR_MODULE_NOT_FOUND; 63 T29 tests). The rule
// is now a test of its own, so it no longer depends on which acceptance groups a run includes:
//   1. the import graph: no module in src/ or in the built dist/ names a file outside its own tree, every bare
//      import is a Node built-in or a package of package.json, and the files that read a path next to dist/ are
//      a pinned list;
//   2. a copy of the package with no scripts/, src/ or tests/ (the T29 sandbox, imported, never edited) checks
//      the hello example and loads every built module;
//   3. the lint script and the runtime share ONE definition of a bad character (src/char-class.js) and give the
//      same answer for every code point.
// Offline. Needs `npm run build`. No special character is written as escape text.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as lintChars from "../../scripts/lint-chars.mjs";
import { badChar } from "../../src/chars.js";
import { assertBuilt, killAll, makeSandbox, REPO, type Sandbox } from "../acceptance/T29/helpers.js";

const SRC = join(REPO, "src");
const DIST = join(REPO, "dist");
const SCRIPTS = join(REPO, "scripts");
const posix = (p: string) => p.split(sep).join("/");
const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, "0");
const isSurrogate = (n: number) => n >= 0xd800 && n <= 0xdfff;
const MAX_CP = 0x10ffff;

// ------------------------------------------------------------------ the import graph

function filesUnder(dir: string, exts: string[], out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) filesUnder(full, exts, out);
    else if (e.isFile() && exts.some((x) => e.name.endsWith(x))) out.push(full);
  }
  return out;
}

interface Refs {
  /** Every module specifier written as a string: import, export-from, `import()`, `require()`, `import("x").T`. */
  specs: string[];
  /** `import(x)` and `require(x)` calls whose argument is not a string: nothing can check where they lead. */
  computed: number;
}

/** The module specifiers of one file, read from its syntax tree (text inside strings and comments is not code). */
function refsOf(file: string): Refs {
  const kind = file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, false, kind);
  const refs: Refs = { specs: [], computed: 0 };
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      if (n.moduleSpecifier !== undefined && ts.isStringLiteralLike(n.moduleSpecifier)) {
        refs.specs.push(n.moduleSpecifier.text);
      }
    } else if (ts.isCallExpression(n)) {
      const callee = n.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) {
        const arg = n.arguments[0];
        if (arg !== undefined && ts.isStringLiteralLike(arg)) refs.specs.push(arg.text);
        else refs.computed++;
      }
    } else if (ts.isImportTypeNode(n)) {
      const arg = n.argument;
      if (ts.isLiteralTypeNode(arg) && ts.isStringLiteralLike(arg.literal)) refs.specs.push(arg.literal.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(tree);
  return refs;
}

const isRelative = (spec: string) => spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../");
const isPathLike = (spec: string) => isRelative(spec) || isAbsolute(spec) || /^file:/i.test(spec);
const isBuiltin = (spec: string) => spec.startsWith("node:") || builtinModules.includes(spec);
const packageOf = (spec: string) =>
  spec
    .split("/")
    .slice(0, spec.startsWith("@") ? 2 : 1)
    .join("/");

/** The files a specifier may stand for: itself, and for a `.js` name the `.ts` / `.d.ts` it is built from. */
function candidates(target: string): string[] {
  const out = [target];
  if (target.endsWith(".js")) out.push(target.replace(/\.js$/, ".ts"), target.replace(/\.js$/, ".d.ts"));
  if (target.endsWith(".mjs")) out.push(target.replace(/\.mjs$/, ".mts"), target.replace(/\.mjs$/, ".d.mts"));
  return out;
}

/** Every path-like specifier under `root` that leaves `root`, is absolute, or names no file; and computed ones. */
function escapes(root: string, exts: string[]): string[] {
  const bad: string[] = [];
  for (const file of filesUnder(root, exts)) {
    const from = posix(relative(REPO, file));
    const refs = refsOf(file);
    if (refs.computed > 0) bad.push(`${from}: ${refs.computed} import()/require() call(s) with a computed target`);
    for (const spec of refs.specs) {
      if (!isPathLike(spec)) continue;
      if (!isRelative(spec)) {
        bad.push(`${from} -> ${spec} (not a relative path)`);
        continue;
      }
      const target = resolve(dirname(file), spec);
      const rel = relative(root, target);
      if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
        bad.push(`${from} -> ${spec} (outside ${posix(relative(REPO, root))}/)`);
      } else if (!candidates(target).some((c) => existsSync(c) && statSync(c).isFile())) {
        bad.push(`${from} -> ${spec} (no such file)`);
      }
    }
  }
  return bad.sort();
}

describe("T31 r3 the import graph stays inside its own tree", () => {
  beforeAll(() => assertBuilt());

  it("no file in src/ imports a file outside src/ (the lint script may import src/, never the other way round)", () => {
    expect(escapes(SRC, [".ts", ".js"])).toEqual([]);
  });

  it("no built module or declaration in dist/ imports a file outside dist/", () => {
    expect(escapes(DIST, [".js", ".d.ts"])).toEqual([]);
  });

  it("the built dist/ names no path into scripts/, src/ or tests/ in any import", () => {
    const hits: string[] = [];
    for (const file of filesUnder(DIST, [".js", ".d.ts"])) {
      for (const spec of refsOf(file).specs) {
        if (/(^|[/\\])(scripts|src|tests)[/\\]/.test(spec)) hits.push(`${posix(relative(REPO, file))} -> ${spec}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("every bare import of the built dist/ is a Node built-in or a package of package.json", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const runtime = new Set(Object.keys(pkg.dependencies ?? {}));
    const dev = new Set(Object.keys(pkg.devDependencies ?? {}));
    const unknown = new Set<string>();
    const devOnly = new Set<string>();
    for (const file of filesUnder(DIST, [".js"])) {
      for (const spec of refsOf(file).specs) {
        if (isPathLike(spec) || isBuiltin(spec)) continue;
        const name = packageOf(spec);
        if (runtime.has(name)) continue;
        if (dev.has(name)) devOnly.add(name);
        else unknown.add(name);
      }
    }
    expect([...unknown].sort(), "imported by dist/ but in no dependency list").toEqual([]);
    // Known gap, older than T31 and reported in sdlc/v0/tasks/T31/plan.md (round 3): the parser needs langium at
    // run time, yet package.json lists it under devDependencies. Pinned so the gap cannot grow unseen; when
    // langium moves to dependencies this list becomes [].
    expect([...devOnly].sort(), "imported by dist/ but only a devDependency").toEqual(["langium"]);
  });

  it("the source files that find a path from their own location are a pinned list (std/ and the facts file)", () => {
    // `import.meta.url` is how a module reaches a file next to dist/ without importing it. Each use is listed with
    // what it reads; a new one must be added here on purpose, with the file it needs in a packaged copy.
    const known: Record<string, string> = {
      "src/checker/index.ts": "std/ (DEFAULT_STD_DIR)",
      "src/cli/project.ts": "std/core.ult (CORE_PATH)",
      "src/facts.ts": "reference/facts.yaml (DEFAULT_FACTS_PATH; read only when a session or a Jira escalation starts)",
      // T40: the path only; the claude CLI reads the folder (--plugin-dir), ultron never imports it.
      "src/session/personal-context.ts": "plugins/ultron-context/ (CONTEXT_PLUGIN_DIR; checked when a live session starts)",
    };
    const found = filesUnder(SRC, [".ts", ".js"])
      .filter((f) => !f.includes(`${sep}generated${sep}`))
      .filter((f) => /\bimport\.meta\b|\b__dirname\b|\b__filename\b/.test(readFileSync(f, "utf8")))
      .map((f) => posix(relative(REPO, f)))
      .sort();
    expect(found).toEqual(Object.keys(known).sort());
  });

  it("every plain .js source in src/ has a built twin in dist/ that is not older (tsc emits it: allowJs)", () => {
    const sources = filesUnder(SRC, [".js"]);
    expect(sources.map((f) => posix(relative(REPO, f)))).toContain("src/char-class.js");
    for (const js of sources) {
      const twin = join(DIST, relative(SRC, js));
      expect(existsSync(twin), posix(relative(REPO, twin))).toBe(true);
      expect(statSync(twin).mtimeMs + 1, posix(relative(REPO, twin))).toBeGreaterThanOrEqual(statSync(js).mtimeMs);
    }
  });
});

// ------------------------------------------------------------------ a copy of the package without scripts/

const KEEP_ENV = ["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP", "OS"];

/** A child env from scratch: OS basics only, a home inside the sandbox, no ANTHROPIC_* / CLAUDE* variables. */
function cleanEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of KEEP_ENV) {
    const key = Object.keys(process.env).find((x) => x.toLowerCase() === k.toLowerCase());
    if (key !== undefined && process.env[key] !== undefined) env[k] = process.env[key];
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.NO_COLOR = "1";
  return env;
}

describe("T31 r3 a copy of the package with no scripts/, src/ or tests/ runs", () => {
  let sb: Sandbox;
  beforeAll(() => {
    sb = makeSandbox();
  }, 120_000);
  afterAll(() => {
    killAll();
    sb?.cleanup();
  }, 60_000);

  /** Runs a probe script written into the copy, with the copy as cwd. spawnSync kills it at the timeout. */
  function probe(name: string, code: string) {
    const file = sb.write(name, code);
    return spawnSync(process.execPath, [file], {
      cwd: sb.root,
      env: cleanEnv(join(sb.root, "home")),
      encoding: "utf8",
      timeout: 60_000,
      windowsHide: true,
    });
  }

  it("the copy holds dist/, std/, examples/, package.json and node_modules only", () => {
    expect(readdirSync(sb.root).sort()).toEqual(["dist", "examples", "node_modules", "package.json", "std"]);
    for (const gone of ["scripts", "src", "tests", "reference"])
      expect(existsSync(join(sb.root, gone)), gone).toBe(false);
  });

  it("`node dist/cli/bin.js check examples/hello.ult` exits 0 from the copy", async () => {
    const r = await sb.run(["check", "examples/hello.ult"]);
    expect(r.all).not.toMatch(/ERR_MODULE_NOT_FOUND|Cannot find module/);
    expect(r.code, r.all).toBe(0);
    expect(r.stdout).toMatch(/^ok: .+\n$/);
    expect(r.stderr).toBe("");
  }, 60_000);

  it("every built module of the copy loads (dist/cli/bin.js is the entry: it is run above, not imported)", () => {
    const r = probe(
      "load-all.mjs",
      [
        'import { readdirSync } from "node:fs";',
        'import { join } from "node:path";',
        'import { pathToFileURL } from "node:url";',
        "const files = [];",
        "const walk = (dir) => {",
        "  for (const e of readdirSync(dir, { withFileTypes: true })) {",
        "    const full = join(dir, e.name);",
        "    if (e.isDirectory()) walk(full);",
        '    else if (e.name.endsWith(".js")) files.push(full);',
        "  }",
        "};",
        'walk(join(process.cwd(), "dist"));',
        "let loaded = 0;",
        "for (const f of files) {",
        '  if (f.endsWith(join("cli", "bin.js"))) continue;',
        "  await import(pathToFileURL(f).href);",
        "  loaded++;",
        "}",
        'process.stdout.write("loaded " + loaded + " of " + files.length);',
        "",
      ].join("\n"),
    );
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    const m = /^loaded (\d+) of (\d+)$/.exec(r.stdout);
    expect(m, r.stdout).not.toBeNull();
    expect(Number(m?.[1])).toBe(Number(m?.[2]) - 1);
    expect(Number(m?.[1])).toBeGreaterThan(20);
    expect(r.stderr).toBe("");
  }, 90_000);

  it("the copy's cleaner still cleans: logLine and safeJson from <copy>/dist/chars.js", () => {
    const url = pathToFileURL(join(sb.root, "dist", "chars.js")).href;
    const r = probe(
      "clean.mjs",
      [
        `const m = await import(${JSON.stringify(url)});`,
        "const esc = String.fromCodePoint(0x1b);",
        "const rlo = String.fromCodePoint(0x202e);",
        'process.stdout.write(m.logLine("a" + esc + "b" + rlo) + "|" + m.safeJson("x" + rlo) + "|" + m.badChar(0x200b));',
        "",
      ].join("\n"),
    );
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    const backslash = String.fromCodePoint(0x5c);
    expect(r.stdout).toBe(`a<U+001B>b<U+202E>|"x${backslash}u202e"|invisible`);
    expect(r.stderr).toBe("");
  }, 60_000);
});

// ------------------------------------------------------------------ one definition, two users

interface CharClassModule {
  classify(cp: number): string | null;
}

describe("T31 r3 the lint script and the runtime share one definition of a bad character", () => {
  it("scripts/lint-chars.mjs `classify` IS src/char-class.js `classify` (the same function, not a copy)", async () => {
    const core: CharClassModule = await import("../../src/char-class.js");
    expect(typeof core.classify).toBe("function");
    expect(lintChars.classify).toBe(core.classify);
  });

  it("the lint script keeps no list of code points and no classify body of its own; it imports the runtime's", () => {
    for (const name of readdirSync(SCRIPTS).filter((n) => /\.(mjs|js|mts|ts)$/.test(n))) {
      const text = readFileSync(join(SCRIPTS, name), "utf8");
      expect(text, name).not.toMatch(/0x(202e|200b|200d|2066|061c|200e|2060|00ad|180e|fffd)\b/i);
      expect(text, name).not.toMatch(/function\s+classify\b/);
    }
    const specs = refsOf(join(SCRIPTS, "lint-chars.mjs")).specs;
    expect(specs).toContain("../src/char-class.js");
    expect(specs.filter((s) => /(^|\/)dist\//.test(s))).toEqual([]);
  });

  it("what the lint script reports and what the runtime calls bad are the same, for every code point", async () => {
    // One scan of a text that holds every code point but the surrogates (a decoded file never holds one), each
    // after a space so that no two of them can read as escape text.
    let text = "a";
    for (let n = 0; n <= MAX_CP; n++) if (!isSurrogate(n)) text += ` ${String.fromCodePoint(n)}`;
    const reported = new Map<number, string>();
    for (const p of lintChars.scanText(text)) reported.set(p.codePoint, p.code);

    const built = (await import(pathToFileURL(join(DIST, "chars.js")).href)) as { badChar(cp: number): string | null };
    const differ: string[] = [];
    for (let n = 0; n <= MAX_CP; n++) {
      const want = isSurrogate(n) ? "surrogate" : (reported.get(n) ?? null);
      const src = badChar(n);
      const dist = built.badChar(n);
      if (src !== want || dist !== want) differ.push(`U+${hex(n)} lint=${want} src=${src} dist=${dist}`);
    }
    expect(differ).toEqual([]);
    // The scan really saw bad characters of every class.
    expect(new Set(reported.values())).toEqual(
      new Set(["control", "bidi", "invisible", "line-separator", "paragraph-separator", "replacement-char"]),
    );
  });

  it("the built dist/char-class.js gives the same class as the source for every code point (no stale copy)", async () => {
    const core: CharClassModule = await import("../../src/char-class.js");
    const twin = join(DIST, "char-class.js");
    expect(existsSync(twin), "dist/char-class.js: npm run build").toBe(true);
    const built = (await import(pathToFileURL(twin).href)) as CharClassModule;
    const differ: string[] = [];
    for (let n = 0; n <= MAX_CP; n++) if (built.classify(n) !== core.classify(n)) differ.push(hex(n));
    expect(differ).toEqual([]);
  });
});
