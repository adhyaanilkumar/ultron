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
- On POSIX a detached probe is not in the terminal's group, so Ctrl+C does not reach it by itself. Round 2 closes this: see "Round 2" below. What is left: a SIGKILL of ultron (no handler can run) leaves the probe to end by itself; `claude auth status` normally answers in about a second.
- Node 23 and 25 pass `>=22.22.2` though langium does not list them (npm only warns); they have `Object.groupBy`.
- Not done: `scripts/test-linux.mjs` (optional; skipped to keep the change small).

## Proof
Windows: `npm run build`, `npm run lint`, `tests/acceptance/T39`, T35, T36, T34 and `tests/unit/cli-setup.test.ts` one at a time. Linux (node:22 container, `--memory 2g`, volume `t39work`): only `tests/acceptance/T39/login-probe-posix.test.ts` and `tests/acceptance/T35/cli-usability.test.ts`. No live model calls.

## Round 2 (developer, Fable 5.2, effort low, 2026-11-28)
Tester fail: INSTALL.md said `brew install node@22`, but Homebrew installs a versioned Node keg-only (not on PATH), so a Mac user following the guide still ran the old Node or none.
1. **Docs model, not the one line.** Every place that tells a user how to get Node now gives a path that leaves `node` on PATH and ends with the check `node --version` must print `v22.22.2` or newer: INSTALL.md "Before you install" (plain `brew install node`; or `brew install node@22` followed by `brew link --overwrite --force node@22`), the Node error's fix text under "Common errors" (same, and it names the keg-only case as a cause of "an older Node still answers"), the macOS checklist (step 1 is now install plus the explicit `node --version` check; Claude Code and login moved to a new step 2; 7 steps), and README.md (the check, and a pointer to INSTALL.md). All brew text is inline code in prose: no new fenced block, so the runnable-block rules of T36 and T39 are untouched.
2. **The probe dies with ultron** (`probeClaudeLogin` in `src/cli/setup.ts`; tester's minor risk). While the probe runs, a `process` `exit` listener kills it synchronously (POSIX: SIGKILL to its process group; Windows: a synchronous `taskkill /T /F`, which also ends what a `.cmd` shim started; `systemExe` is now exported from `exec.ts` for it), and on POSIX listeners for SIGINT, SIGTERM and SIGHUP do the same and then re-raise the signal if nobody else listens for it, so ultron still dies by that signal as before (ultron has no other signal handlers today). The listeners are removed when the probe answers, fails or times out, so nothing leaks and a reused pid is never killed. Windows needs no signal listeners: the probe shares ultron's console, so Ctrl+C reaches it directly.
   - Limit: this POSIX signal path is not proven by a run. This machine is Windows and docker was ruled out for this round (memory); the offline tests cover that the probe's normal, timeout and failure results are unchanged. The tester's Linux container run should add a case (send SIGINT to an ultron whose fake claude hangs; check the claude pid is gone).
   - Proof on Windows (by hand, not a kept test): a fake `claude.cmd` whose node child hangs, the probe started, then `process.exit(0)` after 3 s; the hung node pid was gone afterwards.

## Round 3 (developer, Fable 5.2, effort low, 2026-11-28)
Tester fail (2 of 13 POSIX tests red on Linux): a `claude` that exits at once while its child keeps the probe's stdout open (`sleep 300 & exit 0`) left that child alive after Ctrl+C or `process.exit` of ultron. Cause: `killNow` returned early when the leader had an exit code, so the group kill was skipped although the child was still in the group.
1. **Model: on POSIX the group is the unit, never the leader.** New `killGroup` in `probeClaudeLogin` (`src/cli/setup.ts`) sends SIGKILL to `-pid` whatever the leader's exit state (ESRCH caught). It is used by every path that ends the probe:
   - signal (SIGINT, SIGTERM, SIGHUP) and `exit` of ultron while the probe is unsettled (`killNow`);
   - **the normal answer too** (decision): on `close`, before the answer is returned, the group is killed, so a child that closed its stdout but stayed in the group does not outlive the check. A child that still holds the pipe never reaches this path: `close` does not fire until every holder is gone, so that case ends by the timeout;
   - the timeout, as before: `killTree` already sends SIGKILL to `-pid` without looking at the leader.
   So all three POSIX paths now follow one rule: nothing in the probe's group outlives the probe.
2. **Pid reuse.** The group id is the leader's pid and stays taken while any member lives, so a kill can only hit a stranger after the group is empty, and an empty group answers ESRCH. The kill is sent only while the listeners are installed or at the moment of `close`; after the probe settles nothing is ever signalled. No extra check was added (none is cheap and exact).
3. **Windows unchanged.** `taskkill /T /F` by pid, and still skipped when the root has exited: Windows finds a tree only through a living root pid, so the answer path has nothing to kill by. This is a known gap on Windows only (a `claude` that exits and leaves a child that closed its stdout).
4. Not covered by a test: the new kill on the normal answer path (a child that closed stdout and stayed in the group). The tester's "answer" and "exit-early" cases prove only that this path still answers and removes its listeners.

### Proof, round 3
- Linux (Docker, `node:22` = v22.23.5, `--memory 2g`, volume `t39work`, one container, bundle of this branch; only these two folders): `tests/acceptance/T39` 4 files, 26 tests passed (`probe-dies-with-ultron.test.ts` 15 of 15, both "[indirection]" cases green); `tests/acceptance/T35` 3 files, 127 tests passed.
- Windows: `npm run build`, `npm run lint`, `tests/acceptance/T39` (26), T35 (127), T36 (64), `tests/unit/cli-setup.test.ts` (50), one at a time. No live model calls.
