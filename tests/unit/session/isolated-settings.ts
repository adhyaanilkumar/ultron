// T21: the Max-plan guard reads Claude settings files (user, project, local) when a request omits
// settingSources. Unit tests that call the guard must never read the owner's real home or the repo's
// .claude/, so this points HOME, USERPROFILE and CLAUDE_CONFIG_DIR at an empty temp dir and makes
// process.cwd() that dir for every test in the calling file.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, vi } from "vitest";

const VARS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR"];

export function isolateSettings(): void {
  const saved = new Map<string, string | undefined>();
  let dir = "";
  let cwd: ReturnType<typeof vi.spyOn> | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ultron-unit-settings-"));
    for (const v of VARS) {
      saved.set(v, process.env[v]);
      process.env[v] = dir;
    }
    cwd = vi.spyOn(process, "cwd").mockReturnValue(dir);
  });
  afterEach(() => {
    cwd?.mockRestore();
    for (const v of VARS) {
      const s = saved.get(v);
      if (s === undefined) delete process.env[v];
      else process.env[v] = s;
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
}
