# plan.md — T10 Session manager
Task: T10 (wave 5). Branch `v0/T10-sessions` from `v0-lang` (8cf3a91) + tester commit 947eb89. Author: Build subagent (developer), 2026-11-25.
Reads: `sdlc/v0/tasks.md` T10, `sdlc/v0/spec.md` §4 (Tools, Bash, Contract, Errors rows), §4.2, §5.3, §5.4, §6.2 (Sessions, Contracts, Max plan rows); `tests/acceptance/T10/README.md` (the API contract; developers never edit that folder); T06 `src/session/`, T07/T20/T22 `src/guard/`, T08 `createDocValidator`, T05 `ClassIR`, T04 `SchemaSet`, T15 `ErrorKind`; installed `@anthropic-ai/claude-agent-sdk` 0.3.331 types (`createSdkMcpServer`, `tool`, `Options.abortController/resume/allowedTools`).
MCPs used: none.

## Design
`SessionManager implements SessionRunner` (T06 types unchanged). `call(c)`:
1. Look up the class and method (`init` = constructor). Unknown class/method, a prompt-less method, or an abstract class: `SessionError` (`ContractViolation`), zero driver requests.
2. Constructor choice: `object.json.ctor.index` (written by T09 before `init`); with no `ctor`, the only constructor, or else the first whose input schema accepts the args.
3. Ajv-check args against `input` (`ContractViolation`, zero requests). Render `{{param}}` in the prompt.
4. Resume: when `c.sessionId` is given, `<objectDir>/object.json` must exist and have `classHash === classHash(ir)`; otherwise refuse (message names `--rebind`), unless `rebind`, which starts a fresh session (no `resume`) on the same dir.
5. Request loop (at most 3 requests for contract reasons: first + 2 repairs). Each request: `assertPlanAuth` first; fresh options (below) with a fresh `AbortController`; run the driver under the watchdog; add `costUsd`; map the subtype; check output with Ajv and the `ensures`; on failure resume the same session with a repair prompt listing the errors.
6. Heartbeat: `setInterval` 30 s logging `heartbeat <Class>.<method> <s>s`, cleared in `finally`.

Options per request (§5.3): `cwd` = objectDir; `systemPrompt` = preset `claude_code` + `append` (promptChain parent first, then a facts block with `facts.date`); `settingSources: []`; `permissionMode: "dontAsk"`; `model` = `facts.models[alias]` (unknown alias passed through); `maxTurns`, `maxBudgetUsd` from the class; `allowedTools` = class tools minus shell tools, plus `mcp__ultron__run` with `commands:`; `disallowedTools` = known tools not allowed, always the shell tools (`Bash` etc.); `outputFormat` json_schema for methods (none for `init`); `hooks.PreToolUse` = T07 guard (no matcher: allowlist + path guard) + T08 doc validator; `hooks.PostToolUse` = T20 search filter; all `onFailure: "block"`; `mcpServers.ultron` = `createSdkMcpServer` with one `run({name})` tool (only for classes with `commands:`); `resume` when resuming.
Every hook callback is wrapped: it records denials per tool-use id (all hooks, so doc-validator denials count too), records the `session_id` from the hook input, and marks watchdog activity.

State files for the doc validator: `<objectDir>/<access>/<path>`; type in `schemas.docs` → `doc`, in `schemas.types` → `json`; `markdown`/`text` etc. not validated. `ensures exists(x)` = file exists; `valid(x)` = exists and parses/validates the same way (plain types: exists).

Errors: `SessionError extends Error { kind: ErrorKind }`. `error_max_turns`→`MaxTurns`, `error_max_budget_usd`→`Budget`, `error_during_execution`→`ApiError` (or `UsageLimit`, see Decisions), `error_max_structured_output_retries`→`ContractViolation`; more than 5 denials in one `call` → `GuardViolation`; empty session id or a stream without a result → `ApiError`; any other driver throw → `ApiError` (cause kept). `PlanAuthError` passes through unchanged.

## Decisions (for owner review)
- **classHash**: `src/runtime/classhash.ts` is the shared file copied byte for byte (orchestrator); `src/session/index.ts` re-exports it. The latest shared copy (with `Object.create(null)`) fails `biome check` (method chain on line 22 must be broken over three lines), so this branch has the biome-formatted copy: the only difference is that line. The shared file should take the same formatting so T09's copy matches.
- **Usage-limit detection**: smallest design that fits §5.3 without changing T06 types: a non-success result whose error text matches `usage limit` / `rate limit` / `rate_limit` (case-insensitive) maps to `UsageLimit` instead of `ApiError`. Reason: `SessionResult` only carries `subtype` + `errors`; the SDK's `rate_limit_event` / `SDKAssistantMessageError 'rate_limit'` never reach the manager through `SdkDriver`. Follow-up (T12 or later): let `SdkDriver` surface rate-limit messages as an explicit signal.
- **Stall watchdog activity signal**: `SdkDriver` yields only the final result, so driver events alone would make any SDK call longer than 10 min look stalled. The manager also counts every hook callback (PreToolUse/PostToolUse, i.e. every tool call) and every `mcp__ultron__run` call (while it runs) as activity. This needs no T06 change and works for both drivers. Known gap: a single model turn with no tool call for 10 min still counts as a stall. Follow-up: have `SdkDriver` yield a progress event per SDK message (needs a `DriverEvent` variant, a T06 type change).
- **Stall resume target**: the session id from `c.sessionId`, else the `session_id` seen in a hook input during the stalled request. With neither (a brand-new session that stalled before any tool call), the call raises `Stalled` at once (nothing to resume). The resume prompt is the spec text plus the original task prompt.
- **Abandoning a wedged driver**: on a stall the manager aborts `options.abortController` and stops waiting on the iterator (calls `return()` without awaiting), so a driver that ignores the abort is left behind.
- **Command cwd**: `mcp__ultron__run` runs commands with `cwd` = `workspaceRoot`. A missing `runCommand` or an undeclared name returns an MCP error result (`isError: true`); a non-zero exit code is reported in the text, not as an error (agent results are advisory, §5.4).
- **Class `mcps:`**: not wired in V0 T10 (the IR has only names, no server configs); listed under Risks.

## Files
| File | Purpose |
|---|---|
| `src/runtime/classhash.ts` | shared classHash (copied) |
| `src/session/errors.ts` | `SessionError`, subtype → ErrorKind mapping |
| `src/session/contracts.ts` | Ajv cache, prompt rendering, state-file map, `ensures` checks |
| `src/session/options.ts` | SDK options builder (tools lists, system prompt, hooks wiring) |
| `src/session/ultron-mcp.ts` | in-process `ultron` MCP server with the `run` tool |
| `src/session/manager.ts` | `SessionManager`: call loop, repairs, heartbeat, watchdog, cost |
| `src/session/index.ts` | exports |
| `tests/unit/session/manager.test.ts` | developer unit tests (written first) |

## Order
1. Commit this plan.
2. Unit tests (failing), commit.
3. Implement until unit + T10 acceptance tests pass.
4. `npm run build`, `npm run lint`, `npm test`; commit.

## Risks
- Usage-limit and stall detection on the real SDK rely on the heuristics above; no live test (no network, no spend).
- Abandoned driver iterators may keep a wedged SDK process alive until it exits; aborting is best effort.
- `allowedTools` + `dontAsk` + `disallowedTools` semantics are from SDK 0.3.331 docs; recheck on SDK upgrades.
- Class `mcps:` are not passed to the SDK yet.
- Ajv `format: uri` uses ajv-formats; Windows-style `file:///C:/...` URIs pass, other odd forms may not.

## Proof
- `tests/acceptance/T10/**` (tester) and `tests/unit/session/manager.test.ts` pass; build, lint, test result lines in the report.
