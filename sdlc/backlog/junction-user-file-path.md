# A user file named through a junction can get `access-denied`

**Status:** parked
**Added:** 2026-11-27, owner (wave 10 review: "file as a backlog item")

## Problem
After T28, `ultron check` runs the checker on the user's file. If the user names the file through a junction inside the project (for example `link/x.ult` where `link` points at another folder of the project), the loader canonicalises the imports but not the user's own file, so the compiler and the checker assign two different packages to the same folder. The checker then reports `access-denied` for a sibling's protected state, where `v0-lang` before T28 printed `ok`.

Found by the T28 round 2 tester (verify2). The compiler and the checker agree with each other, so nothing is built wrongly; the spec is silent on which spelling decides the package.

## Idea
Canonicalise the user's file path the same way imports are (real path), before packages are assigned. Needs a failing test first: a project with `a/x.ult`, a junction `link` to `a`, and `check link/x.ult` expected to behave like `check a/x.ult`.

## Open questions
1. Which spelling should decide the package: the real path or the path as given?
2. POSIX symlinks behave the same way? Not measured (only Windows junctions were tried).
