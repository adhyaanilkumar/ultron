# plan.md — T23 Command runner, stale locks, cross-process cost
Task: T23 (wave 6). Branch `v0/T23-runner-locks-cost` (worktree `C:\git\.ultron-work\v0-T23`), from `v0-lang` at 1c8ec1d plus the tester's commit c7723dd. Author: Developer subagent, 2026-11-25.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T23; `sdlc/v0/spec.md` §4, §5.3, §5.4, decisions 29–33; `sdlc/v0/lessons.md` (T23-tester-1); T09 and T10 `plan.md`; `tests/acceptance/T23/README.md` (the API contract; developers never edit that folder).
MCPs used: none.

## Files
| File | Purpose |
|---|---|
| `src/runtime/exec.ts` (new) | `splitCommand`, `resolveExecutable`, `cmdLine` (Windows `.cmd`/`.bat`), `killTree`, `runCommand: RunCommand` |
| `src/runtime/index.ts` | re-exports `runCommand`, `splitCommand` |
| `src/runtime/objects.ts` | lock `owner.json`, stale-lock reclaim, keep `sessionCostUsd` in the post-constructor rewrite |
| `src/session/manager.ts` | seed per-session totals from `object.json.sessionCostUsd`, save the last total after every result |
| `tests/unit/runtime-exec.test.ts` | developer unit tests: split, PATH/PATHEXT resolution, cmd quoting and refusals, `npm --version`, `npm test & calc` refused, tree kill |
| `tests/unit/runtime-locks.test.ts` | developer unit tests: owner.json written, stale/live/grace, reclaim mutex |
| `tests/unit/session/manager-cost.test.ts` | developer unit tests: seed, save, keep other fields, `__proto__` session id |

## Order
1. Commit this plan.
2. Failing unit tests, commit.
3. `exec.ts`, then locks, then cost; run T09, T10, T23 acceptance and unit tests after each.
4. `npm run build`, `npm run lint`, `npm test`; commit (plan updated in the same commit if the code departs).

## Design
### Runner (`src/runtime/exec.ts`)
- `splitCommand`: splits on runs of spaces/tabs; `"` toggles grouping and is removed (`""` gives an empty argument); backslashes are literal.
- No shell. `argv[0]` is resolved by the runtime: a name with a path separator is resolved against `req.cwd`; a bare name is searched only on `PATH` (never the cwd, so an agent cannot plant `node.exe` in its workspace). On Windows each candidate tries the name with each `PATHEXT` extension limited to `.com .exe .bat .cmd` (a name that already has one of those is tried as is first). Not found: reject with an `Error` naming the executable.
- `.exe` and other files: `spawn(file, args, {shell: false})`.
- **Windows `.cmd`/`.bat` (orchestrator decision)**: run as `cmd.exe /d /s /c ""<file>" "<a1>" ..."` with `windowsVerbatimArguments`, `cmd.exe` from `%SystemRoot%\System32` (not PATH). Every argument is wrapped in double quotes; trailing backslashes are doubled so a `.cmd` shim that forwards `%*` to a CRT program (node) does not read `\"` as an escaped quote. Any argument (or the resolved path) containing `% ! ^ & | < > "` or CR/LF is refused before spawning (Error naming the argument). So `npm test` and `npm --version` run; `npm test & calc` is refused.
- Output: stdout and stderr appended in arrival order to one buffer that keeps the last 1 MiB (older bytes dropped with a `[... N bytes dropped ...]` header), so megabytes never deadlock or flood the agent. `log` is the text.
- Settles on the child's `close`; if `exit` came but a leftover grandchild keeps the pipes open, settles 2 s after `exit` and destroys the pipes.
- **Abort**: an already-aborted signal rejects before spawning. On abort mid-run the whole tree is killed, then the call rejects (`command "<name>" was aborted`). Windows: `%SystemRoot%\System32\taskkill.exe /pid <pid> /T /F`, awaited. POSIX: the child is spawned `detached` (own process group); the runtime lists descendants with `ps -A -o pid=,ppid=` first (grandchildren that `setsid` leave the group), then SIGKILLs the group and each descendant.

### Stale locks (`src/runtime/objects.ts`)
- `mkdir .lock-<id>` then write `owner.json` `{pid, createdAt}` at once.
- On `EEXIST`: read `owner.json`. Valid pid (positive safe integer): alive (`process.kill(pid, 0)`, `EPERM` = alive) means `exists`; dead means stale. No usable pid (missing file, not JSON, bad pid): stale only when the lock folder and `owner.json` are both older than `LOCK_GRACE_MS` = 10 min; otherwise `exists`.
- Reclaim (lesson T23-tester-1, never `rmdir` a folder others may remove): take a mutex `.reclaim-<id>` by `mkdir` (any failure = `exists`), re-check staleness under it, **rename** the stale lock into the mutex folder (retried briefly on `EPERM`/`EBUSY`), `mkdir` the lock and write `owner.json`, then remove the mutex folder (with the old lock in it). A `mkdir` race lost to a fresh caller gives `exists`. Exactly one racer wins; the rest get `exists`.
- A crash while holding the mutex (milliseconds) leaves `.reclaim-<id>`; a mutex older than the grace period is removed by the next caller and that attempt gives `exists` (a retry works).

### Cost (`src/session/manager.ts`, `src/runtime/objects.ts`)
- Seed: a session id not yet in the manager's map takes `object.json.sessionCostUsd[sid]` when the map is a plain object and the value is a finite number `>= 0`; anything else is ignored (full total counts).
- Save: after every driver result with a session id (repairs, failed calls, `--rebind`), re-read `object.json`; if it is a plain object, set `sessionCostUsd[sid]` (`defineProperty`, so a `__proto__` id is a plain key) to the clamped total and write it back with every other field kept. No `object.json`: nothing written. Write errors are logged, never fail the call.
- T09 `newObject` re-reads `object.json` before its post-constructor rewrite and keeps a plain-object `sessionCostUsd`.

## Decisions (for owner review)
- **Windows `.cmd`/`.bat` shims (orchestrator, 2026-11-25)**: resolved through PATH + PATHEXT by the runtime; run via `cmd.exe /d /s /c` with every argument quoted; arguments with `% ! ^ & | < > "` or CR/LF refused before spawning. `.exe` and others spawn directly with no shell. Trailing backslashes in an argument are doubled (CRT convention for shims that forward to node).
- **Round 2 (tester advisory, 2026-11-25)**: on Windows every child gets `NoDefaultCurrentDirectoryInExePath=1` (`childEnv`: the caller's env is kept, any spelling of that variable is removed first, so the caller cannot turn it off). Without it, a PATH shim such as `npm.cmd` that calls bare `node` runs a `node.bat` an agent planted in its cwd. Unit test runs with the variable removed from the parent (Claude Code sets it, which hid the bug). The tester's round-1 probe `advisory: a PATH shim ... runs a node.bat planted in the cwd` pins the old, vulnerable behaviour (`expect HIJACKED`) and now fails; it needs the tester to flip it.
- **Deferred: Windows job object** for the child (so an orphaned grandchild dies with it): Node has no API for it without a native addon or a helper process, so it is not cheap and safe in V0. `taskkill /T` on abort stays the tree kill.
- **Bare names are searched on PATH only**, not in the cwd (unlike `cmd.exe`/libuv), so a workspace file cannot shadow a tool.
- **Abort settles by rejecting** (both before and during the run); `runDeclared` turns either into an MCP error result.
- **Log is text, capped to the last 1 MiB** (no log file in V0).
- `SessionManager` keeps no default `runCommand` (T11 passes this one), so T10's "no command runner is configured" behaviour is unchanged.

## Risks
- Pid reuse: a dead owner's pid reused by an unrelated live process keeps the lock until that process exits (fail closed, README).
- A program that daemonizes and is not a descendant at abort time (POSIX double fork before abort, Windows parent already exited) is not killed.
- `.cmd` quoting covers CRT-style consumers; a batch file that re-parses `%*` with its own rules may still see quotes.
- POSIX tree kill depends on `ps` being present.

## Proof
- `tests/acceptance/T23/**` (tester), T09 and T10 acceptance and unit tests, and the new unit tests pass; build, lint and test result lines in the report.
