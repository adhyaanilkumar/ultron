// Cleanup and wait helpers for tests that spawn real processes (T26). Not a test file: Vitest does not collect it.
// Windows refuses to delete a folder while a process still has a file or its cwd there (EBUSY/EPERM), and a
// killed process can take a moment to let go under load. These helpers never rerun a test or an assertion:
// they only clean up after one.
import type { ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { descendantsIn, listProcesses } from "../../src/runtime/procs.js";

/**
 * Deletes `dir` with a short, bounded retry on EBUSY/EPERM/ENOTEMPTY (Node retries those with a linear
 * backoff: 10 tries, 35 ms steps, under 2 s in all). If a holder is still alive after that, the folder is left
 * for the OS temp cleanup instead of failing the test that made it.
 */
export function removeDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 35 });
  } catch {
    // a process we could not kill still holds a file; the OS temp cleanup gets it later
  }
}

/** Resolves once the OS has started `child` (its `spawn` event), or rejects with the spawn error. */
export function whenSpawned(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.once("error", reject);
  });
}

/**
 * Calls `read` until it gives a value or `ms` passes (then undefined, and the caller's assertion fails). For
 * OS queries that can come back empty on a busy machine. It never reruns a test or an assertion.
 */
export async function firstDefined<T>(read: () => T | undefined, ms: number): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const v = read();
    if (v !== undefined || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * Every live process whose parent chain leads to `pid`, even when `pid` itself is already gone (an orphan keeps
 * its parent pid in the OS listing). `[]` when the listing cannot be read.
 */
export async function descendantsOf(pid: number): Promise<number[]> {
  return descendantsIn(await listProcesses(), pid);
}
