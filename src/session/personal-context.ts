// T40: agent sessions carry no personal context (sdlc/v0/tasks/T40/plan.md). The SDK's claude_code preset and the
// CLI add, on their own, the auto-memory of the object folder's git root, the login's account e-mail and the git
// status block. Two env switches (forced on in the child env) and ultron's own plugin (a prompt.context hook that
// drops the e-mail block) remove them; buildOptions sets both on every session. Round 2: SdkDriver starts a live
// session only when every file the plugin needs is on disk (inspectPlugin, a list derived from its hooks.json):
// that check runs before query() and is the only one that PREVENTS a send. When the CLI's start-up message says
// the plugin did not load (pluginLoadProblem) the run is stopped, but that is an ALARM after the fact (round 3,
// measured live: the CLI sent the turn's requests about 83 ms after the abort). Neither check sees a hooks module
// the CLI refuses to load: the start-up message still lists the plugin. `claude plugin validate` and a live
// transcript scan see that (task T33, `npm run test:live`).
import { lstatSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { logLine } from "../chars.js";
import { DEFAULT_STD_DIR } from "../checker/index.js";

/**
 * Child env switches the CLI reads (measured with CLI 2.1.331). A truthy value turns the source off; a FALSY value
 * of CLAUDE_CODE_DISABLE_AUTO_MEMORY forces memory on over any setting, so the child always gets "1".
 */
export const CONTEXT_SWITCHES: Readonly<Record<string, string>> = Object.freeze({
  /** Removes the auto-memory index and notes. */
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  /** Removes the git status block and the git workflow text. */
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
});

/** The name a child reads for an env key: the text before the first '=' from index 1 (as plan-guard childPair). */
function childName(key: string): string {
  const cut = key.indexOf("=", 1);
  return cut === -1 ? key : key.slice(0, cut);
}

/**
 * The session's child environment: every parent key with a defined value, unchanged, except any key that names a
 * context switch (case-insensitively on win32, where env names are case-insensitive), and then the switches,
 * written last. Nothing else is added or removed (the plan login and the Max-plan guard see what they saw before).
 * A new null-prototype object each call; the parent is never mutated.
 */
export function sessionEnv(
  parent: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const fold = platform === "win32" ? (n: string) => n.toUpperCase() : (n: string) => n;
  const switched = new Set(Object.keys(CONTEXT_SWITCHES).map(fold));
  const out = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(parent)) {
    if (value === undefined || switched.has(fold(childName(key)))) continue;
    Object.defineProperty(out, key, { value: String(value), enumerable: true, writable: true, configurable: true });
  }
  for (const [key, value] of Object.entries(CONTEXT_SWITCHES)) out[key] = value;
  return out;
}

/**
 * ultron's own plugin folder, `std/plugins/ultron-context/`: inside the package's `std/`, which ships next to
 * `dist/` in every copy, and found from the checker's DEFAULT_STD_DIR (one of the runtime's pinned location reads,
 * T31 verify3), never from the cwd. The CLI reads the folder at run time; ultron never imports it.
 */
export const CONTEXT_PLUGIN_DIR: string = resolve(DEFAULT_STD_DIR, "plugins", "ultron-context");

/** The `options.plugins` list every session gets: exactly ultron's own plugin. A new array each call. */
export function contextPlugins(): { type: "local"; path: string }[] {
  return [{ type: "local", path: CONTEXT_PLUGIN_DIR }];
}

// ------------------------------------------------------------------ check 1: the files a plugin needs (before query())

/**
 * The file suffixes of a hooks module the CLI loads (CLI 2.1.332 plugin reference: "a file named otherwise is not
 * loaded"). Compared exactly as written in hooks.json: the CLI loads the `.ts` file itself, so nothing is guessed.
 */
export const PLUGIN_MODULE_SUFFIXES: readonly string[] = Object.freeze([
  ".ts",
  ".tsx",
  ".jsx",
  ".js",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
]);

const MANIFEST = ".claude-plugin/plugin.json";
const HOOKS = "hooks/hooks.json";
/** No file of a hooks plugin is near this size; a larger one is not read. */
const MAX_PLUGIN_FILE = 1024 * 1024;

/** One plugin folder: the manifest name and the files it needs (relative, forward slashes), or its first problem. */
export type PluginInspection = { ok: true; name: string; files: string[] } | { ok: false; problem: string };

/** A plugin `options.plugins` names that passed `inspectPlugin`. */
export interface VerifiedPlugin {
  path: string;
  name: string;
  files: string[];
}

export interface PluginProblem {
  /** The entry's path, or "" when the entry has none. */
  path: string;
  problem: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Text from a file or a message as a short piece of one plain line. */
function shown(text: string): string {
  return logLine(text.length > 200 ? `${text.slice(0, 200)}...` : text);
}

function lstatOf(path: string): Stats | "missing" | "unreadable" {
  try {
    return lstatSync(path);
  } catch (e) {
    return (e as { code?: unknown } | null)?.code === "ENOENT" ? "missing" : "unreadable";
  }
}

/**
 * Why `rel` (forward slashes, inside `root`) is not a regular, non-empty file reached through real folders;
 * undefined when it is. `lstat` on every step: a link, anywhere from the plugin folder down, is refused (it can
 * point outside the package, at a file that is not shipped).
 */
function fileProblem(root: string, rel: string): string | undefined {
  const parts = rel.split("/");
  let at = root;
  for (const [i, part] of parts.entries()) {
    at = join(at, part);
    const st = lstatOf(at);
    if (st === "missing") return `${rel} is missing`;
    if (st === "unreadable") return `${rel} cannot be read`;
    const here = parts.slice(0, i + 1).join("/");
    if (st.isSymbolicLink()) return `${here} is a link`;
    if (i < parts.length - 1) {
      if (!st.isDirectory()) return `${here} is not a folder`;
      continue;
    }
    if (!st.isFile()) return `${rel} is not a file`;
    if (st.size === 0) return `${rel} is empty`;
    if (st.size > MAX_PLUGIN_FILE) return `${rel} is too large to be a plugin file`;
  }
  return undefined;
}

/** The text of a required file, or its problem. A file of only white space is empty. */
function readRequired(root: string, rel: string): { text: string } | { problem: string } {
  const problem = fileProblem(root, rel);
  if (problem !== undefined) return { problem };
  let text: string;
  try {
    text = readFileSync(join(root, ...rel.split("/")), "utf8");
  } catch {
    return { problem: `${rel} cannot be read` };
  }
  return text.trim() === "" ? { problem: `${rel} is empty` } : { text };
}

/** The JSON value of a required file, or its problem. The parser's own message quotes the file and is never used. */
function readJson(root: string, rel: string): { value: unknown } | { problem: string } {
  const file = readRequired(root, rel);
  if ("problem" in file) return file;
  try {
    return { value: JSON.parse(file.text) as unknown };
  } catch {
    return { problem: `${rel} is not valid JSON` };
  }
}

/**
 * Everything the CLI needs to load a hooks plugin from `dir`, read from the plugin itself: the manifest (a JSON
 * object with a name), `hooks/hooks.json` (a JSON object with a `modules` list), and every module that list names,
 * resolved relative to hooks.json as the CLI resolves it. So a module added to hooks.json later is required without
 * a change here. Every one must be a regular, non-empty file inside the plugin folder, reached through real
 * folders. What a module's code does is not checked (sdlc/v0/tasks/T40/plan.md, round 2).
 */
export function inspectPlugin(dir: unknown): PluginInspection {
  const bad = (problem: string): PluginInspection => ({ ok: false, problem });
  if (typeof dir !== "string" || !isAbsolute(dir)) return bad("the plugin path is not an absolute path");
  const st = lstatOf(dir);
  if (st === "missing") return bad("the plugin folder is missing");
  if (st === "unreadable") return bad("the plugin folder cannot be read");
  if (st.isSymbolicLink()) return bad("the plugin folder is a link");
  if (!st.isDirectory()) return bad("the plugin folder is not a folder");

  const manifest = readJson(dir, MANIFEST);
  if ("problem" in manifest) return bad(manifest.problem);
  const name = isRecord(manifest.value) ? manifest.value.name : undefined;
  if (typeof name !== "string" || name.trim() === "") return bad(`${MANIFEST} has no name`);

  const hooks = readJson(dir, HOOKS);
  if ("problem" in hooks) return bad(hooks.problem);
  const modules = isRecord(hooks.value) ? hooks.value.modules : undefined;
  if (!Array.isArray(modules) || modules.length === 0) return bad(`${HOOKS} names no modules`);

  const files = [MANIFEST, HOOKS];
  const hooksDir = resolve(dir, "hooks");
  for (const entry of modules as unknown[]) {
    if (typeof entry !== "string" || entry.trim() === "") return bad(`${HOOKS} has a modules entry that is not a path`);
    const named = `the module ${shown(entry)} named in ${HOOKS}`;
    // "One path, relative to that file": an absolute or drive-prefixed path is refused, wherever it points.
    if (isAbsolute(entry) || /^[A-Za-z]:/.test(entry)) return bad(`${named} is not a relative path`);
    const rel = relative(dir, resolve(hooksDir, entry));
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return bad(`${named} is outside the plugin folder`);
    }
    if (!PLUGIN_MODULE_SUFFIXES.includes(extname(rel))) return bad(`${named} has a suffix the CLI does not load`);
    const file = rel.split(sep).join("/");
    const read = readRequired(dir, file);
    if ("problem" in read) return bad(read.problem);
    if (!files.includes(file)) files.push(file);
  }
  return { ok: true, name, files };
}

function namedPlugins(options: Record<string, unknown>): { verified: VerifiedPlugin[]; problems: PluginProblem[] } {
  const verified: VerifiedPlugin[] = [];
  const problems: PluginProblem[] = [];
  const list = options.plugins;
  if (list === undefined || list === null) return { verified, problems };
  if (!Array.isArray(list)) return { verified, problems: [{ path: "", problem: "options.plugins is not a list" }] };
  for (const e of list as unknown[]) {
    const path = isRecord(e) && typeof e.path === "string" ? e.path : "";
    if (!isRecord(e) || e.type !== "local") {
      problems.push({ path, problem: "options.plugins has an entry that is not a local folder entry" });
      continue;
    }
    const r = inspectPlugin(e.path);
    if (r.ok) verified.push({ path, name: r.name, files: r.files });
    else problems.push({ path, problem: r.problem });
  }
  return { verified, problems };
}

/**
 * Every problem with the plugins `options.plugins` names; empty when each one is a local folder entry whose
 * folder passes `inspectPlugin`. No `plugins` names nothing. An entry ultron cannot verify is a problem.
 */
export function pluginProblems(options: Record<string, unknown>): PluginProblem[] {
  return namedPlugins(options).problems;
}

/** The paths of the entries of `options.plugins` that have a problem (round 1's name; see `pluginProblems`). */
export function missingPlugins(options: Record<string, unknown>): string[] {
  return pluginProblems(options).map((p) => p.path);
}

/**
 * Fail closed before a live session: when a file the e-mail filter needs is not there, the CLI starts the session
 * unfiltered and reports nothing (or only in its start-up message). This is the check that prevents a send: it
 * runs before `query()`, so no CLI process exists yet. One line that names the file and the folder, never file
 * content or an environment value. Returns the verified plugins for `pluginLoadProblem`.
 */
export function assertPluginsPresent(options: Record<string, unknown>): VerifiedPlugin[] {
  const { verified, problems } = namedPlugins(options);
  const first = problems[0];
  if (first === undefined) return verified;
  const where = first.path === "" ? "" : ` (${shown(first.path)})`;
  throw new Error(`ultron's session plugin is missing or broken: ${first.problem}${where}; reinstall ultron`);
}

// ------------------------------------------------------------------ check 2: the CLI's start-up message (an alarm)

/** Folder names compare as the platform compares them: case-folded on win32 only. */
const foldName = (name: string): string => (process.platform === "win32" ? name.toLowerCase() : name);

/** A path resolved against the session cwd, without the win32 long-path prefix. */
function absolute(path: string, cwd: string | undefined): string {
  const plain = path.startsWith("\\\\?\\") && !path.startsWith("\\\\?\\UNC\\") ? path.slice(4) : path;
  return cwd === undefined ? resolve(plain) : resolve(cwd, plain);
}

/** A folder path as a comparison key: resolved against the session cwd, the real path when the folder exists. */
function folderKey(path: string, cwd: string | undefined): string {
  let abs = absolute(path, cwd);
  try {
    abs = realpathSync.native(abs);
  } catch {
    // Not there: the resolved spelling is the key.
  }
  return foldName(abs);
}

/** The CLI's tag for a `--plugin-dir` entry that has a folder but, in the error, no path: `<folder name>@inline`. */
const INLINE_TAG = "@inline";

/**
 * True when `tag` is `<folder>@inline` for the last segment of this plugin's path, as given or as the real path
 * spells it (tester's live call 3, round 2: the CLI names a failed inline plugin by its folder, not its manifest).
 */
function isFolderTag(tag: string, path: string, cwd: string | undefined): boolean {
  if (!tag.endsWith(INLINE_TAG)) return false;
  const folder = foldName(tag.slice(0, -INLINE_TAG.length));
  if (folder === "") return false;
  return folder === foldName(basename(absolute(path, cwd))) || folder === basename(folderKey(path, cwd));
}

function sameFolder(a: string, b: string, cwd: string | undefined): boolean {
  return folderKey(a, cwd) === folderKey(b, cwd);
}

/** True when a `plugins` row of the init message is this plugin: its folder, or its name when the row has no path. */
function rowIs(row: unknown, p: { name: string; path: string }, cwd: string | undefined): boolean {
  if (!isRecord(row)) return false;
  if (typeof row.path === "string" && row.path !== "") return sameFolder(row.path, p.path, cwd);
  return row.name === p.name;
}

/**
 * True when a `plugin_errors` entry is about this plugin: by name (`name`, `name@marketplace`, a managed lock on
 * the name), by its folder, or, for an entry that carries no path, by the positional `inline[N]` tag or the
 * `<folder name>@inline` tag of a `--plugin-dir` entry (with a path, the path decides). An entry ultron cannot
 * read counts (fail closed).
 */
function errorNames(e: unknown, p: { name: string; path: string }, cwd: string | undefined): boolean {
  if (!isRecord(e) || typeof e.plugin !== "string") return true;
  if (e.plugin === p.name || e.plugin.startsWith(`${p.name}@`)) return true;
  if (isRecord(e.managed_lock) && e.managed_lock.name === p.name) return true;
  if (typeof e.path === "string" && e.path !== "") return sameFolder(e.path, p.path, cwd);
  return /^inline\[\d+\]$/.test(e.plugin) || isFolderTag(e.plugin, p.path, cwd);
}

/** The error's category as a short plain word; the CLI's `message` (display text) is never copied. */
function errorType(e: unknown): string {
  const type = isRecord(e) && typeof e.type === "string" ? /^[A-Za-z0-9_-]{1,40}/.exec(e.type)?.[0] : undefined;
  return type ?? "unknown";
}

/**
 * What the CLI's start-up message (SDK 0.3.331 `SDKSystemMessage`, `type: "system"`, `subtype: "init"`) says about
 * the plugins ultron named, as one error line, or undefined when all is well:
 * - `plugin_errors` (omitted when there are none) has an entry about one of them;
 * - `plugins` (the plugins the CLI loaded) does not list one of them;
 * - either key holds something that is not a list.
 * A message without a `plugins` key is not judged (the real CLI always sends it; a fake stream may not).
 *
 * This is an ALARM, not a guard. The CLI does not wait for its host after this message: measured live (round 2
 * tester, call 4), ultron aborted at once and the CLI still sent the turn's requests, e-mail included, about 83 ms
 * later. The line says so. And the message cannot show that the CLI loaded a hooks module, that `register` ran or
 * that a hook works: a module the CLI refuses still gives a listed plugin and no error. Only `claude plugin
 * validate` and a live transcript scan show that (T33).
 */
export function pluginLoadProblem(
  init: unknown,
  plugins: readonly { name: string; path: string }[],
  cwd?: string,
): string | undefined {
  if (plugins.length === 0 || !isRecord(init)) return undefined;
  const stop = (what: string) =>
    `ultron's session plugin did not load: ${what}; session stopped, but the CLI may already have sent this turn's requests with the account e-mail in them (this check is an alarm after the fact, not a guard)`;
  const errors = init.plugin_errors;
  if (errors !== undefined && errors !== null) {
    if (!Array.isArray(errors)) return stop("the CLI's start-up message has plugin errors ultron cannot read");
    for (const e of errors as unknown[]) {
      const hit = plugins.find((p) => errorNames(e, p, cwd));
      if (hit !== undefined) {
        return stop(`the CLI reported a load error for ${shown(hit.name)} (${errorType(e)}) (${shown(hit.path)})`);
      }
    }
  }
  const rows = init.plugins;
  if (rows === undefined) return undefined;
  if (!Array.isArray(rows)) return stop("the CLI's start-up message has a plugins list ultron cannot read");
  for (const p of plugins) {
    if (!(rows as unknown[]).some((row) => rowIs(row, p, cwd))) {
      return stop(`${shown(p.name)} is not in the CLI's start-up list (${shown(p.path)})`);
    }
  }
  return undefined;
}
