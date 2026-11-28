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

## Round 4 (owner reopened ESC-10, 2026-11-25; tester round 3 failed)
Bug: on Windows the round-2 path read `Object.keys(options.env)` (own keys only), so a key inherited through the prototype (`Object.create({ ANTHROPIC_AUTH_TOKEN: "x" })`, any case) got past the check, yet Node's `spawn` copies env with `for...in` and the child sees it.
Root cause: every round checked each env source separately with its own lookup rule (exact lookup, then own-key case fold), so each rule missed a way the child builds its env. Fix the model, not the next bypass.

Fix (`src/session/plan-guard.ts`): one function, `effectiveChildEnv(sessionEnv, platform)`, builds the env the child can see, and the check reads only that view:
1. Start from `process.env` (inherited by the child).
2. Overlay `options.env`, enumerated with `for...in` (own and inherited enumerable keys, as Node's `child_process` copies them). Values from both sources are kept per name: a blank in `options.env` never hides a set value in `process.env` (acceptance round 2 requires this; see the departure note below).
3. On win32 names fold to upper case, so every case variant is the same variable. When one source holds several variants of a name, all their values are kept and any non-blank one refuses (which variant Node keeps depends on its sort; fail closed).
Values convert like Node's spawn: `undefined` is dropped, anything else is `${value}` (so `null` counts as `"null"`); a value whose conversion throws counts as set.

SDK check (installed `@anthropic-ai/claude-agent-sdk` 0.3.331, `sdk.mjs`): `query()` builds `Pt = I ? {...I} : {...process.env}` where `I` is `options.env`, i.e. it **replaces** `process.env` and keeps own keys only; the transport then passes that object to `spawn`. Our view is a superset of that (process.env stays visible unless shadowed; inherited keys count) and of a direct `spawn(…, { env })`. We keep the superset on purpose: decision 24 and the acceptance tests require `process.env` to be checked even when `options.env` is given, and a superset can only fail closed.
Names live in one exported list, `PLAN_AUTH_VARS`; T21 appends `CLAUDE_CODE_USE_BEDROCK` etc. there. `allowApiKey === true` stays the only opt-out; the platform is always `process.platform` (`assertPlanAuthOn` stays test-only, not in the barrel).

Unit tests first (`tests/unit/session/plan-guard.test.ts`): inherited exact and case-variant keys refused on win32, inherited exact key refused on linux, a blank in options.env does not hide a set process.env value, all-blank proceeds, non-string values converted like Node (`null` refused, `undefined` dropped, throwing `toString` refused), withPlanGuard/SdkDriver send zero requests for an inherited key. Rerun all rounds' acceptance probes.

Departure from the first draft: it let a name in `options.env` shadow `process.env` (what SDK 0.3.331 really does). `tests/acceptance/T19/round2.test.ts` ("lowercase in process.env plus blank uppercase in options.env: refused") requires the union, so the view keeps both sources' values; that is a superset of replace, merge and direct spawn, so it still fails closed.
Risks: a Proxy or getter whose value changes between our read and the SDK's read (needs hostile code in-process; out of scope, lesson T19-tester-4).
Proof: `npm run build`, `npm run lint`, `npm test`, `npm run test:stress`.
MCPs used: none.

## Round 5 (tester round 4 failed: 0812826)
Bug: a key in `options.env` that contains '=' got past the check. Node writes each env pair as `${key}=${value}` and the OS splits that text at the first '=', so `{ "ANTHROPIC_AUTH_TOKEN=": "x" }` gives the child `ANTHROPIC_AUTH_TOKEN` = `=x`, and `{ "ANTHROPIC_API_KEY=sk": "" }` gives it `ANTHROPIC_API_KEY` = `sk=`. The round 4 view looked names up by the whole key, so it never matched.
Fix (`src/session/plan-guard.ts`): still the one view, now keyed by the name the child reads. `childPair(key, value)` cuts the key at its first '=' (searching from index 1): the name is the text before it, the value is the rest of the key + `=` + the given value. `layer` uses that pair, then folds the name on win32 as before. So the value of such a key always holds a '=' and is never blank. An `undefined` value is still dropped (Node drops the whole pair).
A key that starts with '=' is not cut at index 0: on Windows a leading '=' belongs to the name (`=C:`), on POSIX the name is empty; neither is a billing variable, so `=ANTHROPIC_AUTH_TOKEN` is not refused (the tester's real-child probe shows the child does not see it).
Unit tests first (`tests/unit/session/plan-guard.test.ts`, "round 5"): `NAME=` with a value and `NAME=<secret>` with a blank value refused on linux and win32 rules, case folded on win32 only, `undefined` value dropped, `=NAME` / `XNAME=` / `FOO=NAME` / a value holding `NAME=` not refused, message names the variable and never the secret part of the key, withPlanGuard and SdkDriver send zero requests.
Risks: a name with a NUL byte (Node's spawn throws on it, so no child starts). Proof and MCPs: as round 4.
