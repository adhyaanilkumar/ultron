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
`versions.json` `{sdk, cli, bundledCli, recorded}` is written to `deps.versionsFile` after every run that was not refused (failed runs too). The committed `tests/fixtures/live/versions.json` holds the tester's measured versions (SDK 0.3.331, CLI 2.1.332, bundled 2.1.331). `versionWarnings(recorded, installed)`: one warning per differing field naming both, [] when equal, one warning (no throw) for an unreadable record.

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
