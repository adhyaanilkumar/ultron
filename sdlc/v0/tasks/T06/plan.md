# plan.md — T06 Drivers + Max-plan guard
Task: T06 (wave 2, round 1). Branch `v0/T06-drivers` from `v0-lang` + tester commit d068979. Author: Build subagent (developer), 2026-11-25.
Reads: `sdlc/v0/tasks.md` T06, `sdlc/v0/spec.md` §2 (SDK row), §5.1, §5.3, §6.1, §6.2; tester's `tests/acceptance/T06/drivers.test.ts` (API stated at its top).

## Files
| File | Purpose |
|---|---|
| `package.json`, `package-lock.json` | add `@anthropic-ai/claude-agent-sdk` (exact pin, lesson 4); only its types and `query` are used |
| `src/session/types.ts` | `SessionRequest`, `ResultSubtype`, `SessionResult`, `DriverEvent`, `AgentDriver`, `SessionRunner` (for T09/T10), hook shapes (`HookCallback`, `HookCallbackMatcher`) |
| `src/session/plan-guard.ts` | `PlanAuthError`, `assertPlanAuth({allowApiKey})` (empty key = unset; message per §5.3, never the key value), `withPlanGuard(inner, opts)` (check on every `run`, before delegating) |
| `src/session/hooks.ts` | `runPreToolUse(hooks, input)`: matcher regex (absent = all), every matching callback called with `(input, toolUseID, {signal})`; any `permissionDecision: "deny"` wins |
| `src/session/fake-driver.ts` | `FakeDriver`: fixtures `key -> step lists per call index`, `requests` log, tool steps through hooks, allowed `Write` executed for real (mkdir -p), `Edit` applied too, session id kept on `resume`, error steps become error results |
| `src/session/sdk-driver.ts` | `SdkDriver`: injected `query` (default: lazy `import()` of the SDK so tests never load it), `assertPlanAuth` first, `query({prompt, options})` with options unchanged, maps `SDKResultMessage` to `SessionResult` |
| `src/session/index.ts` | barrel export |
| `tests/unit/session/*.test.ts` | developer unit tests (TDD): hook matcher/deny, guard message, fake edge cases (missing fixture, Edit, relative paths), result mapping |
| `sdlc/v0/lessons.md` | hiccups |

## SDK names (checked against code.claude.com agent-sdk TypeScript reference and the installed package's `sdk.d.ts`)
`query({prompt, options})`; `Options`: `cwd`, `resume`, `outputFormat {type:'json_schema', schema}`, `disallowedTools`, `permissionMode` (`dontAsk`), `maxTurns`, `maxBudgetUsd`, `settingSources`, `systemPrompt {type:'preset', preset:'claude_code', append}`, `hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>>`. `HookCallback(input, toolUseID, {signal})`. `SDKResultMessage`: `subtype`, `session_id`, `num_turns`, `total_cost_usd`, `structured_output` (success), `errors` (error subtypes).

## Order
1. Commit this plan.
2. Commit failing unit tests.
3. Add SDK dep; implement modules until unit + acceptance tests are green.
4. build, lint, test; lessons.md; commit.

## Risks
- SDK typings drift: driver keeps `options` as `Record<string, unknown>` and casts only at the `query` call; mapping reads fields defensively.
- Lazy-importing the SDK keeps tests offline and avoids loading its CLI binary.
- Windows paths with spaces: use `node:path` only; tests use temp dirs with spaces.

## Proof
`npm run build`, `npm run lint`, `npm test` green, incl. `tests/acceptance/T06/drivers.test.ts`.

## MCPs used
None planned beyond reading SDK docs (web fetch / installed typings).

## Changes made during build
- `SessionRunner` is `call(SessionCall): Promise<SessionResult>`; `SessionCall` = `{objectDir, className, method, args, sessionId?, allowApiKey?}` (T09 needs only this; T10 implements it).
- `src/session/hooks.ts` also accepts the legacy `{decision: "block"}` output as a deny, joins several deny reasons with `; `, and applies `updatedInput` from an allowing hook (FakeDriver executes the updated input). A hook that throws propagates (the SDK default is to continue; failing loudly is safer in tests).
- `assertPlanAuth` treats a blank (whitespace-only) key as unset, extending the tester's empty-string decision.
- `SdkDriver` emits only the final `result` event (tool decisions are visible only through the hooks, which it must pass through untouched); an unknown result subtype maps to `error_during_execution`; a stream with no result message throws.
- FakeDriver also executes `Edit` (`old_string`/`new_string`/`replace_all`); a missing fixture throws `no fixture for key "K" call N`; fresh session ids are `fake-<uuid>`.
- SDK pinned exactly at 0.3.331; loaded with a lazy `import()` only when no `query` is injected.

## Round 2 (tester round 1 found 3 failures)
- Fail-closed guard: `prepareFailClosedHooks(options)` in `src/session/hooks.ts`, run by both drivers before any work (SdkDriver: before `query()`). Every `PreToolUse` matcher without `onFailure` gets `onFailure: "block"` **in place** (SDK 0.3.331 default `continue` fails open). In place, because `drivers.test.ts` requires the same `hooks` object and `toEqual(options)` at `query()`, so copying is ruled out. A matcher with an explicit `onFailure: "continue"` is refused with the new `GuardConfigError`. FakeDriver already failed closed (a throwing hook propagates); it now applies the same rule for parity.
- Max-plan guard also reads `options.env` (it replaces the subprocess env): `assertPlanAuth({allowApiKey, env})`; SdkDriver and `withPlanGuard` pass `req.options.env`.
- Unit tests: `tests/unit/session/fail-closed.test.ts`.
