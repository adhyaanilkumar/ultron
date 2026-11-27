// T31 tester round 3 VERIFY (independent tester, never the developer). Attacks the round 3 fix at 1a59cff: the one
// definition of a bad character moved from scripts/lint-chars.mjs into src/char-class.js (plain JS, emitted to
// dist/ by tsc through `allowJs`); src/chars.ts and the lint script both import it; the runtime never imports
// scripts/. Round 2's dist/chars.js imported ../scripts/lint-chars.mjs, so a copy of the package without scripts/
// died at startup (63 T29 tests red on the merged tree).
//
// Offline. Needs `npm run build`. Oracles, all independent of the code under test:
// - the v0-lang lint script (git blob 329e83e, identical at the T31 merge base 720950e and on v0-lang 14b9c12), read
//   from the object store into a temp folder: the lint script must flag exactly what it flagged before;
// - the round 2 cleaner (ba3387b, verified PASS), transpiled from the object store: the sanitiser output must be
//   byte-identical to round 2;
// - exit codes measured by hand on a build of v0-lang 14b9c12 in a scratch copy holding dist/, std/, examples/,
//   package.json and node_modules only (2026-11-27): check / build of every example 0; hello `run --driver fake`
//   1 with ENOENT on reference/facts.yaml (a known gap, sdlc/backlog/dist-self-contained.md); with reference/
//   added, hello 0 and the sdlc `pass` fixtures 0.
// Spec-silent points, decided by the consumer's view: a package copy is "self-contained" when every module it
// imports is inside dist/ or node_modules; data files read by path are a short, exact list, each named here.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as lint from "../../../scripts/lint-chars.mjs";
import * as charClass from "../../../src/char-class.js";
import { badChar, logLine, MAX_LOG_LINE, safeJson } from "../../../src/chars.js";
import { cleanText, hasBadChars } from "../../../src/std/text.js";
import { assertBuilt, killAll, makeSandbox, REPO, type Sandbox } from "../T29/helpers.js";

const T = 120_000;
const DIST = join(REPO, "dist");
const SRC = join(REPO, "src");
const posix = (p: string) => p.split(sep).join("/");
const ch = (c: number) => String.fromCodePoint(c);
const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, "0");
const isSurrogate = (n: number) => n >= 0xd800 && n <= 0xdfff;
const BS = ch(0x5c);
const ESC = ch(0x1b);

/** scripts/lint-chars.mjs on v0-lang 14b9c12 and at the T31 merge base 720950e (git ls-tree, 2026-11-27). */
const OLD_LINT_BLOB = "329e83e3b870ed0fb56ed473c8b01aa5e4f0d336";
/** T31 round 2, verified PASS (ba3387b). */
const ROUND2 = "ba3387b763f31142ea5e6c5f5823b77508dc4857";

/** Every BMP code point but the surrogates, a sample of astral ones, and named astral probes. */
const CODE_POINTS: number[] = (() => {
  const out: number[] = [];
  for (let n = 0; n <= 0xffff; n++) if (!isSurrogate(n)) out.push(n);
  for (let n = 0x10000; n <= 0x10ffff; n += 0x101) out.push(n);
  for (const n of [0x1f600, 0x1f468, 0x1d173, 0x1bca0, 0xe0001, 0xe0020, 0xe007f, 0xf0000, 0x10fffd, 0x10ffff])
    out.push(n);
  return out;
})();
const SURROGATES: number[] = Array.from({ length: 0x800 }, (_, i) => 0xd800 + i);

// ------------------------------------------------------------------ scratch, git objects

let TMP = "";
beforeAll(() => {
  TMP = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t31 v3 ")));
});
afterAll(() => {
  killAll();
  if (TMP !== "") rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A git object of this repo (`<blob>` or `<commit>:<path>`), read from the object store. */
function gitObject(spec: string): string {
  const r = spawnSync("git", ["-C", REPO, "cat-file", "-p", spec], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git cat-file -p ${spec} failed: ${r.stderr}`);
  return r.stdout;
}

function put(rel: string, text: string): string {
  const abs = join(TMP, ...rel.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
  return abs;
}

function transpile(source: string): string {
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: false },
  }).outputText;
}

interface LintModule {
  scanText(text: string): { line: number; col: number; code: string; codePoint: number }[];
  scanFiles(files: string[]): { file: string; line: number; col: number; code: string; codePoint: number }[];
  SCAN_DIRS: string[];
  ROOT_FILES: string[];
  EXCLUDE_PREFIXES: string[];
}
interface CleanerModule {
  badChar(cp: number): string | null;
  logLine(text: string, o?: { keepInvisible?: boolean }): string;
  safeJson(value: unknown): string;
  MAX_LOG_LINE: number;
}
interface TextModule {
  cleanText(s: string): string;
  hasBadChars(s: string): boolean;
}

const OLD_LINT_REL = "old/scripts/lint-chars.mjs";
async function oldLint(): Promise<LintModule> {
  const file = join(TMP, ...OLD_LINT_REL.split("/"));
  if (!existsSync(file)) put(OLD_LINT_REL, gitObject(OLD_LINT_BLOB));
  return (await import(pathToFileURL(file).href)) as LintModule;
}

/** Round 2's cleaner and std/text, transpiled from ba3387b, next to round 2's own lint script. */
async function round2(): Promise<{ c: CleanerModule; t: TextModule }> {
  const chars = join(TMP, "r2", "src", "chars.js");
  if (!existsSync(chars)) {
    put("r2/scripts/lint-chars.mjs", gitObject(`${ROUND2}:scripts/lint-chars.mjs`));
    put("r2/src/chars.js", transpile(gitObject(`${ROUND2}:src/chars.ts`)));
    put("r2/src/std/text.js", transpile(gitObject(`${ROUND2}:src/std/text.ts`)));
  }
  const c = (await import(pathToFileURL(chars).href)) as CleanerModule;
  const t = (await import(pathToFileURL(join(TMP, "r2", "src", "std", "text.js")).href)) as TextModule;
  return { c, t };
}

// ------------------------------------------------------------------ dist freshness (T29's assertBuilt skips .js)

function filesUnder(dir: string, exts: string[], out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) filesUnder(full, exts, out);
    else if (e.isFile() && exts.some((x) => e.name.endsWith(x))) out.push(full);
  }
  return out;
}

/** Plain .js sources of src/ whose dist twin is missing or older (T29's assertBuilt only compares .ts sources). */
function staleJs(src: string, dist: string): string[] {
  const stale: string[] = [];
  for (const js of filesUnder(src, [".js"])) {
    const twin = join(dist, relative(src, js));
    if (!existsSync(twin) || statSync(twin).mtimeMs + 1 < statSync(js).mtimeMs) stale.push(posix(relative(REPO, js)));
  }
  return stale;
}

function assertFresh(): void {
  assertBuilt();
  const stale = staleJs(SRC, DIST);
  if (stale.length > 0) throw new Error(`dist/ is older than ${stale.join(", ")}: npm run build`);
}

// ------------------------------------------------------------------ the import graph of dist/

interface ModuleRefs {
  /** Static `import` / `export ... from` specifiers (type-only ones in .d.ts included). */
  statics: string[];
  /** `import("x")` with a string argument. */
  dynamics: string[];
  /** `import(x)` / `require(x)` with a computed argument. */
  computed: number;
  /** `require(...)` calls and `createRequire` mentions. */
  requires: string[];
}

function parse(file: string): ts.SourceFile {
  const kind = file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  return ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true, kind);
}

function refsOf(file: string): ModuleRefs {
  const r: ModuleRefs = { statics: [], dynamics: [], computed: 0, requires: [] };
  const visit = (n: ts.Node): void => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier !== undefined) {
      if (ts.isStringLiteralLike(n.moduleSpecifier)) r.statics.push(n.moduleSpecifier.text);
      else r.computed++;
    } else if (
      ts.isImportTypeNode(n) &&
      ts.isLiteralTypeNode(n.argument) &&
      ts.isStringLiteralLike(n.argument.literal)
    ) {
      r.statics.push(n.argument.literal.text);
    } else if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const arg = n.arguments[0];
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        if (arg !== undefined && ts.isStringLiteralLike(arg)) r.dynamics.push(arg.text);
        else r.computed++;
      } else if (ts.isIdentifier(callee) && callee.text === "require") {
        r.requires.push(arg !== undefined && ts.isStringLiteralLike(arg) ? arg.text : "<computed>");
      }
    } else if (ts.isIdentifier(n) && n.text === "createRequire") {
      r.requires.push("createRequire");
    }
    ts.forEachChild(n, visit);
  };
  visit(parse(file));
  return r;
}

const isRelative = (s: string) => s === "." || s === ".." || s.startsWith("./") || s.startsWith("../");
const isBuiltin = (s: string) => s.startsWith("node:") || builtinModules.includes(s);
const packageOf = (s: string) =>
  s
    .split("/")
    .slice(0, s.startsWith("@") ? 2 : 1)
    .join("/");
const inside = (root: string, p: string) => {
  const rel = relative(root, p);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

/** What a specifier of `file` stands for: a dist file, a package, a built-in, or a problem. */
function classifySpec(file: string, spec: string): string {
  if (isBuiltin(spec)) return "builtin";
  if (isRelative(spec)) {
    const target = resolve(dirname(file), spec);
    if (!inside(DIST, target)) return `OUTSIDE dist: ${posix(relative(REPO, target))}`;
    const options = [target, target.replace(/\.js$/, ".d.ts")];
    return options.some((o) => existsSync(o) && statSync(o).isFile())
      ? "dist"
      : `MISSING: ${posix(relative(REPO, target))}`;
  }
  if (isAbsolute(spec) || /^[a-z]+:/i.test(spec)) return `ABSOLUTE: ${spec}`;
  return existsSync(join(REPO, "node_modules", packageOf(spec))) ? "package" : `NO PACKAGE: ${spec}`;
}

// ---- paths a module computes from its own location (import.meta.url), evaluated from the syntax tree

type Val = { k: "str"; v: string } | { k: "path"; v: string } | { k: "url"; v: string };

function isImportMeta(n: ts.Node): boolean {
  return ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword && n.name.text === "meta";
}
function countMeta(n: ts.Node): number {
  let c = isImportMeta(n) ? 1 : 0;
  ts.forEachChild(n, (k) => {
    c += countMeta(k);
  });
  return c;
}
function mentions(n: ts.Node, names: Set<string>): boolean {
  if (ts.isIdentifier(n) && names.has(n.text)) return true;
  return ts.forEachChild(n, (k) => mentions(k, names) || undefined) === true;
}

function evaluate(n: ts.Expression, file: string, env: Map<string, Val>): Val | undefined {
  if (ts.isParenthesizedExpression(n)) return evaluate(n.expression, file, env);
  if (ts.isStringLiteralLike(n)) return { k: "str", v: n.text };
  if (ts.isPropertyAccessExpression(n) && isImportMeta(n.expression) && n.name.text === "url")
    return { k: "url", v: pathToFileURL(file).href };
  if (ts.isIdentifier(n)) return env.get(n.text);
  if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "URL") {
    const [a, b] = (n.arguments ?? []).map((x) => evaluate(x, file, env));
    if (a?.k === "str" && b?.k === "url") return { k: "url", v: new URL(a.v, b.v).href };
    return undefined;
  }
  if (ts.isCallExpression(n)) {
    const name = ts.isIdentifier(n.expression)
      ? n.expression.text
      : ts.isPropertyAccessExpression(n.expression)
        ? n.expression.name.text
        : "";
    const args = n.arguments.map((x) => evaluate(x, file, env));
    const [first, ...rest] = args;
    if (first === undefined || args.some((x) => x === undefined)) return undefined;
    if (name === "fileURLToPath" && first.k === "url") return { k: "path", v: fileURLToPath(first.v) };
    if (name === "dirname" && first.k === "path") return { k: "path", v: dirname(first.v) };
    if ((name === "join" || name === "resolve") && first.k === "path" && rest.every((x) => x?.k === "str")) {
      const parts = rest.map((x) => (x as Val).v);
      return { k: "path", v: name === "join" ? join(first.v, ...parts) : resolve(first.v, ...parts) };
    }
  }
  return undefined;
}

interface LocationReads {
  /** `<dist file> <const> -> <repo-relative target>` for every location-derived path the module uses or exports. */
  reads: string[];
  /** `import.meta` uses the evaluator could not follow (must stay empty: nothing may escape unseen). */
  unresolved: string[];
}

function locationReads(file: string): LocationReads {
  const sf = parse(file);
  const from = posix(relative(REPO, file));
  const env = new Map<string, Val>();
  const inits = new Map<string, ts.Node>();
  const exported = new Set<string>();
  const unresolved: string[] = [];
  let metaFollowed = 0;
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    const isExport = (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || d.initializer === undefined) continue;
      const metas = countMeta(d.initializer);
      if (metas === 0 && !mentions(d.initializer, new Set(env.keys()))) continue;
      const v = evaluate(d.initializer, file, env);
      metaFollowed += metas;
      if (v === undefined || v.k === "str") {
        if (metas > 0) unresolved.push(`${from}: const ${d.name.text} = ${d.initializer.getText(sf)}`);
        continue;
      }
      env.set(d.name.text, v);
      inits.set(d.name.text, d.initializer);
      if (isExport) exported.add(d.name.text);
    }
  }
  const total = countMeta(sf);
  if (total > metaFollowed)
    unresolved.push(`${from}: ${total - metaFollowed} import.meta use(s) outside a path constant`);
  const usedOutside = new Set<string>();
  const initNodes = [...inits.values()];
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && env.has(n.text)) {
      const isDeclName = ts.isVariableDeclaration(n.parent) && n.parent.name === n;
      const inInit = initNodes.some((i) => n.pos >= i.pos && n.end <= i.end);
      if (!isDeclName && !inInit) usedOutside.add(n.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const reads: string[] = [];
  for (const [name, v] of env) {
    if (!exported.has(name) && !usedOutside.has(name)) continue;
    const p = v.k === "url" ? fileURLToPath(v.v) : v.v;
    reads.push(`${from} ${name} -> ${posix(relative(REPO, p))}`);
  }
  return { reads, unresolved };
}

describe("T31 v3 [indirection] the import graph of a fresh dist/ stays inside dist/ and node_modules", () => {
  beforeAll(() => assertFresh());

  it("[toctou] dist/ is fresh for .ts AND plain .js sources (T29's assertBuilt only compares .ts)", () => {
    expect(staleJs(SRC, DIST)).toEqual([]);
    expect(filesUnder(SRC, [".js"]).map((f) => posix(relative(REPO, f)))).toEqual(["src/char-class.js"]);
  });

  it("[indirection] every specifier of every dist/**/*.js and .d.ts: a dist file, a package or a built-in", () => {
    const bad: string[] = [];
    let files = 0;
    for (const file of filesUnder(DIST, [".js", ".d.ts"])) {
      files++;
      const r = refsOf(file);
      const from = posix(relative(REPO, file));
      if (r.computed > 0) bad.push(`${from}: ${r.computed} computed import()`);
      for (const q of r.requires) bad.push(`${from}: ${q}`);
      for (const s of [...r.statics, ...r.dynamics]) {
        const kind = classifySpec(file, s);
        if (!["dist", "package", "builtin"].includes(kind)) bad.push(`${from} -> ${s}: ${kind}`);
      }
    }
    expect(files).toBeGreaterThan(100);
    expect(bad).toEqual([]);
  });

  it("[indirection] the only dynamic import() targets are the Agent SDK package (no computed or path target)", () => {
    const dyn = new Set<string>();
    for (const file of filesUnder(DIST, [".js"])) for (const s of refsOf(file).dynamics) dyn.add(s);
    expect([...dyn].sort()).toEqual(["@anthropic-ai/claude-agent-sdk"]);
  });

  it("[nested] the transitive import closure of dist/cli/bin.js: inside dist/, and it reaches chars.js and char-class.js", () => {
    const seen = new Set<string>();
    const outside: string[] = [];
    const stack = [join(DIST, "cli", "bin.js")];
    while (stack.length > 0) {
      const f = stack.pop() as string;
      if (seen.has(f)) continue;
      seen.add(f);
      const r = refsOf(f);
      for (const s of [...r.statics, ...r.dynamics]) {
        if (!isRelative(s)) continue;
        const t = resolve(dirname(f), s);
        if (!inside(DIST, t)) outside.push(`${posix(relative(REPO, f))} -> ${s}`);
        else if (existsSync(t)) stack.push(t);
        else outside.push(`${posix(relative(REPO, f))} -> ${s} (missing)`);
      }
    }
    expect(outside).toEqual([]);
    const reached = [...seen].map((f) => posix(relative(DIST, f)));
    expect(reached).toContain("chars.js");
    expect(reached).toContain("char-class.js");
  });

  it("[repeated] dist/chars.js imports exactly ./char-class.js; dist/char-class.js imports nothing", () => {
    expect(refsOf(join(DIST, "chars.js")).statics).toEqual(["./char-class.js"]);
    expect(refsOf(join(DIST, "chars.d.ts")).statics).toEqual(["./char-class.js"]);
    const cc = refsOf(join(DIST, "char-class.js"));
    expect([...cc.statics, ...cc.dynamics, ...cc.requires]).toEqual([]);
    expect(refsOf(join(DIST, "char-class.d.ts")).statics).toEqual([]);
  });

  it("[indirection] src/char-class.js imports nothing, touches no file, env or process (a leaf, no way back to scripts/)", () => {
    const text = readFileSync(join(SRC, "char-class.js"), "utf8");
    const r = refsOf(join(SRC, "char-class.js"));
    expect([...r.statics, ...r.dynamics, ...r.requires]).toEqual([]);
    expect(text).not.toMatch(/\b(process|import\.meta|readFileSync|globalThis)\b/);
    expect(text.split("\n")[0]).toBe("// @ts-check");
  });

  it("[consumer] files the runtime reads relative to import.meta.url: exactly std/, std/core.ult and reference/facts.yaml, all outside dist/", () => {
    const reads: string[] = [];
    const unresolved: string[] = [];
    for (const file of filesUnder(DIST, [".js"])) {
      const r = locationReads(file);
      reads.push(...r.reads);
      unresolved.push(...r.unresolved);
    }
    expect(unresolved).toEqual([]);
    // Known and pinned (sdlc/backlog/dist-self-contained.md): reference/facts.yaml is read only when a session or a
    // Jira escalation starts; std/ ships next to dist/ in every copy (T29). Nothing in this list may point into
    // scripts/, src/ or tests/.
    expect(reads.sort()).toEqual([
      "dist/checker/index.js DEFAULT_STD_DIR -> std",
      "dist/cli/project.js CORE_PATH -> std/core.ult",
      "dist/facts.js DEFAULT_FACTS_PATH -> reference/facts.yaml",
    ]);
  });

  it("[over-refusal] the evaluator has teeth: a planted read of ../scripts/x via import.meta.url is found", () => {
    const f = put(
      "planted/dist/m.js",
      [
        'import { dirname, join } from "node:path";',
        'import { fileURLToPath } from "node:url";',
        "const HERE = dirname(fileURLToPath(import.meta.url));",
        'export const X = join(HERE, "..", "scripts", "x.mjs");',
        "const Y = new URL(String(1), import.meta.url);",
        "",
      ].join("\n"),
    );
    const r = locationReads(f);
    expect(r.reads.map((x) => x.slice(x.indexOf(" X -> ") + 1))).toEqual([
      `X -> ${posix(relative(REPO, join(TMP, "planted", "scripts", "x.mjs")))}`,
    ]);
    expect(r.unresolved).toHaveLength(1);
  });
});

// ------------------------------------------------------------------ one definition: lint view == runtime view

describe("T31 v3 [consumer] what the linter calls bad is what the runtime cleans, for every code point", () => {
  it("[repeated] the lint script's classify IS src/char-class.js's classify (one function object)", () => {
    expect(typeof charClass.classify).toBe("function");
    expect(lint.classify).toBe(charClass.classify);
  });

  it(
    "[consumer] every BMP code point and an astral sample: lint report == badChar == logLine/cleanText/hasBadChars/safeJson treat it as bad",
    async () => {
      let text = "a";
      for (const n of CODE_POINTS) text += ` ${ch(n)}`;
      const reported = new Map<number, string>();
      for (const p of lint.scanText(text)) reported.set(p.codePoint, p.code);
      const built = (await import(pathToFileURL(join(DIST, "chars.js")).href)) as CleanerModule;
      const differ: string[] = [];
      for (const n of CODE_POINTS) {
        const s = ch(n);
        const want = reported.get(n) ?? null;
        const isBad = want !== null;
        const got: string[] = [];
        if (badChar(n) !== want) got.push(`badChar=${badChar(n)}`);
        if (built.badChar(n) !== want) got.push(`dist badChar=${built.badChar(n)}`);
        if (built.logLine(s) !== logLine(s)) got.push("dist logLine differs");
        if (n === 0x09 || n === 0x0a || n === 0x0d) {
          if (want !== null || logLine(s) !== " ") got.push(`TAB/LF/CR logLine=${JSON.stringify(logLine(s))}`);
        } else {
          if ((logLine(s) !== s) !== isBad) got.push(`logLine=${JSON.stringify(logLine(s))}`);
          if ((cleanText(s) === "") !== isBad) got.push("cleanText");
          if (hasBadChars(s) !== isBad) got.push("hasBadChars");
          if (safeJson(s).includes(s) === isBad) got.push(`safeJson=${safeJson(s)}`);
        }
        if (got.length > 0) differ.push(`U+${hex(n)} lint=${want} ${got.join(" ")}`);
      }
      expect(differ.slice(0, 20)).toEqual([]);
      expect(new Set(reported.values())).toEqual(
        new Set(["control", "bidi", "invisible", "line-separator", "paragraph-separator", "replacement-char"]),
      );
    },
    T,
  );

  it(
    "[nested] every lone surrogate: the linter sees U+FFFD in the file, the runtime shows <U+XXXX>: bad for both",
    () => {
      const file = put("surrogates/lone.txt", `a${SURROGATES.map((n) => ` ${ch(n)}`).join("")}\n`);
      const found = lint.scanFiles([file]);
      expect(found).toHaveLength(SURROGATES.length);
      expect(new Set(found.map((p) => `${p.code} ${p.codePoint}`))).toEqual(new Set([`replacement-char ${0xfffd}`]));
      const differ: string[] = [];
      for (const n of SURROGATES) {
        const s = ch(n);
        if (badChar(n) !== "surrogate") differ.push(`U+${hex(n)} badChar=${badChar(n)}`);
        if (logLine(s) !== `<U+${hex(n)}>`) differ.push(`U+${hex(n)} logLine=${logLine(s)}`);
        if (safeJson(s) !== `"${BS}u${n.toString(16)}"`) differ.push(`U+${hex(n)} safeJson=${safeJson(s)}`);
      }
      expect(differ).toEqual([]);
    },
    T,
  );

  it("[wrong type] the built dist/char-class.js classify equals the source for every code point 0..10FFFF (no stale twin)", async () => {
    const built = (await import(pathToFileURL(join(DIST, "char-class.js")).href)) as {
      classify(n: number): string | null;
    };
    expect(built.classify).not.toBe(charClass.classify);
    const differ: string[] = [];
    for (let n = 0; n <= 0x10ffff; n++) if (built.classify(n) !== charClass.classify(n)) differ.push(hex(n));
    expect(differ).toEqual([]);
    for (const odd of [-1, 0x110000, Number.NaN, 1.5, Number.POSITIVE_INFINITY])
      expect(built.classify(odd), String(odd)).toBe(charClass.classify(odd));
  });
});

// ------------------------------------------------------------------ the lint script flags exactly what it did

/** A deterministic corpus built around the escape-text rules (L14, L15) and line/column counting. */
function escapeCorpus(): string[] {
  const fixed = [
    `${BS}u2028`,
    `${BS}u{1F600}`,
    `${BS}u{`,
    `${BS}u{}`,
    `${BS}uD83D${BS}uDE00`,
    `${BS}u12`,
    `${BS}u12G4`,
    `${BS}U2028`,
    `${BS}${BS}u2028`,
    `${BS}uabcd`,
    `${BS}uABCD`,
    `${BS}uAbC9`,
    `${BS}u`,
    `${BS}`,
    `C:${BS}Users${BS}Anil Kumar ML`,
    `C:${BS}users${BS}u`,
    `${BS}x5C`,
    `${BS}u00e9 and ${BS}u00E9`,
    `${BS}${ch(0x200b)}u2028`,
    `${BS}u20${ch(0x2028)}28`,
    `${ch(0xfeff)}x`,
    `x${ch(0xfeff)}`,
    `${ch(0xfeff)}${ch(0xfeff)}`,
    `line one\r\nline two\r\nab${ch(0x200b)}\r\n`,
    `\tTAB\t${ch(0x0b)}${ch(0x0c)}${ch(0x1c)}${ch(0x85)}${ch(0x9b)}`,
    `${ch(0x1f600)}${ch(0x200d)}${ch(0x1f600)} ${BS}u{1F600}`,
    `${ESC}[2K${ch(0x7f)}${ch(0)}`,
    "",
    `${ch(0xd800)} lone ${ch(0xdfff)}`,
  ];
  const alphabet = [
    BS,
    "u",
    "U",
    "{",
    "}",
    "0",
    "9",
    "a",
    "F",
    "G",
    "\n",
    "\r",
    "\t",
    " ",
    ch(0x200b),
    ch(0xfeff),
    ch(0x2028),
    ch(0x202e),
    ch(0x1f600),
    ch(0xfffd),
    ch(0x85),
    "x",
  ];
  let seed = 31;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed;
  };
  const fuzz: string[] = [];
  for (let i = 0; i < 3000; i++) {
    let s = "";
    const len = 1 + (next() % 24);
    for (let k = 0; k < len; k++) s += alphabet[next() % alphabet.length];
    fuzz.push(s);
  }
  return [...fixed, ...fuzz];
}

interface CliRun {
  code: number | null;
  lines: string[];
}
/** Runs a lint script on files; report paths shortened to the file name (the two scripts have different roots). */
function runLint(script: string, files: string[]): CliRun {
  const r = spawnSync(process.execPath, [script, ...files], {
    cwd: dirname(script),
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  const lines = r.stdout
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const m = /^(.*):(\d+):(\d+) (\S+ U\+[0-9A-F]+)$/.exec(l);
      return m ? `${basename(m[1] as string)}:${m[2]}:${m[3]} ${m[4]}` : l;
    });
  return { code: r.status, lines };
}

describe("T31 v3 [repeated] scripts/lint-chars.mjs reports exactly what the v0-lang script reported", () => {
  it(
    "[repeated] scanText over every code point (each after a space) is identical to the v0-lang script's",
    async () => {
      const old = await oldLint();
      let text = "a";
      for (let n = 0; n <= 0x10ffff; n++) if (!isSurrogate(n)) text += ` ${ch(n)}`;
      const a = old.scanText(text);
      const b = lint.scanText(text);
      expect(b.length).toBe(a.length);
      expect(b).toEqual(a);
      expect(a.length).toBeGreaterThan(60);
    },
    T,
  );

  it("[wrong type] the escape-text rules L14/L15, BOM, CRLF columns and a 3000-string fuzz: identical reports", async () => {
    const old = await oldLint();
    const differ: string[] = [];
    for (const s of escapeCorpus()) {
      const a = JSON.stringify(old.scanText(s));
      const b = JSON.stringify(lint.scanText(s));
      if (a !== b) differ.push(`${JSON.stringify(s)}: old ${a} new ${b}`);
    }
    expect(differ.slice(0, 10)).toEqual([]);
    // the corpus really exercises the escape rule both ways
    const codes = new Set(escapeCorpus().flatMap((s) => lint.scanText(s).map((p) => p.code)));
    for (const c of ["unicode-escape", "bom", "invisible", "bidi", "control", "line-separator", "replacement-char"])
      expect(codes.has(c), c).toBe(true);
    expect(lint.scanText(`${BS}u12G4 ${BS}U2028 C:${BS}Users ${BS}x5C`)).toEqual([]);
  });

  it(
    "[consumer] the CLI on one file per bad class (path with spaces): same exit code and same report lines as v0-lang",
    async () => {
      await oldLint();
      const oldScript = join(TMP, ...OLD_LINT_REL.split("/"));
      const newScript = join(REPO, "scripts", "lint-chars.mjs");
      const probes: [string, string | Buffer][] = [
        ["bom.ts", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("export const a = 1;\n")])],
        ["ls.ts", `const a = "x${ch(0x2028)}y";\n`],
        ["ps.ts", `const a = "x${ch(0x2029)}y";\n`],
        ["zwsp.ts", `const a${ch(0x200b)}b = 1;\n`],
        ["bidi.ts", `// ${ch(0x202e)} x ${ch(0x2066)}y${ch(0x2069)}\n`],
        ["ctrl.ts", `const a = "${ESC}[31m${ch(0)}${ch(0x7f)}${ch(0x85)}${ch(0x9b)}";\n`],
        ["fffd.ts", `const a = "${ch(0xfffd)}";\n`],
        ["badutf8.ts", Buffer.from([0x61, 0xff, 0x62, 0x0a])],
        ["esc4.ts", `const a = "${BS}u2028";\n`],
        ["escb.ts", `const a = "${BS}u{1F600}";\n`],
        ["mixed.ts", `ok\nx${ch(0x202e)}${BS}u200B\r\n\t${ch(0xfeff)}\n`],
        ["clean.ts", `// caf${ch(0xe9)} ${ch(0x2014)} ${ch(0x20b9)} C:${BS}Users\texport const a = 1;\r\n`],
      ];
      const files = probes.map(([name, body]) => {
        const f = join(TMP, "probe dir", name);
        mkdirSync(dirname(f), { recursive: true });
        writeFileSync(f, body);
        return f;
      });
      const differ: string[] = [];
      for (const f of [...files.map((x) => [x]), files]) {
        const a = runLint(oldScript, f);
        const b = runLint(newScript, f);
        if (a.code !== b.code || JSON.stringify(a.lines) !== JSON.stringify(b.lines))
          differ.push(
            `${f.map((x) => basename(x)).join(",")}: old ${a.code} ${a.lines.join(" | ")} / new ${b.code} ${b.lines.join(" | ")}`,
          );
      }
      expect(differ).toEqual([]);
      expect(runLint(newScript, [files[files.length - 1] as string])).toEqual({
        code: 0,
        lines: ["lint-chars: 1 files clean"],
      });
      expect(runLint(newScript, files).code).toBe(1);
    },
    T,
  );

  it("[missing] the scan lists are unchanged and the default scan now covers src/char-class.js", async () => {
    const old = await oldLint();
    expect(lint.SCAN_DIRS).toEqual(old.SCAN_DIRS);
    expect(lint.ROOT_FILES).toEqual(old.ROOT_FILES);
    expect(lint.EXCLUDE_PREFIXES).toEqual(old.EXCLUDE_PREFIXES);
    const defaults = lint.defaultFiles().map((f) => posix(relative(REPO, f)));
    expect(defaults).toContain("src/char-class.js");
    expect(defaults).toContain("tests/acceptance/T31/verify3.test.ts");
  });

  it(
    "[over-refusal] `node scripts/lint-chars.mjs` on the repo: exit 0 and the clean line counts every default file",
    () => {
      const r = spawnSync(process.execPath, [join(REPO, "scripts", "lint-chars.mjs")], {
        cwd: REPO,
        encoding: "utf8",
        timeout: 60_000,
        windowsHide: true,
      });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toBe(`lint-chars: ${lint.defaultFiles().length} files clean\n`);
      expect(r.stderr).toBe("");
    },
    T,
  );
});

// ------------------------------------------------------------------ the sanitiser is byte-identical to round 2

/** The strings round 2 attacked (verify.test.ts, verify2.test.ts) plus cut-boundary and JSON cases. */
function sanitiserCorpus(): string[] {
  const z = "z".repeat(MAX_LOG_LINE);
  return [
    `(x)FORGED${ESC}[2K`,
    `deny Summarizer.summarize Glob: a${ch(0x0b)}b${ch(0x0c)}c${ch(0x1c)}d${ch(0x1d)}e${ch(0x1e)}f`,
    `x${ch(0x9b)}31m${ch(0x08)}${ch(0x07)}${ch(0x7f)}${ch(0)}`,
    "a\r\n\r\n\nb\rc",
    `a${ch(0x85)}${ch(0x2028)}${ch(0x2029)}b`,
    `C:${BS}Users${BS}Anil Kumar ML${BS}u2028 path`,
    `caf${ch(0xe9)} ${ch(0x4e2d)}${ch(0x6587)} ${ch(0x0928)}${ch(0x092e)} ${ch(0x0627)}${ch(0x0644)} ${ch(0x1f600)} ${ch(0xa0)}nbsp`,
    `${ch(0x1f468)}${ch(0x200d)}${ch(0x1f469)} ${ch(0x2764)}${ch(0xfe0f)}`,
    `a${ch(0x200b)}b${ch(0xfeff)}c${ch(0xfffd)}d${ch(0x202e)}e${ch(0x2066)}f`,
    `${ch(0xd800)}x${ch(0xdc00)}${ch(0xdbff)}${ch(0xdfff)}`,
    `tab\there\t\t`,
    `${z}${ESC}`,
    `${z.slice(0, MAX_LOG_LINE - 70)}${ch(0x1f600).repeat(40)}`,
    `${ESC}`.repeat(20_000),
    `k${ESC}${"z".repeat(100_000)}`,
    "",
    `${"x".repeat(MAX_LOG_LINE - 64)}${ch(0x1f600)}${"y".repeat(100)}`,
  ];
}

describe("T31 v3 [consumer] logLine, safeJson, badChar and std/text are byte-identical to round 2 (ba3387b)", () => {
  it(
    "[consumer] every BMP code point, an astral sample and every lone surrogate: same output, both logLine modes",
    async () => {
      const { c, t } = await round2();
      expect(c.MAX_LOG_LINE).toBe(MAX_LOG_LINE);
      const differ: string[] = [];
      for (const n of [...CODE_POINTS, ...SURROGATES]) {
        const s = ch(n);
        const pairs: [string, unknown, unknown][] = [
          ["badChar", c.badChar(n), badChar(n)],
          ["logLine", c.logLine(`a${s}b`), logLine(`a${s}b`)],
          ["keepInvisible", c.logLine(`a${s}b`, { keepInvisible: true }), logLine(`a${s}b`, { keepInvisible: true })],
          ["safeJson", c.safeJson(`a${s}b`), safeJson(`a${s}b`)],
          ["cleanText", t.cleanText(`a${s}b`), cleanText(`a${s}b`)],
          ["hasBadChars", t.hasBadChars(s), hasBadChars(s)],
        ];
        for (const [name, a, b] of pairs)
          if (a !== b) differ.push(`U+${hex(n)} ${name}: r2 ${JSON.stringify(a)} r3 ${JSON.stringify(b)}`);
      }
      expect(differ.slice(0, 20)).toEqual([]);
    },
    T,
  );

  it("[nested] the strings round 2 attacked, the cut boundary and JSON values: same bytes as round 2", async () => {
    const { c, t } = await round2();
    const differ: string[] = [];
    for (const s of sanitiserCorpus()) {
      for (const o of [{}, { keepInvisible: true }]) {
        if (c.logLine(s, o) !== logLine(s, o))
          differ.push(`logLine ${JSON.stringify(o)} ${JSON.stringify(s.slice(0, 40))}`);
      }
      if (c.safeJson(s) !== safeJson(s)) differ.push(`safeJson ${JSON.stringify(s.slice(0, 40))}`);
      if (t.cleanText(s) !== cleanText(s)) differ.push(`cleanText ${JSON.stringify(s.slice(0, 40))}`);
    }
    const values: unknown[] = [
      undefined,
      null,
      0,
      -1.5,
      true,
      [],
      {},
      { [`k${ch(0x2028)}`]: [`v${ch(0x202e)}`, { n: `${ESC}[0m`, z: ch(0xd800) }] },
      [`${ch(0x7f)}`, `${ch(0x9f)}`, `${ch(0xad)}`, "plain", `${BS}u2028`],
    ];
    for (const v of values) if (c.safeJson(v) !== safeJson(v)) differ.push(`safeJson value ${String(v)}`);
    expect(differ).toEqual([]);
    // the probes are not trivial: round 3 really changes these strings
    expect(logLine(`(x)FORGED${ESC}[2K`)).toBe("(x)FORGED<U+001B>[2K");
    expect(logLine(`k${ESC}${"z".repeat(100_000)}`)).toMatch(/ \.\.\.\[cut: the text was 100002 characters\]$/);
  });
});

// ------------------------------------------------------------------ a copy without scripts/, src/, tests/

const RESULT_HELLO = `result: {"title":"T","bullets":["a"],"tone":"plain"}`;

describe("T31 v3 [missing] a package copy with no scripts/, src/ or tests/ runs as v0-lang's did", () => {
  let sb: Sandbox;
  beforeAll(() => {
    assertFresh();
    sb = makeSandbox();
    sb.write("fx-hello/Summarizer.init.json", "[[]]\n");
    sb.write("fx-hello/Summarizer.summarize.json", '[[{"structured":{"title":"T","bullets":["a"],"tone":"plain"}}]]\n');
    sb.write("doc.md", "doc\n");
  }, T);
  afterAll(() => {
    killAll();
    sb?.cleanup();
  }, 60_000);

  it("[missing] the copy holds no scripts/, src/, tests/ or reference/", () => {
    for (const gone of ["scripts", "src", "tests", "reference"])
      expect(existsSync(join(sb.root, gone)), gone).toBe(false);
    expect(existsSync(join(sb.root, "dist", "char-class.js"))).toBe(true);
  });

  for (const ex of ["examples/hello.ult", "examples/reviewers.ult", "examples/sdlc/sdlc.ult"]) {
    it(
      `[consumer] check and build ${ex}: exit 0 each, one line, nothing on stderr (v0-lang: 0 and 0)`,
      async () => {
        const c = await sb.run(["check", ex]);
        expect(c.code, c.all).toBe(0);
        expect(c.stdout).toBe(`ok: ${join(sb.root, ...ex.split("/"))}\n`);
        expect(c.stderr).toBe("");
        const b = await sb.run(["build", ex]);
        expect(b.code, b.all).toBe(0);
        expect(b.stdout).toBe(`built: ${join(sb.root, ".ultron", "build")}\n`);
        expect(b.stderr).toBe("");
      },
      T,
    );
  }

  it(
    "[consumer] hello `run --driver fake` without reference/: exit 1 on facts.yaml only (as v0-lang), no module error",
    async () => {
      const r = await sb.run([
        "run",
        "examples/hello.ult",
        "--arg",
        "file=file:///doc.md",
        "--driver",
        "fake",
        "--fixtures",
        "fx-hello",
      ]);
      expect(r.all).not.toMatch(/ERR_MODULE_NOT_FOUND|Cannot find module|lint-chars/);
      expect(r.code, r.all).toBe(1);
      expect(r.all).toMatch(/ENOENT[^\n]*reference[/\\]facts\.yaml/);
    },
    T,
  );

  it(
    "[consumer] with reference/ added: hello and the sdlc `pass` fixtures run to exit 0 with the v0-lang results",
    async () => {
      cpSync(join(REPO, "reference"), join(sb.root, "reference"), { recursive: true });
      for (const d of ["fixtures", "toy-repo"])
        cpSync(join(REPO, "examples", "sdlc", d), join(sb.root, "examples", "sdlc", d), {
          recursive: true,
          filter: (s) => !s.split(sep).includes("node_modules"),
        });
      const h = await sb.run([
        "run",
        "examples/hello.ult",
        "--arg",
        "file=file:///doc.md",
        "--driver",
        "fake",
        "--fixtures",
        "fx-hello",
      ]);
      expect(h.code, h.all).toBe(0);
      expect(h.stdout).toMatch(/^run: r-\S+\n/);
      expect(h.stdout.split("\n")).toContain(RESULT_HELLO);
      const s = await sb.run([
        "run",
        "examples/sdlc/sdlc.ult",
        "--arg",
        "idea=Add a slugify() helper",
        "--arg",
        "repo=examples/sdlc/toy-repo",
        "--driver",
        "fake",
        "--fixtures",
        "examples/sdlc/fixtures/pass",
        "--bind",
        "Gate=AutoGate",
        "--bind",
        "Escalator=FileEscalator",
      ]);
      expect(s.code, s.all).toBe(0);
      expect(s.stdout).toMatch(/^result: "ult:\/\/Decomposer\/o-[0-9a-f]+\/public\/tasks\.md"$/m);
      expect(s.all).not.toMatch(/ERR_MODULE_NOT_FOUND|lint-chars/);
    },
    T,
  );

  it(
    "[toctou] a stale copy missing dist/char-class.js fails loudly (exit 1, names the file), never a silent ok",
    async () => {
      const f = join(sb.root, "dist", "char-class.js");
      const away = `${f}.away`;
      renameSync(f, away);
      try {
        const r = await sb.run(["check", "examples/hello.ult"]);
        expect(r.code).not.toBe(0);
        expect(r.stdout).not.toMatch(/^ok:/m);
        expect(r.stderr).toMatch(/ERR_MODULE_NOT_FOUND[^\n]*char-class\.js/);
        // the freshness rule this file uses catches it; T29's assertBuilt does not look at .js sources
        expect(staleJs(SRC, join(sb.root, "dist"))).toEqual(["src/char-class.js"]);
      } finally {
        renameSync(away, f);
      }
    },
    T,
  );
});

// ------------------------------------------------------------------ over-refusal: the tools accept the new file

describe("T31 v3 [over-refusal] Biome and tsc accept src/char-class.js, and tsc really checks it", () => {
  it(
    "[over-refusal] Biome checks src/char-class.js, src/chars.ts and scripts/lint-chars.mjs clean",
    () => {
      const biome = join(REPO, "node_modules", "@biomejs", "biome", "bin", "biome");
      const r = spawnSync(
        process.execPath,
        [biome, "check", "src/char-class.js", "src/chars.ts", "scripts/lint-chars.mjs"],
        {
          cwd: REPO,
          encoding: "utf8",
          timeout: 60_000,
          windowsHide: true,
        },
      );
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(`${r.stdout}${r.stderr}`).toMatch(/Checked 3 files/);
    },
    T,
  );

  function checkProgram(roots: string[]): string[] {
    const cfg = ts.getParsedCommandLineOfConfigFile(
      join(REPO, "tsconfig.check.json"),
      {},
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: (d) => {
          throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
        },
      },
    );
    if (cfg === undefined) throw new Error("tsconfig.check.json did not parse");
    const program = ts.createProgram(roots, cfg.options);
    return ts
      .getPreEmitDiagnostics(program)
      .map(
        (d) =>
          `${d.file ? posix(relative(REPO, d.file.fileName)) : "?"}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`,
      );
  }

  it(
    "[over-refusal] tsc with tsconfig.check.json: no diagnostic for char-class.js, chars.ts and the lint declaration",
    () => {
      expect(
        checkProgram([join(SRC, "char-class.js"), join(SRC, "chars.ts"), join(REPO, "scripts", "lint-chars.d.mts")]),
      ).toEqual([]);
    },
    T,
  );

  it(
    "[wrong type] the same tsc setup reports a planted type error in a copy of char-class.js (// @ts-check has teeth)",
    () => {
      const copy = put(
        "tscheck/char-class.js",
        `${readFileSync(join(SRC, "char-class.js"), "utf8")}\nclassify("not a number");\n`,
      );
      const diags = checkProgram([copy]);
      expect(
        diags.some((d) => /not assignable to parameter of type 'number'/.test(d)),
        diags.join("\n"),
      ).toBe(true);
    },
    T,
  );
});
