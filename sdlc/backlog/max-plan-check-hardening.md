# Max-plan check: remaining hardening (was T21)

**Status:** parked
**Added:** 2026-11-27, owner ("keep the anthropic API key bugs to backlog then move on")
**Jira:** ESC-12 (stays open, with the owner)

## Problem
The runtime must refuse to start a Claude child process that would bill per call instead of using the plan login, unless `--allow-api-key` is given. On `v0-lang` only T19 is merged: it refuses `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and the other env names T19 lists. The rest of the original T21 scope (Bedrock, Vertex, Foundry, a named profile, `apiKeyHelper` and its cloud siblings, billing settings files) is NOT on `v0-lang`.

## Threat model (owner, 2026-11-27, spec decision 63)
The check stops the owner from billing per call by accident. It does not defend against a hostile program author: the owner writes every program and can always pass `--allow-api-key`. Realistic accident routes: an API key still exported in a shell, a cloned repo whose `.claude/settings.json` sets a helper or key, a key left in a user settings file, a stored login that is an API login. Checked on this machine on 2026-11-27: none is set; the CLI login is claude.ai (`subscriptionType: pro`).

## What exists, unmerged
Branch `v0/T21-other-auth` (worktree `C:/git/.ultron-work/v0-T21`, 70 commits ahead of `v0-lang`): the check, its acceptance tests (`tests/acceptance/T21/`), unit tests, `src/session/plan-guard.ts` and `spawn-guard.ts`, `plan.md` rounds 1-8, and spec decisions 53-63, which live ONLY on that branch. Rounds 1-3 cover the accident routes. Rounds 4-9 went on to hostile-author paths and should not be extended.

## State when parked
- Round 8: the first tester passed (`c4832dd`); the extra Fable 5.2 tester pass was never run on the final code.
- Round 7's extra tester failed on a plugin hook module (`1813ccb`); decision 61 closed it, which decision 63 now withdraws as unnecessary.
- Decision 62 (hooks, MCP servers refused) was written and then withdrawn by 63, never built: it would have made almost every MCP server unusable.
- The worktree has uncommitted edits from a tester that was stopped mid-rewrite: `tests/acceptance/T21/round7*.test.ts`, `round7-verify2`, `round8*.test.ts`. They convert refusal tests for hooks, plugins and MCP into `[outside 63]` probes. Inspect before using.
- The full `npm test` and `npm run test:stress` have NOT passed on this branch since round 6 (one aborted run showed 16 failures in the build-in-a-copy files T01, T02, T24 with no error text; T24 `isolation.test.ts` is flaky under memory load).

## To resume (about half a day)
1. Apply decision 63: remove the plugin refusals of 61 (a), (e), (f) (and the SDK sideload flags) in `src/session/`, convert the matching acceptance tests to `[outside 63]` probes.
2. Run `npm run build`, `npm run lint`, `npm test`, `npm run test:stress` with plenty of free memory; explain or fix the 16 failures.
3. One tester verify, told the accident-only threat model; then merge `v0/T21-other-auth` into `v0-lang`.

## Open owner questions
- Trusted MCP servers, hooks and plugins under the plan check (a named list in a runtime file) if untrusted third-party code ever matters.
- Check the account's "extra usage" (pay-as-you-go beyond the plan) setting at claude.ai; no check in ultron can see it.
- Print a one-line "plan login confirmed" at the start of each `ultron run` (idea from the 2026-11-27 discussion).
