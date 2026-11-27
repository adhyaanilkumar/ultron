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

# Round 2 (developer: Fable 5.2, effort high, 2026-11-27)

## Attempt history
- **Round 1 (Opus 5.5, d76a532)** added the allowance and the deny log line. For the log line it wrote a private `oneLine()` in `manager.ts` with its own hand-written list of five line breaks (CR, LF, U+0085, U+2028, U+2029), applied at one call site, to two fields.
- **Why it failed (tester verify, 200e559; 2 red probes in `tests/acceptance/T31/verify.test.ts`, "VT, FF, FS, GS, RS ..." and "ESC / CSI / backspace ..."):** the reason quotes text the model chose (a Glob pattern, a tool name, a path). A list of five characters is not the set of characters a line splitter or a terminal acts on: VT, FF, FS, GS and RS split a line for Python `splitlines`, and ESC, the 8-bit CSI (U+009B), backspace, BEL, DEL and NUL drive a terminal. The allowance itself held (22 green, 8 live calls).
- **What round 2 does differently:** it does not make the list longer. (1) The set of bad characters is the repo's one definition, `classify()` in `scripts/lint-chars.mjs`; nothing in `src/` keeps its own list any more (`src/std/text.ts` had a copy; it now uses the same function). (2) Cleaning moves from the call site to the sinks: the place where a line leaves the runtime cleans the whole line, whoever built it.

## The model
Text the model can influence never reaches a log line, an error line or a journal line raw. One module, `src/chars.ts`, holds the three functions every sink uses:

| Function | Rule |
|---|---|
| `badChar(cp)` | the class of a code point: lint-chars' `classify()` (control, bidi, invisible, line-separator, paragraph-separator, replacement-char), plus `surrogate` for a lone UTF-16 surrogate (a file decoded by lint-chars shows it as U+FFFD; an in-memory string can hold it) |
| `logLine(text)` | one line of plain text: a run of line breaks (CR, LF, NEL, U+2028, U+2029) becomes one space (the round 1 rule, unchanged); a TAB becomes one space; every other bad character becomes the visible text `<U+XXXX>` (4 or more upper-case hex digits); the result is cut to `MAX_LOG_LINE` = 65 536 UTF-16 units, at a character boundary, with a note that says how long the input was. Idempotent. Ordinary text (non-ASCII letters, emoji, NBSP, backslashes in Windows paths) is returned as it is |
| `safeJson(value)` | `JSON.stringify` with every bad character written as a JSON escape (a backslash, `u`, four hex digits): one physical line, and `JSON.parse` gives back exactly the value |

Decisions (the spec is silent; the reader of the log decides):
- **Visible escape `<U+XXXX>`, not removal:** the reader sees that the model tried something (`(x)FORGED<U+001B>[2K`). It has no backslash, so a log line pasted into a source file or a doc never trips lint-chars' escape-text rule (L15), and Windows paths are not touched.
- **TAB: one space.** One rule, tested. A TAB is harmless but lets text jump to a column; a space reads the same.
- **Line breaks: a space,** as in round 1 (the T31 tests pin `deny <key> <tool>: <reason>` on one line).
- **Cap 65 536:** `verify.test.ts` "a very long reason (a 20 000-character Glob pattern) is still one complete deny line" needs more than 20 100; 65 536 leaves room and still bounds what one denial can add to `run.log`.
- **Two boundaries, one function.** `wire()` (the `run.log` writer) is the sink: it applies the full `logLine` to every line from every producer (session manager, interpreter, Jira escalator, the `resolve` native). The session manager also cleans every line it hands to its `log` callback, once, in its constructor (not per call site), because the callback may be any consumer (the acceptance rig reads it directly). At that boundary the classes `invisible` and `replacement-char` are left as they are (`logLine(text, { keepInvisible: true })`): `verify.test.ts` "[consumer] a made-up tool and every look-alike name: exactly one line each, with that exact name" pins a raw zero-width space in the line the manager hands over. Such a character cannot break a line, move the cursor or reorder text; control, bidi, surrogates, line breaks and TAB are cleaned at both boundaries. `run.log` shows it as `<U+200B>`.

## Sinks found, and what each gets
| Sink | Model-influenced text | Round 2 |
|---|---|---|
| `run.log` (`wire()` in `src/cli/run.ts`) | deny reasons, `try round ... failed: <error>`, `exec <argv>`, `escalation ... resolved: <note>`, `jira:` lines | `logLine` on every line |
| `SessionManager` `log` callback | deny lines (tool name, reason); the other lines hold no model text but go the same way | `logLine(..., keepInvisible)` once, in the constructor; `oneLine()` removed |
| CLI `error: ...` (stderr) and `paused: ...` (stdout) in `src/cli/main.ts` | error messages (contract problems name model-chosen keys and refs) | `logLine` on the message, then the existing `plainWriter`; an error is one line |
| `journal.jsonl` (`src/runtime/journal.ts`) | outputs and error text of every call | `safeJson` (JSON.stringify left DEL, C1, U+2028/9, bidi and invisible characters raw) |
| `result:` line (`src/cli/output.ts`) | the program's value | already escaped; `resultLine` now calls `safeJson` (same output) |
| HumanGate prompts, Decision docs, wave log (`src/std/`) | subjects, notes | already `cleanText`; its set is now `badChar` (same set, one definition) |
| Escalation doc (`.md`) and Jira issue body | error text | not a log or a terminal line: unchanged, reported |
| `exec/<n>.log` | raw output of a declared command | unchanged (a command's own output), reported |
| guard journal entries (`opts.journal`) | reasons, paths | the CLI passes no journal sink in V0: nothing is written; unchanged |

## Files
| File | Change |
|---|---|
| `scripts/lint-chars.mjs`, `scripts/lint-chars.d.mts` | `classify` exported (no change in what lint-chars reports) |
| `src/chars.ts` (new) | `badChar`, `logLine`, `safeJson`, `MAX_LOG_LINE` |
| `src/std/text.ts` | `bad()` uses `badChar`; its own two sets are deleted |
| `src/session/manager.ts` | every log line goes through one cleaned `log`; `oneLine()` and `LINE_BREAKS` deleted |
| `src/cli/run.ts` | `wire()` writes `logLine(line)` |
| `src/cli/main.ts` | `error:` and `paused:` messages through `logLine` |
| `src/cli/output.ts` | `resultLine` uses `safeJson` |
| `src/runtime/journal.ts` | the entry line is `safeJson(entry)` |
| `tests/unit/chars.test.ts` (new), `tests/unit/log-sinks.test.ts` (new) | developer unit tests (TDD) |

## Order
1. Commit this section. 2. Commit failing unit tests. 3. Commit the fix (and this plan, if the code departs from it).

## Risks
- `dist/chars.js` imports `../scripts/lint-chars.mjs`: the runtime now needs `scripts/` next to `dist/` (as it already needs `reference/facts.yaml`). Build copies (T24) copy the whole tree.
- The set is lint-chars' list. Invisible characters it does not list (tag characters U+E0000 to U+E007F, U+2065, Hangul fillers) pass; adding them to `scripts/lint-chars.mjs` adds them everywhere.
- A zero-width joiner inside an emoji sequence in a file name is shown as `<U+200D>` in `run.log` (single emoji and variation selectors are untouched).
- `<U+001B>` in a log line can also be literal text the model wrote; the log is for reading, not for parsing back.
- The journal's bytes change for values that hold bad characters (the parsed values do not). Old journals still read.
- An error message is now one line on stderr; no test pins a multi-line `error:` (checked by search; T16 cannot be run here, see Proof).

## Proof
`npm run build`, `npm run lint`, and the allowed vitest run (T31, T30, T06, T07, T13, T17, T20, T22, T26 acceptance and all unit tests). Not run here (memory limit): the full `npm test`, so T12, T14 and T16 acceptance are for the verifying tester. No live call.

## MCPs used (round 2)
None.

# Round 3 (developer: Fable 5.2, effort high, 2026-11-27)

## Attempt history
- **Round 1 (Opus 5.5, d76a532):** the `StructuredOutput` allowance and the deny log line, cleaned by a private five-character list at one call site. Failed verify (200e559): the list was not the set a line splitter or a terminal acts on.
- **Round 2 (Fable 5.2, 90cb363):** one definition of bad characters (`classify()` in `scripts/lint-chars.mjs`) and cleaning at the sinks through `src/chars.ts`. Passed verify (ba3387b). To reach the one definition, `src/chars.ts` imported `../scripts/lint-chars.mjs`: the runtime depended on a lint script.
- **The regression:** the built `dist/chars.js` imports `../scripts/lint-chars.mjs`, a file outside `dist/`. A copy of the package with `dist/`, `std/`, `package.json` and `node_modules` but no `scripts/` dies at startup with `ERR_MODULE_NOT_FOUND`. The T29 acceptance sandbox is exactly such a copy; on the merged tree 63 T29 tests fail (48 in `core-twice.test.ts`, 15 in `verify.test.ts`).
- **Why it slipped:** (1) the round 2 allowed test sets (developer and verifier) left out T28 and T29, the only groups that run the built CLI from a copy; (2) the round 2 plan listed the dependency under Risks ("the runtime now needs `scripts/` next to `dist/`") as if it were acceptable; (3) the verifier saw "without `scripts/` the bin fails to load", judged it not a bug, and pinned the import in `tests/acceptance/T31/verify2.test.ts` (its last assertion: `dist/chars.js` contains `../scripts/lint-chars.mjs`).
- **What round 3 does differently:** it turns the dependency round. The definition moves into the runtime source; the lint script imports it from there. And the rule "the built `dist/` is self-contained" becomes a test of its own, so it no longer depends on which acceptance groups a run happens to include.

## The model
The built `dist/` is self-contained: its modules import only files inside `dist/`, Node built-ins, and packages in `node_modules`. Data files read at run time by path are a short, pinned list (`std/` as before). Tooling (`scripts/`, tests) may depend on the runtime source; the runtime never depends on tooling.

- **Where the one definition lives:** `src/char-class.js`, a plain ES module (JSDoc types, `// @ts-check`): the `INVISIBLE` and `BIDI` sets and `classify(cp)`, moved as they are from `scripts/lint-chars.mjs`. Plain JS, because `node scripts/lint-chars.mjs` must run on a fresh checkout with no build, and Node 20 cannot import a `.ts` file.
- **Who imports whom:** `src/chars.ts` imports `./char-class.js`. `scripts/lint-chars.mjs` imports `../src/char-class.js` and re-exports `classify` (its exports stay as they are: `scanText`, `scanFiles`, `classify`, ...). `scripts/lint-chars.d.mts` re-exports the type and the function from the same file. No list of code points is left in `scripts/`.
- **Build and lint order:** `tsconfig.json` gets `allowJs: true`; `tsc` then emits `dist/char-class.js` (and its `.d.ts`) from the import in `chars.ts`. No copy step, no new build script, and `npm run build` stays `langium generate && tsc`. `npm run lint` needs no build: Biome checks the `.js` file, `tsc -p tsconfig.check.json` reads its JSDoc types, and `lint-chars.mjs` imports it from `src/`.
- **Nothing else changes:** `badChar`, `logLine`, `safeJson`, `MAX_LOG_LINE`, every sink, the `StructuredOutput` allowance and the T30 conversion are untouched; `classify` is the same function body.

## Files
| File | Change |
|---|---|
| `src/char-class.js` (new) | the one definition: `INVISIBLE`, `BIDI`, `classify`, the `CharClass` typedef |
| `src/chars.ts` | imports `./char-class.js`; header comment says where the definition lives and the direction |
| `scripts/lint-chars.mjs` | imports `classify` from `../src/char-class.js` and re-exports it; its two sets and its `classify` body are deleted |
| `scripts/lint-chars.d.mts` | `classify` and `CharClass` re-exported from `../src/char-class.js` |
| `tsconfig.json` | `allowJs: true` |
| `tests/unit/dist-self-contained.test.ts` (new) | the guard: import graph of `src/` and of the built `dist/`, the pinned list of files that read a path outside `dist/`, the run from a copy without `scripts/`, `src/` and `tests/` (the T29 sandbox helper, imported, not edited), lint-versus-runtime parity for every code point |
| `tests/unit/chars.test.ts` | "no file in `src/` keeps its own list" now names the one definition file as the only place, and adds `scripts/` |

## Order
1. Commit this section.
2. Confirm the regression is red here (`npx vitest run --project process --project default tests/acceptance/T29`), record the result line below; add the failing guard tests; commit.
3. The fix; commit (with this plan, if the code departs from it).

## Risks
- `tests/acceptance/T31/verify2.test.ts` (the tester's, never edited here) ends with `expect(readFileSync("dist/chars.js")).toContain("../scripts/lint-chars.mjs")`: it pins the regression. A real fix turns that one assertion red. It is not kept green with a comment that happens to hold the string; it is reported to the tester, who owns the file.
- `allowJs` makes `tsc` follow imports of `.js` files that have no declaration file. Today the only one is `src/char-class.js`. `tsconfig.check.json` inherits it: test imports of `scripts/lint-chars.mjs` still resolve to `lint-chars.d.mts` (a declaration wins over the `.mjs`).
- T24 build copies copy the whole tree, so they get `src/char-class.js`; a copy made by file extension would miss it.
- `scripts/lint-chars.mjs` no longer runs when copied alone out of the repo (it needs `../src/char-class.js`). No test or script does that (checked by search).
- A stale `dist/` (built before the fix) keeps the old import: the guard reads the built files, and T29's `assertBuilt` refuses a `dist/` older than `src/*.ts` (it does not look at `.js` sources).
- Found, not changed here (reported): `src/facts.ts` reads `<dist>/../reference/facts.yaml` by default (`loadFacts()` in `cli/run.ts` and `session/manager.ts`), and `langium` is imported by the runtime but listed under `devDependencies`. The guard pins the first as a known path read; the second is reported.

## Proof
`npm run build`, `npm run lint`, and `npx vitest run --project process --project default tests/acceptance/T31 tests/acceptance/T30 tests/acceptance/T29 tests/acceptance/T28 tests/acceptance/T26 tests/acceptance/T24 tests/acceptance/T16 tests/acceptance/T12 tests/acceptance/T14 tests/acceptance/T17 tests/unit`. No `npm test`, no stress run, no live call. A separate tester verifies.

## MCPs used (round 3)
None.

## Round 3 red evidence (before the fix, at f379c1c, after `npm run build`)
- `npx vitest run --project process --project default tests/acceptance/T29`: `Test Files  2 failed (2)`, `Tests  63 failed | 67 passed (130)`; every failure is `ERR_MODULE_NOT_FOUND ... scripts/lint-chars.mjs imported from <copy>/dist/chars.js`.
- `npx vitest run --project process --project default tests/unit/dist-self-contained.test.ts tests/unit/chars.test.ts`: `Test Files  2 failed (2)`, `Tests  11 failed | 25 passed (36)`. Red: the `src/` and `dist/` import graphs (`src/chars.ts -> ../scripts/lint-chars.mjs`, `dist/chars.js` and `dist/chars.d.ts`), the three runs from the copy (check, load every module, the cleaner), the shared-definition tests (`src/char-class.js` does not exist; `scripts/` holds the list). Green already: the copy's contents, the bare-import list, the pinned path reads, and lint-versus-runtime parity (one function today, reached the wrong way round).
- `npm run lint` is red at this commit (`tsc` cannot find `src/char-class.js`); the fix commit makes it green.

## Round 3 result (the fix; no departure from the plan above)
- `npm run build`: exit 0, `Langium generator finished successfully`, no tsc output. `dist/char-class.js` and `dist/char-class.d.ts` are emitted; `dist/chars.js` imports `./char-class.js`.
- `npm run lint`: `Checked 387 files`, `lint-chars: 449 files clean`.
- The allowed vitest run (T31, T30, T29, T28, T26, T24, T16, T12, T14, T17 acceptance and all unit tests): `Test Files  1 failed | 110 passed (111)`, `Tests  1 failed | 1698 passed | 2 skipped (1701)`. T29 is green again (130 of 130).
- **The one red test is the assertion that pins the regression** (Risks, first item): `tests/acceptance/T31/verify2.test.ts` > "[missing] the package ships scripts/ ..." > `expect(readFileSync("dist/chars.js")).toContain("../scripts/lint-chars.mjs")`. Its first three assertions pass; the other two tests of that describe pass. The developer does not edit it and does not write the string into a comment to turn it green: the tester retires or inverts that line (for example `not.toContain`).
- Also run, outside the allowed set, because it is the lint script's own acceptance file: `tests/acceptance/T01/lint-chars.test.ts`, `Tests  32 passed (32)`.
