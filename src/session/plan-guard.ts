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
  /** The session's SDK `options.settingSources`; omitted (or not an array) = user, project and local, as the SDK. */
  settingSources?: unknown;
  /** The session's SDK `options.cwd`; project and local settings live under it (default `process.cwd()`). */
  cwd?: unknown;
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

/** True when `settings` holds a non-blank string apiKeyHelper; a getter that throws counts as set (fail closed). */
function hasHelper(settings: unknown): boolean {
  if (typeof settings !== "object" || settings === null) return false;
  try {
    const v = (settings as Record<string, unknown>)[HELPER_KEY];
    return typeof v === "string" && v.trim() !== "";
  } catch {
    return true;
  }
}

/** Parsed JSON text, or undefined when it is not JSON (the CLI cannot load it either). */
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

/** Non-blank values of a name in the effective child env, and whether the child may see it unset or blank. */
function envValues(env: Map<string, string[]>, name: string): { set: string[]; fallback: boolean } {
  const values = env.get(name) ?? [];
  const set = values.filter((v) => v.trim() !== "");
  return { set, fallback: set.length === 0 || set.length < values.length };
}

/**
 * Every settings source the SDK child (0.3.331) would load that configures an apiKeyHelper, as a label
 * (`options.settings`, `user settings <path>`, ...). Reads `options.settings` (an object, JSON text, or a
 * file path resolved against cwd) and, per `settingSources`, the user file under each candidate config dir
 * (CLAUDE_CONFIG_DIR values in the effective env, else every home the child may use), and the project and
 * local files under cwd. Managed settings are not read.
 */
function helperSources(
  opts: AssertPlanAuthOptions,
  env: Map<string, string[]>,
  fold: (name: string) => string,
): string[] {
  const cwd = typeof opts.cwd === "string" && opts.cwd.trim() !== "" ? resolve(opts.cwd) : process.cwd();
  const found: string[] = [];
  const s = opts.settings;
  if (typeof s === "string") {
    const text = s.trim();
    const parsed = text.startsWith("{") ? parseJson(text) : text === "" ? undefined : readSettingsFile(resolve(cwd, s));
    if (hasHelper(parsed)) found.push("options.settings");
  } else if (hasHelper(s)) {
    found.push("options.settings");
  }
  const sources: readonly unknown[] = Array.isArray(opts.settingSources) ? opts.settingSources : ALL_SOURCES;
  if (sources.includes("user")) {
    const conf = envValues(env, fold("CLAUDE_CONFIG_DIR"));
    const dirs = new Set(conf.set.map((d) => resolve(cwd, d)));
    if (conf.fallback) {
      const homes = [homedir(), ...envValues(env, fold("HOME")).set, ...envValues(env, fold("USERPROFILE")).set];
      for (const h of homes) dirs.add(join(resolve(cwd, h), ".claude"));
    }
    for (const d of dirs) {
      const file = join(d, "settings.json");
      if (hasHelper(readSettingsFile(file))) found.push(`user settings ${file}`);
    }
  }
  for (const [source, name] of [
    ["project", "settings.json"],
    ["local", "settings.local.json"],
  ] as const) {
    if (!sources.includes(source)) continue;
    const file = join(cwd, ".claude", name);
    if (hasHelper(readSettingsFile(file))) found.push(`${source} settings ${file}`);
  }
  return found;
}

/**
 * Throws PlanAuthError when any PLAN_AUTH_VARS name is set (non-blank) in the effective child env
 * (`process.env` overlaid by the session's `options.env`; see effectiveChildEnv), or a settings source the
 * child would load configures an apiKeyHelper (see helperSources), and allowApiKey is not true. A blank
 * value cannot bill, so it counts as unset. One message names every source, never a value. Only
 * `allowApiKey`, `env`, `settings`, `settingSources` and `cwd` are read; the platform is always the host's.
 */
export function assertPlanAuth(opts: AssertPlanAuthOptions = {}): void {
  const { allowApiKey, env, settings, settingSources, cwd } = opts;
  assertPlanAuthOn(process.platform, { allowApiKey, env, settings, settingSources, cwd });
}

/** The SDK option fields the guard reads, picked by name from a request's SDK options. */
export function sdkAuthOptions(o: Record<string, unknown>): Omit<AssertPlanAuthOptions, "allowApiKey"> {
  return { env: o.env, settings: o.settings, settingSources: o.settingSources, cwd: o.cwd };
}

/**
 * TEST-ONLY seam: the check under an explicit platform's env-name rules. Not re-exported
 * from `src/session/index.ts`; runtime code must call `assertPlanAuth`.
 */
export function assertPlanAuthOn(platform: NodeJS.Platform, opts: AssertPlanAuthOptions = {}): void {
  if (opts.allowApiKey === true) return;
  const env = effectiveChildEnv(opts.env, platform);
  const fold = platform === "win32" ? (n: string) => n.toUpperCase() : (n: string) => n;
  const set = PLAN_AUTH_VARS.filter((v) => (env.get(fold(v)) ?? []).some((x) => x.trim() !== ""));
  for (const source of helperSources(opts, env, fold)) set.push(`${HELPER_KEY} (${source})`);
  if (set.length === 0) return;
  const one = set.length === 1;
  throw new PlanAuthError(
    `${set.join(" and ")} ${one ? "is" : "are"} set, so this session would bill per call. ` +
      `Unset ${one ? "it" : "them"} to use your Claude plan, or pass --allow-api-key.`,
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
