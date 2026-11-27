// T40: agent sessions carry no personal context (sdlc/v0/tasks/T40/plan.md). The SDK's claude_code preset and the
// CLI add, on their own, the auto-memory of the object folder's git root, the login's account e-mail and the git
// status block. Two env switches (forced on in the child env) and ultron's own plugin (a prompt.context hook that
// drops the e-mail block) remove them; buildOptions sets both on every session.
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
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

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** The paths of the local plugins `options.plugins` names whose manifest or hooks.json is missing. */
export function missingPlugins(options: Record<string, unknown>): string[] {
  const list = Array.isArray(options.plugins) ? options.plugins : [];
  const out: string[] = [];
  for (const e of list) {
    if (typeof e !== "object" || e === null || (e as { type?: unknown }).type !== "local") continue;
    const path = String((e as { path?: unknown }).path);
    const ok =
      existsSync(path) &&
      isFile(resolve(path, ".claude-plugin", "plugin.json")) &&
      isFile(resolve(path, "hooks", "hooks.json"));
    if (!ok) out.push(path);
  }
  return out;
}

/**
 * Fail closed before a live session: a plugin folder that is not there would let the CLI start without the
 * e-mail filter (it logs a failed plugin only to its debug log).
 */
export function assertPluginsPresent(options: Record<string, unknown>): void {
  const missing = missingPlugins(options);
  if (missing.length === 0) return;
  throw new Error(
    `ultron's session plugin is missing (${missing.join(", ")}): its folder needs .claude-plugin/plugin.json and hooks/hooks.json; reinstall ultron`,
  );
}
