# plan.md — T13 `parallel for` + write claims
Task: T13 (wave 7). Branch `v0/T13-parallel` (worktree `C:\git\.ultron-work\v0-T13`), from `v0-lang` at 12a021a plus the tester's commit b50c6a4. Author: Developer subagent, 2026-11-25.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T13; `sdlc/v0/spec.md` §4.1, §4.2, §6.2 `parallel for` row, decisions 17, 34, 37; `sdlc/v0/lessons.md` (T13-tester-1); `tests/acceptance/T13/README.md` (the API contract; developers never edit that folder).
MCPs used: none.

## Files
| File | Purpose |
|---|---|
| `src/guard/claims.ts` (new) | `WriteClaims` (claim table keyed by canonical path, holder = iteration path), `WriteConflict` error |
| `src/guard/index.ts` | re-exports both; `GuardContext.claims` / `.iteration`; `JournalEntry.iteration`; allowed workspace writes claim; conflicts deny with a `WriteConflict` reason; `check()` throws `WriteConflict` |
| `src/runtime/parallel.ts` (new) | the iteration frame (`AsyncLocalStorage`: iteration path, last object, fn depth), `currentFrame()`, `checkMax()`, `runParallel()` worker pool, per-object turn lock |
| `src/runtime/interpreter.ts` | `parallel for` calls `runParallel`; `RunProgramOptions.claims`; `SessionCall.iteration`; native `ctx`; `lastObject` and `depth` move into the frame; calls on one object take turns |
| `src/runtime/natives.ts` | `NativeImpl` 3rd arg `ctx`; `invoke(..., ctx)` passes it on |
| `src/session/types.ts`, `manager.ts`, `options.ts` | `SessionCall.iteration`; `SessionManagerOptions.claims`; the guard gets both; a request whose guard denied a write for a claim rejects with kind `WriteConflict` |
| `src/escalation/types.ts`, `std/core.vis` | `WriteConflict` appended to `ERROR_KINDS` and `enum ErrorKind` |
| `tests/unit/guard-claims.test.ts`, `tests/unit/runtime-parallel.test.ts` | developer unit tests |

## Order
1. Commit this plan.
2. Failing unit tests, commit.
3. Claims + guard, then session wiring, then `parallel.ts` + interpreter; run T07/T10/T11/T13/T14 suites after each.
4. `npm run build`, `npm run lint`, `npm test`; commit (plan updated in the same commit if the code departs).

## Design
### Claims
- `claim(key, path)`: no holder: the path takes it. Holder is an ancestor/descendant/same path: allowed, the longer path becomes the holder. Otherwise a conflict (the holder is returned for the reason text).
- `endLoop(parent)`: every holder strictly below `parent` becomes `parent`; for `[]` those claims are dropped.
- The guard claims only when the policy allowed a Write/Edit/NotebookEdit, the target is in the workspace and not in the own instance dir, `.agents/` or `.ultron/`, and the call has a non-empty iteration path. Key = `canonical()` key (case-folded, junctions and `..` resolved). Reads are never blocked.
- A conflict is a denial (counts toward `MAX_DENIALS`), journalled with the iteration path; reason starts `WriteConflict:`.
- SessionManager: after each driver request, a guard with a conflict makes the call reject with `SessionError("WriteConflict")`, whatever the agent answered. `buildOptions` hands the request's guard back through `onGuard`; the guard exposes `conflicts`. Every journal entry of a call in a loop (doc validator ones too) gets the call's iteration path.

### Loop
- `max`: absent = 3; else a safe integer >= 1, or `ProgramError` naming `max` before any iteration.
- The list is copied when the loop starts. `min(max, n)` workers take the next index in collection order, so at most `max` iterations run and the next starts when one ends (no worker per unit of max).
- Each iteration runs in its own frame: path = parent path + `[i]`, its own `lastObject` (a `raise` blames its own iteration's object) and fn depth. `try` rounds/`lastError` are per iteration because each iteration has its own scope.
- Errors: no iteration is cancelled. After all end, the lowest-index error is thrown (kind kept). A `return` inside an iteration ends that iteration; after all end the lowest-index return leaves the loop (no error first).
- `finally`: `claims.endLoop(parent path)`, also when the loop failed.
- Calls on one object (prompt methods) take turns through a per-object-dir FIFO lock, and read the object's session id after taking the turn (from a per-dir map, so any handle of the object sees it), so later calls resume the first call's session. Natives are not serialized.
- The frame lives in `AsyncLocalStorage`, so T12 reads `currentFrame().iteration` without new parameters through the interpreter.

## Risks
- `AsyncLocalStorage` context must reach every await; every iteration is started inside `frames.run`.
- `PROMPT_METHOD_ERRORS` in `contract.json` does not list `WriteConflict` (snapshot tests pin it); left for integration.
- Shared outer variables are assigned by concurrent iterations (JS is single-threaded, last write wins).

## Proof
All `tests/acceptance/T13/` tests plus the developer unit tests; every earlier suite stays green.

## Departures found while building (2026-11-25)
- Acceptance test "nested loops: paths are [i, j] ... (2 x 2 = 4 calls in flight)" cannot pass with any scheduler that keeps both caps: with 3 x 3 items, releasing the second of an outer iteration's first two inner calls starts nothing (that outer iteration still runs its third inner call, the other outer slot is busy), but the test waits for a new call after every release. Reported to the tester; not changed.
- Tests that wait a bounded number of event-loop turns for `new` objects (T09 `newObject` does about 20 async fs calls, about 2000 turns each in isolation) time out under full-suite load: the 6.2 FakeDriver sessions test fails in `npm test` and passes alone. Reported as a flaky harness; T09's I/O is not changed in T13.

## Round 2 (2026-11-25, tester round 1 findings)
- `src/compiler/contract.ts`: `errorsOf(method, ir)` appends `WriteConflict` to a prompt method's errors when its class may write the workspace (a Write/Edit/NotebookEdit tool and `workspace: "write"` or non-empty `write` globs). Natives and classes that cannot write the workspace are unchanged, so `PROMPT_METHOD_ERRORS` itself stays as it was. Unit tests: `tests/unit/compiler-contract-errors.test.ts`.
- `runParallel(n, max, run, stop)`: after an error matching `stop` no further item starts; running ones finish. `parallel for` stops on `UsageLimit` and raises it ahead of other iteration errors, so the run pauses (exit 75) instead of starting sessions that would hit the limit too.

## Round 3 (2026-11-25, tester round 2 finding)
- The UsageLimit stop is run-wide: one `paused` flag per `runProgram` (on the Interpreter), set where a call or constructor fails with UsageLimit and when an iteration ends with one. `runParallel` takes `halted()` and checks it before every start, so every `parallel for` at any depth stops starting iterations; running ones still finish.
