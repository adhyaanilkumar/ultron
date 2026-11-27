// T33: the environment and the folder of a live run. Not a test file (never selected by `npm test`); pure, so
// tests/unit/t33-live-versions.test.ts checks it offline. Used by run.live.ts only.
import { isAbsolute, join, relative, resolve } from "node:path";
import { BILLING_VARS } from "../../src/session/plan-guard.js";

/**
 * CLAUDE_CODE_* variables that are the user's own set-up, not a mark of the session this run was started from:
 * the plan login token (`claude setup-token`; a plan login, never per-call billing, and not in BILLING_VARS) and
 * the Windows git-bash path. Without the token a machine that logs in with it could not run the live test.
 */
export const KEPT_SETUP_VARS: readonly string[] = ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_GIT_BASH_PATH"];

/**
 * Removes the parent session's markers from `env` (CLAUDECODE and CLAUDE_CODE_*): with them the nested CLI
 * thinks it runs inside another Claude Code session (the tester's probe removed them too). Kept: the billing
 * variables (never hidden here: runLive must see them and refuse) and KEPT_SETUP_VARS. Names are compared in
 * upper case (Windows names are case-insensitive). Returns the names removed.
 */
export function dropParentSessionVars(env: Record<string, string | undefined>): string[] {
  const keep = new Set([...BILLING_VARS, ...KEPT_SETUP_VARS].map((n) => n.toUpperCase()));
  const dropped: string[] = [];
  for (const k of Object.keys(env)) {
    const u = k.toUpperCase();
    if ((u === "CLAUDECODE" || u.startsWith("CLAUDE_CODE_")) && !keep.has(u)) {
      delete env[k];
      dropped.push(k);
    }
  }
  return dropped;
}

/** The variable that names another folder for the live run's calls. */
export const LIVE_DIR_VAR = "ULTRON_LIVE_DIR";

/**
 * The folder every live call runs in: `ULTRON_LIVE_DIR` when set (non-blank), else `<repo>/../.ultron-live`.
 * The rule (CLAUDE.md "Things Claude gets wrong": tools break on a path with spaces): the folder must be an
 * absolute path with no white space, outside the repo. There is no silent fallback: a folder that breaks the rule
 * is a refusal that says what to set, so the run never starts in a folder nobody chose. The problem text names
 * the rule and the variable, never the path (the report must not show the home folder).
 */
export function liveTempRoot(
  repo: string,
  env: Record<string, string | undefined>,
): { dir: string; problem?: undefined } | { dir?: undefined; problem: string } {
  const given = env[LIVE_DIR_VAR];
  const chosen = given !== undefined && given.trim() !== "";
  const what = chosen ? LIVE_DIR_VAR : "the default live folder (next to the repo)";
  const fix = `Set ${LIVE_DIR_VAR} to an absolute folder without spaces, outside the repo (for example C:\\git\\.ultron-live).`;
  if (chosen && !isAbsolute(given)) return { problem: `REFUSED: ${what} is not an absolute path. ${fix}` };
  const dir = chosen ? resolve(given) : join(repo, "..", ".ultron-live");
  if (/\s/.test(dir)) return { problem: `REFUSED: ${what} has a space in its path. ${fix}` };
  const win = process.platform === "win32";
  const rel = relative(win ? resolve(repo).toLowerCase() : resolve(repo), win ? dir.toLowerCase() : dir);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    return { problem: `REFUSED: ${what} is inside the repo. ${fix}` };
  }
  return { dir };
}
