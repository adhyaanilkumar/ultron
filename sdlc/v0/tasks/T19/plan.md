# plan.md — T19 Max-plan check: ANTHROPIC_AUTH_TOKEN
Task: T19 (wave 3, round 1). Branch `v0/T19-auth-token` from tester commit 2786198. Author: Build subagent (developer), 2026-11-25.
Reads: `sdlc/v0/tasks.md` T19, `sdlc/v0/spec.md` §5.3 and decision 24, `src/session/plan-guard.ts`, `src/session/sdk-driver.ts`, tester's `tests/acceptance/T19/auth-token.test.ts`.
Scope: `ANTHROPIC_AUTH_TOKEN` only (Bedrock/Vertex/Foundry flags are out of scope; owner decides later).

## Files
| File | Purpose |
|---|---|
| `src/session/plan-guard.ts` | `assertPlanAuth` checks a list of billing vars (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`) in `process.env` and `options.env`; blank/whitespace/non-string = unset; message names every set var and `--allow-api-key`, never a value. The API-key-only message stays exactly as §5.3 says. |
| `tests/unit/session/plan-guard.test.ts` | TDD unit tests: token-only message text, both-vars message, non-object env ignored |

`withPlanGuard` and `SdkDriver` already call `assertPlanAuth` before any request, so they need no change.

## Order
1. Commit this plan.
2. Commit failing unit tests.
3. Implement; build, lint, test; commit.

## Risks
- Existing exact-message unit test for the API key must still pass: message format `<VAR> is set` / `<A> and <B> are set`.
- Token value leak via stack: the message is built from names only.

## Proof
`npm run build`, `npm run lint`, `npm test` (incl. `tests/acceptance/T19`, `tests/acceptance/T06`).

## MCPs used
None.

## Round 2 (tester round 1 failed: b063fb7)
Bug: on Windows env names are case-insensitive, so `options.env` with `anthropic_auth_token` / `Anthropic_Auth_Token` / `anthropic_api_key` reaches the child as the billing variable but was not refused.
Fix (`src/session/plan-guard.ts`): on win32, match both names case-insensitively in `options.env` and `process.env`; if several case variants exist, refuse when any is non-blank. The message names the canonical uppercase variable. New option `platform` (default `process.platform`) lets unit tests cover win32 and non-win32 on any OS.
Unit tests (`tests/unit/session/plan-guard.test.ts`): win32 case variants refused, blank exact name does not hide a non-blank variant, all-blank variants proceed, non-win32 lowercase not refused.

## Round 3 (tester round 2 failed: 5593474)
Bug: `withPlanGuard` spread caller options into `assertPlanAuth` (`{ ...opts, env }`), so a caller could pass `{ platform: "linux" }` and switch off the win32 case-insensitive check.
Fix (`src/session/plan-guard.ts`): remove `platform` from `AssertPlanAuthOptions`. `assertPlanAuth` reads only `allowApiKey` and `env` (destructured, extra keys ignored) and always uses `process.platform`. The platform seam is `assertPlanAuthOn(platform, opts)`, a test-only function in `plan-guard.ts` that the `src/session/index.ts` barrel does not re-export. `withPlanGuard` forwards `{ allowApiKey, env }` explicitly. Audit of other spreads in `src/session/`: `SdkDriver` already passes `{ allowApiKey, env }` explicitly; `FakeDriver` does not call the guard; `hooks.ts` spreads a hook input, not guard options.
Unit tests: smuggled `platform` on `assertPlanAuth`, `withPlanGuard`, `SdkDriver` gives the host rule; existing win32/linux cases moved to `assertPlanAuthOn`.
