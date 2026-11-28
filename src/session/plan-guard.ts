// Max-plan guard (spec section 5.3, owner 2026-11-24): never bill per call by accident.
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
}

/**
 * Env vars that bypass plan login and bill per call (spec section 5.3, decisions 24 and 27).
 * The one list of names: T21 appends CLAUDE_CODE_USE_BEDROCK and the others here.
 */
export const PLAN_AUTH_VARS: readonly string[] = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

/**
 * T35: the provider switches. Unlike a credential, a switch is a boolean: Claude Code reads it as on only for
 * 1, true, yes, on (the CLI's first-run check reads it the same way: src/cli/setup.ts readSwitch).
 */
export const PROVIDER_SWITCH_VARS: readonly string[] = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"];

/**
 * T35: the variables the CLI's first-run check looks at before a real-driver run that can start a session:
 * PLAN_AUTH_VARS plus the provider switches. The session guard below still reads PLAN_AUTH_VARS only (the
 * switches in the session guard are the parked Max-plan hardening work).
 */
export const BILLING_VARS: readonly string[] = [...PLAN_AUTH_VARS, ...PROVIDER_SWITCH_VARS];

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

/**
 * The PLAN_AUTH_VARS names set to a non-blank value in the effective child env (`process.env` overlaid by
 * `sessionEnv`; see effectiveChildEnv), in list order. Names only, never a value. The one predicate behind the
 * session guard below and the CLI's first-run check (T35), so the two can never disagree on a key.
 */
export function planAuthVarsSet(sessionEnv: unknown, platform: NodeJS.Platform): string[] {
  const env = effectiveChildEnv(sessionEnv, platform);
  const fold = platform === "win32" ? (n: string) => n.toUpperCase() : (n: string) => n;
  return PLAN_AUTH_VARS.filter((v) => (env.get(fold(v)) ?? []).some((x) => x.trim() !== ""));
}

/**
 * Throws PlanAuthError when any PLAN_AUTH_VARS name is set (non-blank) in the effective child env
 * (`process.env` overlaid by the session's `options.env`; see effectiveChildEnv), and allowApiKey is
 * not true. A blank value cannot bill, so it counts as unset. The message names the variables, never a
 * value. Only `allowApiKey` and `env` are read; the platform is always the host's.
 */
export function assertPlanAuth(opts: AssertPlanAuthOptions = {}): void {
  assertPlanAuthOn(process.platform, { allowApiKey: opts.allowApiKey, env: opts.env });
}

/**
 * TEST-ONLY seam: the check under an explicit platform's env-name rules. Not re-exported
 * from `src/session/index.ts`; runtime code must call `assertPlanAuth`.
 */
export function assertPlanAuthOn(platform: NodeJS.Platform, opts: AssertPlanAuthOptions = {}): void {
  if (opts.allowApiKey === true) return;
  const set = planAuthVarsSet(opts.env, platform);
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
      assertPlanAuth({ allowApiKey: opts.allowApiKey, env: req.options.env });
      yield* inner.run(req);
    },
  };
}
