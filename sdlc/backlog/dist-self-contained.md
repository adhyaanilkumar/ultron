# `dist` is not fully self-contained: facts file and a runtime dependency in devDependencies

**Status:** parked
**Added:** 2026-11-27, found by an architect agent while deciding the T31 round 3 fix (the `dist/chars.js` import of `scripts/lint-chars.mjs`, which round 3 fixes)

## Problem
The built `dist` is meant to run from a copy or a packaged install. Two more things break that, neither caused by T31:
1. `src/facts.ts` reads `reference/facts.yaml` from a path outside `dist`. A copy of `dist`, `std`, `package.json` and `node_modules` without `reference/` loses the dated facts block that `appendPrompt` injects into every agent prompt.
2. `langium` is imported at runtime (the parser) but is listed under `devDependencies`. An install with `npm install --omit=dev`, or a global install, would not have it.

## Idea
Decide what a shipped ultron contains (`dist`, `std`, `reference`, `package.json` with a `files` list) and make the code and the package list agree; add a test that runs the built CLI from a clean copy of exactly that file set. The T31 round 3 guard test (import graph stays inside `dist`) is the first part.

## Open questions
1. Is ultron meant to be installed as a package at all in V0, or only run from a checkout?
2. Should `reference/facts.yaml` move into `std/` or be compiled into `dist`?

## Added 2026-11-27 (T34 tester)
3. **`import "std/sdlc.ult"` does not work for an installed user.** Decision 49 resolves `import "std/..."` inside the user's project, so an installed package's own `std/` is not found; only `std/core.ult` (the implicit prelude) is. The T34 install test copies `std/sdlc.ult` into the project to run an SDLC example. Decide whether `std/` imports should resolve to the installed package.
4. **`reference/facts.yaml` holds the owner's Jira site name** and would be published; see the pre-publish scan in task T37.

## Added 2026-11-27 (T35 verifier)
5. **The login probe runs the `claude` on PATH, but the SDK starts its own bundled `claude.exe`.** On Windows the PATH program is an npm `.cmd` shim, which runs through cmd.exe: a folder name with `&`, `%`, `^` or `!` reports "could not read the login status" although the session itself would work. Probing the bundled binary the SDK really starts would remove both that limit and any chance of the two programs disagreeing (different versions, different config). It also raises whether "the `claude` program was not found on PATH" is the right check at all, since a user may log in with a different copy. Decide after the first release; the T35 tests currently pin the PATH-based behaviour.
