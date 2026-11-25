# plan.md — T24 Build tests never touch shared generated files
Task: T24 (wave 7). Branch `v0/T24-build-tests` (worktree `C:\git\.ultron-work\v0-T24`), from `v0-lang` at 560b45f plus the tester's commit 076902b. Author: Developer subagent, 2026-11-25.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T24; `sdlc/v0/lessons.md` (T18-dev-1, T09-dev-1, T24-tester-1); `tests/acceptance/T24/README.md` (the contract; developers never edit that folder); `tests/acceptance/T01/scaffold.test.ts`, `tests/acceptance/T02/build.test.ts`; `vitest.config.ts`, `package.json`.
MCPs used: none.

## Problem
T01 "npm run build exits 0 ...", T01 "npm run lint exits 0 ..." and T02 "npm run build exits 0 ..." run `npm run build` / `npm run lint` in the repo root. The build rewrites `dist/` and `src/language/generated/` while other test files (in parallel workers) import them, so a full run can fail dozens of suites ("Cannot find module './ast.js'").

## Fix
A test helper `tests/support/build-copy.ts` (not a test file, so Vitest does not collect it):
- `makeBuildCopy(src)`: `mkdtempSync(join(tmpdir(), "ultron-build-"))` (the 8.3 short temp path here has no spaces), `cpSync` of the whole working tree (tracked, untracked and ignored files, so uncommitted edits count), skipping every `node_modules` and `.git` entry. Then `node_modules` is linked back with a **junction** (see below). Returns `{ dir, cleanup }`.
- `cleanup()`: unlink the junction first (removes the link only), check it is gone, then `rmSync` the copy. If the junction cannot be removed, the copy is left in place rather than risk a recursive delete through it.
- At start, leftover `ultron-build-*` dirs older than one hour (a killed run) are removed the same safe way.

In the T01 "criterion 1" describe and the T02 build test, `root` is shadowed by the copy's path (a `beforeAll` makes the copy, `afterAll` removes it). The `it()` titles and `expect()` lines stay byte-identical; only what `root` points at changes, which the contract allows. Each of the two files gets its own copy: T01 and T02 run in parallel workers, and one shared copy would recreate the same race inside the copy (T01's lint reads generated files that T02's build rewrites). Tests inside one file run in order, so T01's build then lint share one copy. Copy cost is about 1.4 s per file.

Tests that only read (git checks, package.json, CLAUDE.md, "after a build, git status ...") still run against the real repo.

### Why a junction for node_modules
`node_modules` is 656 MB, too big to copy per run. Placing the copy inside `node_modules/.cache/` (so module resolution walks up without a link) was tried: build passed but Biome reported "file does not exist in the workspace" for every file and still exited 0, so lint would have proved nothing. A junction is what the T24 sandbox itself uses. Old ultron's junction failures came from git worktree prune deleting through them; this copy is never a git worktree, and cleanup unlinks the junction before any recursive delete. A unit test (`tests/unit/build-copy.test.ts`) proves it: a junction to a temp target with a sentinel file, cleanup, sentinel still there; and the copy holds uncommitted edits.

## Files
| File | Purpose |
|---|---|
| `tests/support/build-copy.ts` (new) | `makeBuildCopy`, safe cleanup, stale-copy sweep |
| `tests/acceptance/T01/scaffold.test.ts` | criterion 1 describe: `root` shadowed by a build copy |
| `tests/acceptance/T02/build.test.ts` | build test: `root` shadowed by a build copy |
| `tests/unit/build-copy.test.ts` (new) | junction safety and copy contents |
| `vitest.config.ts` | `testTimeout: 30_000` (departure, see below) |

## Departure from the plan (2026-11-25)
With the race gone, every full run still failed one test: the tester's `helpers-proof.test.ts` "copies the whole working tree byte for byte ..." has no explicit timeout and took over 5 s (Vitest's default) under full-suite load (it also failed this way before T24). Developers never edit `tests/acceptance/T24/`, so the global `testTimeout` is raised to 30 s in `vitest.config.ts`, which the contract allows. No assertion changes. The tester should give that test its own timeout.

## Order
1. Commit this plan.
2. Helper + unit test, then T01/T02 changes; run T24 acceptance tests.
3. `npm run build`, `npm run lint`, `npm test`, then `npm test` 3 more times; commit.

## Risks
- Paths with spaces: if `tmpdir()` is ever a long path with spaces, npm/langium/tsc/biome handle it (T24-tester-1 builds in such a path).
- A killed run leaves a temp copy with a junction; the next run's sweep removes it safely.
- Full-suite time: before about 37 s (with race failures); after about 38-40 s, all green.

## Proof
T24 acceptance tests green; full `npm test` green 4 times in a row.
