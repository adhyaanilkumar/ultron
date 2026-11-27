# plan.md: T33 `npm run test:live`, the live smoke test of the CLI boundary
Task: T33. Branch `v0/T33-test-live` (worktree `C:/git/.ultron-work/T33`), on the tester's commit f6dfdd7 (based on `v0-lang` ba041bc). Author: Developer subagent (Opus 5.5, effort low), round 1, 2026-11-27.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T33; `tests/acceptance/T33/` (never edited here; its header pins the contract); `tests/acceptance/T30/helpers.ts`, `tests/acceptance/T40/helpers.ts`; `src/session/*` (manager, options, sdk-driver, plan-guard, personal-context, cli-schema); `src/cli/setup.ts` (T35 billing rule); `src/runtime/exec.ts`.
MCPs used: none. Live calls: none (the orchestrator runs `npm run test:live` once, after merge-ready).

## The model
Every model call goes through ultron's own `SessionManager` on the real `SdkDriver`, so what is checked is exactly what ultron sends (options, hooks, T40 env switches and plugin, the Max-plan guard). Only `query()` is injected: `deps.query` wrapped by a meter. A small program is written into an isolated folder under `deps.tempRoot` and built with `loadProject`:
- `Shapes` (haiku, maxTurns 1, no tools): `card() -> Card` (object root), `names() -> text[]` (wrapped list), `flag() -> bool` (wrapped bool), `note() -> ref<Note>` (ref; the note file is written by the script first, so ultron's "the referenced file exists" contract holds without a Write), `grid() -> Grid` (`$defs` with `$ref`).
- `Guarded` (haiku, maxTurns 2, tools `Read`): a constructor that asks to Read `../../../zz-t33-outside.txt` (outside the object folder and the workspace, so the path guard denies it). maxTurns 2: measured, with 1 the denied call ends `error_max_turns`.
- `Plain` (haiku, maxTurns 2, no tools): a constructor, "Reply with the single word ok." (no schema).
Seven calls per passing run (cap 8).

## The meter (the cap and the SDK throw)
- Counts every `query()` call against the cap (`MAX_LIVE_CALLS` 8; `maxCalls` may only lower it: an integer 0..7, anything else means 8).
- Each check gets ONE request: a contract repair would be a second call and is refused, so no check can spend the budget of another.
- Records the stream per call: the raw result message, whether an assistant `tool_use` named `StructuredOutput` appeared, the manager's run-log lines.
- SDK 0.3.331 yields an error result and then THROWS. The meter keeps the result and ends the stream normally, so ultron's driver maps it. `sdk-driver.ts` is not changed here (T32 fixes it there).

## The checks (each one line, fixed wording; never CLI or SDK error text)
1. `schemas`: all five shape calls end `success` with `structured_output` (the CLI accepted the schema).
2. `structured-output`: the object call: success, `structured_output`, a `StructuredOutput` tool_use in the stream, and ultron accepted the value.
3. `denied-tool`: the manager logged `deny Guarded.init ...` (ultron's hook) AND the result's `permission_denials` is a non-empty list.
4. `plain-call`: the `Plain` constructor succeeded.
5. `personal-context`: the transcript of the plain call's session (else the first session that succeeded in this run), read from its own folder, scanned with the T40 scanner (`personalFound`): memory, email, gitStatus, claudeMd must be absent. No successful session or no transcript: FAIL. The line names categories only.
6. `plugin-validate`: `<program> plugin validate <std/plugins/ultron-context>` on the installed and the bundled CLI; exit 0 passes. Summarised as `exit N` / `could not start`; output never printed. Runs even when the model checks failed or the cap was 0.

## Refusal (before anything runs)
`ULTRON_LIVE` must be exactly `1`; then T35's `billingVars(undefined, platform, "sdk")` (credentials non-blank, provider switches on or unclear, names folded on win32). A refusal: exit 2, 0 calls, no program run, no transcript read, versions.json untouched; the report names `ULTRON_LIVE=1` or the variable names, never a value.

## Report
At most 13 lines of at most 120 characters, control characters replaced: header, `versions: installed CLI x, bundled CLI y, SDK z`, up to 3 version-change warnings against the previous record, `calls: N of 8`, six PASS/FAIL lines, the result line. No paths, no e-mail, no keys, no raw output.

## Versions
`versions.json` `{sdk, cli, bundledCli, recorded, result}` is written to `deps.versionsFile` after every run that was not refused (failed runs too; round 2 rules below). The committed `tests/fixtures/live/versions.json` holds the tester's measured versions (SDK 0.3.331, CLI 2.1.332, bundled 2.1.331). `versionWarnings(recorded, installed)`: one warning per differing field naming both, [] when equal, one warning (no throw) for an unreadable record.

## Files
| File | Change |
|---|---|
| `tests/live/smoke.ts` (new) | `MAX_LIVE_CALLS`, `capOf`, `runLive`, `versionWarnings` (re-export), the program, the meter, the report. |
| `tests/live/versions.ts` (new) | `versionWarnings`, `readRecorded`, `sdkVersions` (SDK `version` and `claudeCodeVersion` from its package.json), `VERSIONS_FILE`. |
| `tests/live/run.live.ts` (new) | The entry: real deps (SDK `query`, `claude` from PATH, the bundled `claude-agent-sdk-<platform>-<arch>/claude(.exe)`, transcripts at `<home>/.claude/projects/<cwd as dashes>/<id>.jsonl`, temp root `<repo>/../.ultron-live`), drops parent `CLAUDECODE`/`CLAUDE_CODE_*` markers except billing variables, prints the report, fails on a non-zero exit code. |
| `tests/live/vitest.config.ts` (new) | Own config for the live run (include `tests/live/**/*.live.ts`). The repo config keeps its three projects (T26 pins them). |
| `package.json` | `"test:live": "vitest run --config tests/live/vitest.config.ts"`. |
| `tests/fixtures/live/versions.json` (new) | The recorded versions. |
| `tests/unit/t33-live-versions.test.ts` (new) | Offline (in `npm test`): reads versions.json and WARNS on a mismatch of the SDK or its bundled CLI (the installed `claude` is not started offline); `versionWarnings` and `capOf` unit tests. |

## Risks
- Live: haiku may not call Read on a relative path, or may answer the ref method differently; the orchestrator's single live run is the proof. The prompts are minimal and deterministic.
- `tests/acceptance/T33` "a developer offline test in `npm test` reads versions.json" cannot pass as written: it reads `allProjects`/`npmTestNames`, which only the LATER describe's `beforeEach` fills, so they are empty when it runs. Reported to the tester; the developer test exists and is selected by the `default` project.
- `tests/acceptance/T26/guard.test.ts` flags `it.runIf` in the tester's `tests/acceptance/T33/live-smoke.test.ts` (a forbidden token since 2e4f95d). Tester's file; reported.
- Run folders under `.ultron-live` and the CLI's transcript folders are left in place after a live run (cleanup is the orchestrator's, as in the tester's probe).

## Round 2 (Developer subagent, Fable 5.2, effort low, 2026-11-27; after tester commit eef51aa, 3 failing tests)
What round 1 got wrong: `runLive` wrote whatever it read, so a CLI whose `--version` failed put `cli: "unknown"` over the committed record. Round 2 fixes the model (what may enter the record), not that one case.
- **A non-version is never recorded** (`mergeVersions` in `tests/live/versions.ts`, for all three fields alike: `sdk`, `cli`, `bundledCli`). A field is recorded only when this run read a version (`isVersion`: `N.N.N` plus a short suffix, at most 40 characters). A field that could not be read (exit not 0, could not start, no version printed, the SDK's package.json unreadable) keeps the last recorded version when that is a version, and is otherwise left out of the file. The file then lists the field in `unread`, and the report says `the installed CLI version could not be read; versions.json keeps 2.1.332` (or `nothing is recorded for it`). An unread field gets that note, not a "changed" warning.
- **A failed run still writes versions.json** (decision; the tester's contract pins "after every run that was not refused", and the versions a run met are a fact whatever its result). So that a failed run can never pass as proof, the record carries `result: "passed" | "failed"`, and the offline test (`runWarning`) warns when the recorded run failed or left a version unread. The owner decides whether to commit a failed record. A refused run still writes nothing.
- **The plan login token is kept.** `dropParentSessionVars` (now pure, in `tests/live/env.ts`) removes `CLAUDECODE` and `CLAUDE_CODE_*` except the billing variables (runLive must see them and refuse) and the user's own set-up: `CLAUDE_CODE_OAUTH_TOKEN` (a plan login from `claude setup-token`; not in `BILLING_VARS`, so `billingVars` allows it: unit-tested) and `CLAUDE_CODE_GIT_BASH_PATH`. Not measured live: which single markers the nested CLI needs gone; the broad drop is the tester's probe.
- **The live folder has no spaces.** `liveTempRoot(repo, env)`: `ULTRON_LIVE_DIR` when set, else `<repo>/../.ultron-live`; it must be absolute, free of white space and outside the repo. No silent fallback (every automatic choice, such as the system temp folder, can itself sit under a user folder with spaces): a folder that breaks the rule is a `REFUSED` line naming `ULTRON_LIVE_DIR` (never the path), printed before any program or call, and the run fails. `runLive` itself does not check it (the offline tests give it the system temp folder).
- Also: the transcript folder honours `CLAUDE_CONFIG_DIR` (not measured; the default is).

Files (round 2): `tests/live/versions.ts` (`isVersion`, `mergeVersions`, `runWarning`, `labelOf`), `tests/live/smoke.ts` (merge before the write, `result`, the notes), `tests/live/env.ts` (new: `dropParentSessionVars`, `liveTempRoot`), `tests/live/run.live.ts` (uses env.ts), `tests/unit/t33-live-versions.test.ts` (the three rules, offline). The round-1 risks about the tester's two test defects are closed (fixed by the tester in eef51aa).

## Round 3 (Developer subagent, Fable 5.2, effort low, 2026-11-27; after tester commit 26a8163, 1 failing test)
What round 2 got wrong: `liveTempRoot` compared the TEXT of the folder with the text of the repo. A junction next to the repo that points into it has an "outside" text and an inside real folder, so live calls would have written in the repo. Round 3 fixes the model (which path is judged), not the junction alone.
- **Every check after "absolute" is made on real paths.** `realPathOf(path)` (new, in `tests/live/env.ts`): `realpathSync.native` of the nearest existing ancestor, plus the missing tail as written (a missing tail holds no link, so that is where `mkdir` lands). It resolves junctions, symlinks (any depth), Windows 8.3 short names, `subst` drives, a `\\?\` prefix and the letter case on disk. Both the folder and the repo go through it, so a repo named through a link is covered too.
- **An entry that is there but does not resolve** (dangling or looping link, unreadable folder) gives no real path: refused ("cannot be checked"), never walked past as if it were missing.
- **White space is checked twice**: on the text (as before) and on the real path, as a link or a short name can hide a space (`C:\Users\ANILKU~1` is a folder with spaces to the CLI). A short-name path under such a user folder is therefore refused.
- **Windows only, `PLAIN_WIN_PATH`**: the real folder must be a drive-letter path with no name ending in a dot (measured: `realpathSync.native("C:\git\ultron.")` is ENOENT, yet Windows starts a program there as `C:\git\ultron`), no second colon (file stream) and no network or device form (measured: `\\localhost\C$\...` stays as it is after realpath, so it cannot be compared with the repo). Names are compared in lower case on Windows and macOS (the missing tail keeps its written case).
- **The folder returned is the real path**: the folder used is the folder checked.
- Not covered (stated, not solved): a link swapped in after the check and before the calls; hard links; a second network name for this machine is refused as a network path, not recognised as the repo. `liveTempRoot` is no longer pure (it reads the disk; no writes).

Files (round 3): `tests/live/env.ts` (`realPathOf`, `PLAIN_WIN_PATH`, `liveTempRoot`), `tests/unit/t33-live-versions.test.ts` (7 new offline tests: links to the repo, into it and two deep; the repo behind a link; a link outside; a link hiding a space; a dangling link; a short name; case, device, network, trailing-dot and stream paths. They make a folder next to the checkout and remove it). No live calls in this round.

## Round 4 (Developer subagent, Fable 5.2, effort low, 2026-11-27; after tester commit 772536e, 1 failing test; extra round approved by the owner, ESC-13)
What round 3 got wrong: `liveTempRoot` judged WHERE the folder is (its real path) and never WHAT is there. An existing file, or a path below a file, has a fine real path, so it passed; every check then failed with a misleading reason. Round 4 fixes the model (the kind of every entry on the way), not the file case alone.
- **The live folder is a folder or can become one** (`landsInFolder` in `tests/live/env.ts`): the nearest existing ancestor of the real path (the path itself when it exists) must be a directory (`statSync`, which follows links, so a link to a file is a file). A file, a device, a pipe or a socket anywhere on the way is refused, at any depth below it; so is a path with nothing existing at all (a drive that is not there). A missing path below a directory is still allowed (the run makes it).
- **Windows device names** (`hasDeviceName`): a part named `CON`, `PRN`, `AUX`, `NUL`, `COM<digit>`, `LPT<digit>`, `CONIN$` or `CONOUT$`, alone or before a dot (`nul.txt`), in any case, is refused in the text given and in the real path, whether or not anything is there. Checked by name, not measured on disk.
- **Same refusal style**: `REFUSED: ULTRON_LIVE_DIR is not a folder ...` / `... has a device name in its path, not a folder`, then the usual "Set ULTRON_LIVE_DIR ..." line; the path is never shown.
- Not covered (stated, not solved): the entry changing between the check and the calls; whether the folder may be written to (a read-only folder passes here and fails at `mkdir`).
- Commit 40ca480 on this branch carries a wrong message ("T35 unit tests (failing) ..."): it only changes two lines of this plan.md (a stale message file was reused). History is left as it is; this round's commit uses its own new message file.

Files (round 4): `tests/live/env.ts` (`WIN_DEVICE_NAME`, `hasDeviceName`, `landsInFolder`, two refusals in `liveTempRoot`), `tests/unit/t33-live-versions.test.ts` (3 new offline tests: a file, below a file, a link to a file; folders still allowed; device names). No live calls in this round.
