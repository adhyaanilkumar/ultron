# T12 acceptance tests: journal + resume

Written by the independent tester before any implementation exists. Developers never edit files in this
folder. Spec refs: 4.1 (journal iteration index), 4.2, 5.1 (`runtime/journal`), 5.2, 5.3 (usage limit), 5.5
(exit codes, `ultron resume`), 6.2 (Journal/resume row), decisions 16, 29, 33, 34, 36, 37.

## API contract (implement to this)

### Module `src/runtime/journal.ts` (library API; T16's CLI calls it, no CLI code here)

```ts
import type { RunProgramOptions } from "./interpreter.js";
import type { EscalationResult } from "../escalation/index.js";

/** startRun: T11's options without runDir (derived from runId). */
export interface RunOptions extends Omit<RunProgramOptions, "runDir"> {
  runId?: string;               // default: a fresh unique id; must match RUN_ID below
}
/** resumeRun: args come from run.json, never from the caller. */
export interface ResumeOptions extends Omit<RunProgramOptions, "runDir" | "args"> {
  runId: string;
}
export interface RunOutcome {
  runId: string;
  runDir: string;               // <root>/.ultron/runs/<runId>
  status: "finished" | "paused" | "failed";
  exitCode: 0 | 1 | 3 | 75;     // 0 finished, 3 finished with escalations, 1 failed, 75 paused (spec 5.5)
  value?: unknown;              // the program's return value (finished only)
  escalations: EscalationResult[];   // replayed ones included
  error?: Error;                // paused: the UsageLimit / GatePaused cause; failed: the error (has `kind`)
  replayed: number;             // journal entries replayed this time (0 for startRun)
  recorded: number;             // entries appended this time
}
export class RunError extends Error {     // name "RunError"
  readonly code: "bad-run-id" | "exists" | "unknown-run" | "finished" | "busy" | "corrupt"
               | "program-changed" | "diverged" | "input-changed";
}
export function startRun(o: RunOptions): Promise<RunOutcome>;
export function resumeRun(o: ResumeOptions): Promise<RunOutcome>;
/** Parses journal.jsonl: drops a torn last line, throws RunError("corrupt") on any other bad line. */
export function readJournal(runDir: string): JournalEntry[];
```

Program outcomes (finished, paused, failed) **resolve**. Refusals **reject** with `RunError`, and a refusal
changes nothing: `journal.jsonl` stays byte-identical, no driver request, native, exec or escalation happens,
and `run.json` keeps its status.

### Run dir layout: `<root>/.ultron/runs/<runId>/`

| Path | What |
|---|---|
| `run.json` | `{v: 1, runId, program, programHash, args, status, createdAt, updatedAt, exitCode?, pending?}`. `status`: `running` / `paused` / `finished` / `failed`. Written before the first effect. `pending`: gate question ids still waiting (decision 37), set when a gate pauses |
| `journal.jsonl` | one JSON object per line, UTF-8, no BOM, LF; append-only (a resume appends after the existing bytes) |
| `exec/`, `escalations/`, `transcripts/` | as T11/T15/T10 |
| anything else (locks) | implementer's choice |

`RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/`. Any other id is `bad-run-id` and nothing is created or read.

### Journal line (`JournalEntry`)

```ts
interface JournalEntry {
  v: 1;
  seq: number;              // 1, 2, 3 ... +1 per line, journal-wide append order (never reused)
  iteration: number[];      // [] outside `parallel for`; T13 sets [i] (0-based), nested [i, j]
  kind: "new" | "call" | "native" | "exec" | "escalate" | "fault";
  key: string;              // new: class built (after bind); call/native: "<Class>.<method>";
                            // exec: "exec"; escalate: "<EscalatorClass>.escalate"; fault: the fatal kind
  object?: string;          // object id for call / native / escalate
  inputHash?: string;       // "sha256:" + 64 lowercase hex of canonical JSON {kind, key, object, args};
                            // never seq, time or iteration: equal inputs give equal hashes. Optional on fault
  question?: string;        // gate question id (decision 37) on a Gate `approve` entry, as T25 exposes it
                            // (gate object + iteration path); stable across pause and resume
  output?: unknown;         // what the effect gave the program (JSON). new: {class, id}
  error?: { kind: string; message: string; errors: string[] };   // exactly one of output / error
  at: string;               // ISO time
}
```

Guard decisions (spec 4.2) are not journal lines; put them elsewhere (out of T12 scope).

What gets a line:
- Every effect that completes: `new`, prompt-method `call`, `native` (gates included), `exec`, `escalate`.
- A catchable failure (`ContractViolation`, `MaxTurns`, ...) is an `error` line and is **replayed as the same
  throw** (same kind, same message, so `lastError` and later input hashes match).
- `UsageLimit` and a gate pause (`GatePaused`) write **no** line: that effect is the first unrecorded one.
- A fatal program bug (`ProgramError`, `LimitExceeded`, `Internal`; decision 36) writes a line: on the effect
  it hit (`error` with the fatal kind) or, if no effect was running, a `fault` line. Fatal lines are history
  only: **replay skips them**, so resume reruns that step live.

### Replay rules
1. The n-th effect issued within iteration path P matches the n-th non-fatal entry with path P (seq order).
2. Compare `kind`, `key`, `object` and, on gate entries, `question` first (mismatch: `diverged`), then `inputHash` (mismatch: `input-changed`).
   The error names the seq and key. Nothing stale is handed to the program.
3. A replayed value is checked like a live one: call/native output against the method's output contract;
   `new` output must name the entry's class and a safe id whose `object.json` exists with that class. Else
   `corrupt`. `new` on replay never creates or reconstructs; the handle gets the object's current sessionId
   from `object.json`. Replayed exec never runs; replayed natives and escalators are never called.
4. After the last recorded entry, the run goes live and appends from the next seq.
5. Only a last line without its final LF is a torn write: it is dropped (even if it parses) and redone live.
   Any other bad line (not JSON, wrong field types, unknown kind, seq gap, duplicate or out of order) is
   `corrupt`, naming the line.

### Resume rules
- `unknown-run`: no run dir/run.json. `finished`: status finished. `busy`: another start/resume of this run is
  in progress (in this or another process); exactly one wins. `exists`: startRun with a used runId.
- Resumable: `paused`, `failed`, and `running` when no live run holds it (a crash).
- **Source changes** (`programHash` covers program IR, classes, enums and binds):
  - `failed` run (decision 36): a changed program is accepted. Replay rules 1-2 decide: a change that alters
    any effect before the failure point is refused (`diverged` / `input-changed`); a fix at or after the
    failed statement replays 1..N-1 with zero driver calls and goes live. run.json takes the new programHash.
  - `paused` or `running` run: any change is `program-changed` (a pause is not a bug; do not swap code
    under a waiting run). A recompile of identical source is not a change.
- Gates (decision 37): a paused gate's question id goes into `run.json.pending`; on resume the gate asks again
  (a new answer) and its entry records the same `question`. An answered gate is replayed, never re-asked.

## Files

| File | Covers |
|---|---|
| `journal.test.ts` | journal.jsonl shape, run.json, input hash, outcomes, readJournal |
| `resume.test.ts` | replay with zero driver calls, usage limit exit 75, gates, exec/new/native/escalate replay, errors replayed, crash, fatal bug then fixed code (36), question ids (37) |
| `adversarial.test.ts` | torn/corrupt lines, tampering, program change, unknown/finished/bad id, concurrency |
| `helpers-proof.test.ts` | proves the helpers and fixtures on T11 code (passes before T12 exists) |
