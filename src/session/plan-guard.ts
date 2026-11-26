// Max-plan guard (spec section 5.3, owner 2026-11-24): never bill per call by accident.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import type { AgentDriver, DriverEvent, SessionRequest } from "./types.js";

export class PlanAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanAuthError";
  }
}

export interface PlanGuardOptions {
  /** `--allow-api-key` / `allowApiKey: true` skips the check. */
  allowApiKey?: boolean;
}

export interface AssertPlanAuthOptions extends PlanGuardOptions {
  /** The session's SDK `options.env`, which SDK 0.3.331 uses instead of process.env when given. */
  env?: unknown;
  /** The session's SDK `options.settings` (the `--settings` flag): an object, a JSON string, or a file path. */
  settings?: unknown;
  /** The session's SDK `options.settingSources`; omitted = user, project and local, as the SDK. */
  settingSources?: unknown;
  /** The session's SDK `options.cwd`; project and local settings live under it (default `process.cwd()`). */
  cwd?: unknown;
  /** The session's SDK `options.extraArgs`; a flag that is not on SAFE_CLI_FLAGS is refused (decision 58). */
  extraArgs?: unknown;
  /** The session's SDK `options.executableArgs`; a flag that is not on SAFE_CLI_FLAGS is refused (decision 58). */
  executableArgs?: unknown;
  /** The session's SDK `options.pathToClaudeCodeExecutable`; read only to tell a JS program from the native CLI. */
  pathToClaudeCodeExecutable?: unknown;
  /** The session's SDK `options.settingsDelivery`; anything but `"argv"` is refused (settings over stdin). */
  settingsDelivery?: unknown;
  /** The session's SDK `options.projectConfigRoot`; set at all is refused (decision 53). */
  projectConfigRoot?: unknown;
  /** The session's SDK `options.managedSettings`; set at all is refused (decision 54). */
  managedSettings?: unknown;
  /** The session's SDK `options.hostSpawn`; set (not `undefined`, not `null`) is refused (decision 59 f). */
  hostSpawn?: unknown;
  /** The session's SDK `options.plugins`; set at all is refused (decision 61 a). */
  plugins?: unknown;
  /** The session's SDK `options.pluginDelivery`; set at all is refused, `"argv"` too (decision 61 a). */
  pluginDelivery?: unknown;
}

/**
 * Env vars that bypass plan login and bill per call (spec section 5.3, decisions 24 and 27).
 * The one list of names: T21 appends CLAUDE_CODE_USE_BEDROCK and the others here. Frozen: the check reads this
 * very array, so code that runs in the process must not be able to empty it.
 */
export const PLAN_AUTH_VARS: readonly string[] = Object.freeze([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "ANTHROPIC_PROFILE",
  // decision 55 (d)
  "CLAUDE_CODE_USE_GATEWAY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "ANTHROPIC_AWS_API_KEY",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
  "ANTHROPIC_IDENTITY_TOKEN",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
  "CLAUDE_CODE_HOST_CREDS_FILE",
]);

/** Settings keys whose script hands the child per-call credentials (decision 27; decision 55 d). */
const HELPER_KEYS: readonly string[] = Object.freeze([
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "gcpAuthRefresh",
]);
const ALL_SOURCES: readonly unknown[] = ["user", "project", "local"];
const BOM = String.fromCodePoint(0xfeff);

/**
 * Decision 61 (b), the one rule for "unset": only the empty string (a missing name has no value to ask about).
 * White space is a value, which the CLI applies as text. Every place that lets a value through because it is
 * not set asks this and nothing else: billing names, unlisted names, `env` blocks, helper settings, the OAuth
 * token.
 */
const isUnset = (text: string): boolean => text === "";

/**
 * True for text that names no folder: empty, or white space only. Asked of places only (a config dir, a home, a
 * cwd), and never to let one through as unset: such a config dir is refused (decision 53), such a home is read
 * every way the child may take it, and such a `cwd` option is this process's cwd, which the child is then
 * started in.
 */
const namesNoFolder = (text: string): boolean => text.trim() === "";

const OAUTH_TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";
/** CLI 2.1.331: `isAnthropicOAuthToken = (e) => e.startsWith("sk-ant-oat")`. Case-sensitive, no trim. */
const PLAN_TOKEN_PREFIX = "sk-ant-oat";

/**
 * Decision 61 (c): true when `value` has the shape of a plan OAuth token: the CLI's own prefix, then at least
 * one more character, each of them printable ASCII and no space. Fail closed: the bare prefix, and a value with
 * white space or any other character after it, are not tokens, although the CLI's prefix test takes them.
 */
function planTokenShaped(value: string): boolean {
  if (!value.startsWith(PLAN_TOKEN_PREFIX) || value.length === PLAN_TOKEN_PREFIX.length) return false;
  for (let i = PLAN_TOKEN_PREFIX.length; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c <= 0x20 || c >= 0x7f) return false;
  }
  return true;
}

/** A value as a child receives it, like Node's spawn: undefined is dropped, anything else is `${value}`. */
function childValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    return `${value as string}`;
  } catch {
    return "<unreadable>"; // fail closed: a value we cannot read counts as set
  }
}

/**
 * A key as the child reads it. Node writes each pair as `${key}=${value}` and the OS splits that
 * text at the first '=', so the key `NAME=a` with value `b` gives the child NAME = `a=b`. A '=' at
 * index 0 belongs to the name (Windows `=C:` style names), so the search starts at index 1.
 */
function childPair(key: string, value: string): [name: string, value: string] {
  const cut = key.indexOf("=", 1);
  return cut === -1 ? [key, value] : [key.slice(0, cut), `${key.slice(cut + 1)}=${value}`];
}

/** Every value per (folded) name that `for...in` sees on `env`, own and inherited keys alike, as Node copies env. */
function layer(env: object, fold: (name: string) => string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const key in env) {
    const raw = childValue((env as Record<string, unknown>)[key]);
    const [rawName, v] = raw === undefined ? [key, undefined] : childPair(key, raw);
    const name = fold(rawName);
    const values = out.get(name) ?? [];
    if (v !== undefined) values.push(v);
    out.set(name, values);
  }
  return out;
}

/**
 * The environment a session's child process can see, by name, with every candidate value:
 * `process.env` overlaid by `options.env`. Values from both sources are kept (a blank in
 * `options.env` never hides a set value in `process.env`), so the view is a superset of every way
 * the child env can be built: SDK 0.3.331 `query()` uses `{...options.env}` instead of `process.env`
 * when given (own keys only), a merge `{...process.env, ...env}` keeps both, and a direct
 * `spawn(..., { env })` copies inherited keys too. A key holding '=' counts under the name the child
 * reads (the text before the first '='; see childPair). On win32 names fold to upper case, since
 * Windows env names are case-insensitive. A superset can only fail closed.
 */
export function effectiveChildEnv(sessionEnv: unknown, platform: NodeJS.Platform): Map<string, string[]> {
  const fold = platform === "win32" ? (n: string) => n.toUpperCase() : (n: string) => n;
  const merged = layer(process.env, fold);
  if ((typeof sessionEnv === "object" && sessionEnv !== null) || typeof sessionEnv === "function") {
    for (const [name, values] of layer(sessionEnv, fold)) merged.set(name, [...(merged.get(name) ?? []), ...values]);
  }
  return merged;
}

/** The helper key that alone takes a session off the plan login; see helpersIn. */
const KEY_HELPER = "apiKeyHelper";

/**
 * The helper keys (HELPER_KEYS) that `settings` holds as text that is set.
 * `apiKeyHelper` follows decision 61 (b): any string but "". Measured with CLI 2.1.331: a helper of white space
 * only is taken as a helper (`authMethod: api_key_helper`), while "" and a value that is not text leave the plan
 * login in use.
 * The three cloud helpers (decision 55 d) keep the older test, where a string of white space is no helper: the
 * acceptance suite pins it (`tests/acceptance/T21/round3.test.ts`, "blank proceeds"), nothing measured says the
 * CLI takes white space there as a helper, and the CLI runs them only under a cloud provider flag, which refuses
 * the session by itself. This is the one place where white space still counts as unset.
 */
function helpersIn(settings: Record<string, unknown>): string[] {
  return HELPER_KEYS.filter((k) => {
    const v = settings[k];
    if (typeof v !== "string") return false;
    return k === KEY_HELPER ? !isUnset(v) : v.trim() !== "";
  });
}

/**
 * Decision 61 (a): a settings key is a plugin key when its name holds one of these words, in any letter case.
 * "sideload" is the CLI's word for its plugin flags (`disableSideloadFlags`).
 */
const PLUGIN_KEY = /plugin|marketplace|sideload/i;
/** A settings key a refusal shows as written; any other is described, so nothing hidden in a key is shown. */
const PLAIN_KEY = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Decision 61 (a): the plugin and marketplace keys at the top level of `settings`, as a refusal shows them.
 * Set at all counts, whatever the value. The rule is the name, not a list: CLI 2.1.331 knows `enabledPlugins`,
 * six marketplace keys and nine more plugin keys, and every one holds one of the words of PLUGIN_KEY.
 */
function pluginKeysIn(settings: Record<string, unknown>): string[] {
  const out = new Set<string>();
  for (const key of Object.keys(settings)) {
    if (!PLUGIN_KEY.test(key)) continue;
    out.add(PLAIN_KEY.test(key) ? key : "a plugin or marketplace key whose name is not plain text");
  }
  return [...out];
}

/** The names in a folder, "none" (no such path, or not a folder) or "unreadable". A link is followed. */
function listFolder(dir: string): string[] | "none" | "unreadable" {
  try {
    return readdirSync(dir);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "none" : "unreadable";
  }
}

/** The entry that makes CLI 2.1.331 take a folder under `skills/` as a plugin. */
const PLUGIN_MARK = ".claude-plugin";

/**
 * Decision 61 (e): the folders directly under `skillsDir` that the CLI would load as plugins, as a refusal
 * names them. CLI 2.1.331 takes every directory or link there as a candidate and loads one as a plugin when its
 * listing holds an entry named `.claude-plugin` (and a manifest in it): then it runs the hooks module that the
 * plugin's `hooks/hooks.json`, or any hooks file its manifest names, lists under `modules` (measured: a
 * manifest that names the hooks file elsewhere is loaded too, and a hooks file without the entry is not). So the
 * entry is the test, in any letter case, whatever else the folder holds. A plain skill has no such entry. A
 * folder that exists but cannot be listed is refused; a missing one, or a file, is nothing.
 * `itself` (the project's folder, proposed 61 f): `skillsDir` is judged as a candidate too, since the CLI may take
 * a project's skills folder as one.
 */
function pluginFolders(skillsDir: string, itself = false): string[] {
  const top = listFolder(skillsDir);
  if (top === "none") return [];
  if (top === "unreadable") return [`skills folder ${skillsDir} (cannot be listed)`];
  const out: string[] = [];
  const judge = (folder: string, names: string[] | "none" | "unreadable"): void => {
    if (names === "none") return;
    if (names === "unreadable") out.push(`skills folder ${folder} (cannot be listed)`);
    else if (names.some((n) => n.toLowerCase() === PLUGIN_MARK)) {
      out.push(`skills folder ${folder} (it holds a ${PLUGIN_MARK} entry, so the Claude process loads it as a plugin)`);
    }
  };
  if (itself) judge(skillsDir, top);
  for (const name of top) judge(join(skillsDir, name), listFolder(join(skillsDir, name)));
  return out;
}

/**
 * Proposed 61 (f): true when a config file of the CLI records a trusted project: an entry of its `projects` whose
 * `hasTrustDialogAccepted` is truthy. CLI 2.1.331 loads a plugin-shaped folder under `<cwd>/.claude/skills/` only
 * for a workspace it trusts, and asks `projects[<path>].hasTrustDialogAccepted === true` (measured: with that
 * record the plugin's hooks module ran; without it, it did not). Any path counts and any truthy value: the check
 * does not copy how the CLI spells the path of a project.
 */
function recordsTrust(config: Record<string, unknown>): boolean {
  const projects = config.projects;
  if (typeof projects !== "object" || projects === null) return false;
  return Object.values(projects).some(
    (entry) =>
      typeof entry === "object" && entry !== null && Boolean((entry as Record<string, unknown>).hasTrustDialogAccepted),
  );
}

/** A JSON object (not an array, not null), as a settings source must be. */
function isJsonObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Parsed JSON text (a leading BOM dropped, as the CLI does), or undefined when it is not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text.startsWith(BOM) ? text.slice(1) : text);
  } catch {
    return undefined;
  }
}

/** Strict UTF-8: invalid bytes throw; a leading UTF-8 BOM is dropped (ignoreBOM false). */
const UTF8 = new TextDecoder("utf-8", { fatal: true });

type FileRead = { kind: "missing" } | { kind: "bad" } | { kind: "json"; value: unknown };

/**
 * A settings file as the check reads it (decision 55 b): missing (no such path, or a directory, which no one
 * can load as a file), or UTF-8 JSON (a UTF-8 BOM allowed), or bad: it exists but cannot be read as UTF-8 JSON
 * (UTF-16, invalid bytes, not JSON, no access). The CLI loads some encodings the check does not decode, so a
 * bad file is refused, not skipped.
 */
function readSettingsFile(file: string): FileRead {
  const read = readBytes(file);
  if (read.kind !== "bytes") return read;
  try {
    return { kind: "json", value: JSON.parse(UTF8.decode(read.bytes)) };
  } catch {
    return { kind: "bad" };
  }
}

/**
 * The bytes of a file the check reads: missing (no such path, or a directory), bad (no access, or something
 * that is not a regular file: reading a pipe or a device could block for ever, and the check runs where nothing
 * may wait), or its bytes. A link is followed, as the CLI follows it.
 */
function readBytes(file: string): { kind: "missing" } | { kind: "bad" } | { kind: "bytes"; bytes: Buffer } {
  try {
    const entry = statSync(file, { throwIfNoEntry: false });
    if (entry === undefined || entry.isDirectory()) return { kind: "missing" };
    if (!entry.isFile()) return { kind: "bad" };
    return { kind: "bytes", bytes: readFileSync(file) };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR" ? { kind: "missing" } : { kind: "bad" };
  }
}

/** How often a config file that does not parse is read before it is refused, and the pause between reads. */
const CONFIG_READS = 3;
const CONFIG_READ_PAUSE_MS = 40;

/** Blocks this thread for `ms` (the spawn check is synchronous: nothing may run between it and the spawn). */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * One of the CLI's config files (`.claude.json`, the legacy `.config.json`) as the check reads it (decision
 * 59 e): missing, empty (no bytes, or only white space: the CLI takes that as no config; this is the text of the
 * whole file, not a value, so decision 61 b does not touch it), UTF-8 JSON, or bad.
 * Every running CLI rewrites this file, through a temp file and a rename, and in place when the rename fails, so
 * a reader can catch it half written or locked: a bad read is tried again before it counts.
 */
function readConfigFile(file: string): FileRead | { kind: "empty" } {
  for (let attempt = 1; ; attempt++) {
    const read = readConfigFileOnce(file);
    if (read.kind !== "bad" || attempt >= CONFIG_READS) return read;
    pause(CONFIG_READ_PAUSE_MS);
  }
}

function readConfigFileOnce(file: string): FileRead | { kind: "empty" } {
  const read = readBytes(file);
  if (read.kind !== "bytes") return read;
  try {
    const text = UTF8.decode(read.bytes);
    return text.trim() === "" ? { kind: "empty" } : { kind: "json", value: JSON.parse(text) };
  } catch {
    return { kind: "bad" };
  }
}

/** True when something exists at `path`; an error other than "no such path" counts as existing (fail closed). */
function pathExists(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ENOTDIR";
  }
}

/**
 * `options.settings` as the SDK child receives it, or undefined when the check cannot read it (decision 53).
 * A plain object (prototype Object.prototype or null) is read through JSON.stringify, as the SDK sends it;
 * a string is JSON object text, else a path (against cwd) to a readable JSON object file. A drive-relative path
 * on win32 is not resolved (see driveRelative).
 */
function resolveSettings(s: unknown, cwd: string, platform: NodeJS.Platform): Record<string, unknown> | undefined {
  if (typeof s === "string") {
    const inline = parseJson(s.trim());
    if (isJsonObject(inline)) return inline;
    // Text that is empty or white space names no file (it is not "unset": the option is refused as unreadable).
    if (namesNoFolder(s) || driveRelative(platform, s.trim())) return undefined;
    const file = readSettingsFile(resolve(cwd, s));
    return file.kind === "json" && isJsonObject(file.value) ? file.value : undefined;
  }
  if (typeof s !== "object" || s === null) return undefined;
  const proto = Object.getPrototypeOf(s);
  if (proto !== Object.prototype && proto !== null) return undefined;
  try {
    const sent: unknown = JSON.parse(JSON.stringify(s) ?? "null");
    return isJsonObject(sent) ? sent : undefined;
  } catch {
    return undefined; // a getter that throws, a cycle, a BigInt: unreadable
  }
}

const SOURCE_NAMES: ReadonlySet<unknown> = new Set(["user", "project", "local"]);
const MANAGED_PATH = "CLAUDE_CODE_MANAGED_SETTINGS_PATH";

/** A flag's name as the CLI matches it: leading dashes, `=value` and case dropped. */
function flagName(text: string): string {
  return (text.replace(/^-+/, "").split("=")[0] ?? "").toLowerCase();
}

/** True when `settingSources` is omitted or a dense list of exactly "user", "project" or "local". */
function sourcesReadable(s: unknown): boolean {
  if (s === undefined) return true;
  return Array.isArray(s) && Array.from(s as unknown[]).every((x) => SOURCE_NAMES.has(x));
}

// ------------------------------------------------------------------ safe CLI flags (decision 58)

/**
 * The allow list, as [flag, may take its value from the next argument, why it is safe]. Private and frozen:
 * the check reads this, never the exported Map, so a write to that Map changes nothing. A flag is listed only
 * when it cannot make the program that gets it load settings, env or code. That program is the Claude CLI
 * (`extraArgs` always; `executableArgs` for the native CLI) or the JS runtime that runs a JS CLI
 * (`executableArgs`). The runtime reasons were checked against Node 22.
 */
const SAFE_FLAGS: readonly (readonly [flag: string, nextValue: boolean, reason: string])[] = Object.freeze([
  Object.freeze([
    "model",
    true,
    "Claude CLI: the model name for the session, a name and never a path. Node has no such flag and exits (bad option) before it runs anything.",
  ] as const),
  Object.freeze([
    "max-old-space-size",
    false,
    "Node (V8): the heap limit in megabytes, a number that names no file. The Claude CLI does not know the flag.",
  ] as const),
  Object.freeze([
    "debug",
    true,
    "Claude CLI: debug logging, with an optional category filter (a filter, never a path). Node rejects its old --debug flag at startup.",
  ] as const),
  Object.freeze([
    "debug-to-stderr",
    false,
    "Claude CLI: sends the debug log to stderr and takes no value. Node has no such flag and exits.",
  ] as const),
  Object.freeze([
    "verbose",
    false,
    "Claude CLI: verbose output, which the SDK passes on every run; it takes no value. Node has no such flag and exits.",
  ] as const),
]);

/**
 * Decision 58: the only flags `extraArgs` and `executableArgs` may carry unless `allowApiKey` is true, as flag
 * name (no leading dashes) to the reason it is safe. A copy for readers: see SAFE_FLAGS.
 */
export const SAFE_CLI_FLAGS: ReadonlyMap<string, string> = Object.freeze(
  new Map(SAFE_FLAGS.map(([flag, , reason]) => [flag, reason] as const)),
);

/** The allow-list entry of an exact flag name (no dashes, no `=`, exact case), if it is listed. */
function safeFlag(name: string): { nextValue: boolean } | undefined {
  for (const [flag, nextValue] of SAFE_FLAGS) if (flag === name) return { nextValue };
  return undefined;
}

const FLAG_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

/**
 * How a refusal names a flag token: its dashes (one or two) and its name as written, cut at the first `=`, so a
 * value is never shown. A name that is not letters, digits and dashes is described, not shown.
 */
function unsafeFlag(token: string): string {
  const dashes = token.length - token.replace(/^-+/, "").length;
  const name = token.slice(dashes).split("=")[0] ?? "";
  if (!FLAG_NAME.test(name)) return "a flag whose name is not letters, digits and dashes";
  return `${dashes === 1 ? "-" : "--"}${name} is not a known-safe flag`;
}

/** Why `extraArgs` (as snapshotOptions copied it) is refused under decision 58; empty when it is not. */
function extraArgsProblems(extra: unknown): string[] {
  if (extra === undefined) return [];
  if (!isObj(extra)) return ["extraArgs (not a record of flags)"];
  const out = new Set<string>();
  for (const key in extra) {
    const flag = safeFlag(key);
    const value = (extra as Record<string, unknown>)[key];
    if (flag === undefined) out.add(`extraArgs (${unsafeFlag(`--${key}`)})`);
    else if (value !== null && typeof value !== "string") out.add(`extraArgs (--${key} has a value that is not text)`);
    else if (value !== null && !flag.nextValue) out.add(`extraArgs (--${key} takes no separate value)`);
  }
  return [...out];
}

/**
 * Why `executableArgs` (as snapshotOptions copied it) is refused under decision 58; empty when it is not. Each
 * entry must be text. An entry that starts with `-` must be `--<listed>` or `--<listed>=<value>`. Any other entry
 * is a positional, which a JS runtime runs as its script: it is accepted only as the value directly after a bare
 * listed flag that takes one, and only when the program is the native CLI (`jsProgram` false). The entry after a
 * refused bare flag is taken as that flag's value and not reported again; no entry that is not a flag is shown.
 */
function executableArgsProblems(exec: unknown, jsProgram: boolean): string[] {
  if (exec === undefined) return [];
  if (!Array.isArray(exec)) return ["executableArgs (not a list)"];
  const out = new Set<string>();
  let next: "value" | "ignored" | "positional" = "positional";
  for (const entry of exec as unknown[]) {
    const expected = next;
    next = "positional";
    if (typeof entry !== "string") {
      out.add("executableArgs (an entry that is not text)");
      continue;
    }
    if (!entry.startsWith("-")) {
      if (expected === "positional") out.add("executableArgs (an entry that is not a flag)");
      continue;
    }
    const bare = !entry.includes("=");
    const name = bare ? entry : entry.slice(0, entry.indexOf("="));
    const flag = name.startsWith("--") ? safeFlag(name.slice(2)) : undefined;
    if (flag === undefined) {
      out.add(`executableArgs (${unsafeFlag(entry)})`);
      if (bare) next = "ignored";
    } else if (bare && flag.nextValue && !jsProgram) next = "value";
  }
  return [...out];
}

/** SDK 0.3.331 (`z6e`): a program path with one of these endings is run by a JS runtime, which gets `executableArgs`. */
const JS_PROGRAM_ENDINGS: readonly string[] = [".js", ".mjs", ".tsx", ".ts", ".jsx"];

/** True when `executableArgs` would go to a JS runtime. No path: the SDK's native CLI. Not text: assume so. */
function isJsProgram(path: unknown): boolean {
  if (!path) return false;
  return typeof path !== "string" || JS_PROGRAM_ENDINGS.some((ending) => path.endsWith(ending));
}

// ------------------------------------------------------------------ safe env names (decision 59)

/**
 * The allow list for the child's env, as [name, why it is safe]. Private and frozen: the check reads this, never
 * the exported Map, so a write to that Map changes nothing. A name is listed only when it cannot make the Claude
 * CLI or its runtime (Bun; Node for a JS CLI) load auth, settings or code. Three kinds are listed although their
 * value is a place: the config dir and the homes (the spawn check reads what the CLI takes auth from there), and
 * the program and system folders a process cannot run without, most of which Windows hands every child anyway
 * (marked "doubtful" in `sdlc/v0/tasks/T21/plan.md`, round 6). Checked against SDK 0.3.331 and CLI 2.1.331.
 */
const SAFE_ENV: readonly (readonly [name: string, reason: string])[] = Object.freeze(
  (
    [
      // The SDK's own names (59 a): it writes these into the child's env itself.
      [
        "CLAUDE_CODE_ENTRYPOINT",
        "SDK: a label for how the CLI was started (sdk-ts). The CLI branches on some labels, and each such branch also needs a name that is not listed.",
      ],
      ["CLAUDE_AGENT_SDK_VERSION", "SDK: a version label for the user agent."],
      ["CLAUDE_CODE_SDK_READS_SESSION_STATE", "SDK: a flag; session-state events go to the SDK host."],
      ["CLAUDE_CODE_SDK_READS_STARTUP_MARKS", "SDK: a flag; startup timing marks go to the SDK host."],
      ["CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING", "SDK: a flag; file checkpoints on."],
      [
        "CLAUDE_CODE_QUESTION_PREVIEW_FORMAT",
        "SDK: markdown or html for the AskUserQuestion preview; any other value is ignored.",
      ],
      ["CLAUDE_CODE_QUESTION_EXTENDED", "SDK: a flag for the AskUserQuestion tool."],
      ["CLAUDE_CODE_QUESTION_OPTIONAL_DESCRIPTIONS", "SDK: a flag for the AskUserQuestion tool."],
      [
        "BUN_ENABLE_CRASH_REPORTING",
        "SDK: the Bun runtime's crash reporter on or off (the SDK sets 0). Where reports go is another name, not listed.",
      ],
      [
        "CLAUDE_CONFIG_DIR",
        "SDK (session resume) and callers: names the config folder. The check reads what the CLI takes auth from there: the settings files of the sources in use, .claude.json and the legacy .config.json. Blank is refused.",
      ],
      [
        "CLAUDE_SECURESTORAGE_CONFIG_DIR",
        "SDK (session resume on Windows): names the folder or keychain entry of the stored sign-in only. That store holds OAuth sign-ins, the plan login; a config file, settings file or helper in that folder is not read.",
      ],
      // The plan login (59 g).
      ["CLAUDE_CODE_OAUTH_TOKEN", "The plan login itself, not per-call billing (decision 59 g, T19)."],
      // The home: the check reads the config under it.
      [
        "HOME",
        "The home folder on POSIX. The check reads .claude.json, the legacy config file, the user settings and the Anthropic profile store under every home the child can resolve.",
      ],
      [
        "USERPROFILE",
        "The home folder on Windows, which Windows gives every child anyway. The check reads the same files under it as under HOME.",
      ],
      // Programs and system folders (doubtful: a place, but nothing runs without them).
      [
        "PATH",
        "Where programs are found; nothing runs without it. It chooses the programs the CLI starts by bare name, which run as its children and cannot change the CLI's own env or auth.",
      ],
      [
        "SYSTEMROOT",
        "The Windows folder; networking fails without it and Windows gives it to every child anyway. The CLI finds reg.exe for the policy keys through the kernel's own path, not this name.",
      ],
      ["WINDIR", "The Windows folder under its older name; Windows gives it to every child anyway."],
      ["SYSTEMDRIVE", "The drive letter of Windows; Windows gives it to every child anyway."],
      ["TEMP", "The folder for scratch files; Windows gives it to every child anyway. Not auth, settings or code."],
      ["TMP", "The folder for scratch files under the name some programs read first. Not auth, settings or code."],
      ["TMPDIR", "The folder for scratch files on POSIX. Not auth, settings or code."],
      [
        "HOMEDRIVE",
        "Windows gives it to every child anyway. The CLI's home is USERPROFILE, never this; Git reads it for its own config.",
      ],
      [
        "HOMEPATH",
        "Windows gives it to every child anyway. The CLI's home is USERPROFILE, never this; Git reads it for its own config.",
      ],
      // Identity labels.
      ["USERNAME", "The account name, a label; Windows gives it to every child anyway."],
      ["USERDOMAIN", "The account's domain, a label; Windows gives it to every child anyway."],
      ["LOGONSERVER", "The logon server, a label; Windows gives it to every child anyway."],
      ["USER", "The account name on POSIX, a label."],
      ["LOGNAME", "The login name on POSIX, a label."],
      // Locale, time zone, terminal.
      ["LANG", "Language and character set for text; at most it names locale data tables."],
      ["LC_ALL", "Language and character set for text; at most it names locale data tables."],
      ["LC_CTYPE", "The character set for text; at most it names locale data tables."],
      ["TZ", "The time zone; at most it names a zone data file."],
      ["TERM", "The terminal type, a name looked up for screen codes; the child runs without a terminal."],
    ] as const
  ).map((row) => Object.freeze(row)),
);

/**
 * Decision 59: the only env names a child is started with unless `allowApiKey` is true, as name to the reason it
 * is safe. On win32 a name matches in any ASCII case. A copy for readers: see SAFE_ENV.
 */
export const SAFE_ENV_NAMES: ReadonlyMap<string, string> = Object.freeze(new Map(SAFE_ENV));

/** The listed names, exact (they are upper-case ASCII). Private: see SAFE_ENV. */
const SAFE_ENV_EXACT: ReadonlySet<string> = new Set(SAFE_ENV.map(([name]) => name));

/** True when every character of `text` is ASCII. */
function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x7f) return false;
  return true;
}

/** How the check treats an env name, as the child reads it (cut at the first '='). */
type NameKind = "billing" | "managed" | "nameless" | "listed" | "unlisted";

/**
 * Sorts an env name. In this order: a billing name of decisions 24, 27 and 55 (PLAN_AUTH_VARS); the managed
 * settings path (decision 54); nameless (empty, or starting with '=': Windows' hidden per-drive entries, or an
 * entry with no name, which no program reads by a name); listed (SAFE_ENV); else unlisted.
 * win32 folds case. For the billing names the fold is JavaScript's, which also maps a few letters outside ASCII
 * onto ASCII ones: wider than Windows needs, which can only refuse more. For the list only ASCII letters fold,
 * and a name with a character outside ASCII is never listed: there the wide fold would hand the child a name
 * that Windows may read as another variable.
 */
function sortName(platform: NodeJS.Platform, name: string): NameKind {
  const fold = folder(platform);
  const folded = fold(name);
  if (PLAN_AUTH_VARS.some((v) => fold(v) === folded)) return "billing";
  if (fold(MANAGED_PATH) === folded) return "managed";
  if (name === "" || name.startsWith("=")) return "nameless";
  if (platform === "win32") return isAscii(name) && SAFE_ENV_EXACT.has(name.toUpperCase()) ? "listed" : "unlisted";
  return SAFE_ENV_EXACT.has(name) ? "listed" : "unlisted";
}

/** The longest env name a refusal shows as written. */
const SHOWN_NAME_MAX = 64;

/**
 * How a refusal names an env name the caller wrote: as written when it is plain printable ASCII with no space and
 * no '=' and of ordinary length, else described. A name is never cut or escaped into the message, so nothing a
 * caller hides in an odd name is shown.
 */
function shownEnvName(name: string): string {
  let plain = name.length > 0 && name.length <= SHOWN_NAME_MAX;
  for (let i = 0; plain && i < name.length; i++) {
    const c = name.charCodeAt(i);
    plain = c > 0x20 && c < 0x7f && c !== 0x3d;
  }
  return plain ? name : "a name that is not plain printable text";
}

/** One name of the SDK's env object as the child would read it, each part read once. */
interface EnvEntry {
  /** The key as written. */
  key: string;
  /** The name the child reads: the key cut at the first '=' (see childPair). */
  name: string;
  /** The value the child reads. */
  value: string;
  /** True for an own key of the env object, false for one it inherits. */
  own: boolean;
}

/** Every `for...in` key of `env` with a value (Node drops `undefined`), own and inherited, as Node's spawn copies them. */
function envEntries(env: object): EnvEntry[] {
  const out: EnvEntry[] = [];
  for (const key in env) {
    const raw = childValue((env as Record<string, unknown>)[key]);
    if (raw === undefined) continue;
    const [name, value] = childPair(key, raw);
    out.push({ key, name, value, own: Object.hasOwn(env, key) });
  }
  return out;
}

/**
 * Decision 59 (a), (d): the env a child is started with, built new from `entries`. Only listed names; each under
 * the name as written (the part before '=') with the value the child would read. Several entries for one name
 * (two spellings on win32, or a key with '=' beside the plain one) give one: an own key wins over an inherited
 * one, then the first key in sort order, which is the one Node's spawn keeps on win32. Unlisted and nameless
 * entries are left out, and so are billing names (a set one refuses the session; an empty one counts as unset,
 * decisions 59 h and 61 b). The record has no prototype and is frozen.
 */
function listedEnv(platform: NodeJS.Platform, entries: readonly EnvEntry[]): Readonly<Record<string, string>> {
  const fold = folder(platform);
  const winners = new Map<string, EnvEntry>();
  for (const e of entries) {
    if (sortName(platform, e.name) !== "listed") continue;
    const cur = winners.get(fold(e.name));
    if (cur === undefined || (e.own !== cur.own ? e.own : e.key < cur.key)) winners.set(fold(e.name), e);
  }
  const out = blank() as Record<string, string>;
  for (const e of entries) if (winners.get(fold(e.name)) === e) define(out, e.name, e.value);
  return Object.freeze(out);
}

/** Env names by folded name, each with every value, from entries (as `layer` builds them from an object). */
function namesOf(entries: readonly EnvEntry[], fold: (name: string) => string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const e of entries) out.set(fold(e.name), [...(out.get(fold(e.name)) ?? []), e.value]);
  return out;
}

// ------------------------------------------------------------------ what a child would get

/**
 * What a child process would be started with, as the check reads it. Built from the options before `query()`
 * (optionsView) and again from the SDK's own spawn request (spawnView, decision 57); collectReasons judges both.
 */
interface ChildView {
  platform: NodeJS.Platform;
  /** Env names as the child reads them (cut at the first '=', folded on win32), each with every candidate value. */
  env: Map<string, string[]>;
  /** The child's working directory, absolute. */
  cwd: string;
  /** Per-call auth found while the view was built (managed settings). */
  bill: string[];
  /** Parts the check cannot fully read, found while the view was built. */
  unread: string[];
  /** Decision 61 (a): plugins found while the view was built (an option, a flag, the SDK's own record). */
  plugins: string[];
  /** Each `--settings` value the child gets: its name in a refusal, its name as a settings source, the value. */
  flagSettings: [name: string, source: string, value: unknown][];
  /** The settings sources the child loads (all three when they could not be read). */
  sources: readonly unknown[];
  /** The refusal when the sources could not be read. */
  sourcesUnread: string | undefined;
  /** The homes the child may resolve, each with the name it comes from; relative ones are against `cwd`. */
  homes: () => Home[];
  /**
   * Decision 59 (b): the unlisted names the caller wrote in `options.env`, as a refusal shows them. Filled only
   * for a driver that starts a child (see SnapshotOptions.pinChild).
   */
  unlisted: string[];
  /**
   * The spawn check only: the env the child is really started with, by folded name (one value each). `env` is
   * then every candidate value in the SDK's env object, a superset of it.
   */
  child?: Map<string, string[]>;
}

/** A home folder the child may resolve, and the env name (or other source) it comes from, for a refusal. */
interface Home {
  name: string;
  value: string;
}

/** The fold of an env name on `platform`: upper case on win32 (names are case-insensitive there). */
function folder(platform: NodeJS.Platform): (name: string) => string {
  return platform === "win32" ? (n: string) => n.toUpperCase() : (n: string) => n;
}

/** The nearest dir at or above `dir` that holds a `.git` entry (a repo or a worktree), if any. */
function gitRootOf(dir: string): string | undefined {
  for (let d = dir; ; d = dirname(d)) {
    if (pathExists(join(d, ".git"))) return d;
    if (dirname(d) === d) return undefined;
  }
}

const CONFIG_DIR = "CLAUDE_CONFIG_DIR";

/**
 * The env names the check finds the child's config by: the config dir, the homes, and the three names that move
 * the Anthropic profile store. In the child's own env they are read (or, the last three, never passed on). A
 * settings `env` block that sets one is refused, set at all (see judgeEnvBlock): CLI 2.1.331 applies such a block
 * after it has started and then reads its user settings and sign-in from the new place (measured: a user or
 * `--settings` block with `CLAUDE_CONFIG_DIR`, in any case on win32 and blank too, made the CLI use an
 * `apiKeyHelper` from the other folder's settings.json; `ANTHROPIC_CONFIG_DIR` and `APPDATA` moved the profile
 * store).
 */
const PLACE_NAMES: readonly string[] = Object.freeze([
  CONFIG_DIR,
  "HOME",
  "USERPROFILE",
  "ANTHROPIC_CONFIG_DIR",
  "APPDATA",
  "XDG_CONFIG_HOME",
]);

/** The names a settings `env` block is refused for with the billing text: decisions 24, 27 and 55, and 54's path. */
const BLOCK_BILLING_NAMES: readonly string[] = Object.freeze([...PLAN_AUTH_VARS, MANAGED_PATH]);

/** What one settings `env` block sets that refuses a session; see judgeEnvBlock. */
interface BlockVerdict {
  /** Billing names that are set (decision 61 b: any value but ""), as BLOCK_BILLING_NAMES spells them. */
  billing: string[];
  /** The PLACE_NAMES the block sets at all, as that list spells them. */
  places: string[];
  /** Every other name that is not on SAFE_ENV_NAMES and is set, as a refusal shows it. */
  unlisted: string[];
  /** Decision 61 (c): true when the block sets the OAuth token name to anything but "" or a token-shaped string. */
  token: boolean;
}

/**
 * Decision 60: one settings `env` block, judged name by name by the rules `options.env` follows. The CLI applies
 * such a block to its own env after it has started, so the check can leave nothing out of it: a name that may
 * not be set refuses the session. Each key of the block is one name, matched whole (win32 folds case, as
 * sortName does):
 * - a billing name, or the managed-settings path, that is set keeps the billing refusal (60 c);
 * - a name the check finds the child's config by (PLACE_NAMES) is refused when set at all, "" too, whether it
 *   is on the list or not (round 6);
 * - the OAuth token name passes only as "" or a string with the shape of a plan token (decision 61 c): the CLI
 *   would apply the text of any other JSON value, and the check does not copy that conversion for a credential;
 * - any other name on SAFE_ENV_NAMES goes ahead, with any value;
 * - any other name that is set is refused (60 a). An empty key and a key that holds '=' are never on the list
 *   (CLI 2.1.331 does not apply them; refused all the same).
 * Unset (60 b as decision 61 b rewrote it) is the empty string alone: white space is a value. Every other JSON
 * value counts as set: the CLI applies the text of a list, a number or a boolean, and may apply or skip an
 * object or null (fail closed).
 */
function judgeEnvBlock(platform: NodeJS.Platform, block: Record<string, unknown>): BlockVerdict {
  const fold = folder(platform);
  const keys = Object.keys(block);
  const isSet = (key: string): boolean => {
    const value = block[key];
    return !(typeof value === "string" && isUnset(value));
  };
  /** The keys that spell `name`: one on POSIX, any case of it on win32. */
  const keysFor = (name: string): string[] => keys.filter((key) => fold(key) === fold(name));
  const billing = BLOCK_BILLING_NAMES.filter((name) => keysFor(name).some(isSet));
  const places = PLACE_NAMES.filter((name) => keysFor(name).length > 0);
  const judged = new Set([...BLOCK_BILLING_NAMES, ...PLACE_NAMES].flatMap(keysFor));
  const unlisted = keys.filter((key) => !judged.has(key) && isSet(key) && sortName(platform, key) !== "listed");
  const token = keysFor(OAUTH_TOKEN).some((key) => {
    const value = block[key];
    return !(typeof value === "string" && (isUnset(value) || planTokenShaped(value)));
  });
  return { billing, places, unlisted: [...new Set(unlisted.map(shownEnvName))], token };
}

/**
 * win32: true for `X:name`, a drive letter with no slash after it. Windows resolves such a path against a hidden
 * per-drive entry of the child's own env (`=X:`), which the check cannot see, so the check and the child could
 * read two different folders. Refused instead of resolved.
 */
function driveRelative(platform: NodeJS.Platform, path: string): boolean {
  return platform === "win32" && /^[A-Za-z]:(?![\\/])/.test(path);
}

/**
 * win32: true when a part of the absolute `path` (after its root) ends in a dot or a blank. Windows cuts such
 * endings in places where Node's fs, which the check reads with, takes every part as written:
 * - the cwd of a new process loses dots and blanks at the end of its last part and one dot at the end of any
 *   part, also behind the `\\?\` prefix (measured on Windows 11: a child started with cwd `C:\x\proj.` runs in
 *   `C:\x\proj`, and the bundled CLI used a project `apiKeyHelper` from there);
 * - CLI 2.1.331 lets Windows resolve a config dir or home that is not drive-absolute (`rel.`, `\x\conf.`), and
 *   a part then loses one dot at its end (measured: with `CLAUDE_CONFIG_DIR=rel.` the key in
 *   `rel\.claude.json` was used); a drive-absolute one it reads as written.
 * The check would read one folder and the child another, so such a path is refused instead of read (CUT_NOTE),
 * in every form: which forms the child resolves the Windows way is the child's business. No ordinary Windows tool
 * can make or enter a folder with such a name. '.' and '..' parts are gone from an absolute path.
 */
function cutByWindows(platform: NodeJS.Platform, path: string): boolean {
  if (platform !== "win32") return false;
  const parts = path.slice(win32.parse(path).root.length).split(/[\\/]/);
  return parts.some((part) => part.endsWith(".") || part.endsWith(" "));
}

/** Why a path that cutByWindows flags is refused, as a refusal words it. */
const CUT_NOTE = "a part of it ends in a dot or a blank, which Windows may cut, so the child could use another folder";

/** Where the child keeps its config, as the check resolves it. */
interface Places {
  /** The config dirs the child may use (every `CLAUDE_CONFIG_DIR` candidate that names a folder), absolute. */
  conf: string[];
  /** True when the child may use its home instead: no config dir in its env, or one that names no folder. */
  fallback: boolean;
  /** The homes the child may resolve, absolute. Empty unless asked for. */
  homes: string[];
  /** The homes again with surrounding blanks cut, as the CLI cuts the name it builds the profile store from. */
  trimmedHomes: string[];
  /** Places the check cannot resolve as the child would. */
  problems: string[];
}

/**
 * A folder name as the CLI may spell it. CLI 2.1.331 turns its config home (`CLAUDE_CONFIG_DIR`, else
 * `<home>/.claude`) into Unicode form NFC before it reads the settings files and the legacy config file there,
 * while it reads `.claude.json` under the name as given. On a file system that keeps the two spellings apart
 * (NTFS, ext4) those are two folders, so both are read (measured: a key in the NFC-named folder was used while the
 * env named the other spelling).
 */
function spellings(path: string): string[] {
  const nfc = path.normalize("NFC");
  return nfc === path ? [path] : [path, nfc];
}

/**
 * The config dirs and homes of the view's child. `needHomes`: "fallback" resolves the homes only when the child
 * may fall back to one (the first check with the user source), "always" for the spawn check, which also looks
 * for the profile store under them.
 */
function placesOf(v: ChildView, needHomes: "never" | "fallback" | "always"): Places {
  const fold = folder(v.platform);
  const problems: string[] = [];
  const named = v.env.get(fold(CONFIG_DIR)) ?? [];
  const conf = new Set<string>();
  for (const d of named) {
    if (namesNoFolder(d)) continue; // refused by collectReasons (decision 53)
    if (driveRelative(v.platform, d)) {
      problems.push(`${CONFIG_DIR} (a drive-relative path)`);
      continue;
    }
    if (cutByWindows(v.platform, resolve(v.cwd, d))) problems.push(`${CONFIG_DIR} (${CUT_NOTE})`);
    for (const form of spellings(d)) conf.add(resolve(v.cwd, form));
  }
  // `child` is the env the child really gets (spawn check); the candidates are a superset of it.
  const own = v.child?.get(fold(CONFIG_DIR));
  const fallback =
    named.length === 0 || named.some(namesNoFolder) || (v.child !== undefined && (own ?? []).every(namesNoFolder));
  const homes = new Set<string>();
  const trimmedHomes = new Set<string>();
  if (needHomes === "always" || (needHomes === "fallback" && fallback)) {
    for (const h of v.homes()) {
      if (driveRelative(v.platform, h.value)) {
        problems.push(`${h.name} (a drive-relative path)`);
        continue;
      }
      if (cutByWindows(v.platform, resolve(v.cwd, h.value))) problems.push(`${h.name} (${CUT_NOTE})`);
      for (const form of spellings(h.value)) homes.add(resolve(v.cwd, form));
      if (namesNoFolder(h.value)) continue;
      for (const form of spellings(h.value.trim())) trimmedHomes.add(resolve(v.cwd, form));
    }
  }
  return { conf: [...conf], fallback, homes: [...homes], trimmedHomes: [...trimmedHomes], problems };
}

/**
 * Decision 59 (e), (i): the config files the CLI takes a Console key (`primaryApiKey`) from, for the view's
 * child. CLI 2.1.331 reads one of two files: the legacy `<config home>/.config.json` when it is a non-empty
 * file, else `.claude.json` under `CLAUDE_CONFIG_DIR`, or under the home when no config dir is set (the config
 * home is then `<home>/.claude`). Both are returned wherever the child may look: a key in either is refused.
 * The CLI also applies the top-level `env` block of that file to its own env, whatever the settings sources
 * (measured); collectReasons judges it like a settings block (proposed 60 g).
 */
function configFiles(p: Places): string[] {
  const files = new Set<string>();
  for (const d of p.conf) for (const f of [".claude.json", ".config.json"]) files.add(join(d, f));
  if (p.fallback) {
    for (const h of p.homes) {
      files.add(join(h, ".claude.json"));
      files.add(join(h, ".claude", ".config.json"));
    }
  }
  return [...files];
}

/**
 * The Anthropic profile stores the view's child may use with no env name (proposed decision 59 j). CLI 2.1.331
 * looks in `ANTHROPIC_CONFIG_DIR`, else on win32 in `%APPDATA%/Anthropic`, else
 * `%USERPROFILE%/AppData/Roaming/Anthropic`; on POSIX in `$XDG_CONFIG_HOME/anthropic`, else
 * `$HOME/.config/anthropic`. The three names that move it are not on SAFE_ENV, so only the homes are left; both
 * layouts are looked at on every platform (a superset).
 */
function profileStores(p: Places): string[] {
  const dirs = new Set<string>();
  for (const h of p.trimmedHomes) {
    dirs.add(join(h, "AppData", "Roaming", "Anthropic"));
    dirs.add(join(h, ".config", "anthropic"));
  }
  return [...dirs];
}

/**
 * True when the profile store `dir` holds a sign-in the CLI would use with no env name: the profile named by
 * its `active_config` entry (any name, so the entry alone counts), else `configs/default.json`.
 */
function holdsProfile(dir: string): boolean {
  return pathExists(join(dir, "active_config")) || pathExists(join(dir, "configs", "default.json"));
}

/**
 * The folders the child may take as its config home: every config dir it may use and, where it may fall back to
 * a home, `<home>/.claude`. Its user settings files and its `skills/` folder live there.
 */
function configHomes(p: Places): string[] {
  const dirs = new Set(p.conf);
  if (p.fallback) for (const h of p.homes) dirs.add(join(h, ".claude"));
  return [...dirs];
}

/** The settings files the child may load, as [source, path], per the view's sources (decision 27 reading). */
function settingsFiles(v: ChildView, p: Places): [string, string][] {
  const { cwd } = v;
  const files: [string, string][] = [];
  if (v.sources.includes("user")) {
    // cowork_settings.json replaces settings.json when CLAUDE_CODE_USE_COWORK_PLUGINS is set: read both.
    for (const d of configHomes(p)) {
      for (const f of ["settings.json", "cowork_settings.json"]) files.push(["user", join(d, f)]);
    }
  }
  if (v.sources.includes("project")) files.push(["project", join(cwd, ".claude", "settings.json")]);
  if (v.sources.includes("local")) {
    const locals = new Set([join(cwd, ".claude", "settings.local.json")]);
    // Decision 55 (c): the POSIX CLI reads the local file under the git root of cwd. Read the root above cwd
    // and above its real path (the CLI's canonical root), whoever owns it: a superset can only fail closed.
    if (v.platform !== "win32") {
      const starts = [cwd];
      try {
        starts.push(realpathSync.native(cwd));
      } catch {
        // no real path: cwd alone
      }
      for (const s of starts) {
        const root = gitRootOf(s);
        if (root !== undefined) locals.add(join(root, ".claude", "settings.local.json"));
      }
    }
    for (const f of locals) files.push(["local", f]);
  }
  return files;
}

// ------------------------------------------------------------------ managed policy (decision 55 f)

/** Where the check looks for managed settings. Tests install a stub with setManagedPolicyProbe. */
export interface ManagedPolicyProbe {
  /** The managed settings files to look for on `platform` (existence alone refuses). */
  files(platform: NodeJS.Platform): readonly string[];
  /** True when this registry key exists. Read-only. Asked only on win32, for each POLICY_KEYS entry. */
  registryKeyExists(key: string): boolean;
}

/** The ClaudeCode policy keys the CLI reads on Windows. */
const POLICY_KEYS: readonly string[] = ["HKLM\\SOFTWARE\\Policies\\ClaudeCode", "HKCU\\SOFTWARE\\Policies\\ClaudeCode"];
const REG_EXE = "C:\\Windows\\System32\\reg.exe";

/**
 * The real managed paths (each `managed-settings.json` and its `managed-settings.d` drop-in dir; on Windows
 * also the older ProgramData file) and a real, read-only registry reader: `reg.exe query <key>` run with
 * execFileSync and no shell. Exit code 0 means the key exists and 1 means it does not; any other outcome
 * (no reg.exe, a timeout) counts as existing, so the check fails closed. It never writes the registry.
 */
export const DEFAULT_MANAGED_POLICY_PROBE: ManagedPolicyProbe = Object.freeze({
  files(platform: NodeJS.Platform): readonly string[] {
    const dir =
      platform === "win32"
        ? "C:/Program Files/ClaudeCode"
        : platform === "darwin"
          ? "/Library/Application Support/ClaudeCode"
          : "/etc/claude-code";
    const out = [`${dir}/managed-settings.json`, `${dir}/managed-settings.d`];
    if (platform === "win32") out.push("C:/ProgramData/ClaudeCode/managed-settings.json");
    return out;
  },
  registryKeyExists(key: string): boolean {
    if (process.platform !== "win32") return false; // this host has no registry to read
    try {
      execFileSync(REG_EXE, ["query", key], { stdio: "ignore", windowsHide: true, timeout: 15_000 });
      return true;
    } catch (e) {
      return (e as { status?: unknown }).status !== 1;
    }
  },
});

let policyProbe: ManagedPolicyProbe = DEFAULT_MANAGED_POLICY_PROBE;

/** TEST-ONLY: replaces the probe the check uses; `undefined` restores DEFAULT_MANAGED_POLICY_PROBE. */
export function setManagedPolicyProbe(probe: ManagedPolicyProbe | undefined): void {
  policyProbe = probe ?? DEFAULT_MANAGED_POLICY_PROBE;
}

// ------------------------------------------------------------------ one snapshot (decision 55 e, round 4)

/** The SDK option fields the check reads. */
const AUTH_FIELDS = [
  "env",
  "settings",
  "settingSources",
  "cwd",
  "extraArgs",
  "executableArgs",
  "projectConfigRoot",
  "managedSettings",
  "hostSpawn",
  "plugins",
  "pluginDelivery",
] as const;
type AuthField = (typeof AUTH_FIELDS)[number];

/** Marks an auth field the snapshot could not copy into plain data; the check refuses it. */
const UNREADABLE: object = Object.freeze(Object.create(null));

/** Checked-mode snapshots this module built: frozen, with inert auth fields. Only these skip the copy. */
const SNAPSHOTS = new WeakSet<object>();

/** Snapshots built for a driver that starts a child (`pinChild`): decision 59 (b) applies to their env. */
const STARTS_CHILD = new WeakSet<object>();

/** Env records the driver pinned from `process.env` because the caller gave none: inherited, not written. */
const PINNED_ENVS = new WeakSet<object>();

const isObj = (v: unknown): v is object => (typeof v === "object" && v !== null) || typeof v === "function";

/** A new record with no prototype, so it has no inherited key and never will. */
const blank = (): Record<string, unknown> => Object.create(null) as Record<string, unknown>;

/**
 * The child's working directory as the check resolves it: a `cwd` that names a folder made absolute, else this
 * process's (see namesNoFolder). The child is started in exactly this folder.
 */
function checkedCwd(cwd: unknown): string {
  return typeof cwd === "string" && !namesNoFolder(cwd) ? resolve(cwd) : process.cwd();
}

/** Sets `key` as a plain data property (a `__proto__` key stays a key). */
function define(o: object, key: string, value: unknown): void {
  Object.defineProperty(o, key, { value, enumerable: true, writable: true, configurable: true });
}

/** An argument as the child gets it: an object is turned into its string once (childValue), primitives kept. */
const argValue = (v: unknown): unknown => (isObj(v) ? childValue(v) : v);

/** Parsed JSON rebuilt as frozen data: arrays and null-prototype records of primitives. */
function inertJson(v: unknown): unknown {
  if (Array.isArray(v)) return Object.freeze(Array.from(v as unknown[], inertJson));
  if (!isObj(v)) return v;
  const out = blank();
  for (const k of Object.keys(v)) define(out, k, inertJson((v as Record<string, unknown>)[k]));
  return Object.freeze(out);
}

/** A string record as the child gets it: every for...in key read once, each value turned into its string once. */
function inertEnv(src: object): Record<string, string> {
  const out = blank() as Record<string, string>;
  for (const k in src) {
    const value = childValue((src as Record<string, unknown>)[k]);
    if (value !== undefined) define(out, k, value);
  }
  return Object.freeze(out);
}

/**
 * New, frozen, plain-data copies of the auth fields, each caller value read once. Never the caller's object,
 * however plain it looks: nothing the caller holds stays reachable from the result. A throw (a getter, trap,
 * toJSON, a cycle, a BigInt) or a shape with no checkable form gives UNREADABLE, which the check refuses.
 */
const COPY: Record<AuthField, (v: unknown) => unknown> = {
  // SDK 0.3.331: `env ? {...env} : {...process.env}`; a falsy env counts as omitted, a truthy primitive is spread.
  env: (v) => (v ? inertEnv(Object(v) as object) : v),
  settings(v) {
    if (!isObj(v)) return v; // a string (JSON text or a path) or a primitive the check refuses
    if (typeof v === "function") return UNREADABLE;
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return UNREADABLE;
    const sent: unknown = JSON.parse(JSON.stringify(v) ?? "null"); // as the SDK sends it: toJSON applies, once
    return isJsonObject(sent) ? inertJson(sent) : UNREADABLE;
  },
  settingSources(v) {
    if (!isObj(v)) return v;
    return Array.isArray(v) ? Object.freeze(Array.from(v as unknown[], argValue)) : UNREADABLE;
  },
  cwd: (v) => (v === undefined || typeof v === "string" ? v : UNREADABLE),
  extraArgs(v) {
    if (!isObj(v)) return v;
    const out = blank();
    for (const k in v) define(out, k, argValue((v as Record<string, unknown>)[k]));
    return Object.freeze(out);
  },
  executableArgs(v) {
    if (!isObj(v)) return v;
    return Array.isArray(v) ? Object.freeze(Array.from(v as unknown[], argValue)) : UNREADABLE;
  },
  // Refused whenever they are not undefined (decisions 53, 54), so under the check they never reach query().
  projectConfigRoot: (v) => v,
  managedSettings: (v) => v,
  // Refused when set (decision 59 f); `undefined` and `null` are not set, as in the SDK.
  hostSpawn: (v) => v,
  // Refused whenever they are not undefined (decision 61 a), so under the check they never reach query().
  plugins: (v) => v,
  pluginDelivery: (v) => v,
};

/**
 * The one read of a caller's options: every top-level value (enumerable keys, own and inherited, plus any auth
 * field `in` the options) read exactly once into a new null-prototype record, values kept as they are. An auth
 * field whose read throws becomes UNREADABLE. A snapshot this module built is returned as is.
 */
export function readOptionsOnce(options: unknown): Record<string, unknown> {
  const out = blank();
  if (!isObj(options)) return out;
  if (SNAPSHOTS.has(options)) return options as Record<string, unknown>;
  const src = options as Record<string, unknown>;
  const keys = new Set<string>();
  for (const k in src) keys.add(k);
  for (const f of AUTH_FIELDS) if (!keys.has(f) && f in src) keys.add(f);
  for (const k of keys) {
    if (!(AUTH_FIELDS as readonly string[]).includes(k)) {
      define(out, k, src[k]);
      continue;
    }
    let value: unknown;
    try {
      value = src[k];
    } catch {
      value = UNREADABLE;
    }
    define(out, k, value);
  }
  return out;
}

export interface SnapshotOptions {
  /**
   * For the driver that starts the child (SdkDriver): fix what the child would otherwise take from this process
   * after the check. An omitted env becomes a frozen copy of `process.env` taken now (SDK 0.3.331 otherwise reads
   * `process.env` inside `query()`), and `cwd` becomes the absolute path the check resolves (an omitted or
   * relative cwd otherwise follows a later `process.chdir`). The snapshot is also marked as one a child will be
   * started from, so the check refuses a name the caller wrote in `options.env` that is not on SAFE_ENV_NAMES
   * (decision 59 b: the spawn check leaves unlisted names out, and that must not be silent for a caller who
   * asked for the name). A pinned copy of `process.env` is the full copy and is never refused for such names.
   */
  pinChild?: boolean;
  /** `allowApiKey`: the check is off, so only read once and freeze the top level; the caller's values are kept. */
  unchecked?: boolean;
  /**
   * Decision 57: the driver's own spawn function, put in the snapshot as `spawnClaudeCodeProcess` in place of
   * the caller's (which the driver's function wraps). Ignored when `unchecked`.
   */
  spawn?: unknown;
}

/**
 * Decision 55 (e), round 4: the SDK options as one inert value, built here. The caller's options are read
 * exactly once (readOptionsOnce). The result is a new frozen null-prototype object of own data properties. Each
 * auth field in it is new plain data (COPY): frozen arrays and null-prototype records of primitives, with no
 * accessor, Proxy, toJSON, inherited key or caller object inside. Other values (callbacks, hooks,
 * abortController, ...) keep their identity: they are code or handles, and they do not build the child's env,
 * settings or settings flags. Check this object and hand the same object to `query()`. A snapshot of a
 * snapshot is the same object.
 */
export function snapshotOptions(options: unknown, how: SnapshotOptions = {}): Readonly<Record<string, unknown>> {
  const unchecked = how.unchecked === true;
  const pin = how.pinChild === true && !unchecked;
  const top = readOptionsOnce(options);
  if (SNAPSHOTS.has(top) && !unchecked && !pin && how.spawn === undefined) return top;
  const out = blank();
  for (const k of Object.keys(top)) {
    const v = top[k];
    if (unchecked || !(AUTH_FIELDS as readonly string[]).includes(k)) {
      define(out, k, v);
      continue;
    }
    if (k === "env" && isObj(v) && PINNED_ENVS.has(v)) {
      define(out, k, v); // a copy this module pinned from process.env: already inert, and it stays "inherited"
      continue;
    }
    let value: unknown;
    try {
      value = v === UNREADABLE ? v : COPY[k as AuthField](v); // a copy of a copy keeps the mark
    } catch {
      value = UNREADABLE;
    }
    define(out, k, value);
  }
  if (pin && !out.env) {
    const pinned = inertEnv(process.env);
    PINNED_ENVS.add(pinned);
    define(out, "env", pinned);
  }
  if (pin && out.cwd !== UNREADABLE) define(out, "cwd", checkedCwd(out.cwd));
  if (!unchecked && how.spawn !== undefined) define(out, "spawnClaudeCodeProcess", how.spawn);
  if (!unchecked) SNAPSHOTS.add(out);
  if (pin || STARTS_CHILD.has(top)) STARTS_CHILD.add(out);
  return Object.freeze(out);
}

// ------------------------------------------------------------------ the check

/**
 * The first check's view (before `query()`): what a child would get by the options, over one snapshot
 * (snapshotOptions; a snapshot is read as it is, never copied again). The env is `process.env` overlaid by
 * `options.env` (effectiveChildEnv, a superset of every way the SDK builds the child env). Refused here: an auth
 * field the snapshot could not copy, a flag that is not on SAFE_CLI_FLAGS (decision 58), `projectConfigRoot`
 * and `managedSettings` set at all (decisions 53, 54), settings sent over stdin (`settingsDelivery`), and
 * `hostSpawn` (decision 59 f), and `plugins` and `pluginDelivery` set at all (decision 61 a). For the snapshot
 * of a driver that starts a child it also lists the unlisted names the caller wrote in `options.env` (decision
 * 59 b); "" counts as unset there, as for a billing name, and white space does not (decision 61 b).
 */
function optionsView(platform: NodeJS.Platform, raw: unknown): ChildView {
  const snapshot = snapshotOptions(raw);
  const opts = blank() as Record<AuthField, unknown>;
  const unread: string[] = [];
  for (const f of AUTH_FIELDS) {
    opts[f] = snapshot[f];
    if (opts[f] !== UNREADABLE) continue;
    unread.push(`${f} (unreadable)`);
    opts[f] = undefined;
  }
  const fold = folder(platform);
  const env = effectiveChildEnv(opts.env, platform);
  unread.push(...extraArgsProblems(opts.extraArgs));
  unread.push(...executableArgsProblems(opts.executableArgs, isJsProgram(snapshot.pathToClaudeCodeExecutable)));
  if (opts.projectConfigRoot !== undefined) unread.push("projectConfigRoot");
  if (opts.hostSpawn !== undefined && opts.hostSpawn !== null) {
    unread.push("hostSpawn (the SDK would start the child through it, after the check)");
  }
  const unlisted = new Set<string>();
  if (STARTS_CHILD.has(snapshot) && isObj(opts.env) && !PINNED_ENVS.has(opts.env)) {
    for (const e of envEntries(opts.env)) {
      if (sortName(platform, e.name) === "unlisted" && !isUnset(e.value)) unlisted.add(shownEnvName(e.name));
    }
  }
  // Decision 61 (a): set at all, the SDK's default written out (`pluginDelivery: "argv"`) and an empty list too.
  const plugins = (["plugins", "pluginDelivery"] as const).filter((f) => opts[f] !== undefined);
  const delivery = snapshot.settingsDelivery;
  if (delivery !== undefined && delivery !== "argv") {
    unread.push("settingsDelivery (settings sent after the child starts cannot be checked)");
  }
  const sourcesOk = sourcesReadable(opts.settingSources);
  return {
    platform,
    env,
    cwd: checkedCwd(opts.cwd),
    bill: opts.managedSettings === undefined ? [] : ["managedSettings"],
    unread,
    plugins,
    flagSettings: opts.settings === undefined ? [] : [["settings", "options.settings", opts.settings]],
    sources: sourcesOk && Array.isArray(opts.settingSources) ? (opts.settingSources as unknown[]) : ALL_SOURCES,
    sourcesUnread: sourcesOk ? undefined : 'settingSources (not a list of "user", "project" or "local")',
    homes: () =>
      [
        { name: "this process's home", value: homedir() },
        ...["HOME", "USERPROFILE"].flatMap((name) => (env.get(fold(name)) ?? []).map((value) => ({ name, value }))),
      ].filter((h) => !isUnset(h.value)), // a home of white space is a folder name (decision 61 b)
    unlisted: [...unlisted],
  };
}

/**
 * Every reason a child with this view could bill per call (decisions 24, 27, 53, 54, 55), in message order.
 * `bill`: per-call auth that is set (env vars, managed settings options, flags, files and policy keys, helper
 * settings, settings `env` blocks). `unread`: parts or settings files the check cannot fully read, refused
 * instead of mirroring the CLI (decisions 53, 55).
 * Settings sources read: every `--settings` value (always), and per the view's sources the user files under
 * each candidate config dir, the project and local files under cwd, and on POSIX the local file under the git
 * root above cwd. The files are read when this runs.
 * The spawn check (a view with `child`) also reads, wherever the child may look (decision 59 e, i): the CLI's
 * config files, where any `primaryApiKey` but `""` is refused and a file that is not UTF-8 JSON is refused; and
 * the Anthropic profile stores under the child's homes (proposed 59 j). The first check does not: its env is a
 * superset of names over two sources and cannot say which config dir or home the child will use.
 * Both checks refuse, under win32 rules, a cwd, config dir or home with a part that Windows may cut for the child
 * (cutByWindows): everything above is read under the path as written.
 * `unlisted`: decision 59 (b), from the view.
 * `plugins`: decision 61 (a), (e). What the view found (the options at the first check; plugin flags and the
 * SDK's own record at the spawn), a plugin or marketplace key at the top level of every settings source read
 * above, and, with the user source on, each folder under the child's `skills/` that the CLI would load as a
 * plugin (see pluginFolders). The config files are not settings sources and are not read for plugin keys.
 * The spawn check also judges the folders under `<cwd>/.claude/skills/` when the project source is on and a
 * config file it reads records a trusted project (proposed 61 f; see recordsTrust).
 * `tokens`: decision 61 (c). The OAuth token name in the child's env (every candidate value) and in every
 * `env` block judged below.
 * `blocks`: decision 60 (a). The `env` block of every settings source read above goes through judgeEnvBlock,
 * here and nowhere else, so the first check of every entry point and the spawn check judge it alike: its billing
 * names go to `bill`, the names that move the config to `unread`, and its other names off SAFE_ENV_NAMES here.
 * The spawn check judges the `env` block of each config file it reads the same way (proposed 60 g).
 */
function collectReasons(v: ChildView): Reasons {
  const { platform, env } = v;
  const fold = folder(platform);
  const bill = PLAN_AUTH_VARS.filter((name) => (env.get(fold(name)) ?? []).some((x) => !isUnset(x)));
  // Decision 61 (c): every candidate value of the OAuth token name is "" or has the shape of a plan token.
  const tokens: string[] = [];
  if ((env.get(fold(OAUTH_TOKEN)) ?? []).some((x) => !isUnset(x) && !planTokenShaped(x))) tokens.push(OAUTH_TOKEN);

  // Managed settings: set at all, a blank value too (decision 54); a managed file or policy key (decision 55 f).
  if ((env.get(fold(MANAGED_PATH)) ?? []).length > 0) bill.push(MANAGED_PATH);
  bill.push(...v.bill);
  for (const f of policyProbe.files(platform)) if (pathExists(f)) bill.push(`managed settings file ${f}`);
  if (platform === "win32") {
    for (const key of POLICY_KEYS) if (policyProbe.registryKeyExists(key)) bill.push(`policy registry key ${key}`);
  }

  // Settings sources: the flag settings, then the files (every file when the sources are unreadable).
  const unread = [...v.unread];
  const found: [label: string, content: Record<string, unknown>][] = [];
  for (const [name, source, value] of v.flagSettings) {
    const settings = resolveSettings(value, v.cwd, platform);
    if (settings !== undefined) found.push([source, settings]);
    else unread.push(`${name} (not a plain object, JSON object text or a readable JSON object file)`);
  }
  if (v.sourcesUnread !== undefined) unread.push(v.sourcesUnread);
  if ((env.get(fold(CONFIG_DIR)) ?? []).some(namesNoFolder)) unread.push(`${CONFIG_DIR} (blank)`);
  const atSpawn = v.child !== undefined;
  if (cutByWindows(platform, v.cwd)) unread.push(`${atSpawn ? "the child's cwd" : "cwd"} (${CUT_NOTE})`);
  const places = placesOf(v, atSpawn ? "always" : v.sources.includes("user") ? "fallback" : "never");
  unread.push(...places.problems);
  for (const [source, file] of settingsFiles(v, places)) {
    const read = readSettingsFile(file);
    if (read.kind === "bad") unread.push(`${source} settings file ${file} (not UTF-8 JSON)`);
    if (read.kind === "json" && isJsonObject(read.value)) found.push([`${source} settings ${file}`, read.value]);
  }
  // Decision 61 (a), (e): plugins. The ones the view found, then the folders under the child's `skills/` that the
  // CLI would load as plugins with no setting at all (only with the user source on), then plugin keys (below).
  const plugins = [...v.plugins];
  if (v.sources.includes("user")) {
    for (const d of configHomes(places)) plugins.push(...pluginFolders(join(d, "skills")));
  }
  // Proposed 60 (g): the `env` block of each config file, by the file's label. CLI 2.1.331 applies it like a user
  // settings block, also with no settings source in use (measured).
  const configBlocks: [label: string, env: unknown][] = [];
  if (atSpawn) {
    let trusted = false;
    for (const file of configFiles(places)) {
      const read = readConfigFile(file);
      if (read.kind === "bad") unread.push(`config file ${file} (not UTF-8 JSON)`);
      if (read.kind !== "json" || !isJsonObject(read.value)) continue;
      trusted ||= recordsTrust(read.value);
      // Decision 59 (i): the CLI takes any truthy value as a key; only a missing key or "" goes ahead here.
      if (Object.hasOwn(read.value, "primaryApiKey") && read.value.primaryApiKey !== "") {
        bill.push(`primaryApiKey (config file ${file})`);
      }
      configBlocks.push([`config file ${file}`, read.value.env]);
    }
    for (const dir of profileStores(places)) {
      if (holdsProfile(dir)) bill.push(`an Anthropic profile sign-in (profile store ${dir})`);
    }
    // Proposed 61 (f): the project's skills folders. The CLI loads a plugin-shaped one only for a trusted
    // workspace, and the trust record lives in the config files, which only this check reads.
    if (trusted && v.sources.includes("project")) {
      plugins.push(...pluginFolders(join(v.cwd, ".claude", "skills"), true));
    }
  }
  // Every `env` block the child would apply, by the label of its source: the settings sources (decision 60), then
  // the config files. The loop below is the one place a block is judged.
  const envSources: [label: string, env: unknown][] = [];
  for (const [label, content] of found) {
    for (const key of helpersIn(content)) bill.push(`${key} (${label})`);
    for (const key of pluginKeysIn(content)) plugins.push(`${key} (${label})`);
    envSources.push([label, content.env]);
  }
  envSources.push(...configBlocks);
  const envBlocks: string[] = [];
  const blocks = new Map<string, string[]>();
  for (const [label, block] of envSources) {
    // No block, or an `env` that is no record: it can name no variable, and the CLI refuses those settings.
    if (!isJsonObject(block)) continue;
    const verdict = judgeEnvBlock(platform, block);
    for (const name of verdict.billing) envBlocks.push(`${name} (env in ${label})`);
    // The CLI applies a settings env block to its own env after it has started. A block that sets a name the
    // check finds the child's config by would move that config to a place the check did not read.
    for (const name of verdict.places) {
      unread.push(`${name} (env in ${label}: it moves where the child reads its config, after the check)`);
    }
    if (verdict.token) tokens.push(`${OAUTH_TOKEN} (env in ${label})`);
    if (verdict.unlisted.length === 0) continue;
    blocks.set(label, [...new Set([...(blocks.get(label) ?? []), ...verdict.unlisted])]);
  }
  return {
    bill: [...new Set([...bill, ...envBlocks])],
    unread: [...new Set(unread)],
    plugins: [...new Set(plugins)],
    tokens: [...new Set(tokens)],
    unlisted: v.unlisted,
    blocks: [...blocks],
  };
}

/** Why a session is refused: see collectReasons. */
interface Reasons {
  bill: string[];
  unread: string[];
  /** Decision 61 (a), (e): each plugin the child would load, by its option, flag, key and source, or folder. */
  plugins: string[];
  /** Decision 61 (c): where the OAuth token name holds a value without the shape of a plan token. */
  tokens: string[];
  unlisted: string[];
  /** Decision 60 (a): per settings source (its label), the names off SAFE_ENV_NAMES that its `env` block sets. */
  blocks: [label: string, names: string[]][];
}

/**
 * Throws PlanAuthError, unless allowApiKey is true, when the session could bill per call: a PLAN_AUTH_VARS
 * name set (any value but "", decision 61 b) in the effective child env (see effectiveChildEnv), managed
 * settings, a helper setting in a settings source the child would load, an `env` block in such a source that
 * sets a billing name or any other name that is not on SAFE_ENV_NAMES (decision 60), a plugin (decision 61 a, e:
 * the `plugins` and `pluginDelivery` options, a plugin or marketplace key in a settings source, a plugin-shaped
 * folder under the child's `skills/`), a `CLAUDE_CODE_OAUTH_TOKEN` without the shape of a plan token (decision
 * 61 c), or an option or settings file the check cannot fully read (see optionsView and collectReasons). One
 * message names every reason, never a value. Only the AssertPlanAuthOptions fields are read; the platform is
 * always the host's.
 */
export function assertPlanAuth(opts: AssertPlanAuthOptions = {}): void {
  assertPlanAuthOn(process.platform, opts);
}

/** The SDK option fields the guard reads, picked by name from a request's SDK options. */
export function sdkAuthOptions(o: Record<string, unknown>): Omit<AssertPlanAuthOptions, "allowApiKey"> {
  return {
    env: o.env,
    settings: o.settings,
    settingSources: o.settingSources,
    cwd: o.cwd,
    extraArgs: o.extraArgs,
    executableArgs: o.executableArgs,
    projectConfigRoot: o.projectConfigRoot,
    managedSettings: o.managedSettings,
    pathToClaudeCodeExecutable: o.pathToClaudeCodeExecutable,
    settingsDelivery: o.settingsDelivery,
    hostSpawn: o.hostSpawn,
    plugins: o.plugins,
    pluginDelivery: o.pluginDelivery,
  };
}

/**
 * TEST-ONLY seam: the check under an explicit platform's env-name rules. Not re-exported
 * from `src/session/index.ts`; runtime code must call `assertPlanAuth`.
 */
export function assertPlanAuthOn(platform: NodeJS.Platform, opts: AssertPlanAuthOptions = {}): void {
  const top = readOptionsOnce(opts); // one read of the caller's object; allowApiKey and the fields come from it
  if (top.allowApiKey === true) return;
  refuse(collectReasons(optionsView(platform, snapshotOptions(top))));
}

/**
 * The check on a snapshot the caller of this function built with snapshotOptions and will hand to `query()`
 * (decision 55 e): the snapshot is read as it is, so the value checked is the value handed over. Whether the
 * check is off (`allowApiKey`) is the driver's own setting, never a field of the session's options.
 */
export function assertSnapshotPlanAuth(snapshot: Readonly<Record<string, unknown>>): void {
  assertSnapshotPlanAuthOn(process.platform, snapshot);
}

/**
 * TEST-ONLY seam: the snapshot check under an explicit platform's env-name rules. Not re-exported from
 * `src/session/index.ts`; runtime code must call `assertSnapshotPlanAuth`.
 */
export function assertSnapshotPlanAuthOn(platform: NodeJS.Platform, snapshot: Readonly<Record<string, unknown>>): void {
  refuse(collectReasons(optionsView(platform, snapshot)));
}

/** Throws one PlanAuthError that names every reason, never a value; returns when there is none. */
function refuse(reasons: Reasons, lead = ""): void {
  const { bill, unread, plugins, tokens, unlisted, blocks } = reasons;
  const blockNames = blocks.reduce((count, [, names]) => count + names.length, 0);
  const total = bill.length + unread.length + plugins.length + tokens.length + unlisted.length + blockNames;
  if (total === 0) return;
  const parts: string[] = [];
  if (bill.length > 0) {
    parts.push(`${bill.join(" and ")} ${bill.length === 1 ? "is" : "are"} set, so this session would bill per call.`);
  }
  if (unread.length > 0) {
    parts.push(`The Max-plan check cannot read ${unread.join(" and ")}, so this session might bill per call.`);
  }
  if (plugins.length > 0) {
    parts.push(
      `Plugins are refused: ${plugins.join(" and ")}. A plugin's code runs inside the Claude process, where it can switch that process to per-call billing after this check.`,
    );
  }
  if (tokens.length > 0) {
    parts.push(
      `${tokens.join(" and ")} ${tokens.length === 1 ? "holds" : "hold"} a value that does not have the shape of a Claude plan OAuth token (${PLAN_TOKEN_PREFIX}...), so this session might bill per call.`,
    );
  }
  if (unlisted.length > 0) {
    const many = unlisted.length > 1;
    parts.push(
      `options.env sets ${unlisted.join(" and ")}, which ${many ? "are" : "is"} not on the list of env names known to be safe for the Claude process (SAFE_ENV_NAMES), so ${many ? "they" : "it"} would be left out.`,
    );
  }
  if (blockNames > 0) {
    const many = blockNames > 1;
    const sets = blocks.map(
      ([label, names], i) => `${i === 0 ? "The" : "the"} env block of ${label} sets ${names.join(" and ")}`,
    );
    parts.push(
      `${sets.join(", and ")}, which ${many ? "are" : "is"} not on the list of env names known to be safe for the Claude process (SAFE_ENV_NAMES), and that process would apply ${many ? "them" : "it"}.`,
    );
  }
  throw new PlanAuthError(
    `${lead}${parts.join(" ")} Unset ${total === 1 ? "it" : "them"} to use your Claude plan, or pass --allow-api-key.`,
  );
}

// ------------------------------------------------------------------ the spawn check (decision 57)

/** The request to start the child, as the spawn check read it: inert text, and the env the child may get. */
export interface CheckedSpawn {
  readonly command: string;
  readonly args: readonly string[];
  /** Absolute: the directory whose settings files the check read. */
  readonly cwd: string;
  /**
   * Decision 59 (a): a frozen null-prototype record of the names on SAFE_ENV_NAMES that the SDK's env object
   * held, own or inherited, each with the one value the child reads. Nothing else is in it.
   */
  readonly env: Readonly<Record<string, string>>;
  /** The SDK's abort signal, by identity. */
  readonly signal: unknown;
}

/**
 * What the driver knows at the spawn besides the request (decision 58 at the spawn). SDK 0.3.331 reads the
 * options it builds the argv from out of a plain copy of the options object, after it has run caller getters
 * (`systemPrompt.append`). A field the caller left out is then read from `Object.prototype`, where such a getter
 * can put `extraArgs` or `executableArgs`; the first check never saw those. So the allow list runs again here,
 * on what the SDK really used.
 */
export interface SpawnContext {
  /**
   * The `this` of the SDK's spawn call. SDK 0.3.331 calls the spawn function as a method of its transport
   * options, whose own `extraArgs` is the record it wrote the argv's last flags from. Anything else is refused.
   * Its `plugins` and `pluginsViaInitialize` say which plugins the SDK hands the child (decision 61 a).
   */
  sdkOptions: unknown;
  /** The request's `pathToClaudeCodeExecutable` as the first check read it: a JS program or the native CLI. */
  program: unknown;
}

/** SDK 0.3.331 `initialize()`: the flags every argv starts with, after `executableArgs` and a JS program path. */
export const SDK_LEADING_FLAGS: readonly string[] = Object.freeze([
  "--output-format",
  "stream-json",
  "--verbose",
  "--input-format",
  "stream-json",
]);

/**
 * Where the SDK's own flags start in `args`: the index of the last SDK_LEADING_FLAGS run, or -1. The last one:
 * the SDK writes that run once, and a copy of it planted in front must not hide what follows it.
 */
export function sdkFlagsAt(args: readonly unknown[]): number {
  for (let i = args.length - SDK_LEADING_FLAGS.length; i >= 0; i--) {
    if (SDK_LEADING_FLAGS.every((flag, j) => args[i + j] === flag)) return i;
  }
  return -1;
}

/**
 * Decision 58 on the real argv: what stands before the SDK's own flags is `executableArgs` and, for a JS
 * program, the program path. Those entries must pass the allow list as the option does; a positional there
 * that is not the program path would be the script a JS runtime runs.
 */
function argvPrefixProblems(args: readonly string[], program: unknown): string[] {
  const at = sdkFlagsAt(args);
  if (at === -1) return ["the child's arguments (the SDK's own leading flags are missing)"];
  const before = args.slice(0, at);
  if (!isJsProgram(program)) return executableArgsProblems(before, false);
  const path = before.pop();
  if (path === undefined || (typeof program === "string" && path !== program)) {
    return ["the child's arguments (the program path is not where the SDK puts it)"];
  }
  return executableArgsProblems(before, true);
}

/**
 * Decision 58 on the record the SDK wrote the argv's last flags from: the own keys of its transport's
 * `extraArgs`. `workload` is the SDK's own addition (the `workload` option). Anything the check cannot read as
 * that record is refused.
 */
function sdkExtraArgsProblems(sdkOptions: unknown): string[] {
  const unreadable = ["the SDK's extraArgs (not readable where the child starts)"];
  if (!isObj(sdkOptions) || !Object.hasOwn(sdkOptions, "extraArgs")) return unreadable;
  const extra = (sdkOptions as Record<string, unknown>).extraArgs;
  if (extra === undefined || extra === null) return [];
  if (!isObj(extra)) return unreadable;
  const record = blank();
  for (const key of Object.keys(extra)) {
    if (key !== "workload") define(record, key, (extra as Record<string, unknown>)[key]);
  }
  return extraArgsProblems(record);
}

/**
 * Decision 61 (a) on the SDK's own record: the `plugins` and `pluginsViaInitialize` of its transport options,
 * from which SDK 0.3.331 writes the plugin flags or, with `pluginDelivery: "initialize"`, sends the plugins over
 * stdin after the child has started (no flag at all). A caller that plants `plugins` on `Object.prototype` inside
 * `query()` gets them into this record behind the first check. Set at all is refused; inherited keys count, and
 * so does a read that throws. A record that is no object is refused by sdkExtraArgsProblems.
 */
function sdkPluginProblems(sdkOptions: unknown): string[] {
  if (!isObj(sdkOptions)) return [];
  const record = sdkOptions as Record<string, unknown>;
  const set = (key: string, isSet: (value: unknown) => boolean): boolean => {
    try {
      return isSet(record[key]);
    } catch {
      return true;
    }
  };
  const out: string[] = [];
  if (set("plugins", (value) => value !== undefined)) out.push("the SDK's plugins");
  if (set("pluginsViaInitialize", Boolean)) out.push("the SDK's pluginsViaInitialize");
  return out;
}

/** A value as text, read once: a string as it is, anything else through its string conversion (which may throw). */
const asText = (v: unknown): string => (typeof v === "string" ? v : `${v as string}`);

/**
 * The home the OS gives a child whose env has no usable home name (decision 57 b). `inherited`: win32 only,
 * where libuv copies this process's USERPROFILE into a child that has none; `homedir()` reads the same value,
 * or the account profile when this process has none either. `account`: what a child asks the OS for (the
 * passwd home on POSIX, the profile dir on win32). No home at all: nothing to read under it.
 */
function osHome(kind: "inherited" | "account"): string[] {
  try {
    return [kind === "inherited" ? homedir() : userInfo().homedir];
  } catch {
    return [];
  }
}

/**
 * The homes a child resolves (decision 57 b), each with its source for a refusal: a superset, so it can only
 * fail closed. `all`: every candidate value in the SDK's env object; `child`: the env the child is really
 * started with. Both names count on every platform; a home that names no folder makes the config dir relative,
 * so the child's cwd is read, and one of white space is read as the folder of that name too. The OS steps in
 * when the child's own home name (USERPROFILE on win32, HOME elsewhere) is missing from the env it really gets,
 * or names no folder.
 */
function childHomes(platform: NodeJS.Platform, all: Map<string, string[]>, child: Map<string, string[]>): Home[] {
  const fold = folder(platform);
  const out: Home[] = [];
  for (const name of ["HOME", "USERPROFILE"]) {
    for (const value of all.get(fold(name)) ?? []) {
      // A home that names no folder: the child may take it as none (the config dir is then relative: the cwd).
      if (namesNoFolder(value)) out.push({ name, value: "." });
      // White space is also a folder name the child may use as written (decision 61 b): read both ways.
      if (!isUnset(value)) out.push({ name, value });
    }
  }
  const own = child.get(fold(platform === "win32" ? "USERPROFILE" : "HOME")) ?? [];
  const fromOs =
    own.length === 0
      ? osHome(platform === "win32" ? "inherited" : "account")
      : own.some(namesNoFolder)
        ? osHome("account")
        : [];
  for (const value of fromOs) out.push({ name: "the home the OS gives the child", value });
  return out;
}

/** win32 (libuv): a USERPROFILE under this length is not taken as a home, and the OS looks elsewhere. */
const WIN_HOME_MIN = 3;

/**
 * The spawn check's view (decision 57): what the child gets by the request the SDK hands the function that
 * starts it. Only that request counts; `process.env` and the options play no part. Returns the view and the
 * request as inert text, each part read once. The env that comes back holds the listed names only (decision
 * 59 a, d): billing names are looked for in every name of the SDK's env object, own and inherited, and the files
 * are read by the env the child really gets and by every candidate value besides.
 */
function spawnView(
  platform: NodeJS.Platform,
  request: unknown,
  context: SpawnContext,
): { view: ChildView; checked: CheckedSpawn } {
  const r = (isObj(request) ? request : blank()) as Record<string, unknown>;
  const bill: string[] = [];
  const unread: string[] = [];
  const plugins: string[] = [];
  const read = <T>(part: string, get: () => T, otherwise: T): T => {
    try {
      return get();
    } catch {
      unread.push(`the child's ${part} (unreadable)`);
      return otherwise;
    }
  };
  const command = read("command", () => asText(r.command), "");
  const args = read("arguments", () => {
    const list = r.args;
    if (!Array.isArray(list)) throw new TypeError("not a list");
    return Array.from(list as unknown[], asText);
  }, []);
  // No env object: Node would hand the child this process's env, so that is what is read.
  const entries = read<EnvEntry[]>("env", () => {
    const given = r.env;
    if (given === undefined || given === null) return envEntries(process.env);
    if (!isObj(given)) throw new TypeError("not a record");
    return envEntries(given);
  }, []);
  const fold = folder(platform);
  // Every name the SDK's env object holds, as the child would read it: where billing names are looked for.
  const envNames = namesOf(entries, fold);
  // Decision 59 (a), (d): what the child is started with.
  const env = listedEnv(platform, entries);
  const childNames = namesOf(envEntries(env), fold);
  const cwdGiven = read("cwd", () => r.cwd, undefined);
  if (cwdGiven !== undefined && typeof cwdGiven !== "string") unread.push("the child's cwd (unreadable)");
  const cwd = checkedCwd(typeof cwdGiven === "string" ? cwdGiven : undefined);
  const signal = read("signal", () => r.signal, undefined);
  unread.push(...argvPrefixProblems(args, context.program), ...sdkExtraArgsProblems(context.sdkOptions));
  plugins.push(...sdkPluginProblems(context.sdkOptions));

  // The settings flags in the real argv. SDK 0.3.331 writes a value that starts with '-' as `--name=value`, so
  // a token that starts with '-' is a flag and its name ends at the first '='.
  const flagSettings: ChildView["flagSettings"] = [];
  const sourceFlags: string[] = [];
  for (const [i, arg] of args.entries()) {
    if (!arg.startsWith("-")) continue;
    const eq = arg.indexOf("=");
    const following = args[i + 1];
    const name = flagName(arg);
    // Decision 61 (a): a flag that holds "plugin" (--plugin-dir, --plugin-dir-no-mcp, --plugin-url, --trust-plugin).
    if (name.includes("plugin")) {
      plugins.push(
        FLAG_NAME.test(name)
          ? `the child's --${name}`
          : "the child's plugin flag (a name that is not letters, digits and dashes)",
      );
    }
    switch (name) {
      case "settings":
        if (eq !== -1) flagSettings.push(["the child's --settings", "the child's --settings", arg.slice(eq + 1)]);
        else if (following !== undefined && !following.startsWith("-")) {
          flagSettings.push(["the child's --settings", "the child's --settings", following]);
        } else unread.push("the child's --settings (no value)");
        break;
      case "setting-sources":
        sourceFlags.push(arg);
        break;
      case "project-config-root":
        unread.push("the child's --project-config-root");
        break;
      case "managed-settings":
      case "managed-settings-in-initialize":
        bill.push(`the child's --${name}`);
        break;
      case "initialize-fields": {
        const fields = eq === -1 ? undefined : arg.slice(eq + 1).split(",");
        if (fields === undefined || fields.some((f) => f.trim().toLowerCase() === "settings")) {
          unread.push("the child's --initialize-fields (settings sent after the child starts cannot be checked)");
        }
        break;
      }
    }
  }
  // The sources: no flag is the CLI default (all three); one exact `--setting-sources=<list>` is that list.
  let sources: readonly unknown[] = ALL_SOURCES;
  let sourcesUnread: string | undefined;
  if (sourceFlags.length > 0) {
    const exact = "--setting-sources=";
    const only = sourceFlags.length === 1 ? sourceFlags[0] : undefined;
    const list = only?.startsWith(exact) ? only.slice(exact.length) : undefined;
    const names = list === undefined ? undefined : list === "" ? [] : list.split(",");
    if (names?.every((n) => SOURCE_NAMES.has(n))) sources = names;
    else {
      sourcesUnread = `the child's --setting-sources (not one "${exact}<list>" of "user", "project" or "local")`;
    }
  }
  // Round 5 refused a NODE_OPTIONS that outlived the SDK's delete (inherited, another case, cut at '='). It is
  // not a listed name, so no form of it is in `env`.
  if (platform === "win32") {
    const homes = envNames.get(fold("USERPROFILE")) ?? [];
    const short = homes.some((h) => !namesNoFolder(h) && h.length < WIN_HOME_MIN);
    if (short) unread.push("USERPROFILE (too short for Windows to take as a home folder)");
  }
  const view: ChildView = {
    platform,
    env: envNames,
    cwd,
    bill,
    unread,
    plugins,
    flagSettings,
    sources,
    sourcesUnread,
    homes: () => childHomes(platform, envNames, childNames),
    unlisted: [],
    child: childNames,
  };
  return { view, checked: Object.freeze({ command, args: Object.freeze(args), cwd, env, signal }) };
}

/**
 * Decision 57: the Max-plan check where the child starts. `request` is what the SDK hands the function that
 * starts the Claude process (`{ command, args, cwd, env, signal }`). Each part is read once: every env name the
 * child would read (own and inherited keys, as Node's spawn copies them; cut at the first '=', folded on win32,
 * every candidate value), the settings flags in the real argv, and the files the child would load, read now:
 * the settings under its `CLAUDE_CONFIG_DIR` (the SDK's `claude-resume-*` copy on a resume) or its home, and
 * under its cwd, by the rules of decisions 24, 27, 53-55 and 60; the CLI's config files (`.claude.json`, the
 * legacy `.config.json`: their key and their `env` block) and the Anthropic profile store (decision 59 e, i;
 * proposed j; proposed 60 g); and decision 58's allow list again, on the argv before the SDK's own flags and on
 * the SDK's own `extraArgs` (see SpawnContext); and decision 61: a flag that holds "plugin" anywhere in the argv,
 * the SDK's own plugin record, plugin keys and plugin-shaped skills folders read now, and the OAuth token's
 * shape in every candidate value. Throws
 * PlanAuthError when the child could bill per call. Returns the request as it was checked, with an env that
 * holds only the names on SAFE_ENV_NAMES (decision 59 a, d): start the child with exactly that. `allowApiKey`
 * is the caller's to honour (it does not call this).
 */
export function assertSpawnPlanAuth(request: unknown, context: SpawnContext): CheckedSpawn {
  return assertSpawnPlanAuthOn(process.platform, request, context);
}

/**
 * TEST-ONLY seam: the spawn check under an explicit platform's env-name rules. Not re-exported from
 * `src/session/index.ts`; runtime code must call `assertSpawnPlanAuth`.
 */
export function assertSpawnPlanAuthOn(
  platform: NodeJS.Platform,
  request: unknown,
  context: SpawnContext,
): CheckedSpawn {
  const { view, checked } = spawnView(platform, request, context);
  refuse(collectReasons(view), "The Claude process was not started. ");
  return checked;
}

/**
 * Wraps a driver so every run checks the guard first; a refused run never reaches `inner`. The request is
 * read once; the check and `inner` get one frozen snapshot of the options (decision 55 e). With `allowApiKey`
 * the check is off and `inner` gets a frozen top-level copy holding the caller's values.
 */
export function withPlanGuard(inner: AgentDriver, opts: PlanGuardOptions = {}): AgentDriver {
  const allow = opts.allowApiKey === true;
  return {
    async *run(req: SessionRequest): AsyncIterable<DriverEvent> {
      const { key, prompt } = req;
      const options = snapshotOptions(req.options, { unchecked: allow });
      if (!allow) assertSnapshotPlanAuth(options);
      yield* inner.run({ key, prompt, options });
    },
  };
}
