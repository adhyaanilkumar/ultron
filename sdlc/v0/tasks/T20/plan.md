# plan.md — T20 Path guard: junction walk + filtered searches
Task: T20 (wave 3, round 1). Branch `v0/T20-guard-search` from `v0-lang` + tester commit 7a14961. Author: Build subagent (developer), 2026-11-25.
Reads: `sdlc/v0/tasks.md` T20, `sdlc/v0/spec.md` §4, §4.2, decisions 22, 25, 26; `sdlc/v0/tasks/T07/plan.md`; `src/guard/`; acceptance tests `tests/acceptance/T20/` (never edited by the developer).

## SDK shape (confirmed 2026-11-25 in node_modules/@anthropic-ai/claude-agent-sdk 0.3.331)
- `sdk.d.ts` `PostToolUseHookInput`: `tool_name`, `tool_input`, `tool_response: unknown`, `tool_use_id`.
- `PostToolUseHookSpecificOutput.updatedToolOutput`: "Replaces the tool output before it is sent to the model" (all tools); `additionalContext` adds a note for the model.
- `sdk-tools.d.ts` `GlobOutput { durationMs, numFiles, filenames, truncated, totalMatches?, countIsComplete?, timedOut? }`, `GrepOutput { mode?, numFiles, filenames, content?, numLines?, numMatches?, totalFiles?, totalLines?, appliedLimit?, appliedOffset?, timedOut? }`.
- `HookCallbackMatcher.onFailure: 'continue' | 'block'` (default continue = fail open). The guard sets `"block"` on its own matchers (T06's `prepareFailClosedHooks` stays PreToolUse-only; its unit test pins that).

## Design
- New `guard.hooks.PostToolUse = [{ matcher: "Glob|Grep", hooks: [filter], onFailure: "block" }]`; PreToolUse matcher also gets `onFailure: "block"`.
- Filter: every hit (Glob/Grep `filenames`, Grep `content`/`count` line prefixes) goes through `canonical()` (realpath, junctions followed) and `decide(..., "read")`; kept only if a Read would be allowed. Relative hits are resolved against the instance dir and, if given, the call's `path`; every reading must allow.
- Content lines: candidate file prefixes end at each `:` or `-`; a line is kept only if at least one candidate is an existing file and every existing-file candidate is allowed. `--` separators stay. If `path` is one file (rg prints no prefix), all lines stand or fall with that file.
- Fail closed: unknown response shape, unknown keys, wrong field types, or any thrown error → output withheld (an empty typed output + `additionalContext` saying so). Nothing removed → `{}` (no identity rewrite). Counts (`numFiles`, `numLines`, `numMatches`) fixed; `total*`/`countIsComplete` dropped when anything was removed.
- PreToolUse (decision 26), search access in the workspace only: deny if a deny glob matches the dir itself; if the dir is itself granted by a read/write glob, T07's rule stays (deny if a deny glob could match below); otherwise allow when some read/write glob could match below (results are filtered), else deny. Climb checks, brace expansion, `.agents/`/`.ultron/` ancestor checks unchanged.
- Journal: one `allow` entry with reason `filtered N search hits` when anything is removed; filtering never counts as a denial.

## Files
| File | Purpose |
|---|---|
| `src/guard/filter.ts` | PostToolUse result filter (shape check, hit check, content line parsing) |
| `src/guard/policy.ts` | search rule for decision 26 |
| `src/guard/index.ts` | wire PostToolUse matcher, `onFailure: "block"`, types |
| `tests/unit/guard-filter.test.ts` | developer unit tests (TDD, written first) |

## Order
1. Commit this plan.
2. Unit tests (failing), commit.
3. Implement until unit + T07 + T20 acceptance tests pass.
4. build, lint, test; lessons.md; commit.

## Risks
- Content-line parsing is heuristic (paths may hold `:`/`-`); fail-closed rule drops ambiguous lines.
- Unknown keys withhold the whole output: a future SDK field breaks searches (safe, but noisy).
- Relative hits: which base Claude Code uses is undocumented; checking every reading is strict.
- Keeping T07's ancestor-of-deny rule for granted dirs makes them stricter than non-granted ones (T07 acceptance requires it).

## Proof
`npm run build`, `npm run lint`, `npm test` green incl. `tests/acceptance/T07/` and `tests/acceptance/T20/`.

## MCPs used
None (SDK typings read from node_modules).

## Changes made during build
- `HookCallbackMatcher` gained `onFailure`; `HookOutput` now also covers the PostToolUse replace shape. Both guard matchers carry `onFailure: "block"`.
- A thrown error inside the PostToolUse hook (including a throwing journal) returns `updatedToolOutput: "[ultron path guard] output withheld"` plus an `additionalContext` note; a recognised-but-withheld shape returns an empty output of the tool's own type.
- Unit test fix (own test, before any acceptance run): the temp base is realpath'd, since `%TEMP%` uses the 8.3 name `ANILKU~1` while `canonical()` returns long names.
- Result: 19 unit tests, all 16 T20 and all T07 acceptance tests pass (1 known T07 skip: Windows file symlink, EPERM).
