#!/usr/bin/env node
// pack-files: the pack rule of this package (T34 round 2).
//
// A tarball holds exactly: the files `git ls-files` lists under std/, reference/ and examples/, the fresh build of
// dist/, README.md and package.json, and the tracked root extras: INSTALL.md (T36) and a root license file once
// there is one. Never an untracked file.
//
//   node scripts/pack-files.mjs write                  rewrite package.json `files` from git   (npm run pack:files)
//   node scripts/pack-files.mjs check                  the list equals git, and what npm would pack equals the
//                                                      expected set; no build                  (npm run pack:check)
//   node scripts/pack-files.mjs prepack npm run build  the list check, a fresh dist/ (the old one comes back when
//                                                      the build fails), then the pack-list check       (prepack)
//
// Why a list of files and not folders: npm ships everything inside a folder entry, tracked or not. Why the second
// check: npm adds root files named readme*, licen[cs]e*, copying* by itself and never ships some names, whatever
// `files` says; only the real pack list shows that.
//
// Everything is written to stderr: `npm pack --json` must print only JSON on stdout. Only Node built-ins are
// imported, and the package root is this file's parent folder, so a copy of the package can run it as it is.

import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Folders whose tracked files ship. */
export const SHIPPED_DIRS = ["std", "reference", "examples"];
/** The build output: the one folder entry of `files`. */
export const BUILD_DIR = "dist";
export const README = "README.md";
/** Where `prepack` keeps the old dist/ while the build runs (gitignored). */
export const BACKUP_DIR = ".dist-prepack-backup";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** Root files npm packs by itself when they exist; a tracked one is listed, an untracked one refuses the pack. */
const ROOT_LICENSE = /^(licen[cs]e|copying)(\.[^/]*)?$/i;
/** Root documents that ship when git tracks them (T36: the install guide). npm never adds these by itself. */
export const ROOT_DOCS = ["INSTALL.md"];
/** A root file that ships when git tracks it: a license file or a ROOT_DOCS entry. */
const isRootExtra = (name) => ROOT_LICENSE.test(name) || ROOT_DOCS.includes(name);
/** npm reads `files` entries as patterns, so a name with one of these would match other files. */
const GLOB = /[*?[\]{}\\]|[+@!]\(/;
const MAX_NAMES = 20;

const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const names = (list) =>
  list.length <= MAX_NAMES
    ? list.join(", ")
    : `${list.slice(0, MAX_NAMES).join(", ")}, and ${list.length - MAX_NAMES} more`;
const dirsText = SHIPPED_DIRS.map((d) => `${d}/`).join(", ");

function git(root, args) {
  const r = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
  });
  return r.error === undefined && r.status === 0 ? r.stdout : undefined;
}

/**
 * What git tracks of the package at `root`: the files under the shipped folders (posix paths, sorted), tracked
 * root extras (license files, INSTALL.md), and tracked entries that cannot ship. `git: false` when git cannot be asked: no git, no
 * work tree, or `root` is not the top of the work tree that tracks its package.json (a copy inside another repo).
 */
export function trackedFiles(root) {
  const prefix = git(root, ["rev-parse", "--show-prefix"]);
  if (prefix === undefined) return { git: false, why: "this folder is not a git work tree (or git is not installed)" };
  if (prefix.replace(/\r?\n$/, "") !== "") {
    return { git: false, why: "this folder is inside another git work tree, not at its top" };
  }
  const out = git(root, ["ls-files", "-z", "--stage"]);
  if (out === undefined) return { git: false, why: "git ls-files failed here" };
  /** path -> mode ("100644", "120000" a symlink, "160000" a submodule). */
  const modes = new Map();
  for (const rec of out.split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab >= 0) modes.set(rec.slice(tab + 1), rec.slice(0, 6));
  }
  if (!modes.has("package.json")) return { git: false, why: "git does not track the package.json of this folder" };
  const shipped = [];
  const rootExtras = [];
  const refused = [];
  for (const [path, mode] of modes) {
    const slash = path.indexOf("/");
    if (slash < 0) {
      if (isRootExtra(path)) rootExtras.push(path);
      continue;
    }
    if (!SHIPPED_DIRS.includes(path.slice(0, slash))) continue;
    shipped.push(path);
    if (mode === "120000") refused.push(`${path}: a tracked symlink`);
    else if (mode === "160000") refused.push(`${path}: a submodule`);
    else if (GLOB.test(path)) refused.push(`${path}: a glob character in the name (npm reads \`files\` as patterns)`);
  }
  if (!modes.has(README)) refused.push(`${README}: not tracked`);
  return { git: true, shipped: shipped.sort(byCodeUnit), rootExtras: rootExtras.sort(byCodeUnit), refused };
}

/** The `files` value of package.json for a tracked set. Root entries are written `./name`: a bare name matches at any depth. */
export function filesList(t) {
  return [BUILD_DIR, `./${README}`, ...t.rootExtras.map((f) => `./${f}`), ...t.shipped];
}

/** The committed `files` list read back (used when git cannot be asked): its file entries, and what is not allowed in it. */
function readList(root, files) {
  const shipped = [];
  const rootExtras = [];
  const bad = [];
  if (!Array.isArray(files)) return { shipped, rootExtras, bad: ["`files` is not an array"] };
  for (const f of files) {
    if (typeof f !== "string") {
      bad.push(`${JSON.stringify(f)}: not a string`);
      continue;
    }
    if (f === BUILD_DIR || f === `./${README}`) continue;
    const top = f.split("/")[0] ?? "";
    if (f.startsWith("!") || GLOB.test(f)) bad.push(`${f}: a pattern`);
    else if (f.startsWith("./") && isRootExtra(f.slice(2))) rootExtras.push(f.slice(2));
    else if (!SHIPPED_DIRS.includes(top) || f.length <= top.length + 1) bad.push(`${f}: not a file under ${dirsText}`);
    else if (isFolder(join(root, ...f.split("/")))) bad.push(`${f}: a folder (only ${BUILD_DIR} may be one)`);
    else shipped.push(f);
  }
  for (const need of [BUILD_DIR, `./${README}`]) if (!files.includes(need)) bad.push(`${need}: missing from the list`);
  return { shipped, rootExtras, bad };
}

function isFolder(p) {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** The files of dist/ on disk (posix, `dist/...`). */
function builtFiles(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name), `${rel}/${e.name}`);
      else if (e.isFile()) out.push(`${rel}/${e.name}`);
    }
  };
  if (existsSync(join(root, BUILD_DIR))) walk(join(root, BUILD_DIR), BUILD_DIR);
  return out;
}

/** npm as a child: the npm that started this script when there is one, else the one next to node, else `npm` on PATH. */
function runNpm(root, args, out, env) {
  const exe = dirname(process.execPath);
  const cli = [
    env.npm_execpath ?? "",
    join(exe, "node_modules", "npm", "bin", "npm-cli.js"),
    join(exe, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ].find((c) => /npm-cli\.js$/.test(c) && existsSync(c));
  const win = process.platform === "win32";
  const [cmd, pre, shell] = cli !== undefined ? [process.execPath, [cli], false] : [win ? "npm.cmd" : "npm", [], win];
  return spawnSync(cmd, [...pre, ...args], {
    cwd: root,
    env,
    encoding: "utf8",
    windowsHide: true,
    shell,
    stdio: ["ignore", out, out],
    maxBuffer: 256 * 1024 * 1024,
  });
}

/** The paths `npm pack` would put in the tarball of `root` (scripts off, nothing written), sorted. */
export function packedByNpm(root, env = process.env) {
  const r = runNpm(root, ["pack", "--dry-run", "--json", "--ignore-scripts", "--loglevel=error"], "pipe", env);
  const why = r.error?.message ?? String(r.stderr ?? "").trim();
  if (r.error !== undefined || r.status !== 0) throw new Error(`npm pack --dry-run failed (exit ${r.status}): ${why}`);
  let info;
  try {
    const starts = [r.stdout.indexOf("["), r.stdout.indexOf("{")].filter((i) => i >= 0);
    info = JSON.parse(r.stdout.slice(starts.length === 0 ? 0 : Math.min(...starts)));
  } catch {
    throw new Error(`npm pack --dry-run --json printed no JSON: ${why}`);
  }
  // npm 10 prints an array of packages; npm 12 prints an object keyed by package name.
  const first = Array.isArray(info) ? info[0] : Object.values(info ?? {})[0];
  const files = first?.files;
  if (!Array.isArray(files)) throw new Error("npm pack --dry-run --json listed no files");
  return files.map((f) => String(f.path).split("\\").join("/")).sort(byCodeUnit);
}

/** `{ text }` when the pack list is not the expected set, else its counts. dist/ is compared only when just built. */
function packProblem(root, t, withDist, viaGit, env) {
  const nfc = (s) => s.normalize("NFC");
  const inDist = (p) => p.startsWith(`${BUILD_DIR}/`);
  const built = builtFiles(root);
  const expected = [...t.shipped, ...t.rootExtras, README, "package.json", ...(withDist ? built : [])].map(nfc);
  const actual = packedByNpm(root, env)
    .filter((p) => withDist || !inDist(p))
    .map(nfc);
  const want = new Set(expected);
  const have = new Set(actual);
  const extra = actual.filter((p) => !want.has(p));
  const missing = expected.filter((p) => !have.has(p)).sort(byCodeUnit);
  if (extra.length === 0 && missing.length === 0) return { count: actual.length, built: built.length };
  const not = viaGit ? "not tracked" : "not in the committed list";
  const extras = t.rootExtras.length > 0 ? `, ${t.rootExtras.join(", ")}` : "";
  const lines = [
    `npm would not pack exactly the tracked files of ${dirsText}, the build, ${README}${extras} and package.json.`,
  ];
  if (extra.length > 0) lines.push(`  would ship but is ${not} (${extra.length}): ${names(extra)}`);
  if (missing.length > 0) lines.push(`  tracked or built but would not ship (${missing.length}): ${names(missing)}`);
  lines.push(
    "  Fix: delete or commit the extra files and restore the missing ones (npm adds root readme*, license* and",
    "  copying* files by itself and never ships some names, such as .gitignore or *.orig). Nothing was packed.",
  );
  return { text: lines.join("\n") };
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const remove = (p) => rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

/** Rename a folder, waiting out a short lock (a scanner or an indexer on Windows). */
function move(from, to) {
  for (let i = 0; ; i++) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      if (i >= 9 || !["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"].includes(e.code)) throw e;
      sleep(200);
    }
  }
}

/**
 * Build a fresh dist/ with `npm run <script>`: the old dist/ waits under BACKUP_DIR, so the new one starts empty
 * (no stale output) and the old one comes back when the build fails. Returns the exit code.
 */
function freshBuild(root, script, say, env) {
  const dist = join(root, BUILD_DIR);
  const backup = join(root, BACKUP_DIR);
  if (existsSync(backup)) {
    remove(dist);
    move(backup, dist);
    say(`an earlier pack stopped mid-build; the ${BUILD_DIR}/ it had set aside is back`);
  }
  const had = existsSync(dist);
  if (had) {
    try {
      move(dist, backup);
    } catch (e) {
      say(`cannot set ${BUILD_DIR}/ aside (${e.code ?? e.message}): is a program using it? Nothing was changed.`);
      return 1;
    }
  }
  // A Ctrl-C reaches the build child too; this process must outlive it to put dist/ back.
  const hold = () => {};
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const s of signals) process.on(s, hold);
  let code = 1;
  try {
    // The build's stdout goes to stderr (fd 2): stdout belongs to `npm pack --json`.
    const r = runNpm(root, ["run", script], 2, env);
    if (r.error !== undefined) say(`cannot run npm: ${r.error.message}`);
    code = r.error !== undefined ? 1 : (r.status ?? 1);
    if (code === 0 && !existsSync(dist)) {
      say(`\`npm run ${script}\` made no ${BUILD_DIR}/`);
      code = 1;
    }
  } finally {
    if (code === 0) remove(backup);
    else {
      remove(dist);
      if (had) move(backup, dist);
    }
    for (const s of signals) process.off(s, hold);
  }
  if (code !== 0) {
    const state = had
      ? `${BUILD_DIR}/ is unchanged (the old build is back)`
      : `there was no ${BUILD_DIR}/ before and none is left`;
    say(`the build failed (exit ${code}); ${state}. Nothing was packed.`);
  }
  return code;
}

/** `check` and `prepack`: the list against git, a fresh build when `buildScript` is given, then the pack list. */
function check(root, say, buildScript, env) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const t = trackedFiles(root);
  let set;
  if (t.git) {
    if (t.refused.length > 0) {
      say(`these tracked files cannot ship:\n${t.refused.map((r) => `  ${r}`).join("\n")}`);
      return 1;
    }
    const want = filesList(t);
    const have = Array.isArray(pkg.files) ? pkg.files.map((f) => (typeof f === "string" ? f : JSON.stringify(f))) : [];
    if (!same(have, want)) {
      const notListed = want.filter((f) => !have.includes(f));
      const notTracked = have.filter((f) => !want.includes(f));
      const lines = [`package.json "files" does not match git ls-files of ${dirsText}; nothing was packed.`];
      if (notListed.length > 0) lines.push(`  tracked but not listed (${notListed.length}): ${names(notListed)}`);
      if (notTracked.length > 0) lines.push(`  listed but not tracked (${notTracked.length}): ${names(notTracked)}`);
      if (notListed.length + notTracked.length === 0) lines.push("  the entries are the same but their order differs");
      lines.push("  Fix: run `npm run pack:files` and commit package.json.");
      say(lines.join("\n"));
      return 1;
    }
    set = t;
  } else {
    set = readList(root, pkg.files);
    if (set.bad.length > 0) {
      const lines = ['package.json "files" has entries the pack rule does not allow, so nothing was packed.'];
      lines.push(...set.bad.map((b) => `  ${b}`), "  Fix: in a git checkout, run `npm run pack:files`.");
      say(lines.join("\n"));
      return 1;
    }
    say(`${t.why}: git cannot be asked, so the committed "files" list is trusted`);
  }
  if (buildScript !== undefined) {
    const code = freshBuild(root, buildScript, say, env);
    if (code !== 0) return code;
  } else if (!existsSync(join(root, BUILD_DIR))) {
    say(`note: there is no ${BUILD_DIR}/ (not built); only the tracked files are checked`);
  }
  const p = packProblem(root, set, buildScript !== undefined, t.git, env);
  if (p.text !== undefined) {
    say(p.text);
    return 1;
  }
  const builtText = buildScript !== undefined ? `${p.built} built, ` : "";
  say(`ok: ${p.count} files (${set.shipped.length} tracked, ${builtText}${README}, package.json)`);
  return 0;
}

/** `write`: put the generated list into package.json; only the text of the `files` array changes. */
function write(root, say) {
  const t = trackedFiles(root);
  if (!t.git) {
    say(`cannot generate the list: ${t.why}. package.json was not changed.`);
    return 1;
  }
  if (t.refused.length > 0) {
    say(
      `these tracked files cannot ship, so package.json was not changed:\n${t.refused.map((r) => `  ${r}`).join("\n")}`,
    );
    return 1;
  }
  const file = join(root, "package.json");
  const text = readFileSync(file, "utf8");
  const list = filesList(t);
  const block = `"files": [\n${list.map((f) => `    ${JSON.stringify(f)}`).join(",\n")}\n  ]`;
  let next = text.replace(/"files": \[[^\]]*\]/, () => block);
  let ok = false;
  try {
    const files = JSON.parse(next).files;
    ok = Array.isArray(files) && same(files, list);
  } catch {
    ok = false;
  }
  if (!ok) {
    // No `files` array to replace in the text (or an odd one): write the whole file.
    const pkg = JSON.parse(text);
    pkg.files = list;
    next = `${JSON.stringify(pkg, null, 2)}\n`;
  }
  if (next !== text) writeFileSync(file, next);
  say(
    `${next === text ? "up to date" : "package.json rewritten"}: ${list.length} entries (${t.shipped.length} tracked files)`,
  );
  return 0;
}

const USAGE = [
  "usage: node scripts/pack-files.mjs write | check | prepack npm run <script>",
  "  write    rewrite package.json `files` from git ls-files (npm run pack:files)",
  "  check    the list equals git, and npm would pack exactly the expected set (npm run pack:check)",
  "  prepack  the list check, a fresh build by `npm run <script>`, then the pack-list check",
  "",
].join("\n");

/** Runs one command; returns the exit code. Writes to stderr only. */
export function main(argv, root = ROOT, env = process.env) {
  const [cmd, ...rest] = argv;
  const label = cmd === "write" ? "pack:files" : cmd === "check" ? "pack:check" : "prepack";
  const say = (text) => process.stderr.write(`${label}: ${text}\n`);
  try {
    if (cmd === "write" && rest.length === 0) return write(root, say);
    if (cmd === "check" && rest.length === 0) return check(root, say, undefined, env);
    const [npm, run, script] = rest;
    if (cmd === "prepack" && rest.length === 3 && npm === "npm" && run === "run" && /^[\w:.-]+$/.test(script)) {
      return check(root, say, script, env);
    }
  } catch (e) {
    say(e instanceof Error ? e.message : String(e));
    return 1;
  }
  process.stderr.write(USAGE);
  return 2;
}

function isMain() {
  try {
    return realpathSync.native(process.argv[1] ?? "") === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = main(process.argv.slice(2));
