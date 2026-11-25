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

Errors: `SessionError extends Error { kind: ErrorKind }`. A result the driver flags `usageLimit` → `UsageLimit` (checked first, never repaired); `error_max_turns`→`MaxTurns`, `error_max_budget_usd`→`Budget`, `error_during_execution`→`ApiError`, `error_max_structured_output_retries`→`ContractViolation`; more than 5 denials in one `call` → `GuardViolation`; empty session id or a stream without a result → `ApiError`; any other driver throw → `ApiError` (cause kept). `PlanAuthError` passes through unchanged.

## Decisions (for owner review)
- **classHash**: `src/runtime/classhash.ts` is the shared file copied byte for byte (orchestrator); `src/session/index.ts` re-exports it. The latest shared copy (with `Object.create(null)`) fails `biome check` (method chain on line 22 must be broken over three lines), so this branch has the biome-formatted copy: the only difference is that line. The shared file should take the same formatting so T09's copy matches.
- **Usage-limit detection (revised round 2)**: error text in the manager never decides `UsageLimit` (round 1's `/rate[ _-]?limit/` heuristic turned a third-party HTTP 429 into a pause). `SdkDriver` (T06, smallest change) now sets `SessionResult.usageLimit = true` when the stream had a `rate_limit_event` with `rate_limit_info.status === "rejected"` (SDK 0.3.331 `SDKRateLimitInfo`, the plan's own limit) and the turn did not succeed, or when an API-error result (`subtype: "success"`, `is_error: true`) carries the CLI's `Claude AI usage limit reached` text. `mapResult` maps `success` + `is_error: true` to `error_during_execution` with the result text in `errors`, so it is never treated as output and never repaired. The manager raises `UsageLimit` on the flag after one request.
- **Stall watchdog activity signal (revised round 2)**: `SdkDriver` (T06, smallest change) yields `{type: "progress", sdkType}` for every non-result SDK message (assistant, stream, system, ...); `DriverEvent` gained that variant and `SessionResult` gained optional `usageLimit`. Every driver event re-arms the 10 min timer, so a long streaming turn with no tool call is not a stall. Hook calls still count as activity too. All T06 tests stay green (they count only `result`/`tool_use` events).
- **Stall resume target**: the session id from `c.sessionId`, else the `session_id` seen in a hook input during the stalled request. With neither (a brand-new session that stalled before any tool call), the call raises `Stalled` at once (nothing to resume). The resume prompt is the spec text plus the original task prompt.
- **Abandoning a wedged driver**: on a stall the manager aborts `options.abortController` and stops waiting on the iterator (calls `return()` without awaiting), so a driver that ignores the abort is left behind.
- **Command cwd and timeout (round 2)**: `mcp__ultron__run` runs commands with `cwd` = `workspaceRoot`. Spec §5.4 says "enforce the timeout" but gives no default, so a command gets `COMMAND_TIMEOUT_MS` = 20 min (the spec's own `exec(..., timeout: "20m")` example). On timeout the agent gets an MCP error result `CommandFailed: command ... timed out` and the watchdog's busy hold is released, so a wedged session still ends as `Stalled` (resume once, then raise). The call is not failed with `CommandFailed` directly: agent-run commands are advisory (§5.4), the agent may react to the failure. Killing the process is the `runCommand` runner's job (T11 exec). A missing `runCommand` or an undeclared name returns an MCP error result; a non-zero exit code is reported in the text.
- **Shell rule forms (round 2)**: `allowedTools` filters by the tool name before any rule parentheses (`Bash(*)`, ` Bash (ls:*)`, `PowerShell(x)` are dropped); `disallowedTools` always lists the shell tools.
- **Cost (round 2)**: SDK `total_cost_usd` is a running total per session (cumulative across resumes). The manager keeps the last total per session id and adds only the increase; an unseen session (first call, `--rebind`'s new session) counts in full, and a lower total (a cleared session) counts in full. A resumed session's first result in a new run counts in full, since the saved total is unknown (overestimate, never under).
- **Class `mcps:`**: not wired in V0 T10 (the IR has only names, no server configs); listed under Risks.

- **Round 3**: a later `rate_limit_event` with any other status (`allowed`, `allowed_warning`) clears an earlier rejection, so only a rejection still standing at the result flags `usageLimit`. Shell filtering compares the trimmed name before any `(` case-insensitively (`bash`, `BASH(*)`, ` powershell `). `FakeDriver` gained a `{usageLimit: true, message?}` step (an `error_during_execution` result flagged `usageLimit`) for T12's tests. A timed-out command's `runCommand` request carries an `AbortSignal` that is aborted on timeout; the runner (T11 exec) must kill the process on it.
- **Deferred: cost across processes.** Per-session totals live in the manager's memory, so a session resumed by a new process (`ultron resume`, a later `run`) counts its first result's full running total again (overestimate, never under). Fix belongs with T12 (journal + resume) or T09 (`object.json` owner): persist the last `total_cost_usd` per session id and seed the manager with it. Not done in T10 to avoid writing T09's `object.json` from two tasks.

## Files
| File | Purpose |
|---|---|
| `src/runtime/classhash.ts` | shared classHash (copied) |
| `src/session/errors.ts` | `SessionError`, subtype → ErrorKind mapping |
| `src/session/contracts.ts` | Ajv cache, prompt rendering, state-file map, `ensures` checks |
| `src/session/options.ts` | SDK options builder (tools lists, system prompt, hooks wiring) |
| `src/session/ultron-mcp.ts` | in-process `ultron` MCP server with the `run` tool (20 min timeout) |
| `src/session/sdk-driver.ts`, `src/session/types.ts` | round 2: progress events, `is_error` and usage-limit mapping (T06 files, smallest change) |
| `tests/unit/session/manager-r2.test.ts` | round 2 developer unit tests |
| `src/session/manager.ts` | `SessionManager`: call loop, repairs, heartbeat, watchdog, cost |
| `src/session/index.ts` | exports |
| `tests/unit/session/manager.test.ts` | developer unit tests (written first) |

## Order
1. Commit this plan.
2. Unit tests (failing), commit.
3. Implement until unit + T10 acceptance tests pass.
4. `npm run build`, `npm run lint`, `npm test`; commit.

## Risks
- Usage-limit and progress detection follow SDK 0.3.331 types; no live test (no network, no spend). The plan-limit text match is a fallback for the `rate_limit_event`.
- Abandoned driver iterators may keep a wedged SDK process alive until it exits; aborting is best effort.
- `allowedTools` + `dontAsk` + `disallowedTools` semantics are from SDK 0.3.331 docs; recheck on SDK upgrades.
- Class `mcps:` are not passed to the SDK yet.
- Ajv `format: uri` uses ajv-formats; Windows-style `file:///C:/...` URIs pass, other odd forms may not.

## Proof
- `tests/acceptance/T10/**` (tester) and `tests/unit/session/manager.test.ts` pass; build, lint, test result lines in the report.
