// T23 fixture: `node tree.mjs <pidDir> <depth>` writes its pid to <pidDir>/<depth>.pid, spawns itself with
// depth - 1, then stays alive until killed. The child is spawned `detached` (stdio still inherited, so it holds
// the runner's pipes): on Windows that keeps it out of Node's own kill-on-close job object, like a grandchild
// started through cmd.exe, so only a real process-tree kill stops it.
import { spawn } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const pidDir = process.argv[2] ?? "pids";
const depth = Number(process.argv[3] ?? "0");
mkdirSync(pidDir, { recursive: true });
const tmp = join(pidDir, `${depth}.pid.tmp`);
writeFileSync(tmp, String(process.pid));
renameSync(tmp, join(pidDir, `${depth}.pid`));
if (depth > 0) {
  spawn(process.execPath, [fileURLToPath(import.meta.url), pidDir, String(depth - 1)], {
    stdio: "inherit",
    detached: true,
    windowsHide: true,
  });
}
setInterval(() => {}, 1000);
