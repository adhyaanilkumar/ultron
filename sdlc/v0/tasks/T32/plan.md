# plan.md: T32 recorded real CLI messages replay in the fake driver
Task: T32 (lesson LIVE-1). Branch `v0/T32-recorded-cli-fixtures` (worktree `C:/git/.ultron-work/T32`), on `v0-lang` ba041bc plus the tester's commit dda683c (acceptance tests and four live-recorded fixtures). Author: Developer subagent (Opus 5.5, effort low), round 1, 2026-11-27.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T32; `tests/acceptance/T32/` (the tester's contract in `helpers.ts`, never edited here); `tests/fixtures/live/` (never edited here); `src/session/sdk-driver.ts`, `fake-driver.ts`, `hooks.ts`, `personal-context.ts`, `options.ts`, `manager.ts`.

## The bug the live calls found
SDK 0.3.331 `query()` YIELDS an error result (`error_max_turns`, ...) and THEN THROWS "Claude Code returned an error result: ...". `SdkDriver.run` had its `for await` unguarded, so the throw left the loop before `mapResult` ran and the manager wrapped it as `ApiError: <key>: driver failed: ...`; `kindOfSubtype` (MaxTurns, Budget, ContractViolation) was never reached live.

## The model
- **The yielded result is the answer.** `SdkDriver.run` catches a throw from the stream. When a result message was already seen and it maps to a non-success subtype, the throw is the SDK's echo of that result: the result is mapped and yielded as usual (so the manager raises the subtype's kind). A throw with no result before it, or after a success, is re-thrown unchanged (a real driver failure). The T40 plugin alarm no longer throws inside the loop: it records the problem, stops the session, breaks, and throws after the loop, so the catch can never swallow it.
- **Replay goes through SdkDriver.** `ReplayDriver` (`src/session/replay-driver.ts`) holds `"<Class>.<method>" -> [recording per call]`. For each call it deep-copies the recording with the placeholders mapped back (`<CWD>` the request's cwd, `<ROOT>` three folders above it (`<root>/.agents/C/id`) or `opts.root`, `<REPO>` ultron's package root from the checker's `DEFAULT_STD_DIR`; a tail written with `/` gets forward slashes, one written with `\` this system's separator, keys too), and runs `new SdkDriver({ query: replayQuery })`. So the Max-plan check, the fail-closed hook check, the plugin file check, the T40 init alarm (the recorded init lists `<REPO>\std\plugins\ultron-context`), the rate-limit rule, progress events and `mapResult` all see what the real CLI sent.
- **The hooks decide recorded tool calls.** `replayQuery` yields each recorded message; before an assistant message it runs every `tool_use` block through the request's PreToolUse hooks (`runPreToolUse`, the SDK's matcher semantics), so the guard's recorder logs the T31 `deny` line itself; `permission_denials` in the result is never copied into the log. What happened after the decision is already in the recording (the tool_result), so nothing is executed.
- **A recorded throw is re-thrown.** A `{"type":"thrown","message":...}` line throws `Error(message)` at that point of the stream, as the SDK did.
- `readRecording(file)`: JSONL, blank lines skipped, a bad line throws naming the file and its 1-based line.
- **The recorder** `scripts/record-live.mjs` (opt-in, never in `npm test`): exports `CASES` (the four fixture cases, at most 8) and a pure `scrub(messages, {home, user, paths?, named?})`; run without `ULTRON_LIVE=1` it exits 2 naming the variable before importing anything live. With it, it builds `t32live.ult` from `dist/`, makes one call per case through `SessionManager` + `SdkDriver` (Max-plan check included) with `query()` teed, in a temp folder that must have no space, and writes the scrubbed messages (plus a `thrown` line when query() threw). Scrub: session ids -> `session-N` (also inside longer strings), the init cwd -> `<CWD>`, named paths, extra paths -> `<PATH>`, the home folder in every written form (backslash, slash, doubled, %20, the CLI's projects dash form, any case) and any other home or 8.3 name -> `<HOME>`/`<SHORT>`, the user name (also dashed) -> `<USER>`, e-mails, `sk-ant-` keys; cost/timing numbers (`total_cost_usd`, `costUSD`, `*_ms`, `duration_*_ms`, `resetsAt`, `utilization`) -> 0; `timestamp` and `*_at` -> a fixed time; `signature` -> `<SIGNATURE>`; keys and values alike.

## Files
| File | Change |
|---|---|
| `src/session/sdk-driver.ts` | catch the SDK's throw after an error result; the plugin alarm throws after the loop |
| `src/session/replay-driver.ts` | new: `ReplayDriver`, `readRecording`, `REPLAY_REPO_ROOT` |
| `src/session/index.ts` | export them |
| `scripts/record-live.mjs` | new: the opt-in recorder, `scrub`, `CASES` |
| `sdlc/v0/tasks/T32/plan.md` | this plan |

## Order
1. Fix `SdkDriver.run` (the error_max_turns acceptance case red first).
2. `ReplayDriver` + `readRecording`, exported.
3. The recorder and scrubber.
4. build, lint, the T32 folder, then the neighbouring folders one at a time (2 workers; memory is tight).

## Proof
`npm run build`, `npm run lint`, `npx vitest run tests/acceptance/T32`, and by folder: `tests/unit/session`, T06, T10, T11, T16, T19, T23, T30, T31, T34, T40, integration-w6. No live call (the fixtures exist; the recorder's live path is the tester's/owner's to run under the live smoke rule).

## Risks
- Swallowing a throw: only after a non-success result, which already makes the call fail with its kind; a success followed by a throw still fails as a driver error.
- `<ROOT>` default assumes the object layout `<root>/.agents/<Class>/<id>`; `opts.root` overrides it.
- The recorder's live path is not run offline; its scrubber is the part the tests pin. Every newly recorded file must still be read in full before commit (the scan test is the backstop).

## MCPs used
None.

## Round 2 (Developer subagent, Fable 5.2, effort low, 2026-11-27)
The tester's verify tests (3fee4e1) failed 11. Four causes, each fixed in the model:
1. **The plugin alarm always wins.** Round 1 moved the T40 alarm out of the loop; the `break` closes the stream, and a close that throws (AbortError) reached the new catch, which re-threw it when no result had been seen. Now the catch re-throws only when no alarm is set: once `problem` is set, no stream error (close, abort, an error-result echo) is reported in its place.
2. **The scrubber matches words, not spellings.** A personal value (home, named path, extra path, user name) is its runs of letters and digits; the separators are whatever the writer made of them. Each word character matches plain or percent-encoded at any depth (`%20`, `%2520`), any case, and words join over any separator run: backslash runs of any length, `/`, `:`, space, `-`, `_`, `+`, `.`, percent escapes, backslash u/x escapes, HTML entities. This replaces `pathForms` (a list of five spellings). A name also matches run together; a path needs a separator. E-mails match with an encoded `@`; the generic other-home patterns take encoded colons and slashes. Keys are judged by their words (`session_id` = `sessionId` = `Session-ID`; `*_ms`/`*Ms`, any `cost` or `duration` word, `*_at`/`*At`, `timestamp`, `utilization`), and an array's items are judged under the array's key. A value that already holds `<` or `>` is a placeholder, never a path (scrubbing twice changes nothing); a one-word root path (`/tmp`) matches only with its slash.
3. **The cap meters query().** `meterCalls(query, cap = LIVE_CALL_CAP)` wraps the real `query()`; every call (repairs included) is counted where it is made, and the call past 8 throws `LiveCapError` before `query()` is reached.
4. **A recording is kept only when it is one good call.** The billing check (`billingVars` from `dist/cli/setup.js`: credentials set, provider switches on or unclear) runs first, before the SDK is loaded or a folder is made: exit 2, nothing called or written. `recordingProblem(case, messages, calls)` keeps a recording only when the case made exactly 1 `query()` call with exactly 1 result whose subtype is the case's `expect`; otherwise the fixture is left unchanged, the run stops (no further call is spent) and exits 1.

Files: `src/session/sdk-driver.ts`, `scripts/record-live.mjs`, this plan. Proof: build, lint, `tests/acceptance/T32` (80 passed), and alone: `tests/unit/session`, T31, T40, T30. No live call.
Risk: the word rule over-scrubs (ordinary text that happens to hold the home path's words in order, in any spelling, becomes a placeholder). For a fixture that is the safe side; every new recording is still read in full before commit.

## Round 3 (Developer subagent, Fable 5.2, effort low, 2026-11-27)
The tester's round-2 verify tests (b67056d) failed 7. Three causes, each fixed in the model (`scripts/record-live.mjs` only):
1. **Whole words, and two kinds of rule.** Every personal value now matches only as whole words: the match starts at a word start (the start of the text, after a character that is no letter or digit, or after an escape: `%20`, backslash u/x/n/t) and ends where no letter or digit follows. `Ken` is no longer found in `tokens`, `Tom` in `Tomatoes`. The rules are split by how sure the position is. *Structural* rules (a path, an e-mail, a key, a session id, an 8.3 short name) need more than the name and apply everywhere, object keys included. The *bare user-name* rule has only the name, so it applies to free text only: it skips identifier keys (`^[A-Za-z0-9_$.-]+$`: protocol names such as `max_tokens`; a key with a space, slash or other character is data and is scrubbed) and the protocol's fixed vocabulary: an identifier-shaped value of `type`, `subtype`, `role`, `stop_reason`, `terminal_reason`, `tool_name`, `tools`, `model`, `status`, `permission_mode`, and a `tool_use` block's `name`. So user `Max` leaves `error_max_turns` alone. A placeholder an earlier scrub wrote (`<USER>`) is never read as a name.
2. **The home's 8.3 short name is a token of its own.** `shortFormsOf(home, user)` derives what Windows makes of each folder (spaces and dots dropped, first six characters, `~N`; the clash form: two characters, four hex digits, `~N`) and matches it as a whole word wherever it stands (`cwd JANEQD~1`), keys included. The generic rule (any short name followed by a slash) stays. `HEAD~1` is not touched.
3. **Each case states what its recording must show.** `CASES` carries the expectations as data: `expect` (the end subtype), `output` (`object`, `wrapped-array`, `wrapped-boolean`: the shape of `structured_output`) and `denied` (a tool that an assistant `tool_use` block asks for and the result's `permission_denials` lists). `recordingProblem` checks all of them; a hook-denied recording with nothing denied, or a wrapped-list answer that is not `{"value": [...]}`, is not written. The four committed fixtures pass their own case's checks.

Known limits (documented in the script): a short user name that is also an ordinary word (`Max`, `Put`) is still replaced where it is a whole word in free text (`high|max|ultra`); a user name glued to other letters or digits (`TomSmith`), or alone as an identifier key or a vocabulary value, is kept. Every new recording is still read in full before commit.

Files: `scripts/record-live.mjs`, this plan. Proof: build, lint, `tests/acceptance/T32` (109 passed), and alone: `tests/unit/session`, T31, T40, T30. No live call.
