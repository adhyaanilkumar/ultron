// Max-plan guard (spec section 5.3, owner 2026-11-24): never bill per call by accident.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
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
}

/**
 * Env vars that bypass plan login and bill per call (spec section 5.3, decisions 24 and 27).
 * The one list of names: T21 appends CLAUDE_CODE_USE_BEDROCK and the others here.
 */
export const PLAN_AUTH_VARS: readonly string[] = [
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
];

/** Settings keys whose script hands the child per-call credentials (decision 27; decision 55 d). */
const HELPER_KEYS: readonly string[] = ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh"];
const ALL_SOURCES: readonly unknown[] = ["user", "project", "local"];
const BOM = String.fromCodePoint(0xfeff);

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

/** The helper keys (HELPER_KEYS) that `settings` holds as non-blank strings. */
function helpersIn(settings: Record<string, unknown>): string[] {
  return HELPER_KEYS.filter((k) => {
    const v = settings[k];
    return typeof v === "string" && v.trim() !== "";
  });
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
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR" ? { kind: "missing" } : { kind: "bad" };
  }
  try {
    return { kind: "json", value: JSON.parse(UTF8.decode(bytes)) };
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
 * a string is JSON object text, else a path (against cwd) to a readable JSON object file.
 */
function resolveSettings(s: unknown, cwd: string): Record<string, unknown> | undefined {
  if (typeof s === "string") {
    const inline = parseJson(s.trim());
    if (isJsonObject(inline)) return inline;
    if (s.trim() === "") return undefined;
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
const NODE_OPTIONS = "NODE_OPTIONS";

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
  /** Each `--settings` value the child gets: its name in a refusal, its name as a settings source, the value. */
  flagSettings: [name: string, source: string, value: unknown][];
  /** The settings sources the child loads (all three when they could not be read). */
  sources: readonly unknown[];
  /** The refusal when the sources could not be read. */
  sourcesUnread: string | undefined;
  /** The home dirs to look under when the child's env names no config dir; relative ones are against `cwd`. */
  homes: () => string[];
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

/** The settings files the child may load, as [source, path], per the view's sources (decision 27 reading). */
function settingsFiles(v: ChildView, conf: string[]): [string, string][] {
  const { cwd } = v;
  const files: [string, string][] = [];
  if (v.sources.includes("user")) {
    const set = conf.filter((d) => d.trim() !== "");
    const dirs = new Set(set.map((d) => resolve(cwd, d)));
    if (set.length === 0 || set.length < conf.length) {
      for (const h of v.homes()) if (h.trim() !== "") dirs.add(join(resolve(cwd, h), ".claude"));
    }
    // cowork_settings.json replaces settings.json when CLAUDE_CODE_USE_COWORK_PLUGINS is set: read both.
    for (const d of dirs) for (const f of ["settings.json", "cowork_settings.json"]) files.push(["user", join(d, f)]);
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
] as const;
type AuthField = (typeof AUTH_FIELDS)[number];

/** Marks an auth field the snapshot could not copy into plain data; the check refuses it. */
const UNREADABLE: object = Object.freeze(Object.create(null));

/** Checked-mode snapshots this module built: frozen, with inert auth fields. Only these skip the copy. */
const SNAPSHOTS = new WeakSet<object>();

const isObj = (v: unknown): v is object => (typeof v === "object" && v !== null) || typeof v === "function";

/** A new record with no prototype, so it has no inherited key and never will. */
const blank = (): Record<string, unknown> => Object.create(null) as Record<string, unknown>;

/** The child's working directory as the check resolves it: a non-blank `cwd` made absolute, else this process's. */
function checkedCwd(cwd: unknown): string {
  return typeof cwd === "string" && cwd.trim() !== "" ? resolve(cwd) : process.cwd();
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
   * relative cwd otherwise follows a later `process.chdir`).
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
    let value: unknown;
    try {
      value = v === UNREADABLE ? v : COPY[k as AuthField](v); // a copy of a copy keeps the mark
    } catch {
      value = UNREADABLE;
    }
    define(out, k, value);
  }
  if (pin && !out.env) define(out, "env", inertEnv(process.env));
  if (pin && out.cwd !== UNREADABLE) define(out, "cwd", checkedCwd(out.cwd));
  if (!unchecked && how.spawn !== undefined) define(out, "spawnClaudeCodeProcess", how.spawn);
  if (!unchecked) SNAPSHOTS.add(out);
  return Object.freeze(out);
}

// ------------------------------------------------------------------ the check

/**
 * The first check's view (before `query()`): what a child would get by the options, over one snapshot
 * (snapshotOptions; a snapshot is read as it is, never copied again). The env is `process.env` overlaid by
 * `options.env` (effectiveChildEnv, a superset of every way the SDK builds the child env). Refused here: an auth
 * field the snapshot could not copy, a flag that is not on SAFE_CLI_FLAGS (decision 58), `projectConfigRoot`
 * and `managedSettings` set at all (decisions 53, 54), and settings sent over stdin (`settingsDelivery`).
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
    flagSettings: opts.settings === undefined ? [] : [["settings", "options.settings", opts.settings]],
    sources: sourcesOk && Array.isArray(opts.settingSources) ? (opts.settingSources as unknown[]) : ALL_SOURCES,
    sourcesUnread: sourcesOk ? undefined : 'settingSources (not a list of "user", "project" or "local")',
    homes: () => [homedir(), ...(env.get(fold("HOME")) ?? []), ...(env.get(fold("USERPROFILE")) ?? [])],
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
 */
function collectReasons(v: ChildView): { bill: string[]; unread: string[] } {
  const { platform, env } = v;
  const fold = folder(platform);
  const bill = PLAN_AUTH_VARS.filter((name) => (env.get(fold(name)) ?? []).some((x) => x.trim() !== ""));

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
    const settings = resolveSettings(value, v.cwd);
    if (settings !== undefined) found.push([source, settings]);
    else unread.push(`${name} (not a plain object, JSON object text or a readable JSON object file)`);
  }
  if (v.sourcesUnread !== undefined) unread.push(v.sourcesUnread);
  const conf = env.get(fold("CLAUDE_CONFIG_DIR")) ?? [];
  if (conf.some((d) => d.trim() === "")) unread.push("CLAUDE_CONFIG_DIR (blank)");
  for (const [source, file] of settingsFiles(v, conf)) {
    const read = readSettingsFile(file);
    if (read.kind === "bad") unread.push(`${source} settings file ${file} (not UTF-8 JSON)`);
    if (read.kind === "json" && isJsonObject(read.value)) found.push([`${source} settings ${file}`, read.value]);
  }
  const envBlocks: string[] = [];
  for (const [label, content] of found) {
    for (const key of helpersIn(content)) bill.push(`${key} (${label})`);
    const block = content.env;
    if (!isJsonObject(block)) continue;
    for (const name of PLAN_AUTH_VARS) {
      const set = Object.keys(block).some(
        (k) => fold(k) === fold(name) && !(typeof block[k] === "string" && (block[k] as string).trim() === ""),
      );
      if (set) envBlocks.push(`${name} (env in ${label})`);
    }
  }
  return { bill: [...new Set([...bill, ...envBlocks])], unread: [...new Set(unread)] };
}

/**
 * Throws PlanAuthError, unless allowApiKey is true, when the session could bill per call: a PLAN_AUTH_VARS
 * name set (non-blank) in the effective child env (see effectiveChildEnv), managed settings, a helper setting
 * or an auth `env` block in a settings source the child would load, or an option or settings file the check
 * cannot fully read (see optionsView and collectReasons). One message names every reason, never a value. Only the
 * AssertPlanAuthOptions fields are read; the platform is always the host's.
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
  refuse(collectReasons(optionsView(process.platform, snapshot)));
}

/** Throws one PlanAuthError that names every reason, never a value; returns when there is none. */
function refuse(reasons: { bill: string[]; unread: string[] }, lead = ""): void {
  const { bill, unread } = reasons;
  if (bill.length === 0 && unread.length === 0) return;
  const parts: string[] = [];
  if (bill.length > 0) {
    parts.push(`${bill.join(" and ")} ${bill.length === 1 ? "is" : "are"} set, so this session would bill per call.`);
  }
  if (unread.length > 0) {
    parts.push(`The Max-plan check cannot read ${unread.join(" and ")}, so this session might bill per call.`);
  }
  const one = bill.length + unread.length === 1;
  throw new PlanAuthError(
    `${lead}${parts.join(" ")} Unset ${one ? "it" : "them"} to use your Claude plan, or pass --allow-api-key.`,
  );
}

// ------------------------------------------------------------------ the spawn check (decision 57)

/** The request to start the child, as the spawn check read it: inert text, and the env it checked. */
export interface CheckedSpawn {
  readonly command: string;
  readonly args: readonly string[];
  /** Absolute: the directory whose settings files the check read. */
  readonly cwd: string;
  /** A frozen null-prototype record of exactly the names the check read, own and inherited alike. */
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

/** The homes a child with this env resolves (decision 57 b): a superset, so it can only fail closed. */
function childHomes(platform: NodeJS.Platform, env: Map<string, string[]>): string[] {
  const fold = folder(platform);
  const named = (name: string) => env.get(fold(name)) ?? [];
  // Both names on every platform; a blank home makes the config dir relative, so the child's cwd is read too.
  const out = [...named("HOME"), ...named("USERPROFILE")].map((h) => (h.trim() === "" ? "." : h));
  const own = named(platform === "win32" ? "USERPROFILE" : "HOME");
  if (own.length === 0) out.push(...osHome(platform === "win32" ? "inherited" : "account"));
  else if (own.some((h) => h.trim() === "")) out.push(...osHome("account"));
  return out;
}

/**
 * The spawn check's view (decision 57): what the child gets by the request the SDK hands the function that
 * starts it. Only that request counts; `process.env` and the options play no part. Returns the view and the
 * request as inert text, each part read once.
 */
function spawnView(
  platform: NodeJS.Platform,
  request: unknown,
  context: SpawnContext,
): { view: ChildView; checked: CheckedSpawn } {
  const r = (isObj(request) ? request : blank()) as Record<string, unknown>;
  const bill: string[] = [];
  const unread: string[] = [];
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
  // No env object: Node would hand the child this process's env, so that is what is read and pinned.
  const env = read(
    "env",
    () => {
      const given = r.env;
      if (given === undefined || given === null) return inertEnv(process.env);
      if (!isObj(given)) throw new TypeError("not a record");
      return inertEnv(given);
    },
    Object.freeze(blank()) as Record<string, string>,
  );
  const cwdGiven = read("cwd", () => r.cwd, undefined);
  if (cwdGiven !== undefined && typeof cwdGiven !== "string") unread.push("the child's cwd (unreadable)");
  const cwd = checkedCwd(typeof cwdGiven === "string" ? cwdGiven : undefined);
  const signal = read("signal", () => r.signal, undefined);
  unread.push(...argvPrefixProblems(args, context.program), ...sdkExtraArgsProblems(context.sdkOptions));

  // The settings flags in the real argv. SDK 0.3.331 writes a value that starts with '-' as `--name=value`, so
  // a token that starts with '-' is a flag and its name ends at the first '='.
  const flagSettings: ChildView["flagSettings"] = [];
  const sourceFlags: string[] = [];
  for (const [i, arg] of args.entries()) {
    if (!arg.startsWith("-")) continue;
    const eq = arg.indexOf("=");
    const following = args[i + 1];
    switch (flagName(arg)) {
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
        bill.push(`the child's --${flagName(arg)}`);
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
  const envNames = layer(env, folder(platform));
  // SDK 0.3.331 deletes NODE_OPTIONS from the child's env, but only the exact own key. Any other key the child
  // reads under that name (inherited, another case on win32, a name cut at '=') still makes a JS runtime load
  // flags such as --require and --env-file, which decision 58 refuses in `executableArgs`.
  if ((envNames.get(folder(platform)(NODE_OPTIONS)) ?? []).some((v) => v.trim() !== "")) {
    unread.push(`${NODE_OPTIONS} in the child's env (flags for a JS runtime; the SDK removes only its own exact key)`);
  }
  const view: ChildView = {
    platform,
    env: envNames,
    cwd,
    bill,
    unread,
    flagSettings,
    sources,
    sourcesUnread,
    homes: () => childHomes(platform, envNames),
  };
  return { view, checked: Object.freeze({ command, args: Object.freeze(args), cwd, env, signal }) };
}

/**
 * Decision 57: the Max-plan check where the child starts. `request` is what the SDK hands the function that
 * starts the Claude process (`{ command, args, cwd, env, signal }`). Each part is read once: every env name the
 * child would read (own and inherited keys, as Node's spawn copies them; cut at the first '=', folded on win32,
 * every candidate value), the settings flags in the real argv, and the settings files the child would load,
 * read now: under its `CLAUDE_CONFIG_DIR` (the SDK's `claude-resume-*` copy on a resume) or its home, and under
 * its cwd, by the rules of decisions 24, 27 and 53-55; and decision 58's allow list again, on the argv before
 * the SDK's own flags and on the SDK's own `extraArgs` (see SpawnContext). Throws PlanAuthError when the child
 * could bill per call. Returns the request as it was checked: start the child with exactly that. `allowApiKey`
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
