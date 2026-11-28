// T34 acceptance helpers (not a test file). Written by the independent tester before any T34 code exists.
// Developers never edit tests/acceptance/T34/.
//
// What is here:
//   - npm as a child process (`npm pack --dry-run --json`, a real `npm pack`, `npm install <tgz> --prefix`), run with
//     an empty user config (no login, no token, never the owner's own .npmrc) and the public registry;
//   - a reader for the packed .tgz (gzip + tar headers, pax paths), so the tarball itself is listed with its modes;
//   - the expected file set of the package, computed from the checkout (dist/ built from src/, the tracked files of
//     std/ and reference/, README.md, package.json);
//   - the "reads from its own location" guard: every path a built module builds from `import.meta` (or
//     `__dirname`) is evaluated from the syntax tree and must land in dist/, std/, reference/ or node_modules/ of
//     the package; anything it cannot evaluate is a finding too.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import ts from "typescript";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const IS_WIN = process.platform === "win32";
export const posix = (p: string) => p.split(sep).join("/");

// ------------------------------------------------------------------ package.json

export interface Pkg {
  name?: unknown;
  version?: unknown;
  private?: unknown;
  type?: unknown;
  license?: unknown;
  files?: unknown;
  bin?: unknown;
  engines?: unknown;
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
}

export function readPkg(root = REPO): Pkg {
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Pkg;
}

/** The package's name as package.json gives it today (T34 never renames it; T37 is the owner's). */
export function pkgName(): string {
  const n = readPkg().name;
  if (typeof n !== "string" || n === "") throw new Error("package.json has no name");
  return n;
}

// ------------------------------------------------------------------ files on disk

export function filesUnder(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) filesUnder(full, out);
    else if (e.isFile()) out.push(full);
  }
  return out;
}

/** Tracked files of the checkout under `paths` (posix, relative to the repo root). */
export function gitFiles(...paths: string[]): string[] {
  const r = spawnSync("git", ["-C", REPO, "ls-files", "-z", "--", ...paths], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ls-files failed: ${r.stderr}`);
  return r.stdout
    .split("\0")
    .filter((s) => s !== "")
    .sort();
}

/** The source twin of a dist/ file: `dist/a/b.js|.d.ts|.js.map` -> `src/a/b.ts` or `src/a/b.js`. */
export function sourceTwins(distRel: string): string[] {
  const base = distRel.replace(/^dist\//, "src/").replace(/(\.d\.ts|\.js\.map|\.js)$/, "");
  return [`${base}.ts`, `${base}.js`];
}

/** dist/ files (posix, `dist/...`) that have a source twin in src/: what a build from today's src/ produces. */
export function builtDistFiles(): { built: string[]; orphans: string[] } {
  const built: string[] = [];
  const orphans: string[] = [];
  for (const f of filesUnder(join(REPO, "dist"))) {
    const rel = posix(relative(REPO, f));
    if (sourceTwins(rel).some((s) => existsSync(join(REPO, ...s.split("/"))))) built.push(rel);
    else orphans.push(rel);
  }
  return { built: built.sort(), orphans: orphans.sort() };
}

/** A license file at the repo root (none today: the owner has not chosen one). */
export function licenseFiles(): string[] {
  return readdirSync(REPO).filter((n) => /^(licen[cs]e|copying)(\.[a-z]+)?$/i.test(n));
}

/**
 * The exact file set the package must ship. `examples/` is the one open choice (tasks.md lists dist, std,
 * reference and README.md; T36 and T39 speak of "a shipped example"): either no examples/ file at all, or exactly
 * the tracked example files (never a run folder `.agents/`, `.ultron/` or a `node_modules/` inside them).
 */
export function expectedFiles(): { core: string[]; examples: string[] } {
  const core = [
    ...builtDistFiles().built,
    ...gitFiles("std"),
    ...gitFiles("reference"),
    "README.md",
    // T36: INSTALL.md ships, owner-approved wave 15 merge
    "INSTALL.md",
    "package.json",
    ...licenseFiles(),
  ];
  return { core: [...new Set(core)].sort(), examples: gitFiles("examples") };
}

// ------------------------------------------------------------------ child processes

export interface ProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
  all: string;
  timedOut: boolean;
}

const live = new Set<ChildProcess>();

export function killAll(): void {
  for (const c of live) {
    try {
      c.kill("SIGKILL");
    } catch {
      /* gone */
    }
  }
  live.clear();
}

export function runProc(
  cmd: string,
  args: string[],
  o: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; input?: string; shell?: boolean; verbatim?: boolean },
): Promise<ProcResult> {
  return new Promise((done, reject) => {
    const child = spawn(cmd, args, {
      cwd: o.cwd,
      env: o.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(o.shell ? { shell: true } : {}),
      ...(o.verbatim ? { windowsVerbatimArguments: true } : {}),
    });
    live.add(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.on("data", (d: string) => {
      stderr += d;
    });
    child.stdin.on("error", () => {});
    const timer = setTimeout(() => {
      timedOut = true;
      if (IS_WIN && child.pid !== undefined) {
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      }
      child.kill("SIGKILL");
    }, o.timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      live.delete(child);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      live.delete(child);
      done({ code, stdout, stderr, all: stdout + stderr, timedOut });
    });
    if (o.input !== undefined) child.stdin.write(o.input);
    child.stdin.end();
  });
}

/** Where npm's own entry script is, so npm runs under this node with no shell; undefined when not found. */
function npmCli(): string | undefined {
  const exe = dirname(process.execPath);
  const candidates = [
    join(exe, "node_modules", "npm", "bin", "npm-cli.js"),
    join(exe, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    process.env.npm_execpath ?? "",
  ];
  return candidates.find((c) => c.endsWith("npm-cli.js") && existsSync(c));
}

/**
 * The env for npm: the host env minus every inherited `npm_*` setting (vitest under npx passes some), minus any
 * ANTHROPIC_* / CLAUDE* variable; an EMPTY user config (so no login or token of the owner is read or used) and the
 * public registry.
 */
export function npmEnv(emptyUserConfig: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^npm_/i.test(k) || /^(ANTHROPIC|CLAUDE)/i.test(k)) continue;
    env[k] = v;
  }
  env.npm_config_userconfig = emptyUserConfig;
  env.npm_config_registry = "https://registry.npmjs.org/";
  env.npm_config_update_notifier = "false";
  env.npm_config_fund = "false";
  env.npm_config_audit = "false";
  env.npm_config_loglevel = "warn";
  return env;
}

export function npm(args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<ProcResult> {
  const cli = npmCli();
  if (cli !== undefined) return runProc(process.execPath, [cli, ...args], { cwd, env, timeoutMs });
  return runProc(IS_WIN ? "npm.cmd" : "npm", args, { cwd, env, timeoutMs, shell: IS_WIN });
}

export interface PackFile {
  path: string;
  size: number;
  mode: number;
}

export interface PackInfo {
  name: string;
  version: string;
  size: number;
  unpackedSize: number;
  shasum: string;
  filename: string;
  files: PackFile[];
  entryCount: number;
}

/** The JSON npm prints for `pack --json` (the array starts at the first `[` on stdout). */
export function parsePackJson(r: ProcResult): PackInfo {
  const at = r.stdout.indexOf("[");
  if (r.code !== 0 || at < 0) throw new Error(`npm pack failed (exit ${r.code}):\n${r.all}`);
  const arr = JSON.parse(r.stdout.slice(at)) as PackInfo[];
  const first = arr[0];
  if (!first) throw new Error(`npm pack printed no package:\n${r.all}`);
  return first;
}

/** `npm pack --dry-run --json --ignore-scripts` in the checkout: nothing is written, nothing is published. */
export async function packDryRun(env: NodeJS.ProcessEnv): Promise<PackInfo> {
  return parsePackJson(await npm(["pack", "--dry-run", "--json", "--ignore-scripts"], REPO, env, 180_000));
}

/** A real `npm pack` of the checkout into `dest` (scripts not run: dist/ must already be fresh). */
export async function packInto(dest: string, env: NodeJS.ProcessEnv): Promise<{ info: PackInfo; tgz: string }> {
  mkdirSync(dest, { recursive: true });
  const info = parsePackJson(
    await npm(["pack", "--json", "--ignore-scripts", "--pack-destination", dest], REPO, env, 180_000),
  );
  return { info, tgz: join(dest, info.filename) };
}

/** True when the public registry answers `npm ping` (no login is used). */
export async function registryReachable(env: NodeJS.ProcessEnv, cwd: string): Promise<boolean> {
  try {
    const r = await npm(["ping", "--registry", "https://registry.npmjs.org/"], cwd, env, 45_000);
    return r.code === 0;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ the tarball

export interface TarEntry {
  /** Path inside the archive, `package/...`. */
  path: string;
  mode: number;
  size: number;
  /** Tar type flag: "0" a file, "5" a dir, "2" a symlink, ... */
  type: string;
}

function cstr(b: Buffer, from: number, to: number): string {
  const s = b.subarray(from, to);
  const z = s.indexOf(0);
  return s.subarray(0, z < 0 ? s.length : z).toString("utf8");
}

function paxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp < 0) break;
    const n = Number(data.subarray(i, sp).toString("utf8"));
    if (!Number.isFinite(n) || n <= 0) break;
    const rec = data.subarray(sp + 1, i + n - 1).toString("utf8");
    const eq = rec.indexOf("=");
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += n;
  }
  return out;
}

/** Every entry of a .tgz, read from its tar headers (ustar prefix, pax `path`, GNU long names). */
export function readTgz(file: string): TarEntry[] {
  const buf = gunzipSync(readFileSync(file));
  const out: TarEntry[] = [];
  let off = 0;
  let pax: Record<string, string> = {};
  let longName: string | undefined;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const name = cstr(h, 0, 100);
    const mode = Number.parseInt(cstr(h, 100, 108).trim() || "0", 8);
    const size = Number.parseInt(cstr(h, 124, 136).trim() || "0", 8);
    const type = cstr(h, 156, 157) || "0";
    const prefix = cstr(h, 257, 263).startsWith("ustar") ? cstr(h, 345, 500) : "";
    const start = off + 512;
    const data = buf.subarray(start, start + size);
    off = start + Math.ceil(size / 512) * 512;
    if (type === "x") {
      pax = paxRecords(data);
      continue;
    }
    if (type === "g") continue;
    if (type === "L") {
      longName = data.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    const path = pax.path ?? longName ?? (prefix !== "" ? `${prefix}/${name}` : name);
    out.push({ path, mode, size: pax.size !== undefined ? Number(pax.size) : size, type });
    pax = {};
    longName = undefined;
  }
  return out;
}

/** The names the system `tar` lists for a .tgz, or undefined when there is no `tar` program. */
export function systemTarNames(file: string): string[] | undefined {
  const r = spawnSync("tar", ["-tzf", file], { encoding: "utf8", windowsHide: true, timeout: 60_000 });
  if (r.error !== undefined || r.status !== 0) return undefined;
  return r.stdout
    .split(/\r?\n/)
    .filter((l) => l !== "")
    .sort();
}

// ------------------------------------------------------------------ what the package may not ship

/** Why `rel` (a packed path, posix, no `package/`) must not be in the tarball; undefined when it may be. */
export function forbiddenReason(rel: string): string | undefined {
  const segs = rel.split("/");
  const top = segs[0] ?? "";
  const name = segs[segs.length - 1] ?? "";
  const topDirs: Record<string, string> = {
    src: "sources (dist/ is what runs)",
    tests: "the test suite",
    scripts: "dev scripts (nothing in dist/ needs them after T31 round 3)",
    sdlc: "the SDLC records",
    docs: "untracked docs",
    node_modules: "dependencies are installed, not shipped",
    ".agents": "a run's instance folders",
    ".ultron": "a run's build and run records",
    ".t24-build": "T24 build copies",
    ".claude": "Claude Code settings",
    ".git": "git metadata",
  };
  if (segs.length > 1 && Object.hasOwn(topDirs, top)) return `${top}/: ${topDirs[top]}`;
  if (segs.some((s) => s === ".agents" || s === ".ultron" || s === "node_modules")) {
    return "a run folder or node_modules inside a shipped folder";
  }
  if (segs.length === 1) {
    const rootFiles = [
      "CLAUDE.md",
      "biome.json",
      "tsconfig.json",
      "tsconfig.check.json",
      "vitest.config.ts",
      "langium-config.json",
      "package-lock.json",
      ".mcp.json",
      ".npmrc",
    ];
    if (rootFiles.includes(name)) return "a dev config or agent note";
    if (/^\.git/.test(name)) return "git config";
  }
  if (/\.local\.md$/i.test(name)) return "a local note (*.local.md)";
  if (/^ultron-demo/i.test(name)) return "a demo scratch file";
  if (/\.(png|jpe?g|gif|webp|bmp|ico|pdf)$/i.test(name)) return "an image or PDF";
  if (/\.(log|tgz)$/i.test(name)) return "a log or a packed tarball";
  if (/^\.env/i.test(name)) return "an env file";
  return undefined;
}

// ------------------------------------------------------------------ imports of the built code

const isRelative = (spec: string) => spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../");
const isPathLike = (spec: string) => isRelative(spec) || isAbsolute(spec) || /^file:/i.test(spec);
export const isBuiltin = (spec: string) => spec.startsWith("node:") || builtinModules.includes(spec);
export const packageOf = (spec: string) =>
  spec
    .split("/")
    .slice(0, spec.startsWith("@") ? 2 : 1)
    .join("/");

function parseJs(file: string, text: string): ts.SourceFile {
  const kind = file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  return ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, kind);
}

/** Module specifiers written as strings in `text`, and the count of computed `import()` / `require()` targets. */
export function specifiersOf(file: string, text: string): { specs: string[]; computed: number } {
  const out = { specs: [] as string[], computed: 0 };
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      if (n.moduleSpecifier !== undefined && ts.isStringLiteralLike(n.moduleSpecifier))
        out.specs.push(n.moduleSpecifier.text);
    } else if (ts.isCallExpression(n)) {
      const c = n.expression;
      if (c.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(c) && c.text === "require")) {
        const a = n.arguments[0];
        if (a !== undefined && ts.isStringLiteralLike(a)) out.specs.push(a.text);
        else out.computed++;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(parseJs(file, text));
  return out;
}

/** Bare package names imported by the built .js files under `distDir` (built-ins left out), with an importer each. */
export function bareImports(distDir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of filesUnder(distDir).filter((x) => x.endsWith(".js"))) {
    for (const s of specifiersOf(f, readFileSync(f, "utf8")).specs) {
      if (isPathLike(s) || isBuiltin(s)) continue;
      const name = packageOf(s);
      if (!out.has(name)) out.set(name, posix(relative(distDir, f)));
    }
  }
  return out;
}

// ------------------------------------------------------------------ the "reads from its own location" guard

/** The package folders a built module may read from or import. */
export const ALLOWED_TOPS = ["dist", "std", "reference", "node_modules"] as const;

type Val = { kind: "path" | "url" | "str"; value: string };

const PATH_CALLS = new Set(["fileURLToPath", "dirname", "join", "resolve", "normalize"]);
const FS_READS = new Set([
  "readFileSync",
  "readFile",
  "existsSync",
  "statSync",
  "lstatSync",
  "readdirSync",
  "readdir",
  "createReadStream",
  "openSync",
  "realpathSync",
  "accessSync",
]);

const calleeName = (e: ts.Expression): string | undefined =>
  ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : undefined;

const isImportMeta = (n: ts.Node): n is ts.MetaProperty =>
  ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword && n.name.text === "meta";

const isUrlCtor = (n: ts.NewExpression) => ts.isIdentifier(n.expression) && n.expression.text === "URL";

/**
 * Every finding of one built module: a path built from its own location that leaves dist/, std/, reference/ or
 * node_modules/ of `pkgRoot` (or cannot be worked out), a relative import that leaves dist/, a computed import, a
 * `createRequire`, a cwd-relative read of a literal path. `targets` lists each path that was worked out (posix,
 * relative to `pkgRoot`), so a caller can also check the package ships it.
 */
export function locationUses(file: string, text: string, pkgRoot: string): { problems: string[]; targets: string[] } {
  const sf = parseJs(file, text);
  const from = posix(relative(pkgRoot, file));
  const problems: string[] = [];
  const targets: string[] = [];
  const consts = new Map<string, ts.Expression>();
  const anchors: ts.Node[] = [];
  const idents: ts.Identifier[] = [];

  const collect = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined) {
      consts.set(n.name.text, n.initializer);
    }
    if (isImportMeta(n)) anchors.push(n);
    if (ts.isIdentifier(n)) {
      idents.push(n);
      const p = n.parent;
      const isPropName = p !== undefined && ts.isPropertyAccessExpression(p) && p.name === n;
      if ((n.text === "__dirname" || n.text === "__filename") && !isPropName) anchors.push(n);
    }
    if (ts.isCallExpression(n)) {
      const name = calleeName(n.expression);
      if (name === "createRequire") problems.push(`${from}: createRequire (its require() targets cannot be checked)`);
      const a = n.arguments[0];
      if (name !== undefined && FS_READS.has(name) && a !== undefined && ts.isStringLiteralLike(a)) {
        if (!isAbsolute(a.text)) problems.push(`${from}: ${name}(${JSON.stringify(a.text)}) reads from the cwd`);
      }
    }
    ts.forEachChild(n, collect);
  };
  collect(sf);

  const evalNode = (n: ts.Expression, seen: Set<string>): Val | undefined => {
    if (ts.isParenthesizedExpression(n)) return evalNode(n.expression, seen);
    if (ts.isStringLiteralLike(n)) return { kind: "str", value: n.text };
    if (ts.isPropertyAccessExpression(n) && isImportMeta(n.expression)) {
      if (n.name.text === "url") return { kind: "url", value: file };
      if (n.name.text === "filename") return { kind: "path", value: file };
      if (n.name.text === "dirname") return { kind: "path", value: dirname(file) };
      return undefined;
    }
    if (ts.isIdentifier(n)) {
      if (n.text === "__dirname") return { kind: "path", value: dirname(file) };
      if (n.text === "__filename") return { kind: "path", value: file };
      const init = consts.get(n.text);
      if (init === undefined || seen.has(n.text)) return undefined;
      return evalNode(init, new Set([...seen, n.text]));
    }
    if (ts.isNewExpression(n) && isUrlCtor(n)) {
      const [a, b] = n.arguments ?? [];
      if (a === undefined || b === undefined) return undefined;
      const rel = evalNode(a, seen);
      const base = evalNode(b, seen);
      if (rel?.kind !== "str" || base === undefined || base.kind === "str") return undefined;
      return { kind: "url", value: resolve(dirname(base.value), rel.value) };
    }
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      if (ts.isPropertyAccessExpression(callee) && isImportMeta(callee.expression) && callee.name.text === "resolve") {
        const a = n.arguments[0];
        const v = a === undefined ? undefined : evalNode(a, seen);
        if (v?.kind !== "str" || !isRelative(v.value)) return undefined;
        return { kind: "url", value: resolve(dirname(file), v.value) };
      }
      const name = calleeName(callee);
      if (name === undefined || !PATH_CALLS.has(name)) return undefined;
      const args = n.arguments.map((a) => evalNode(a, seen));
      if (args.some((a) => a === undefined) || args.length === 0) return undefined;
      const [first, ...rest] = args as Val[];
      if (first === undefined) return undefined;
      if (name === "fileURLToPath") return first.kind === "url" ? { kind: "path", value: first.value } : undefined;
      if (first.kind !== "path") return undefined;
      if (name === "dirname") return { kind: "path", value: dirname(first.value) };
      if (name === "normalize") return { kind: "path", value: resolve(first.value) };
      if (rest.some((r) => r.kind !== "str")) return undefined;
      return { kind: "path", value: resolve(first.value, ...rest.map((r) => r.value)) };
    }
    return undefined;
  };

  /** Climbs from an anchor through the path-building calls that take it, to the largest such expression. */
  const climb = (start: ts.Node): ts.Node => {
    let cur = start;
    for (;;) {
      const p = cur.parent;
      if (p === undefined) return cur;
      if (ts.isParenthesizedExpression(p)) cur = p;
      else if (ts.isPropertyAccessExpression(p) && p.expression === cur && isImportMeta(cur)) cur = p;
      else if (ts.isCallExpression(p) && p.expression === cur && ts.isPropertyAccessExpression(cur)) {
        if (isImportMeta(cur.expression) && cur.name.text === "resolve") cur = p;
        else return cur;
      } else if (ts.isCallExpression(p) && (p.arguments as readonly ts.Node[]).includes(cur)) {
        const name = calleeName(p.expression);
        if (name !== undefined && PATH_CALLS.has(name)) cur = p;
        else return cur;
      } else if (
        ts.isNewExpression(p) &&
        isUrlCtor(p) &&
        (p.arguments as readonly ts.Node[] | undefined)?.includes(cur)
      )
        cur = p;
      else return cur;
    }
  };

  const isExported = (d: ts.VariableDeclaration): boolean => {
    const stmt = d.parent?.parent;
    return (
      stmt !== undefined &&
      ts.isVariableStatement(stmt) &&
      (stmt.modifiers ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    );
  };

  const check = (expr: ts.Node, what: string) => {
    const v = ts.isExpression(expr) ? evalNode(expr, new Set()) : undefined;
    const line = sf.getLineAndCharacterOfPosition(expr.getStart(sf)).line + 1;
    const at = `${from}:${line}`;
    if (v === undefined || v.kind === "str") {
      problems.push(`${at}: ${what} is built from its own location but cannot be worked out: ${expr.getText(sf)}`);
      return;
    }
    const rel = relative(pkgRoot, v.value);
    const top = posix(rel).split("/")[0] ?? "";
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || !(ALLOWED_TOPS as readonly string[]).includes(top)) {
      problems.push(
        `${at}: ${what} names ${rel === "" ? "the package root" : posix(rel)}, outside dist/ std/ reference/`,
      );
      return;
    }
    targets.push(posix(rel));
  };

  const visitedVars = new Set<string>();
  const follow = (node: ts.Node, what: string): void => {
    const top = climb(node);
    // `import.meta.main` style flags are not paths.
    if (ts.isPropertyAccessExpression(top) && isImportMeta(top.expression) && ["main", "env"].includes(top.name.text))
      return;
    const p = top.parent;
    if (p !== undefined && ts.isVariableDeclaration(p) && p.initializer === top && ts.isIdentifier(p.name)) {
      const name = p.name.text;
      if (visitedVars.has(name)) return;
      visitedVars.add(name);
      if (isExported(p)) check(top, `exported ${name}`);
      for (const id of idents) {
        if (id.text !== name || id === p.name) continue;
        const ip = id.parent;
        if (ip !== undefined && ts.isPropertyAccessExpression(ip) && ip.name === id) continue;
        follow(id, name);
      }
      return;
    }
    check(top, what);
  };
  for (const a of anchors) follow(a, ts.isIdentifier(a) ? a.text : "import.meta");

  // Relative imports stay inside dist/; computed ones cannot be checked.
  const specs = specifiersOf(file, text);
  if (specs.computed > 0) problems.push(`${from}: ${specs.computed} import()/require() call(s) with a computed target`);
  for (const s of specs.specs) {
    if (!isPathLike(s)) continue;
    if (!isRelative(s)) {
      problems.push(`${from} -> ${s} (not a relative path)`);
      continue;
    }
    const rel = posix(relative(join(pkgRoot, "dist"), resolve(dirname(file), s)));
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) problems.push(`${from} -> ${s} (outside dist/)`);
  }
  return { problems, targets };
}

/** `locationUses` over every built .js file of a package root. */
export function guardPackage(pkgRoot: string): { problems: string[]; targets: string[] } {
  const problems: string[] = [];
  const targets = new Set<string>();
  for (const f of filesUnder(join(pkgRoot, "dist")).filter((x) => x.endsWith(".js"))) {
    const r = locationUses(f, readFileSync(f, "utf8"), pkgRoot);
    problems.push(...r.problems);
    for (const t of r.targets) targets.add(t);
  }
  return { problems: problems.sort(), targets: [...targets].sort() };
}

// ------------------------------------------------------------------ child env for the installed CLI

const KEEP_ENV = ["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP", "OS"];

/** A child env from scratch: OS basics, a fake empty home, no ANTHROPIC_* / CLAUDE* / npm_* variables. */
export function cliEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of KEEP_ENV) {
    const key = Object.keys(process.env).find((x) => x.toLowerCase() === k.toLowerCase());
    if (key !== undefined && process.env[key] !== undefined) env[k] = process.env[key];
  }
  mkdirSync(join(home, ".claude"), { recursive: true });
  env.HOME = home;
  env.USERPROFILE = home;
  env.APPDATA = join(home, "AppData", "Roaming");
  env.LOCALAPPDATA = join(home, "AppData", "Local");
  env.CLAUDE_CONFIG_DIR = join(home, ".claude");
  env.NO_COLOR = "1";
  return env;
}

export function writeAt(abs: string, text: string): string {
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text, "utf8");
  return abs;
}

export function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Lines of a stack trace (`    at f (file:...)`) or Node's internal frames. */
export const STACK = /^\s+at .+\(|^\s+at (file|node):|node:internal\//m;
