# plan.md: T31 the tool guard lets the CLI's structured-output tool through
Task: T31 (bug). Branch `v0/T31-structured-tool` (worktree `C:/git/.ultron-work/v0-T31`), stacked on the verified T30 branch plus the tester's commit cf6ba81. Author: Developer subagent (Opus 5.5, effort high), round 1, 2026-11-27.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T31; `tests/acceptance/T31/` (the tester's contract and the measured cause, never edited here); `src/guard/index.ts`, `policy.ts`, `docs.ts`; `src/session/options.ts`, `manager.ts`, `hooks.ts`, `sdk-driver.ts`; `src/cli/run.ts` (`wire()`).

## Cause
With `outputFormat` set the CLI offers a built-in tool named exactly `StructuredOutput`, and the model hands its typed answer to it. ultron's no-matcher PreToolUse guard hook denies every tool not in the class's `tools:` (`decideCall`, the allowlist line), so the answer never reaches `result.structured_output`. `permissionMode: "dontAsk"` and `allowedTools` play no part (measured calls 2, 3, 5). The denial was only in `result.permission_denials`; ultron logged no hook denial, so `run.log` showed only `repair ... 1 problem(s)`.

## The model
The structured-output tool is not one of the class's tools: it is the return channel of a method that has an output schema. So the guard learns one more fact when it is made, "this request has an output schema", and allows exactly that one tool name for it.

- `src/guard/index.ts`: `export const STRUCTURED_OUTPUT_TOOL = "StructuredOutput"`; `GuardContext.structuredOutput?: boolean` (copied into a const when the guard is made, L8). In `decideCall`, after the shell check and before the allowlist check: `if (structuredOutput && tool === STRUCTURED_OUTPUT_TOOL) return {}`. Exact `===` on the raw `tool_name`: case, spaces, zero-width or NBSP chars, suffixes, rule forms `(...)`, `mcp__*` prefixes and regex-looking names never match. It returns no `path`, so the journal entry has no path, no path rule runs, and `claimWrite` (writes in FILE_ACCESS only) takes no claim.
- `src/session/options.ts` `buildOptions`: `structuredOutput: x.output !== undefined` passed to `createGuard`, the same condition that sets `outputFormat`. Constructors pass no `output`, so they get no new allowance (their decision for the name is exactly the old one).
- Unchanged: `allowedToolsOf` (pinned by `manager-r2.test.ts:249`), `allowedTools` (not needed, measured call 5; the T31 tests do not pin it), `disallowedToolsOf`/`KNOWN_TOOLS` (the name is not in it, so never in `disallowedTools`), `permissionMode`, the shell-tool rule (checked first), `UNCHECKED_PATH_TOOLS`, the path guard, write claims, the doc validator (its matcher is `Write|Edit|MultiEdit|NotebookEdit`), the PostToolUse search filter, and the 9 CLI-only tools (still denied by the allowlist line).

## Denials in the run log
- `HookRecorder.onDeny(toolUseId, tool, reason)`: `wrap()` in `options.ts` already sees every PreToolUse hook's deny; it now also passes the hook input's `tool_name` and the hook's `permissionDecisionReason`.
- `SessionManager.request()`'s recorder logs, for every hook deny, constructors included, one line through `opts.log` (which `wire()` writes to `.ultron/runs/<id>/run.log`): `deny <Class.method> <tool>: <reason>`. The key is the call key (`Summarizer.summarize`, `Summarizer.init`). Tool inputs are never logged; the reason is the hook's own text (it may name a path the guard resolved, as the journal already does). CR/LF in the tool name or reason are replaced by spaces so a model-chosen tool name cannot forge a log line.
- Allowed calls go through no deny branch, so they log nothing. One line per hook denial: a call denied by the guard and the doc validator both (a Write to a state file the class may not write) gives one line per hook, each with that hook's reason.

## Files
| File | Change |
|---|---|
| `src/guard/index.ts` | `STRUCTURED_OUTPUT_TOOL`, `GuardContext.structuredOutput`, the one allow line in `decideCall` |
| `src/session/options.ts` | `structuredOutput` from `x.output`; `HookRecorder.onDeny` gets tool and reason; `wrap()` passes them |
| `src/session/manager.ts` | the recorder logs `deny <key> <tool>: <reason>` |
| `tests/unit/guard-structured-output.test.ts` | developer unit tests (TDD): the guard's allowance (exact name only, only with the flag, no path, no claim, shell still first), `buildOptions` wiring, `wrap()` passing tool and reason, the manager's deny log lines |

## Order
1. Commit this plan.
2. Commit failing unit tests.
3. Commit the fix; update this plan in the same commit if the code departs from it.

## Proof
`npm run build`, `npm run lint`, and the allowed vitest run (T31, T30, T06, T07, T09, T10, T11, T13, T20, T22, T26 acceptance and all unit tests). No live call (the orchestrator does the live proof).

## Risks
- A class that lists `StructuredOutput` in `tools:` was already allowed it by the allowlist; that stays (no change for constructors, and the CLI offers no such tool without `outputFormat`).
- The model may call `StructuredOutput` with any input: the CLI validates it against the sent schema and the manager validates the unwrapped answer against the compiled schema and repairs; the guard does not judge the answer.
- If a future CLI renames the tool, the guard denies it again; the new deny log line makes that visible at once in `run.log`.
- A denied call counts toward `MAX_DENIALS` as before; the log adds lines only, it changes no decision.

## MCPs used
None.
