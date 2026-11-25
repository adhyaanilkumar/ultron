# T24 acceptance tests: build tests never touch shared generated files

Written by the independent tester before any T24 code exists. Developers never edit `tests/acceptance/T24/`.

## What is measured, and how

Every check runs in a **sandbox**: a fresh temp copy of the whole working tree (tracked, untracked and ignored
files, including the built `src/language/generated/` and `dist/`; not `.git/` or `node_modules/`), with
`node_modules/` linked back by a junction and `git init` + one commit so the T01/T02 git checks work. A child
`vitest run` (JSON reporter) runs inside it. The tests never run a build in the real repo, so they cannot cause
the race they measure.

| Test | Today | Proves |
|---|---|---|
| `helpers-proof.test.ts` | green | snapshot/diff, readers, sandbox copy and child Vitest, on hand-made fixtures |
| assertions kept | green | every `it()` title and `expect()` line of `T01/scaffold.test.ts` and `T02/build.test.ts` at 560b45f is still there; no `.skip/.todo/.only/.skipIf/.runIf/.fails`, `xit`, `xdescribe` |
| **no writes** | **red** | a child run of the T01/T02 build suites leaves every sandbox file (outside `node_modules/` and `.git/`) with the same bytes **and mtime**, nothing added or removed; the three build/lint checks report `passed`; pollers reading `src/language/generated/{ast,grammar,module}.ts`, `dist/index.js`, `dist/facts.js`, `dist/language/parse.js` every 5 ms never see a file missing or rewritten |
| still checked | green | after an uncommitted type error in `src/index.ts` and a broken `vision.langium` in the sandbox, all three build/lint checks fail (or the whole run fails with no results); they never pass or skip |
| stress (opt-in) | red | `T24_STRESS=1` (runs: `T24_STRESS_RUNS`, default 10): full `vitest run --exclude tests/acceptance/T24/**` in a row in one sandbox; each run exits 0, writes nothing, readers see nothing |

The three build/lint checks are: T01 "npm run build exits 0 and emits dist/index.js and dist/facts.js",
T01 "npm run lint exits 0 and prints the lint-chars clean line", T02 "npm run build exits 0 and produces the
generated files and dist/language/parse.js".

Red today: the T01/T02 suites run `npm run build` in the repo root, which rewrites all 156 files under
`dist/` and `src/language/generated/` (same bytes, new mtimes); in the stress run, readers see
`src/language/generated/*.ts` go missing (ENOENT) mid-run.

Run the stress check by hand: `T24_STRESS=1 npx vitest run tests/acceptance/T24` (about 30 s per full run here).

## Contract for the developer

Allowed, as long as a `vitest run` leaves the repo byte- and mtime-identical:
- The build/lint tests run `npm run build` / `npm run lint` in a **temp copy** of the working tree (include
  uncommitted and untracked files; the "still checked" test edits tracked files without committing). Assert on
  the copy's `dist/` and `src/language/generated/`.
- A **separate sequential Vitest project** or a **`globalSetup`** for those checks, but only if the commands it
  runs write into a temp copy, not the repo. A setup that rebuilds the repo before the tests still fails "no
  writes": the tree must not change at all, and other processes may be reading it.
- Changing T01/T02 test files around their assertions (for example what `root` points at, or a helper that
  makes the copy), and changing `vitest.config.ts` or `package.json` scripts.

Forbidden:
- Skipping, deleting, `.todo`/`.only`/`.skipIf`/`.fails`, or weakening the T01/T02 tests; removing or
  changing any `it()` title or `expect()` line they had at 560b45f.
- Making a check pass without running the real command against the working tree's sources (for example
  checking that `dist/` already exists).
- Excluding T01/T02 files from `npm test`, or writing into the repo anywhere outside `node_modules/`.
- Editing anything under `tests/acceptance/T24/`.

Needs `npm run build` once in a fresh worktree (the sandbox copies the existing `dist/` and generated code).
