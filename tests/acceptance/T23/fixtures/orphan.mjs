// T23 fixture: `node orphan.mjs <pidDir> <role>`. The root (role "root") writes root.pid, starts "mid" and stays
// alive. "mid" writes mid.pid, starts "leaf" and exits at once, so the leaf's parent is gone before any abort.
// The leaf writes leaf.pid and stays alive. stdio is ignored, so nothing holds the runner's pipes.
import { spawn } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const pidDir = process.argv[2] ?? "pids";
const role = process.argv[3] ?? "root";
mkdirSync(pidDir, { recursive: true });
const write = (name) => {
  const tmp = join(pidDir, `${name}.tmp`);
  writeFileSync(tmp, String(process.pid));
  renameSync(tmp, join(pidDir, `${name}.pid`));
};
write(role);
const next = role === "root" ? "mid" : role === "mid" ? "leaf" : undefined;
if (next) {
  const c = spawn(process.execPath, [fileURLToPath(import.meta.url), pidDir, next], {
    stdio: "ignore",
    detached: true,
    windowsHide: true,
  });
  c.unref();
}
if (role === "mid") setTimeout(() => process.exit(0), 300);
else setInterval(() => {}, 1000);
