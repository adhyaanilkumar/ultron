# plan.md — T24 Build tests never touch shared generated files
Task: T24 (wave 7). Branch `v0/T24-build-tests` (worktree `C:\git\.ultron-work\v0-T24`), from `v0-lang` at 560b45f plus the tester's commit 076902b. Author: Developer subagent, 2026-11-25. Round 2 (owner decision, 2026-11-25): no junction.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T24; `sdlc/v0/lessons.md` (T18-dev-1, T09-dev-1, T24-tester-1); `tests/acceptance/T24/README.md` (the contract; developers never edit that folder); `tests/acceptance/T01/scaffold.test.ts`, `tests/acceptance/T02/build.test.ts`; `vitest.config.ts`, `package.json`.
MCPs used: none.

## Problem
T01 "npm run build exits 0 ...", T01 "npm run lint exits 0 ..." and T02 "npm run build exits 0 ..." run `npm run build` / `npm run lint` in the repo root. The build rewrites `dist/` and `src/language/generated/` while other test files (in parallel workers) import them, so a full run can fail dozens of suites ("Cannot find module './ast.js'").

## Fix (round 2)
A test helper `tests/support/build-copy.ts` (not a test file, so Vitest does not collect it):
- `makeBuildCopy(src)`: a fresh `<src>/.t24-build/copy-<random>/`, filled entry by entry with `cpSync` (cpSync refuses to copy a folder into its own subfolder) from the whole working tree (tracked, untracked and ignored files, so uncommitted edits count), skipping every `node_modules`, `.git` and `.t24-build` entry. Nothing is linked: Node, tsc, Langium and Biome find `<src>/node_modules` by walking up, and `npm run` puts `<src>/node_modules/.bin` on PATH (it adds every ancestor's `.bin`). Returns `{ dir, cleanup }`.
- `cleanup()`: `rmSync` the copy.
- `sweepBuildCopies(src)`, called at the start of every `makeBuildCopy`: removes copies older than 30 min (left by a crashed run; a live copy lasts under a minute).
- `.t24-build/` is in `.gitignore`, `!**/.t24-build` in Biome's `files.includes`, `.t24-build` in lint-chars' `SKIP_DIRS`; the Vitest and tsc globs only cover `tests/`, `src/`, `scripts/`.

In the T01 "criterion 1" describe and the T02 build test, `root` is shadowed by the copy's path (a `beforeAll` makes the copy, `afterAll` removes it). The `it()` titles and `expect()` lines stay byte-identical. Each file gets its own copy: one shared copy would recreate the race inside it (T01's lint reads generated files that T02's build rewrites).

**Round 3 (2026-11-25): this sequential group is removed.** The tester's helpers now skip `.t24-build` (ed94dec), so `vitest.config.ts` is back to its 560b45f form and T01, T02 and T24 run in the normal pool. Round 2 text, kept for history: the tester's T24 helpers snapshot the whole repo (skipping only `node_modules` and `.git`), so an in-repo copy that exists at the same time makes them fail. `vitest.config.ts` therefore has two projects: `build` (T01, T02 and `tests/unit/build-copy.test.ts`, the files that make copies of the repo) with `sequence.groupOrder: 0`, and `rest` (everything else) with `groupOrder: 1`. Groups run one after the other, so no other test ever sees a copy. All files still run under `npm test`.

Round 1 (junction in the temp dir, plus a global `testTimeout`) is replaced; the timeout change is reverted.

## Files
| File | Purpose |
|---|---|
| `tests/support/build-copy.ts` (new) | `makeBuildCopy`, `sweepBuildCopies`, `BUILD_DIR` |
| `tests/acceptance/T01/scaffold.test.ts` | criterion 1 describe: `root` shadowed by a build copy |
| `tests/acceptance/T02/build.test.ts` | build test: `root` shadowed by a build copy |
| `tests/unit/build-copy.test.ts` (new) | copy contents, no node_modules, resolution by walking up, cleanup, sweep, ignore rules, real-repo proof (packages and `npm run` PATH resolve into the real `node_modules`; a planted error fails Biome in the copy) |
| `.gitignore`, `biome.json`, `scripts/lint-chars.mjs` | ignore `.t24-build` |
| `vitest.config.ts` | `build` then `rest` project groups |

## Order
1. Commit this plan. 2. Failing unit tests, commit. 3. Helper, ignore rules, config. 4. `npm run build`, `npm run lint`, `npm test`, then `npm test` 3 more times; commit.

## Risks
- Biome inside `node_modules/` silently checks nothing (round 1 finding), so the copy must never sit under a folder named `node_modules`; the planted-error unit test guards it.
- Full-suite time: the `build` group takes about 30 s on its own before the rest starts. Before T24 about 37 s (with race failures); after 55-115 s on this machine (load varied between runs), all green.

## Proof
T24 acceptance tests green; full `npm test` green 4 times in a row; `dist/` and generated mtimes unchanged across the runs; no copy left in `.t24-build/`.
