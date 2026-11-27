// T33: the environment and the folder of a live run. Not a test file (never selected by `npm test`), so
// tests/unit/t33-live-versions.test.ts checks it offline (liveTempRoot reads the disk: real paths). Used by run.live.ts only.
import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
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
 * The real path of `path`, which need not exist yet: the real path (`realpathSync.native`: links, junctions,
 * Windows 8.3 short names, `subst` drives and the letter case on disk are resolved) of its nearest existing
 * ancestor, plus the missing tail as written. A missing tail holds no link, so the result is where a later
 * `mkdir` lands. `undefined` when an entry on the way is there but does not resolve (a dangling or looping
 * link, a folder that may not be read): such a path cannot be checked, so the caller refuses it.
 */
export function realPathOf(path: string): string | undefined {
  let head = resolve(path);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(head), ...tail);
    } catch {
      try {
        lstatSync(head);
        return undefined; // it is there, yet it does not resolve
      } catch {
        // missing: go up
      }
    }
    const up = dirname(head);
    if (up === head) return join(head, ...tail); // not even the root is there: nothing to resolve
    tail.unshift(basename(head));
    head = up;
  }
}

/**
 * Windows only: a drive letter, then names with no second colon (a file stream) and none that ends in a dot
 * (Windows drops a trailing dot when a program is started in the folder, so `repo.` is the repo to the CLI, yet
 * a missing folder to realPathOf). A network or device path (two leading backslashes) does not match either: it
 * may name the repo in a way no local check sees.
 */
const PLAIN_WIN_PATH = /^[A-Za-z]:(?:[\\/](?:[^\\/:]*[^\\/:.])?)*$/;

/**
 * Windows only: a name that is a device in every folder (`CON`, `NUL`, `COM1`, ... alone or before a dot, as in
 * `nul.txt`), in any letter case. Such an entry is never a folder, whatever the disk says about it.
 */
const WIN_DEVICE_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|com\d|lpt\d)(?:\..*)?$/i;

/** True when a part of `path` is a Windows device name (false on other systems: the names are plain there). */
function hasDeviceName(path: string): boolean {
  if (process.platform !== "win32") return false;
  return path.split(/[\\/]/).some((part) => WIN_DEVICE_NAME.test(part.trim()));
}

/**
 * True when a folder can be made at `path` as far as the entries on the way tell: its nearest existing ancestor
 * (the path itself when it is there) is a directory. A file, a device, a pipe or a socket anywhere on the way
 * is a `false`, and so is a path with nothing there at all (a drive that does not exist). `statSync` follows
 * links, so a link to a folder counts as the folder it names.
 */
function landsInFolder(path: string): boolean {
  let head = resolve(path);
  for (;;) {
    try {
      return statSync(head).isDirectory();
    } catch {
      // missing (or below a file): go up
    }
    const up = dirname(head);
    if (up === head) return false;
    head = up;
  }
}

/**
 * The folder every live call runs in: `ULTRON_LIVE_DIR` when set (non-blank), else `<repo>/../.ultron-live`.
 * The rule (CLAUDE.md "Things Claude gets wrong": tools break on a path with spaces): the folder must be an
 * absolute path with no white space, outside the repo. Every check after "absolute" is made on REAL paths
 * (`realPathOf`, for the folder and for the repo), never on the text given: a junction, a link, a short name
 * or another letter case may name a folder inside the repo, or hide a space. The folder returned is that real
 * path, so the folder used is the folder checked. On Windows it must also be a plain drive path
 * (PLAIN_WIN_PATH). There is no silent fallback: a folder that breaks the rule is
 * a refusal that says what to set, so the run never starts in a folder nobody chose. The problem text names the
 * rule and the variable, never the path (the report must not show the home folder).
 * It must also be a place where a folder is or can be made: an existing directory, or a missing path whose
 * nearest existing ancestor is a directory (no file or device anywhere on the way; no Windows device name).
 */
export function liveTempRoot(
  repo: string,
  env: Record<string, string | undefined>,
): { dir: string; problem?: undefined } | { dir?: undefined; problem: string } {
  const given = env[LIVE_DIR_VAR];
  const chosen = given !== undefined && given.trim() !== "";
  const what = chosen ? LIVE_DIR_VAR : "the default live folder (next to the repo)";
  const fix = `Set ${LIVE_DIR_VAR} to an absolute folder without spaces, outside the repo (for example C:\\git\\.ultron-live).`;
  const refuse = (why: string) => ({ problem: `REFUSED: ${what} ${why}. ${fix}` });
  if (chosen && !isAbsolute(given)) return refuse("is not an absolute path");
  const text = chosen ? resolve(given) : join(repo, "..", ".ultron-live");
  if (/\s/.test(text)) return refuse("has a space in its path");
  const dir = realPathOf(text);
  const home = realPathOf(repo);
  if (dir === undefined || home === undefined) return refuse("cannot be checked (a link in its path does not resolve)");
  if (/\s/.test(dir)) return refuse("has a space in its real path (behind a link or a short name)");
  if (process.platform === "win32" && !PLAIN_WIN_PATH.test(dir)) return refuse("is not a plain local drive path");
  if (hasDeviceName(text) || hasDeviceName(dir)) return refuse("has a device name in its path, not a folder");
  if (!landsInFolder(dir)) return refuse("is not a folder (a file, or a path below something that is not a folder)");
  // Windows and macOS names are case-insensitive; the missing tail keeps the case it was written in.
  const fold = (p: string) => (process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p);
  const rel = relative(fold(home), fold(dir));
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return refuse("is inside the repo");
  return { dir };
}
