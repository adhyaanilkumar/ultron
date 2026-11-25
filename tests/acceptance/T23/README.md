# T23 acceptance tests: command runner, stale locks, cross-process cost

## API contract (implement to this)

### 1. Command runner: new module `src/runtime/exec.ts`, re-exported from `src/runtime/index.ts`
```ts
import type { CommandRequest, CommandResult, RunCommand } from "../session/index.js"; // T10 types, unchanged

export const runCommand: RunCommand;                  // (req: {name, command, cwd, signal?}) => Promise<{exitCode, log, durationMs}>
export function splitCommand(command: string): string[];
```
- **No shell.** `splitCommand` splits on runs of spaces and tabs. Double quotes group (`"a b"` gives `a b`) and
  are removed. Backslashes are always literal (Windows paths). Single quotes are not tested. `runCommand` spawns
  `argv[0]` with `argv.slice(1)` in `req.cwd`, without a shell. `& | ; > < ^ % $ \` ( ) *` all reach the
  program as literal argv text, with no redirection, piping, chaining, variable expansion or globbing.
- **Result:** `exitCode` is the process's exit code. `log` holds the captured stdout and stderr: either the text
  itself or an absolute path to a log file holding it (the tests accept both, see §5.4). `durationMs >= 0`.
  Megabytes of output must not deadlock the runner.
- **Missing executable:** reject with an `Error` whose message names the executable, or resolve with a non-zero
  `exitCode` and a log that names it. An empty or blank command must not run anything: reject, or non-zero exit.
- **Abort (decision 30):** when `req.signal` aborts, kill the **whole process tree** (child, grandchildren and
  so on; on Windows e.g. `taskkill /PID <pid> /T /F`), then settle (resolve with a non-zero `exitCode`, or
  reject). The fixture's grandchildren are started `detached`, so Node's own kill-on-close job object does not
  kill them; only a real tree kill does. An already aborted signal must leave nothing alive. T10's
  `runDeclared(..., timeoutMs)` with this runner must give `CommandFailed` and leave no orphan.
  `COMMAND_TIMEOUT_MS` stays 20 min.

### 2. Stale locks: `newObject` in `src/runtime/objects.ts` (no new exports)
- Lock folder (T09, unchanged): `.agents/<Class>/.lock-<id lower case>/`.
- **New lock file:** `new` writes `owner.json` inside it right after `mkdir`:
  `{"pid": <process.pid>, "createdAt": "<ISO time>"}` (more fields allowed).
- When `mkdir` hits an existing lock:
  - `pid` is a positive safe integer and **no process has it**: the lock is stale. Reclaim it and go on.
  - `pid` is a live process (any process, this one included): raise `exists` (code `exists`), and the message
    names the lock folder (`.lock-<id>`). The lock is left in place.
  - `owner.json` is missing or not JSON, or `pid` is missing, not a number, `<= 0` or fractional: the
    lock is stale only when the lock folder and the file are older than a grace period of at most 10 minutes. The
    tests use one hour. A fresh lock like this raises `exists` (its owner may still be writing `owner.json`).
    This keeps T09's test of a fresh, empty lock giving `exists`.
- Racing `new` calls on one stale lock: exactly one object, every loser gets `exists` (not `EPERM`/`ENOENT`;
  concurrent `rmdir` of one folder fails with EPERM on Windows), and no `.lock-*` is left.
- **Pid reuse:** a dead owner's pid that now belongs to an unrelated live process cannot be told apart in V0.
  Fail closed: any live pid holds the lock. Tested with a lock naming this test process's own pid, one hour old,
  which must still give `exists`. A true reuse cannot be forced in a test.

### 3. Cross-process cost: `SessionManager` (`src/session/manager.ts`, no new exports)
- **New `object.json` field** `sessionCostUsd: { [sessionId: string]: number }`: the last SDK
  `total_cost_usd` seen for each session of this object.
- After **every** driver result that has a session id (repairs, failed calls and `--rebind` sessions too),
  the manager sets `sessionCostUsd[sessionId]` to that result's total (a NaN or negative total is saved as a
  finite number `>= 0`). It writes this into `<objectDir>/object.json` and keeps every other field. If there is no
  `object.json`, the call still works.
- A session this manager has not seen yet is seeded from `sessionCostUsd[sessionId]`, so only the increase is
  added. A saved value that is not a finite number `>= 0`, or a map that is not a plain object, is ignored, so the
  full total counts. A saved total above the new one counts in full (the T10 rule for a cleared session). A bad
  value can only over-count, never under-count.
- T09 `newObject` rewrites `object.json` after the constructor session. That rewrite must keep the
  `sessionCostUsd` the manager wrote during the session.

Tester-only switch: `T23_SRC_ROOT=<dir>` makes the helpers load the modules under test from a copy of `src/`.
The tester used it to prove the suite against a throwaway stub and some mutations. Developers never set it.

## Files
| File | Covers |
|---|---|
| `runner.test.ts` | criterion 1: argv split, no shell, cwd, output, exit code, missing exe, process-tree kill on abort |
| `locks.test.ts` | criterion 2: dead pid reclaimed, live pid `exists`, garbage/missing pid with grace, races, pid reuse |
| `cost.test.ts` | criterion 3: fresh manager adds only the increase, tampered totals, `--rebind`, `new` + resume |
| `helpers.ts`, `helpers-proof.test.ts` | helpers and fixtures, each proved on hand-built inputs (these pass now) |
| `fixtures/*.mjs` | `args` (echo argv/cwd), `streams` (stdout/stderr/exit code), `big` (4 MB output), `tree` (3-level process tree), `sleeper` (live lock holder) |

## Round 0 proof (tester, 2026-11-25)
The suite was run against a stub copy of `src/` (in the scratchpad, never committed). It passed in full: runner
15/15, locks 23/23 (8 runs in a row), cost 17/17. Each mutation turned tests red:
- runner `child.kill()` only: 2 red.
- runner `shell: true`: 3 red.
- lock treats live pids as dead: 5 red.
- lock ignores the grace period: 8 red.
- cost not seeded: 5 red.
- cost not saved: 15 red.
- cost accepts negative saved totals: 1 red.
- `newObject` clobbers `object.json`: 1 red.

The first stub's race handling failed with ENOENT and EPERM under 8 concurrent calls. The test is right to
require `exists` there.
