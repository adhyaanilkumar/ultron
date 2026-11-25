// Tester-owned (T21): keep acceptance tests away from the owner's real Claude settings.
//
// Since T21 the Max-plan guard reads Claude settings files (user, project, local) whenever a request omits
// `settingSources`: the user file under CLAUDE_CONFIG_DIR, or under homedir() (USERPROFILE on Windows, HOME
// elsewhere) and HOME/USERPROFILE, and the project and local files under `options.cwd ?? process.cwd()`.
// Tests that call the guard without `settingSources` would otherwise read the owner's ~/.claude/settings.json
// and the repo's .claude/settings*.json, and their result would change if the owner ever added an apiKeyHelper.
//
// `isolateSettings()` registers hooks that, for every test in the calling file, point HOME, USERPROFILE and
// CLAUDE_CONFIG_DIR at a fresh empty temp dir and make process.cwd() return another empty temp dir, then
// restore all of it. Call it at the top level of a test file, before the file's own beforeEach, so the file's
// hooks save and restore the isolated values and these hooks restore the real ones last.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, type MockInstance, vi } from "vitest";

const VARS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR"] as const;

export interface IsolatedSettings {
  /** The temp home (HOME and USERPROFILE) of the current test; it holds an empty `.claude` dir. */
  home(): string;
  /** The temp dir process.cwd() returns during the current test. */
  cwd(): string;
}

export function isolateSettings(): IsolatedSettings {
  const saved = new Map<string, { had: boolean; value: string | undefined }>();
  let root = "";
  let home = "";
  let cwd = "";
  let spy: MockInstance<() => string> | undefined;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ultron-acc-settings-"));
    home = join(root, "home");
    cwd = join(root, "cwd");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    for (const v of VARS) saved.set(v, { had: Object.hasOwn(process.env, v), value: process.env[v] });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.CLAUDE_CONFIG_DIR = join(home, ".claude");
    spy = vi.spyOn(process, "cwd").mockReturnValue(cwd);
  });
  afterEach(() => {
    spy?.mockRestore();
    spy = undefined;
    for (const v of VARS) {
      const s = saved.get(v);
      if (s?.had && s.value !== undefined) process.env[v] = s.value;
      else delete process.env[v];
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { home: () => home, cwd: () => cwd };
}
