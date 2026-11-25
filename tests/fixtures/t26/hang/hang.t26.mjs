// T26 round-1 probe fixture (not part of the main suite). Starts a grandchild that writes its pid, then waits
// forever, like a child run stuck on a process that never exits.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { it } from "vitest";

it("t26 fixture hangs on purpose", async () => {
  const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync(process.env.ULTRON_T26_HANG_PIDFILE ?? "hang.pid", String(g.pid));
  await new Promise(() => {});
});
