// Max-plan guard (spec section 5.3, owner 2026-11-24): never bill per call by accident.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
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
];

/** The settings key whose script hands the child an API key (decision 27). */
const HELPER_KEY = "apiKeyHelper";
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

/** True when `settings` holds a non-blank string apiKeyHelper. */
function hasHelper(settings: Record<string, unknown>): boolean {
  const v = settings[HELPER_KEY];
  return typeof v === "string" && v.trim() !== "";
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

/** A settings file's content; a missing or unreadable file has none. */
function readSettingsFile(file: string): unknown {
  try {
    return parseJson(readFileSync(file, "utf8"));
  } catch {
    return undefined;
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
    return isJsonObject(file) ? file : undefined;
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

/** Settings-related CLI flags that `extraArgs` must not carry (decision 53). */
const SETTINGS_FLAGS = new Set(["settings", "setting-sources", "project-config-root", "managed-settings"]);
const SOURCE_NAMES: ReadonlySet<unknown> = new Set(["user", "project", "local"]);
const MANAGED_PATH = "CLAUDE_CODE_MANAGED_SETTINGS_PATH";

/** True when `settingSources` is omitted or a dense list of exactly "user", "project" or "local". */
function sourcesReadable(s: unknown): boolean {
  if (s === undefined) return true;
  return Array.isArray(s) && Array.from(s as unknown[]).every((x) => SOURCE_NAMES.has(x));
}

/** The settings files the child may load, as [source, path], per `sources` (decision 27 reading). */
function settingsFiles(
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
  if (sources.includes("local")) files.push(["local", join(cwd, ".claude", "settings.local.json")]);
  return files;
}

/**
 * Every reason the session could bill per call (decisions 24, 27, 53, 54), in message order.
 * `bill`: per-call auth that is set (env vars, managed settings, apiKeyHelper, settings `env` blocks).
 * `unread`: options the check cannot fully read, refused instead of mirroring the CLI (decision 53).
 * Settings sources read: `options.settings` (always), and per `settingSources` (omitted = all three) the user
 * files under each candidate config dir and the project and local files under cwd.
 */
function planAuthReasons(platform: NodeJS.Platform, opts: AssertPlanAuthOptions): { bill: string[]; unread: string[] } {
  const fold = platform === "win32" ? (n: string) => n.toUpperCase() : (n: string) => n;
  const env = effectiveChildEnv(opts.env, platform);
  const cwd = typeof opts.cwd === "string" && opts.cwd.trim() !== "" ? resolve(opts.cwd) : process.cwd();
  const bill = PLAN_AUTH_VARS.filter((v) => (env.get(fold(v)) ?? []).some((x) => x.trim() !== ""));
  const unread: string[] = [];

  // Managed settings: set at all, a blank value too (decision 54).
  if ((env.get(fold(MANAGED_PATH)) ?? []).length > 0) bill.push(MANAGED_PATH);
  if (opts.managedSettings !== undefined) bill.push("managedSettings");

  // Options the check cannot fully read (decision 53).
  const extra = opts.extraArgs;
  if ((typeof extra === "object" && extra !== null) || typeof extra === "function") {
    for (const key in extra) {
      const flag = (key.replace(/^-+/, "").split("=")[0] ?? "").toLowerCase();
      if (SETTINGS_FLAGS.has(flag)) unread.push(`extraArgs (--${flag})`);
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
  for (const [source, file] of settingsFiles(sources, conf, env, cwd, fold)) {
    const content = readSettingsFile(file);
    if (isJsonObject(content)) found.push([`${source} settings ${file}`, content]);
  }
  const envBlocks: string[] = [];
  for (const [label, content] of found) {
    if (hasHelper(content)) bill.push(`${HELPER_KEY} (${label})`);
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
 * name set (non-blank) in the effective child env (see effectiveChildEnv), managed settings, an apiKeyHelper
 * or an auth `env` block in a settings source the child would load, or an option the check cannot fully read
 * (see planAuthReasons). One message names every reason, never a value. Only the AssertPlanAuthOptions
 * fields are read; the platform is always the host's.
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

/** Wraps a driver so every run checks the guard first; a refused run never reaches `inner`. */
export function withPlanGuard(inner: AgentDriver, opts: PlanGuardOptions = {}): AgentDriver {
  return {
    async *run(req: SessionRequest): AsyncIterable<DriverEvent> {
      assertPlanAuth({ allowApiKey: opts.allowApiKey, ...sdkAuthOptions(req.options) });
      yield* inner.run(req);
    },
  };
}
