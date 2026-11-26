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
