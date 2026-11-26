// Max-plan guard (spec section 5.3, owner 2026-11-24): never bill per call by accident.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { types } from "node:util";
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
  /** The session's SDK `options.extraArgs`; a settings-related flag is refused (decision 53). */
  extraArgs?: unknown;
  /** The session's SDK `options.executableArgs`; a settings-related flag is refused (decision 55 a). */
  executableArgs?: unknown;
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

/** Settings-related CLI flags that `extraArgs` and `executableArgs` must not carry (decisions 53, 55 a). */
const SETTINGS_FLAGS = new Set(["settings", "setting-sources", "project-config-root", "managed-settings"]);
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

/** The nearest dir at or above `dir` that holds a `.git` entry (a repo or a worktree), if any. */
function gitRootOf(dir: string): string | undefined {
  for (let d = dir; ; d = dirname(d)) {
    if (pathExists(join(d, ".git"))) return d;
    if (dirname(d) === d) return undefined;
  }
}

/** The settings files the child may load, as [source, path], per `sources` (decision 27 reading). */
function settingsFiles(
  platform: NodeJS.Platform,
  sources: readonly unknown[],
  conf: string[],
  env: Map<string, string[]>,
  cwd: string,
  fold: (n: string) => string,
): [string, string][] {
  const files: [string, string][] = [];
  if (sources.includes("user")) {
    const set = conf.filter((v) => v.trim() !== "");
    const dirs = new Set(set.map((d) => resolve(cwd, d)));
    if (set.length === 0 || set.length < conf.length) {
      const homes = [homedir(), ...(env.get(fold("HOME")) ?? []), ...(env.get(fold("USERPROFILE")) ?? [])];
      for (const h of homes) if (h.trim() !== "") dirs.add(join(resolve(cwd, h), ".claude"));
    }
    // cowork_settings.json replaces settings.json when CLAUDE_CODE_USE_COWORK_PLUGINS is set: read both.
    for (const d of dirs) for (const f of ["settings.json", "cowork_settings.json"]) files.push(["user", join(d, f)]);
  }
  if (sources.includes("project")) files.push(["project", join(cwd, ".claude", "settings.json")]);
  if (sources.includes("local")) {
    const locals = new Set([join(cwd, ".claude", "settings.local.json")]);
    // Decision 55 (c): the POSIX CLI reads the local file under the git root of cwd. Read the root above cwd
    // and above its real path (the CLI's canonical root), whoever owns it: a superset can only fail closed.
    if (platform !== "win32") {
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

// ------------------------------------------------------------------ one snapshot (decision 55 e)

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

const isObj = (v: unknown): v is object => (typeof v === "object" && v !== null) || typeof v === "function";

/** Sets `key` as a plain data property (a `__proto__` key stays a key). */
function define(o: object, key: string, value: unknown): void {
  Object.defineProperty(o, key, { value, enumerable: true, writable: true, configurable: true });
}

/** An argument as the child gets it: an object is turned into its string once (childValue), primitives kept. */
const argValue = (v: unknown): unknown => (isObj(v) ? childValue(v) : v);

/**
 * True when `v` is already plain data the child gets as is: not a Proxy, a plain prototype, and every key a
 * for...in loop sees is an own data property holding a string. Such an env is kept by identity (T19 round 4
 * hands query() the very env object it checked); SdkDriver runs nothing between the check and query().
 */
function isPlainStringRecord(v: object): boolean {
  if (types.isProxy(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const k in v) {
    const d = Object.getOwnPropertyDescriptor(v, k);
    if (d === undefined || !("value" in d) || typeof d.value !== "string") return false;
  }
  return true;
}

/** Plain-data copies of the auth fields, each value read once; a throw (caller) or an unusable shape: UNREADABLE. */
const COPY: Record<AuthField, (v: unknown) => unknown> = {
  env(v) {
    if (!isObj(v) || isPlainStringRecord(v)) return v;
    const out: Record<string, string> = {};
    for (const k in v) {
      const value = childValue((v as Record<string, unknown>)[k]);
      if (value !== undefined) define(out, k, value);
    }
    return out;
  },
  settings(v) {
    if (!isObj(v)) return v;
    if (typeof v === "function") return UNREADABLE;
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return UNREADABLE;
    const sent: unknown = JSON.parse(JSON.stringify(v) ?? "null"); // as the SDK sends it: toJSON applies
    return isJsonObject(sent) ? sent : UNREADABLE;
  },
  settingSources(v) {
    if (!isObj(v)) return v;
    return Array.isArray(v) ? Array.from(v as unknown[], argValue) : UNREADABLE;
  },
  cwd: (v) => (v === undefined || typeof v === "string" ? v : UNREADABLE),
  extraArgs(v) {
    if (!isObj(v)) return v;
    const out: Record<string, unknown> = {};
    for (const k in v) define(out, k, argValue((v as Record<string, unknown>)[k]));
    return out;
  },
  executableArgs(v) {
    if (!isObj(v)) return v;
    return Array.isArray(v) ? Array.from(v as unknown[], argValue) : UNREADABLE;
  },
  projectConfigRoot: (v) => v, // refused when set at all
  managedSettings: (v) => v, // refused when set at all
};

/**
 * Decision 55 (e): the SDK options as one snapshot. Every top-level value is read exactly once (enumerable
 * keys, own and inherited, plus any auth field `in` the options). The auth fields become plain data (no Proxy,
 * getter or toJSON survives); other values (canUseTool, hooks, abortController, ...) keep their identity.
 * Check this snapshot and hand the same object to `query()`, so the child gets what was checked.
 */
export function snapshotOptions(options: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isObj(options)) return out;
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
      const v = src[k];
      value = v === UNREADABLE ? v : COPY[k as AuthField](v); // a snapshot of a snapshot keeps the mark
    } catch {
      value = UNREADABLE; // a getter, trap or toJSON that throws, a cycle, a BigInt
    }
    define(out, k, value);
  }
  return out;
}

// ------------------------------------------------------------------ the check

/**
 * Every reason the session could bill per call (decisions 24, 27, 53, 54, 55), in message order, over one
 * snapshot of `raw` (snapshotOptions). `bill`: per-call auth that is set (env vars, managed settings options,
 * files and policy keys, helper settings, settings `env` blocks). `unread`: options or settings files the check
 * cannot fully read, refused instead of mirroring the CLI (decisions 53, 55).
 * Settings sources read: `options.settings` (always), and per `settingSources` (omitted = all three) the user
 * files under each candidate config dir, the project and local files under cwd, and on POSIX the local file
 * under the git root above cwd.
 */
function planAuthReasons(platform: NodeJS.Platform, raw: AssertPlanAuthOptions): { bill: string[]; unread: string[] } {
  const opts = snapshotOptions(raw) as Record<AuthField, unknown>;
  const unread: string[] = [];
  for (const f of AUTH_FIELDS) {
    if (opts[f] !== UNREADABLE) continue;
    unread.push(`${f} (unreadable)`);
    opts[f] = undefined;
  }
  const fold = platform === "win32" ? (n: string) => n.toUpperCase() : (n: string) => n;
  const env = effectiveChildEnv(opts.env, platform);
  const cwd = typeof opts.cwd === "string" && opts.cwd.trim() !== "" ? resolve(opts.cwd) : process.cwd();
  const bill = PLAN_AUTH_VARS.filter((v) => (env.get(fold(v)) ?? []).some((x) => x.trim() !== ""));

  // Managed settings: set at all, a blank value too (decision 54); a managed file or policy key (decision 55 f).
  if ((env.get(fold(MANAGED_PATH)) ?? []).length > 0) bill.push(MANAGED_PATH);
  if (opts.managedSettings !== undefined) bill.push("managedSettings");
  for (const f of policyProbe.files(platform)) if (pathExists(f)) bill.push(`managed settings file ${f}`);
  if (platform === "win32") {
    for (const key of POLICY_KEYS) if (policyProbe.registryKeyExists(key)) bill.push(`policy registry key ${key}`);
  }

  // Options the check cannot fully read (decisions 53, 55 a).
  const extra = opts.extraArgs;
  if (isObj(extra)) {
    for (const key in extra) {
      const flag = flagName(key);
      if (SETTINGS_FLAGS.has(flag)) unread.push(`extraArgs (--${flag})`);
    }
  }
  const exec = opts.executableArgs;
  if (exec !== undefined && !Array.isArray(exec)) unread.push("executableArgs (not a list)");
  if (Array.isArray(exec)) {
    for (const arg of exec as unknown[]) {
      const text = String(arg);
      if (text.startsWith("-") && SETTINGS_FLAGS.has(flagName(text)))
        unread.push(`executableArgs (--${flagName(text)})`);
    }
  }
  if (opts.projectConfigRoot !== undefined) unread.push("projectConfigRoot");
  const settings = opts.settings === undefined ? undefined : resolveSettings(opts.settings, cwd);
  if (opts.settings !== undefined && settings === undefined) {
    unread.push("settings (not a plain object, JSON object text or a readable JSON object file)");
  }
  const sourcesOk = sourcesReadable(opts.settingSources);
  if (!sourcesOk) unread.push('settingSources (not a list of "user", "project" or "local")');
  const conf = env.get(fold("CLAUDE_CONFIG_DIR")) ?? [];
  if (conf.some((v) => v.trim() === "")) unread.push("CLAUDE_CONFIG_DIR (blank)");

  // Settings sources: the flag settings, then the files (every file when settingSources is unreadable).
  const found: [label: string, content: Record<string, unknown>][] = [];
  if (settings !== undefined) found.push(["options.settings", settings]);
  const sources = sourcesOk && Array.isArray(opts.settingSources) ? (opts.settingSources as unknown[]) : ALL_SOURCES;
  for (const [source, file] of settingsFiles(platform, sources, conf, env, cwd, fold)) {
    const read = readSettingsFile(file);
    if (read.kind === "bad") unread.push(`${source} settings file ${file} (not UTF-8 JSON)`);
    if (read.kind === "json" && isJsonObject(read.value)) found.push([`${source} settings ${file}`, read.value]);
  }
  const envBlocks: string[] = [];
  for (const [label, content] of found) {
    for (const key of helpersIn(content)) bill.push(`${key} (${label})`);
    const block = content.env;
    if (!isJsonObject(block)) continue;
    for (const v of PLAN_AUTH_VARS) {
      const set = Object.keys(block).some(
        (k) => fold(k) === fold(v) && !(typeof block[k] === "string" && (block[k] as string).trim() === ""),
      );
      if (set) envBlocks.push(`${v} (env in ${label})`);
    }
  }
  return { bill: [...bill, ...envBlocks], unread };
}

/**
 * Throws PlanAuthError, unless allowApiKey is true, when the session could bill per call: a PLAN_AUTH_VARS
 * name set (non-blank) in the effective child env (see effectiveChildEnv), managed settings, a helper setting
 * or an auth `env` block in a settings source the child would load, or an option or settings file the check
 * cannot fully read (see planAuthReasons). One message names every reason, never a value. Only the
 * AssertPlanAuthOptions fields are read; the platform is always the host's.
 */
export function assertPlanAuth(opts: AssertPlanAuthOptions = {}): void {
  assertPlanAuthOn(process.platform, {
    allowApiKey: opts.allowApiKey,
    ...sdkAuthOptions(opts as Record<string, unknown>),
  });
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
  };
}

/**
 * TEST-ONLY seam: the check under an explicit platform's env-name rules. Not re-exported
 * from `src/session/index.ts`; runtime code must call `assertPlanAuth`.
 */
export function assertPlanAuthOn(platform: NodeJS.Platform, opts: AssertPlanAuthOptions = {}): void {
  if (opts.allowApiKey === true) return;
  const { bill, unread } = planAuthReasons(platform, opts);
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
    `${parts.join(" ")} Unset ${one ? "it" : "them"} to use your Claude plan, or pass --allow-api-key.`,
  );
}

/**
 * Wraps a driver so every run checks the guard first; a refused run never reaches `inner`. The check and
 * `inner` see one snapshot of the options (decision 55 e).
 */
export function withPlanGuard(inner: AgentDriver, opts: PlanGuardOptions = {}): AgentDriver {
  return {
    async *run(req: SessionRequest): AsyncIterable<DriverEvent> {
      const options = snapshotOptions(req.options);
      assertPlanAuth({ allowApiKey: opts.allowApiKey, ...sdkAuthOptions(options) });
      yield* inner.run({ ...req, options });
    },
  };
}
