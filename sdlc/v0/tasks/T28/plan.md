# plan.md — T28 `ultron check`, `build` and `run` call the T03 checker
Task: T28 (wave 10). Branch `v0/T28-checker-cli` (worktree `C:/git/.ultron-work/v0-T28`), from `v0-lang` at 779188a plus the tester's commit a3ede35. Author: Developer subagent (Opus 5.5, effort high), round 1, 2026-11-27.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T28 (and T29, which also touches `src/cli/project.ts`); `sdlc/v0/spec.md` 5.1, 5.2, 5.5; `src/cli/{bin,main,project}.ts`; `src/checker/{index,modules,rules}.ts`; `tests/acceptance/T28/` (the contract; never edited by the developer).

## The bug
`main`'s `deps.check` defaults to none and `bin.ts` passes none, so the real command only parses and compiles. The CLI-side wiring also only ever called `check` on the user's own module, and T03's `check(ast)` reports only the module it is given (problems inside imported files are its import graph's syntax diagnostics, not rule diagnostics). So even with a checker injected, a Bash class in an imported file passed.

## The fix (the model, not the cases)
1. **The checker is on by default.** `main` uses `deps.check ?? checkModule`, so every entry point (the real `bin.ts`, and any in-process caller such as T17/T27's tests) runs T03's rules. Only an injected `deps.check` replaces it (T16's hook tests keep working). `bin.ts` is unchanged in behaviour; its comment names where the checker comes from.
2. **`src/cli/checker.ts`: `checkModule: CheckFn`**, a thin adapter: `check(ast, { path: file })` from `src/checker/index.ts`, mapped to `CheckDiagnostic` (keeps `file` when T03 sets it). The checker stays a pure function and is called only from the CLI wiring; no checker code changes.
3. **Every loaded module is checked once.** `loadProject` calls `check` for each module `loadSources` loaded (dependencies first, the user's file last; a file reached twice, e.g. a diamond, is loaded and so checked once). The implicit prelude `std/core.ult` is not a loaded module and is never checked (T03 already reads it as every module's prelude). A diagnostic line names `d.file ?? <that module's file>` and that file's own line and column. Identical lines are printed once (a T03 diagnostic with `file` could otherwise repeat).
4. **The checker sees the imports the loader resolved.** The loader resolves `import "x"` relative to the importing file, then relative to the project root (decision 49). T03 resolves `std/<x>` against the repo's `std/` and everything else only relative to the importing file. Left alone, a valid project would get false `unresolved-import` errors (an `import "lib/x.ult"` that only the root fallback finds), or would be checked against the repo's copy of a `std/` file instead of the project's. So `loadProject` passes each module to `check` with its `imports[i].path` replaced by the absolute path the loader resolved (a shallow copy of the AST root and of each `Import` node; the parsed AST is not mutated). T03's resolver maps an absolute path to itself.
5. **`build` and `run` already go through `load`**, so they now refuse checker errors with exit 2 before anything is written (no `.ultron/build`, no run dir, no `.agents/`, no session). `run`'s missing `--arg` is checked later (in `startRun`), so the checker error wins.
6. **Output format** is the one `loadProject` already used for parse errors: `<abs file>:<line>:<col>: error: <message> [<rule-id>]` on stderr, then `N error(s) in <file>`; exit 2.

## Files
| File | Change |
|---|---|
| `src/cli/checker.ts` (new) | `checkModule: CheckFn`, the T03 adapter |
| `src/cli/project.ts` | `CheckDiagnostic.file?`; `CheckFn` doc; `Source.imports` (resolved paths); `loadProject` checks every loaded module with resolved imports, dedupes lines. Kept small: T29 edits the core-loading lines of the same function |
| `src/cli/main.ts` | `load` uses `ctx.deps.check ?? checkModule`; `CliDeps.check` doc |
| `src/cli/bin.ts` | comment only |
| `vitest.config.ts` | `tests/acceptance/T28/**/*.test.ts` added to `PROCESS_FILES`: every T28 test spawns the built `dist/cli/bin.js` as a child process (up to 3 per test), like the T17 and T27 CLI files already listed, so it runs in the `process` project, two files at a time, not in the parallel default pool |
| `tests/unit/t28-cli-checker.test.ts` (new) | developer unit tests (in-process, no child processes) |

## Examples
Probed before the change with `checkFile`: `examples/hello.ult`, `examples/reviewers.ult`, `examples/sdlc/sdlc.ult`, `std/sdlc.ult`, `std/core.ult` all give no T03 diagnostics. No example change is expected; any change found will be listed here.
After the fix (round 1): the real `node dist/cli/bin.js check` prints `ok` for all three examples and for `std/sdlc.ult`; no example was changed. `check std/core.ult` still exits 2 with the same 13 compile-time `duplicate-*` lines as before the change (T29's bug, not fixed here); T28 adds no checker line to it.

## Order
1. Commit this plan.
2. Commit failing unit tests (`tests/unit/t28-cli-checker.test.ts`).
3. Commit the fix and the `vitest.config.ts` change; update this plan if the code departs from it.

## Risks
- **T29 merge.** Both tasks edit `loadProject`. T28 touches the `Source` type, one line in the import loop and the `if (check)` block; T29 the core-parsing lines. Expect a small textual conflict at most; nothing semantic (each loaded module is checked, whichever way core is loaded).
- **Over-refusal.** Any shipped program or test program that breaks a T03 rule now fails. Mitigated by the probe above, the T16/T17/T27 suites and the T28 over-refusal tests.
- **Double reading.** T03 re-reads and re-parses imported files itself (its own mtime cache). A file changed between the two reads could give lines for a different version; harmless for a CLI run.
- **AST copy.** The copied `Import` nodes keep `$cstNode` (positions) and `$container` (the original module); T03 reads only `path` and positions from them.
- **Checker cost.** One `check` per loaded module (sdlc.ult: 2). T03's cache keeps it cheap.

## Proof
`npm run build`, `npm run lint`, `npx vitest run --project process --project default tests/acceptance/T28 tests/acceptance/T16 tests/acceptance/T03 tests/acceptance/T17 tests/acceptance/T26 tests/unit`, and `node dist/cli/bin.js check` on the three examples. The verifying tester (separate agent) decides pass or fail.

## MCPs used
None.

---

# Round 2 (attempt history)
Author: Developer subagent (Fable 5.2, effort xhigh), 2026-11-27. Branch head at start: `ef61b96` (the tester's round 1 verify commit; round 1's fix is `9054687`). Baseline reproduced before any change: `tests/acceptance/T28/verify.test.ts` 66 green, 5 red.

## What round 1 did
The checker became the default `deps.check`; `loadProject` called it once for each loaded module; before each call it replaced that module's own `import` paths with the absolute paths the loader had resolved (`withResolvedImports`). T03 then built the rest of the import graph itself: it read every imported file from disk again and resolved every deeper import with its own rule (`std/<x>` in the repo's `std/`, anything else only next to the importing file).

## Why it failed (one root cause, five red probes)
There were two loaders with two resolution rules and two reads of every imported file. Round 1 only fixed the first hop: one module's own imports. Every import below that was re-resolved by T03, which does not know decision 49 (the project-root fallback) and prefers the repo's `std/` over the project's own. Round 1 named this in its own risk list ("Double reading ... harmless for a CLI run") and was wrong about the harm.
| Probe | What happened |
|---|---|
| over-refusal: `main` -> `./mid.ult` -> `"lib/x.ult"` (root fallback) | T03 looked for `app/lib/x.ult`: false `unresolved-import` and `unknown-type`; `build` and `run` refused too |
| over-refusal: `mid.ult` -> `"std/foo.ult"` (the project's `std/`) | T03 looked in the repo's `std/`: the same false errors |
| false negative: the project's `std/sdlc.ult` reached through `./mid.ult` | T03 judged `Kid extends WaveLog` against the repo's `std/sdlc.ult`: `ok`, though the built program widens tools |
| nested: a Bash class behind a nested root-fallback import | the right line plus false lines |
| toctou: a parent edited between the two reads | exit 0 and a build written from the version that breaks `tools-widened` |

## What round 2 does differently (the model)
**One loader.** `loadProject` is the only code that reads a project file or resolves an import. The checker is handed the graph the loader built and reads nothing.
1. **`src/checker/` (small addition, nothing existing changes).** `CheckOptions` gets `imports?: readonly LoadedModule[]` and `prelude?: LoadedModule`, where `LoadedModule = { file, ast, imports }` is a module its caller already read, parsed and resolved. When `imports` is given, `check` builds its import closure from those objects only (`linkGraph` in `modules.ts`): no `statSync`, no `readFileSync`, no `resolveImport`, no `stdDir`. The walk order is the disk walk's (a module's imports in order, then the prelude, breadth first), so name visibility is the same. A module is one AST object, so the visited set is by AST identity. In this mode the checker reports no `unresolved-import` and no `syntax` line for an imported file: the loader already reported both and stops before the checker runs. Without `imports` the old code runs (`loadGraph`, not edited), so `checkFile`, every existing `check(ast, {path, stdDir})` call and `tests/acceptance/T03` are untouched.
2. **`src/cli/project.ts`.** `Source.imports` becomes the loaded modules themselves (`Source[]`, looked up by the loader's own canonical key) instead of round 1's path strings. Round 1's `withResolvedImports` is deleted: `check` gets the parsed AST as it is (import text as written). `loadProject` records, for each loaded AST, `{ imports, prelude }` in a `WeakMap` (the pattern `src/compiler/index.ts` already uses for module sets) and exports `loadedImportsOf(ast)`. The prelude is the `std/core.ult` module `loadProject` already parsed, so the checker does not read core either.
3. **`src/cli/checker.ts`.** `checkModule(ast, file)` always calls `check` with `imports` (and the prelude) from `loadedImportsOf(ast)`, so the CLI's checker never reads a file, whatever it is handed.

Why a side table and not a third `CheckFn` argument: the tester's toctou probe (and any injected `deps.check` that wraps the real one) calls `checkModule(ast, f)` with two arguments, so the graph must be reachable from the AST the loader handed out. Keyed by object identity, it cannot go stale and needs no path comparison.

An AST the loader did not load (a direct `checkModule(parseString(...).ast, file)` call in a unit test, or a copy made by a wrapping `check`) has no entry. It is checked with no imports and no prelude: its own rules still apply (a Bash tool is still refused), and a name it takes from an import or from core is `unknown-type`. So the fallback fails closed (a refusal, never a silent `ok` judged against other files) and there is no second resolution path behind `checkModule`. The CLI never gets there: `loadProject` records every module before it calls `check`. (Changed while coding: the first version of this plan fell back to T03's own disk resolution here; that kept the second loader alive behind a corner, so it was removed.)

Failure 5 (toctou) goes with the double read: there is no second read to race.

## Files (round 2)
| File | Change |
|---|---|
| `src/checker/types.ts` | `LoadedModule`; `CheckOptions.imports`, `CheckOptions.prelude` |
| `src/checker/modules.ts` | `linkGraph(main, imports, prelude)`; `loadGraph` untouched |
| `src/checker/index.ts` | `check` picks `linkGraph` when `options.imports` is given; exports the new type |
| `src/cli/project.ts` | `Source.imports: Source[]`; `loadedImportsOf`; `withResolvedImports` removed; `check(src.ast, src.file)` |
| `src/cli/checker.ts` | passes the loader's graph to T03 |
| `tests/unit/t28-single-loader.test.ts` (new) | the single-read, single-resolution rule (below) |
| `tests/unit/t28-cli-checker.test.ts` | one round 1 test pinned the mechanism that failed ("hands check the absolute import paths the loader resolved"); it is replaced by a test of the new contract (the AST is handed over unchanged and `loadedImportsOf` gives the resolved modules). Every other round 1 test stays as it is |
Not touched: `src/cli/main.ts`, `src/cli/bin.ts`, `vitest.config.ts`, the spec, `tasks.md`, anything under `tests/acceptance/`.

## Unit tests that pin the rule (written red first)
- A counting `node:fs` fake (`vi.mock`, real files underneath): after `loadProject(root, file, checkModule)` every project file was read exactly once (round 1: imported files twice).
- The same counter around each `checkModule` call: no `readFileSync` and no `statSync` call at all (round 1: 1 read and 3 stats for one import), so `std/core.ult` is not read by the checker either.
- The project is deleted from disk by a wrapping `check` before the real checker runs: the verdict is unchanged (valid program `ok`; a widening program still `tools-widened`). A parent rewritten on disk at that moment (the tester's toctou probe, in-process) does not change the verdict.
- `main` -> `./mid.ult` -> `"lib/x.ult"` (root fallback): no error. `mid.ult` -> the project's own `"std/foo.ult"`: no error.
- The project's own `std/sdlc.ult` through `./mid.ult`: exactly one `tools-widened` line, in the user's file; the direct import gives the same line.
- A Bash class behind a nested root-fallback import: exactly one line.
- `checkModule` on an AST the loader did not load, next to a real file its import names: no file call, the imported name is `unknown-type`, a Bash tool is still refused.
- `check(ast, { path, imports, prelude })` in memory, with paths that do not exist on disk: uses only the given modules (given parent, given prelude, transitive imports, a cycle and a diamond terminate); without `prelude` a core name is unknown; a prelude that is the checked module itself is skipped; without `imports` the old disk behaviour is unchanged.

## Order (round 2)
1. Commit this plan section.
2. Commit the failing unit tests (the new file and the replaced round 1 test).
3. Commit the fix; update this plan in the same commit if the code departs from it.

## Risks (round 2)
- **T29 merge (`src/cli/project.ts`).** Round 1 already overlaps T29 in `loadProject` (the `own` line and the `if (check)` block); round 2 adds no new overlap in `loadSources` (the changed line is the one round 1 added, not next to T29's `isPrelude` line). After the merge: (a) T29 skips an import of the prelude file, so that import has no loaded module; `Source.imports` is a lookup that drops a missing target, which is right (the prelude is implicit); (b) when the user's file is the prelude itself T29 has no sources and checks core's AST: `loadProject` records the prelude module too, and `linkGraph` skips a prelude that is the checked module, so that case is checked from the loaded graph as well. Merge simulated on scratch copies of the three versions of `project.ts` (`git merge-file`, base 779188a): one conflict, the `own` line (the same one round 1 already had); T29's `isPrelude` lines merge cleanly. Resolution: T28 no longer has `own`, so drop that line; then, so that core is still checked when it is the user's file, loop over `sources.length > 0 ? sources : [prelude]` in the `if (check)` block.
- **An AST the loader did not load** is checked with nothing loaded (see above): over-refusal for a caller that hands `checkModule` its own parse or a copy. Unreachable from the CLI; named here so the tester can attack it.
- **Module identity is the AST object.** The side table is keyed by the object the loader parsed; a copy is not that object. The loader never copies.
- **Packages.** In both modes a module's default package is its file's directory (T03's rule); the loader passes the paths it loaded. Unchanged from round 1.
- **Name visibility order** when two modules declare one name: the linked walk keeps T03's order; the compiler rejects such a program anyway (`duplicate-*`).
- **A library is checked as its own module** (round 1 already did this; T03's rule): a name it uses must come from itself, its imports or core. A library that uses a class only its importer declares compiles (one flat set) but the checker refuses it with `unknown-type` in the library's file. Probed by hand; not changed.

## Proof (round 2)
The same commands as round 1 (no `npm test`, no `npm run test:stress`: memory). The verifying tester decides pass or fail.

## Results (round 2, developer's own run; advisory)
- `npm run build`: exit 0, `Langium generator finished successfully`. `npm run lint`: `lint-chars: 428 files clean`.
- `node dist/cli/bin.js check` on `examples/hello.ult`, `examples/reviewers.ult`, `examples/sdlc/sdlc.ult` and `std/sdlc.ult`: `ok`, exit 0. No example changed. `check std/core.ult`: exit 2 with the same 13 compile-time `duplicate-*` lines as before (T29's bug); no checker line.
- The allowed vitest set (T28, T16, T03, T17, T26, unit): `tests/acceptance/T28/verify.test.ts` 71 of 71 (the 5 red probes are green); nothing under `tests/acceptance/` was edited.
- Hand probes of the built CLI in a temp project: a three-level chain with a root fallback at each level, the project's own `std/`, a diamond and two spellings of one file checks `ok`; the same chain with tools widened three imports away gives exactly one `tools-widened` line for `check` and `build`; a project's own `std/core.ult` imported by name is an ordinary module and core names still resolve.

## Flaky test found (not T28's; recorded, not changed)
`tests/unit/guard-filter.test.ts` (T20) failed 7 of 19 once in a full run and passed 3 of 3 alone. Cause: its `allows` rule denies any path that contains "bad" in any letter case, and its temp folder gets a random suffix from `mkdtemp`; that run's folder was `guard filter PybADL`, so every path was denied. It fails about once in several thousand runs, whatever the code under test. Fix for a later task: test for the `bad` folder itself, not the substring.

## MCPs used (round 2)
None.
