# T26 acceptance tests: process-heavy tests stable under load

Written by the independent tester before any T26 code exists. Developers never edit `tests/acceptance/T26/`
or `tests/fixtures/t26/`. T26 started at `c6e59d4` (v0-lang after the wave 7 review). Guard base since round 2: `2e4f95d` (v0-lang at the T17 merge, which the owner merged into this branch); `round2-verify.test.ts` pins that the only findings from `c6e59d4` to `2e4f95d` are T17's own, reviewed under T17 (the T16 resume test rewrite, two Windows-only `runIf`, a resolved `todo` in a comment, a `node:test` `t.skip()` inside a fixture string).

## What is measured, and how

| File | Today | Proves |
|---|---|---|
| `helpers-proof.test.ts` | green | the title/assertion extractor, the allowlist (allowed edits pass, 15 kinds of weakening are flagged), the token counter, git reads of `c6e59d4`, child Vitest (a passing file is clean, `tests/fixtures/t26/` fails on purpose and is reported by name), the load generator (burns > 1.2 CPU-s in 1.5 s with 2 spinners, then exits) |
| `guard.test.ts` (a) | green | every test title (with its modifiers) and every `expect`/`assert` statement of `tests/acceptance/**` (minus T26) at `2e4f95d` is still there; no acceptance file removed or moved; teeth: T11's `toBeLessThan(2900)` loosened to 5000 is flagged |
| `guard.test.ts` (c) | green | no file under `tests/` (minus T26 and fixtures), no `vitest.*`/`vite.*` config and not `package.json` has more `.skip`, `.todo`, `.only`, `skipIf`, `runIf`, `.fails`, `xit`/`xdescribe`/`xtest`, `retry:`, `retry=` or `--retry` than at `2e4f95d`; the Vitest config and the `test` script carry no retry |
| `round1-verify.test.ts` | green | every test file is in exactly one project; process files at most 2 at a time and first; cleanup/wait helpers bounded; a hung child run is killed at its bound with its grandchild |
| `round2-verify.test.ts` | green | T17-only changes since `c6e59d4` (above); `npm test` (projects `process` + `default`) holds every test file but the stability check, `npm run test:stress` (project `load`) holds only that |
| `stability.test.ts` (b) | was red (round 0), green after round 1 | default: the 7 `PROCESS_HEAVY` files (helpers.ts), 3 child `vitest run`s started together, with busy-loop threads on half the logical CPUs; every run must exit 0 with no failed test, no file error and no worker crash |
| `stability.test.ts` stress | **red** | `T26_STRESS=1`: the full suite minus T26, 10 runs in a row (`T26_RUNS`), same load; every run clean |

Child runs use the repo's own `vitest.config.ts`, so the developer's groups and pools apply inside them. The
guard and stability checks are skipped inside a child run (`T26_CHILD=1`), so nothing recurses.

Knobs for measuring only (the criterion is the default): `T26_RUNS`, `T26_PARALLEL` (child runs at once),
`T26_LOAD` (fraction of logical CPUs kept busy, default 0.5).

Where it runs (owner-approved, round 2): the stability check lives only in `npm run test:stress` (Vitest project
`load`), which CI or the owner runs before a merge; `npm test` keeps the fast guard (`guard`, `helpers-proof`,
`round1-verify`, `round2-verify`). Full-suite stress:
`T26_STRESS=1 npx vitest run --project load` (4-5 min per full run under load, so
about 45 min for 10).

## Measured today (c6e59d4, 24 logical CPUs)

| Mode | Load | Result |
|---|---|---|
| plain `npm test`, no T26 | none | 1 of 1 clean, 127 s |
| default check, alone | 12 spinners | 5 runs each: 2 of 8 checks red (2 of 40 child runs failed): T11 "the timeout kills the command" (3377 ms, budget 2900), T25 locks "a live unrelated process" (start time undefined); 27-33 s |
| default check, alone | 18 spinners | 1 of 3 checks red (T11 timeout, 3886 ms); about 41 s |
| default check, alone | 24 spinners | 2 of 2 checks red, 0 of 10 child runs clean (T11 timeout, T25 tree-kill hook timed out in 10 s); 65 s |
| default check (3 runs) inside `npm test` | 12 spinners | 2 of 3 child runs failed; T25 tree-kill (hook timed out in 10 s) also failed in the outer run; 158 s total (+31 s) |
| first draft (10 files, 5 runs) inside `npm test` | 12 spinners | 10 tests in 19 files failed (T01 lint, T11, T23 runner, T24, T25 locks/round1); 186 s |
| **stress, full suite** | 12 spinners | **0 of 3 runs clean**: T11 timeout (3337 ms), T25 locks timeout (30 s), T25 round1 "no helper outlives" and the crash probe (`EBUSY ... rmdir ...ultron t25 crash ...`), T25 round2-verify and tree-kill hooks timed out (10 s), T16 helpers-proof and unit compiler-modules file errors, unit `guard-docparse` and `lint-chars` at the 5 s default timeout; 237-326 s per run |

Alone, the default check is red about one run in four today (more inside `npm test`), so a single green default run proves little; the
stress mode (10 full runs) is the real criterion, and the tester runs it before passing T26.

## Contract for the developer

**Allowed:**
- Vitest grouping: `projects` (or a workspace) in `vitest.config.ts`, a sequential project for process-heavy
  files, `pool`/`poolOptions` (forks, `maxWorkers`, `singleFork`), `fileParallelism: false` for a group,
  `maxWorkers` per group (the process group uses 2), `describe.sequential` / `.concurrent`, `sequence` options, `testTimeout`/`hookTimeout` per group.
- Test timeout arguments (`it(title, fn, 20_000)`) and `timeout:` options inside an assertion
  (`expect.poll(fn, { timeout })`). Timeouts passed to the code under test (for example a program's exec
  timeout) are not assertions and may change, as long as the asserted claim still holds.
- Replacing fixed sleeps (`setTimeout(res, 3500)`) with explicit signals: waiting for a child's exit, a pid
  file, a stdout line, a fake's start/end event. A wait helper may poll a condition until a bound, but it must
  never rerun the test or an assertion, and when the bound passes the test fails.
- Cleanup helpers: deleting temp dirs with a short, bounded retry on `EBUSY`/`EPERM`/`ENOTEMPTY` (for example
  `rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })`), killing leftover processes
  in `afterEach`/`afterAll`, unique temp dirs per test.
- Changing `src/` where a flake is a real product bug (for example a kill path that is slow under load), with
  the product tests still green.

**Forbidden (each fails a T26 test or the tester's diff review):**
- Removing, renaming or moving any acceptance test file or test, or changing any `expect`/`assert` statement
  in `tests/acceptance/**` (matcher, expected value, bound, message, `.not`), including timing bounds such as
  T11's `toBeLessThan(2900)`. Adding assertions is fine.
- Adding `.skip`, `.todo`, `.only`, `.fails`, `skipIf`, `runIf`, `xit`/`xdescribe`, or `ctx.skip()` anywhere in
  `tests/`; any `retry` in Vitest config, CLI flags or test options. Retries hide flakes.
- Excluding a test file from `npm test`, or making it run fewer tests. The one exception is the stability check,
  which runs in `npm run test:stress` instead (owner-approved, round 2).
- Editing `tests/acceptance/T26/` or `tests/fixtures/t26/`.

The guard is static, so the tester also reviews the full diff of `tests/` against the guard base (for example a
helper whose return value an assertion depends on).
