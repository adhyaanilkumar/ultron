# plan.md — T14 Gates
Task: T14 (wave 6), round 1. Branch `v0/T14-gates` (worktree `C:\git\.ultron-work\v0-T14`), from `v0-lang` at 1c8ec1d plus the tester's commit 06aa844. Author: Developer subagent, 2026-11-25.
Reads: `sdlc/v0/tasks.md` T14; `sdlc/v0/spec.md` §3.3, §3.5, §4 (Gates, Native methods, Errors rows), §5.5 (exit 75), §6.2 Gates row, decisions 1-33; `sdlc/v0/lessons.md` (T14-tester-1: one buffered reader per stream); `tests/acceptance/T14/README.md` (the API contract; never edited by the developer).

## Files
| File | Purpose |
|---|---|
| `std/core.vis` | `Verdict`, `ErrorKind` (exactly T15's `ERROR_KINDS`), `Doc`, `Decision` (a `type`), `EscalationRound`, `Escalation` (doc, matches `writeEscalationDoc` + `issue?`), `interface Gate`, `HumanGate` and `AutoGate` with `native approve` and prompt-less constructors |
| `src/std/natives.ts` | `EXIT_PAUSED`, `GatePaused`, `GateOptions`, `registerGates(registry, options)`; HumanGate and AutoGate implementations |
| `src/std/lines.ts` | `LineReader`: one buffered line reader per input stream (WeakMap), paused mode (`readable` + `read()`), never left flowing |
| `src/std/queue.ts` | Round 2: `QuestionQueue`, one FIFO queue per input stream (WeakMap), so concurrent HumanGate calls (`parallel for`) ask one at a time |
| `src/std/text.ts` | `cleanText` (drops every code point lint-chars forbids, keeps TAB), `hasBadChars`, YAML double-quoted emitter that never writes `\u` escape text |
| `tests/unit/std-core.test.ts`, `tests/unit/std-lines.test.ts`, `tests/unit/std-text.test.ts`, `tests/unit/std-gates.test.ts`, `tests/unit/std-queue.test.ts` | Developer unit tests (TDD), including `ErrorKind` == `ERROR_KINDS` (T15) and T10's `SessionError` kinds |

## Design
- HumanGate, per call:
  1. Already-aborted `signal`: reject `GatePaused` at once, read nothing.
  2. Print (cleaned of control, bidi and invisible characters) the gate name, the subject ref and its file path, the `ask` if given, and the four verdict words plus `quit`.
  3. Read lines from the shared `LineReader` for this stream. Verdict line: trimmed, case-insensitive exact match; a line with any bad character is never a verdict. `quit`/`q` pauses. Anything else: print a short re-ask and read again.
  4. `sendBack`: the next non-empty, clean line is `to` (EOF there pauses). Then one line is the comment (EOF: `""`), cleaned (bad characters dropped, tab kept).
  5. Write `<gate dir>/public/decisions/decision-<time>-<hex>.md` (flag `wx`): frontmatter written by hand as double-quoted YAML (backslash as `\x5C`, so no `\u` text), body naming the cleaned subject. Then return `{verdict, comment}` (+ `to` for sendBack).
  6. EOF before a verdict, `quit`, or `signal` abort: reject `GatePaused` (exitCode 75, `subject`, `ask`); no doc. No timeout of its own.
- Round 2 (tester `round1-verify.test.ts`): `HumanGate.approve` first takes its turn in the stream's `QuestionQueue` (FIFO); only the call holding the turn prints and reads, so typed-ahead answers go to questions in order and prompts never interleave. A pause (quit, EOF, abort, stdin error) releases the turn with `paused`: every queued call is refused with `GatePaused` without printing or reading, and unread lines stay in the shared reader for the next call (resume). An abort while queued pauses that call only. A later call after a pause works normally.
- No line-size cap (advisory, declined): the round-0 test needs a 200,000-char comment and the round-1 advisory test keeps an 8 MB comment whole, so a 64 KB cap would fail both. The reader joins parts only at LF, so memory is linear in the line.
- `LineReader`: keeps leftover bytes per stream across calls (WeakMap), splits on LF (strips one CR), decodes each line as UTF-8 (invalid bytes become U+FFFD, a bad character). It attaches `readable`/`end`/`error` only while waiting, removes them after each line and calls `pause()`, so `readableFlowing` is never `true` and stdin can let the process exit. EOF is remembered (`readableEnded` checked too), so a reader made after `end` never hangs.
- AutoGate:
  - `object.json` `args.verdict` set: must be a Verdict, else throw (never returned).
  - Otherwise resolve `vis://<Class>/<id>/<access>/<path>`: class in `options.classes` (package-qualified name must match the package), object dir with `object.json` whose `class` matches, a state field with that access and exact path, a real regular file (no link; realpath under the object's real dir). Doc type: `parseState("doc")` (T08: aliases, anchors, duplicate keys refused) + Ajv (allErrors) on `schemas.docs[type]`; struct: `parseState("json")` + `schemas.types[type]`; markdown/text: exists and not blank. An empty doc template (`{}` frontmatter, blank body) is `changes`. Anything that cannot be checked is `changes` with the reason. Comments are cleaned. Never reads stdin, prints or starts a session.
- Natives are registered under the class that defines them (`HumanGate`, `AutoGate`); the registry checks args and the Decision result.
- No git, Bash, network or TTY reads in `src/std/`; tests always inject streams.

## Order
1. Commit this plan.
2. Commit failing unit tests.
3. Implement until unit and acceptance tests pass; build, lint, test; commit.

## Proof
`npm run build`, `npm run lint`, `npm test` (all of `tests/acceptance/T14/` included).

## MCPs used
None.

## Risks
- A configured `AutoGate(verdict: sendBack)` returns sendBack without `to` (the contract has no `to` arg).
- The per-stream buffer is in-process memory: a single line with no LF is buffered whole (no size cap, see Design).
- A pause of one queued gate pauses all calls queued on that stdin, including ones in other `parallel for` iterations; resume re-asks each.
- `Escalator`/`FileEscalator`/`JiraEscalator` declarations (spec 5.1) are not in `core.vis` yet; T11/T15 own their Vision shape.
