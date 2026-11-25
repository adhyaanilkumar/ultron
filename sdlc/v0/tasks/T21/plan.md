# plan.md — T21 Max-plan check: other non-plan auth
Task: T21 (spec decision 27). Branch `v0/T21-other-auth` from v0-lang 8f7eb71 plus tester commit 4a14a50. Author: Build subagent (developer), 2026-11-26.
Reads: `sdlc/v0/tasks.md` T21 and T19, `sdlc/v0/spec.md` decision 27, `sdlc/v0/tasks/T19/plan.md`, `src/session/plan-guard.ts`, tester's `tests/acceptance/T21/other-auth.test.ts` (interpretation at its top).

## Design
1. Env sources: append `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, `ANTHROPIC_PROFILE` to `PLAN_AUTH_VARS`. They are checked through T19's one view, `effectiveChildEnv` (process.env plus options.env via `for...in`, '=' cut, win32 fold). No second view. "Non-blank" is literal, so `=0` refuses (fail closed).
2. apiKeyHelper: a non-blank string `apiKeyHelper` in a settings source the SDK child (0.3.331) would load:
   - `options.settings`: an object; a string whose trimmed text starts with `{` is JSON; any other string is a file path, resolved against cwd.
   - `options.settingSources` (omitted or not an array = `["user","project","local"]`, the SDK default; `[]` = none):
     user = `<dir>/settings.json` for each non-blank `CLAUDE_CONFIG_DIR` value in the effective env, plus `<home>/.claude/settings.json` when no value is non-blank or one is blank (the child falls back to home); home = `homedir()` plus non-blank `HOME`/`USERPROFILE` values from the effective env (the child computes its own home). Project = `<cwd>/.claude/settings.json`, local = `<cwd>/.claude/settings.local.json`, cwd = `options.cwd` (non-blank string) else `process.cwd()`.
   - A missing, unreadable or unparseable file has no helper (the CLI cannot use it either). A getter that throws on `apiKeyHelper` counts as set (fail closed).
3. Options: `AssertPlanAuthOptions` gains `settings`, `settingSources`, `cwd` (SDK names). `assertPlanAuth` reads exactly these plus `allowApiKey` and `env`. `withPlanGuard`, `SdkDriver` and `SessionManager` pass them from the request's SDK options.
4. One error: every set env name, then `apiKeyHelper (<source>)` for each helper source (`options.settings`, `user settings <path>`, ...), then `--allow-api-key`. Never a value. Env-only messages keep T19's exact format.
5. `allowApiKey === true` is the only opt-out (unchanged).

## Files
| File | Purpose |
|---|---|
| `src/session/plan-guard.ts` | new vars, settings sources reader, combined message, new option fields |
| `src/session/sdk-driver.ts` | pass `settings`, `settingSources`, `cwd` from `req.options` |
| `src/session/manager.ts` | same, from the built options (which set `settingSources: []`) |
| `tests/unit/session/plan-guard.test.ts` | update the `PLAN_AUTH_VARS` list test |
| `tests/unit/session/plan-guard-t21.test.ts` | TDD unit tests: each source, message, temp home only |

## Order
1. Commit this plan.
2. Commit failing unit tests.
3. Implement; build, lint, T21 + T19 acceptance, full test, stress; commit.

## Risks
- **Real settings reads:** once `settingSources` is omitted, bare `assertPlanAuth()` and drivers called without `settingSources` read `homedir()/.claude/settings.json` and `<process.cwd()>/.claude/`. Ultron sessions build options with `settingSources: []` (`src/session/options.ts`), so production is unaffected. Older tests (T06, T19, unit) that call the guard without `settingSources` will read the owner's real home; they only change result if the owner adds an `apiKeyHelper` there. Measure with a temporary (uncommitted) read log during a full run and report the files; do not edit acceptance tests.
- Message regression for T19: env-only path keeps the old text.
- Path in the message: settings paths are names of sources, not secrets; the helper value is never printed.

## Settings-read risk: measured (2026-11-26)
A temporary, uncommitted read log in `readSettingsFile` (paths outside `tmpdir()`) over one full `npm test` (198 files, all passed) found real reads only from guard calls without `settingSources`:
- Owner's `~/.claude/settings.json`: acceptance `T06/drivers`, `T06/round1`, `T06/round2`, `T19/auth-token`, `T19/round1`..`round3`, `T19/round4-verify`, `T19/round5-verify`; unit `plan-guard`, `fail-closed`, `manager-r2`, `sdk-driver`.
- `<repo>/.claude/settings.json` and `settings.local.json` (via `process.cwd()`): the same files, plus `T21/other-auth` (bare `assertPlanAuth()` calls; its home is a temp dir, so it never reads the real home).
Today none of those files has an `apiKeyHelper`, so results do not change; they would if the owner adds one (or one lands in the main checkout's `.claude/settings.local.json`). Acceptance tests are the tester's to fix; reported, not edited.
Unit fix: `tests/unit/session/isolated-settings.ts` points HOME, USERPROFILE, CLAUDE_CONFIG_DIR and `process.cwd()` at a temp dir in the four unit files above; one collection-time call in `plan-guard.test.ts` passes `settingSources: []`. A rerun of `tests/unit` logged zero real reads.
Ultron's own sessions: `buildOptions` (`src/session/options.ts`) always sets `settingSources: []`, and `SessionManager` passes that to the guard, so a user-level `apiKeyHelper` never blocks `ultron run` (T21 CLI acceptance test).

## Proof
`npm run build`, `npm run lint`, `npx vitest run tests/acceptance/T21 tests/acceptance/T19`, `npm test`, `npm run test:stress`.

## MCPs used
None.
