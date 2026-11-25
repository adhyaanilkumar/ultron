# plan.md — T12 Journal + resume
Task: T12 (wave 7). Branch `v0/T12-journal` from `v0-lang` (12a021a) + tester commit 5086986. Author: Build subagent (developer), 2026-11-25.
Reads: `sdlc/v0/tasks.md` T12, `sdlc/v0/spec.md` §4, §4.1, §5.2–5.5, §6.2 Journal row, decisions 1–41 (29, 34, 36, 37); `sdlc/v0/lessons.md`; `tests/acceptance/T12/README.md` (the API contract; developers never edit that folder).
MCPs used: none.

## Design
All journal logic lives in `src/runtime/journal.ts`. The interpreter gets one optional hook, so T13 (also editing `interpreter.ts` this wave) merges cleanly.

### Interpreter hook (small)
`RunProgramOptions.effects?: EffectHook`, with `EffectHook.run(effect, live) → Promise<unknown>` and
`Effect = {kind: new|call|native|exec|escalate, key, object?, args, iteration?, question?}`.
The interpreter wraps the five effects in `this.effect(e, live)`; without a hook it just calls `live()` (T11 behaviour unchanged):
- `new`: key = class after bind; args = `{args, factory?, id?}`; live returns the T09 `ObjectRef`.
- `call` (prompt method): key `<Class>.<method>`, object id, args = call data; live is the existing session call (session id save included).
- `native`: same key/object/args; live is `natives.invoke`.
- `exec`: key `exec`, args = exec's named args; live is `execRequest` + `spawnExec`.
- `escalate`: key `<EscalatorClass>.escalate`, object id, args = the `EscalationInput`; live calls the escalator.
Replayed errors are re-wrapped with the same call site (`asVision(err, site)`), so `lastError` and Escalation inputs match a live run. `iteration` is left unset (T13 fills it; the journal uses `[]`); `question` is left unset (T25 may fill it; the journal otherwise computes `<objectId>@[<iteration joined by ",">]` (for example `g1@[0,2]`, `g1@[]` outside loops; format shared with T13 and T25) for `approve` on a class that implements `Gate`).

### Journal (`journal.ts`)
- `startRun`: check `RUN_ID` (or generate `<UTC stamp>-<hex>`), `mkdir` `.ultron/runs/<id>` non-recursively (`EEXIST` → `exists`), take the run lock, write `run.json` (status `running`) and an empty `journal.jsonl`, run.
- `resumeRun`: check id → `unknown-run` (no `run.json`) → `finished` → lock (`busy`) → re-read `run.json` under the lock → `program-changed` (paused/running and `programHash` differs; failed runs accept a change, decision 36) → `readJournal` (`corrupt`) → run with args from `run.json`.
- `programHash` = sha256 of canonical JSON `{program, classes, enums, binds}`.
- Lock: `<runDir>/run.lock/` made with `mkdirSync` (atomic, so two resumes in one process race fairly) plus `owner.json {pid, createdAt}`; a lock whose pid is gone is stale (T09/T23 `lockIsStale`) and is taken over once, by renaming it away first (atomic, lesson T23-tester-1). Released in `finally`.
- Hook: per iteration path a cursor over the non-fatal entries of that path. A recorded entry is matched: kind/key/object/question (else `diverged`), then `inputHash` (else `input-changed`), then the output is checked (`call`/`native` against the method's output schema; `new` names the entry's class and a safe id whose `object.json` has that class, the handle takes that file's `sessionId`; exec and escalation outputs have their shape) else `corrupt`. A recorded catchable error is thrown again as the same `VisionError`. Past the recorded entries the effect runs live and one line is appended.
- What is written: every completed effect (output) and every catchable failure (error). `UsageLimit` and `GatePaused` write nothing (the gate's question id goes to `run.json.pending`). A fatal kind on an effect writes an error line; a fatal error outside any effect writes a `fault` line. Fatal lines are skipped by replay.
- Crash-safe append: open, write one line + LF, `fsync`, close. Torn last line (no final LF) is dropped by `readJournal` and truncated away at the first append. Nothing is written to the journal or `run.json` until the run goes live (first append) or ends, so a refusal during replay changes nothing.
- A refusal raised inside the interpreter travels as an `Internal` error whose cause is the `RunError`; the runner finds it in the cause chain and rejects with it.
- Outcome: finished (exit 3 with escalations, else 0), paused (UsageLimit or GatePaused: 75), failed (1). A finished program that left recorded entries unused is `diverged`.
- Round 2 (tester round 1): a catchable error that no `try` caught and that ended the run is recorded, and its seq goes into `run.json.skip` (kept across resumes). Replay skips those seqs, so resume retries that effect live (decision 36). Errors a `try` caught still replay as recorded. Round 3: `skip` is never trusted. On resume each seq is checked against the journal: it must name a catchable error line (not a success, not fatal, not unknown) that no `try` caught, meaning it is the last line in its iteration path or the very next line there retries the same effect (same kind, key, object, input hash). Anything else is `corrupt`, and nothing runs.
- Round 2: a crash can lose the line of a completed `new`. On resume, a live `new ... as "<id>"` whose object folder was created by this run (object.json `createdAt` >= run.json `createdAt`) is adopted when object.json matches the class, `classHash`, args and chosen constructor (round 3: and `createdByRun` equals the resuming run id; T09's `newObject` takes an `extra` option and the interpreter an `objectStamp` option, so `createdByRun` is in the first object.json write, next to every T09/T11/T23 field); a `new` line is written and no constructor session runs. A mismatch is `diverged`, naming the object. A folder marked `failed`, or a prompted constructor that never finished (no session id; marked `failed` first), goes to `newObject`, which moves it to `.failed/` (decision 29). An existing object with another or no `createdByRun` is `diverged` (round 3).

## Files
| File | Purpose |
|---|---|
| `src/runtime/interpreter.ts` | `Effect`, `EffectHook`, `effects` option, five `this.effect(..)` wraps |
| `src/runtime/journal.ts` | `startRun`, `resumeRun`, `readJournal`, `RunError`, hook, lock, run.json |
| `src/runtime/index.ts` | re-exports |
| `src/runtime/objects.ts` | round 3: `NewObjectOptions.extra` (extra object.json fields, core fields win) |
| `tests/unit/journal.test.ts` | developer unit tests (hash, readJournal edge cases, hook without journal, question ids) |

## Order
1. This plan (commit).
2. Failing unit tests in `tests/unit/journal.test.ts` (commit).
3. Interpreter hook, then `journal.ts` (commit); build, lint, test.

## Risks
- T13 merge: both edit `interpreter.ts`. Kept to a few wrapped call sites; T13 sets `Effect.iteration`.
- T25 gate ids: journal computes a fallback id; T25 can pass `Effect.question` instead with no journal change.
- At-least-once: an effect that completed but whose line was not written (crash between) is redone on resume.
- Windows: `renameSync` over `run.json` can hit EPERM while another process reads it; retried briefly.

## Proof
`npm run build`, `npm run lint`, `npm test` (all 78 T12 acceptance tests and every earlier test).
