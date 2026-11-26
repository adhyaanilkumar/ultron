# plan.md: T29 `ultron check std/core.ult` does not load core twice
Task: T29 (wave 10). Branch `v0/T29-core-twice` (worktree `C:/git/.ultron-work/v0-T29`), from `v0-lang` at 779188a plus the tester's commit 09b8134. Author: Developer subagent (Opus 5.5, effort high), round 1, 2026-11-27.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T29; `src/cli/project.ts`, `src/cli/main.ts`, `src/compiler/duplicates.ts`, `src/compiler/index.ts`, `src/guard/paths.ts`; `tests/acceptance/T29/` (the tester's contract, never edited here).

## Cause
`loadProject` always parses `std/core.ult` (`CORE_PATH`) as the prelude module, then `loadSources` parses the user's file and every import as further modules. When the user's file, or one of its imports, IS the prelude file, the same declarations enter the module set twice and T05's `checkDuplicates` (via `compileModules`) reports every core name. The T03 checker is not involved.

## The model: the prelude is a file, not a path string
"Is this core?" is decided by real file identity, `sameFile(a, b)` in a new `src/cli/identity.ts` (both must be existing regular files; `isPrelude(p)` in `project.ts` is `sameFile(p, CORE_PATH)`). Same when either holds (the code tries the file id first, it is one `stat` per path):
- `realpathSync.native` of both paths (resolves `..`, `.`, `//`, slash direction, 8.3 names, the `\\?\` prefix, junctions, symlinks and, on Windows, the on-disk letter case of every name). The results are compared exactly, except that on win32 the drive letter is compared case-insensitively. No other case folding: a case-sensitive Windows folder keeps distinct files distinct, and POSIX stays exact.
- or the same `dev` + `ino` from `statSync(..., { bigint: true })` with a non-zero `ino` (a hard link is the same file).
- Either test can only say "same"; a missing path, a folder vs a file, or a stat error is "not the same". A copy with identical bytes is a different file, so it still reports every core name.

Uses in `src/cli/project.ts` (small, so T28's edits to the same file merge easily):
1. `loadProject`: when the user's file is the prelude file, the module set is the prelude module alone (parsed once, its own lines, package `std`); the checker (when given) runs on that module with the user's path.
2. `loadSources`: an import that resolves to the prelude file is skipped (the prelude is always loaded already), after the existing path, root and cycle checks, so every existing error stays as it is.
Everything else (the user's own duplicates, a user file redeclaring a core name, copies of core) goes through `checkDuplicates` unchanged, with unchanged messages.

## Files
| File | Change |
|---|---|
| `src/cli/identity.ts` | new: `sameFile(a, b)` (real-path identity, see above) |
| `src/cli/project.ts` | exported `isPrelude(p)`; `loadProject`: the main file may be the prelude; `loadSources`: skips imports of the prelude |
| `tests/unit/t29-core-once.test.ts` | developer unit tests (TDD): `sameFile` spellings, links, copies; `loadProject` on core, on importers of core, on copies |

## Order
1. Commit this plan.
2. Commit failing unit tests (`tests/unit/t29-core-once.test.ts`).
3. Commit the fix; update this plan in the same commit if the code departs from it.

## Risks
- `ino` on ReFS (128-bit file ids, Node reports 64 bits) or FAT could in theory collide; the realpath test is the primary one, and `ino` only adds "same" answers. A false "same" would hide a copy's duplicates; judged very unlikely on NTFS/ext4/APFS.
- A hard link to core counts as core (it is the same file).
- An explicit import of core from a project whose root does not contain core is still `import-outside-root` (unchanged; the root rule runs first).
- T28 also edits `project.ts`; the edit here is two short blocks.

## Found, not fixed (out of T29's scope)
- `package-outside-root` for 8.3 and `\\?\` spellings of a file inside the root: `packageOf` (`src/compiler/index.ts`) compares the document path to the root as strings, and `canonical` (`src/guard/paths.ts`) refuses `\\?\` paths. With this fix the prelude itself is no longer affected (it keeps package `std`), but any other file spelled that way still is.
- An upper-case extension (`.ULT`) fails in the parser for a user file. The prelude spelled `STD/Core.ULT` is now recognised as core and is not parsed a second time.

## Proof
`npm run build`, `npm run lint`, `npx vitest run --project process --project default tests/acceptance/T29 tests/acceptance/T16 tests/acceptance/T03 tests/acceptance/T05 tests/acceptance/T17 tests/acceptance/T26 tests/unit`; `node dist/cli/bin.js check std/core.ult`, `check std/sdlc.ult`, `build std/core.ult` (temp cwd), and `check` of the three examples.

## MCPs used
None.
