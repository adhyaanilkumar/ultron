# plan.md — T26 Process-heavy tests stable under load
Task: T26 (wave 8). Branch `v0/T26-stable-tests` (worktree `C:\git\.ultron-work\v0-T26`), from `v0-lang` at c6e59d4 plus the tester's commit 257d712. Author: Developer subagent, 2026-11-25.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T26; `sdlc/v0/lessons.md` (T18-dev-1, T23-dev-1, T25-tester-2, W7-orch-1, T26-tester-1); `tests/acceptance/T26/README.md` (the contract; developers never edit that folder or `tests/fixtures/t26/`).
MCPs used: none.

## What fails today (tester, 12 busy CPU threads)
- T11 "the timeout kills the command": 3.0-3.6 s against a 2.9 s bound. Alone the same exec takes about 1.4-1.6 s even with 23 spinners (my probe), so the extra time is contention with other process-spawning test files (PowerShell helpers, taskkill, child node runs), not the spinners.
- T25 tree-kill `afterAll` (taskkill per leftover pid + rmdir) over the 10 s default hook timeout; T25 locks "a live unrelated process" (a fixed 300 ms sleep before the start-time query; a 30 s test timeout under load).
- T25 crash probe: `rmSync` of its temp dir fails with EBUSY, because the orphaned command child (`node -e setTimeout(..., 30000)`, cwd = that dir) outlives the killed runtime.
- Unit files at the 5 s default timeout, T16/compiler file errors: the whole machine is oversubscribed (23 workers + spinners), and T01/T02 run `npm run build` (rewrites `dist/` and `src/language/generated/`) while other files import them (lesson T18-dev-1).

## Files
| File | Change |
|---|---|
| `vitest.config.ts` | Three Vitest projects. `build` (groupOrder 0): T01 scaffold and T02 build, the files that rebuild shared outputs, one at a time and alone. `process` (groupOrder 1): files that spawn, time or kill real processes (the 7 T26 `PROCESS_HEAVY` files and the other kill/timeout/lock files), `fileParallelism: false`, `testTimeout` 30 s, `hookTimeout` 60 s. `default` (groupOrder 2): everything else, parallel as today. Every file still runs in `npm test` (the include globs are disjoint and cover `tests/**/*.test.ts`). No retry anywhere. |
| `tests/acceptance/T25/round1-verify.test.ts` | Crash probe: record the runtime's descendants before the hard kill, kill them in cleanup, delete the temp dir with a bounded retry (EBUSY/EPERM/ENOTEMPTY). No assertion changes. |
| `tests/acceptance/T25/tree-kill.test.ts`, `locks.test.ts` | Cleanup with a bounded-retry delete; the fixed 300 ms sleep before the start-time query becomes a wait for the sleeper's `spawn` event (signal). Timeouts only. |
| other acceptance/unit files | Only if the measured runs show a remaining flake: timeouts, signal waits, cleanup helpers. Listed in the commit. |

## Order
1. Commit this plan.
2. Baseline: one full `npm test` with JSON timings (done: 224 s wall with the T17 agent busy, T26 default check 0 of 3 clean, T25 tree-kill hook timeout).
3. Config projects; measure the sequential groups alone; then the test-file cleanups.
4. `npm run build`, `npm run lint`; the T26 default check 3 times; `npm test` 3 times; `T26_STRESS=1` once if time allows.
5. Commit; update this plan in the same commit if the code departs from it.

## Risks
- Running process files one at a time makes the suite longer. The `process` group runs alone, so its sum of file times adds to the wall time; reported before/after.
- The T26 default check starts 3 child Vitest runs of the 7 files at once; inside each child the files are sequential, so at most 3 process files compete, not 21.
- `groupOrder` needs Vitest projects (Vitest 5.1.1 here supports `projects` and `sequence.groupOrder`).
- A product fix in `src/` (the kill path) only if config and test cleanups are not enough.

## As built (departures)
- No `build` group: T01 scaffold and T02 build already build in throwaway copies (T24 `tests/support/build-copy.ts`). Instead the third project is `load` (groupOrder 2): T26's own `stability.test.ts`, alone and last. In the third verification `npm test` it ran next to the spawn-heavy T16/T24 files: a T16 child CLI exited 0xC0000142 (STATUS_DLL_INIT_FAILED, Windows out of process resources) and all three T26 child runs hung until killed at 150 s. `process` is groupOrder 0, `default` groupOrder 1.
- The `process` list is 14 globs (the 7 `PROCESS_HEAVY` files plus T11 round1-verify, the rest of T23, T25 round1/round2-verify, integration-w6 exec-runner, unit runtime-exec, runtime-locks, t25-followups).
- New `tests/support/processes.ts` (`removeDir`, `whenSpawned`, `firstDefined`, `descendantsOf`) instead of per-file code. T25 locks also waits (bounded, 15 s) for the CIM start-time query to answer; the assertion is unchanged.
- No `src/` change: the exec timeout takes 1.4-1.6 s alone even with 23 spinners, so the overrun was contention, which the sequential group removes.
- Cost: the `process` group runs alone first (about 100 s quiet, 165 s with another agent busy), so `npm test` is slower (see the commit for the measured times).

## Proof
- T26 default check (`npx vitest run tests/acceptance/T26`) green 3 of 3, and `npm test` green 3 of 3 under real load (the T17 agent busy); one `T26_STRESS=1` run if time allows.
- T26 guard (a) and (c) green: no assertion, title, skip or retry change.

## Round 2 (coordinator, 2026-11-25)
- Merged `v0-lang` (T17, 2e4f95d). T17's process-heavy files (`tests/acceptance/T17/**`, unit `t17-round2`, `t17-round3`: CLI child runs, `node --test` in the toy repo) join the `process` group.
- `process` runs 2 files at a time (`maxWorkers: 2`) instead of 1: 1 took 127-167 s; the tester measured about 66 s with 2, 3 of 3 green.
- The T26 stability check leaves `npm test`: `npm test` = `vitest run --project process --project default`; new `npm run test:stress` = `vitest run --project load`, run before merging a wave (CLAUDE.md Commands). The fast guard (`guard.test.ts`, titles/assertions against c6e59d4, no new skip/todo/only/retry) stays in `npm test`.
- Tester files that need the tester's change (not edited here): `tests/acceptance/T26/round1-verify.test.ts` asserts `process` has `fileParallelism: false` (now `maxWorkers: 2`); README's contract forbids excluding a file from `npm test` (the stability check now runs only in `test:stress`).
