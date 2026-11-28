# plan.md: T39 ultron runs on Linux and macOS (developer, round 1)
Task: T39. Branch `v0/T39-posix` (worktree `C:/git/.ultron-work/T39`), on v0-lang `7291f2c` plus the tester's commit `eccb1e8`. Author: Developer subagent (Opus 5.5, effort low), round 1, 2026-11-28.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T39; `tests/acceptance/T39/` (never edited here); `src/cli/setup.ts`; `src/runtime/exec.ts`; `INSTALL.md`; `README.md`.

## The two product bugs the tester pinned
1. **Node minimum (owner, 2026-11-28: require Node 22).** langium 4.4.2 needs `^22.22.2 || ^24.15.0 || >=26`; on Node 20 every parse fails with `Object.groupBy is not a function`. The minimum is **22.22.2**, compared by major, minor and patch (not only major): `engines.node` `>=22.22.2` is the one range whose lowest version satisfies every runtime dependency's engines (a `>=22.22` minimum would admit 22.22.0, which langium refuses), and the first-run check (`MIN_NODE` in `src/cli/setup.ts`) admits exactly what that range admits. The message names the found and the required version and says how to get a newer Node (nodejs.org LTS or `nvm install 22`). Docs say "Node 22 or newer (22.22.2 at least)".
2. **POSIX login probe.** `probeClaudeLogin` spawned `claude auth status` without `detached`, so on POSIX the probe was not a process-group leader and `killTree`'s group kill missed a hung claude's children. Now `detached: process.platform !== "win32"`, the pattern `exec.ts` uses; `killTree` already sends SIGKILL to `-pid` and ignores ESRCH. Windows is unchanged (`taskkill /T`).

## Files
1. `src/cli/setup.ts`: `MIN_NODE = [22, 22, 2]`, `checkNodeVersion` (major.minor.patch, a `-pre` suffix ignored), the message; the probe's `detached`.
2. `package.json` `engines.node` and the root entry in `package-lock.json`.
3. `INSTALL.md`: prerequisites, the Node error block and its fix text, Homebrew `node@22`, and a new section "macOS dry run checklist" (T39 criterion 2; the Keychain login is unproven until a human runs it on a real Mac, criterion 3 gap stated). No fenced block in it, so T36's runnable-block rules are untouched.
4. `README.md`, `CLAUDE.md` ("Node 22.22+"), `sdlc/v0/spec.md` §5 and the stack decision, `sdlc/v0/tasks.md` (T39 image `node:22`, T37 prerequisites), a comment in `src/char-class.js`.
5. Owner-approved pin edits (each with the comment `T39: Node 22 minimum, owner decision 2026-11-28`): `tests/acceptance/T35/cli-usability.test.ts`, `tests/acceptance/T36/install-guide.test.ts`, `tests/unit/cli-setup.test.ts`.

## Risks
- On POSIX a detached probe is not in the terminal's group, so Ctrl+C during the at most 20 s check does not reach it; the timeout still kills it. Same trade-off as `exec.ts`.
- Node 23 and 25 pass `>=22.22.2` though langium does not list them (npm only warns); they have `Object.groupBy`.
- Not done: `scripts/test-linux.mjs` (optional; skipped to keep the change small).

## Proof
Windows: `npm run build`, `npm run lint`, `tests/acceptance/T39`, T35, T36, T34 and `tests/unit/cli-setup.test.ts` one at a time. Linux (node:22 container, `--memory 2g`, volume `t39work`): only `tests/acceptance/T39/login-probe-posix.test.ts` and `tests/acceptance/T35/cli-usability.test.ts`. No live model calls.
