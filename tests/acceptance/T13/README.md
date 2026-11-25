# T13 acceptance tests: `parallel for` + write claims

Written by the independent tester (round 0, red first) from `sdlc/v0/tasks.md` T13 and `sdlc/v0/spec.md`
§4.1, §4.2, §6.2 (`parallel for` row) and decisions 17, 34 and 37. Developers never edit this folder.

## API contract (implement to this)

```ts
// src/guard/index.ts (the table may live in its own file; it must be exported from here)
export class WriteClaims {
  constructor();
  /** Number of claimed files. */
  get size(): number;
  /**
   * A `parallel for` ended. `parent` is the iteration path that holds the loop ([] = top level).
   * Claims held by descendants of `parent` pass up to `parent`; at top level ([]) they are dropped.
   */
  endLoop(parent: readonly number[]): void;
}
export class WriteConflict extends Error { readonly kind: "WriteConflict" }

export interface GuardContext {      // existing fields, plus:
  claims?: WriteClaims;              // shared by every guard of one run
  iteration?: readonly number[];     // the iteration path of the call; no path = outside any parallel for
}
export interface JournalEntry {      // existing fields, plus:
  iteration?: number[];              // set whenever the guard has an iteration path
}
// Guard.check() throws WriteConflict when any write in this call was denied for a claim.

// src/session: SessionManagerOptions.claims?: WriteClaims;  SessionCall.iteration?: number[]
// A call whose guard denied a write for a claim rejects with kind "WriteConflict", even if the agent
// then answered with valid output.

// src/runtime/interpreter.ts: RunProgramOptions.claims?: WriteClaims (the same object as the manager's)
// src/runtime/natives.ts: NativeImpl = (self, args, ctx?: { iteration?: number[] }) => unknown;
//   the interpreter passes ctx to natives.invoke(classIr, self, method, args, ctx) and on to the impl.

// src/escalation/types.ts: ERROR_KINDS gains "WriteConflict"; std/core.vis enum ErrorKind too (same order).
```

## Behaviour the tests pin

- **Cap**: at most `max` iterations at once, default 3; iterations start in collection order; the next one
  starts when one ends. Each loop has its own cap (nested 2 x 2 = 4 in flight).
- **One object, one session**: calls on the same object from parallel iterations take turns (never two
  sessions in flight for one object); later calls resume the first call's session; `object.json` keeps
  every T09/T23 field and the current `sessionId`.
- **Errors** (the spec does not say what an uncaught iteration error does; this is the tester's choice):
  no iteration is dropped or cancelled. After every iteration has ended, the loop raises the error of the
  lowest-index failed iteration, kind kept, so an outer `try` catches it once. A `try` inside an iteration
  retries only that iteration; `round`/`lastError` are per iteration; a `raise` is blamed on the object its
  own iteration called last.
- **Write claims**: only workspace writes (Write, Edit, NotebookEdit) that the policy allows claim a file,
  keyed by the guard's canonical path (case, trailing dots and spaces on Windows, `..`, `/` vs `\`,
  relative paths and junctions all map to one key). Reads are never blocked. A write is allowed when the
  holder is the same iteration, an ancestor or a descendant; otherwise it is denied with a reason that
  contains `WriteConflict`. Claims last until the loop ends, also after the claiming iteration failed;
  an inner loop's claims pass up to its outer iteration; the outermost loop's end releases them all (also
  when the loop failed, so a `try` round 2 can rewrite the file). No iteration path: no claim.
- **Iteration path**: `[i]` (0-based index in the list as it was when the loop started), `[i, j]` nested.
  It reaches `SessionCall.iteration`, the guard journal entries, and `ctx.iteration` of native calls.
  Outside any `parallel for` there is no path (`undefined` or `[]`).
- **Gate ids (decision 37)**: a gate builds its question id from the gate object and `ctx.iteration`; the
  tests use a stub gate (`<id>@<JSON path>`) and require `g1@[0]`, `g1@[1]`, `g1@[2]` whatever the
  completion order, the same ids on a second run, and `[i, j]` when nested. T25 builds the real id.
- **HumanGate**: three iterations reach their gates in parallel; T14's queue prints one question at a time,
  FIFO; each iteration gets its own answer.
- **Adversarial**: `max: 0`, negative, fractional, NaN, Infinity, a string, null, and a max above
  `Number.MAX_SAFE_INTEGER` are refused with `ProgramError` naming `max` before any iteration runs (the
  compiler accepts 0 and 1e20 today, so the interpreter must check). A huge safe max (1e6,
  `MAX_SAFE_INTEGER`) runs all items at once and finishes. An empty list runs nothing. Reassigning the
  collection variable in the body, or changing the caller's args array, does not change the iterations.
  Duplicate items are separate iterations.

## Assumptions about parallel tasks

- **T12 (journal)**: its entries carry `iteration?: number[]`. These tests check the path where T13 owns it
  (SessionCall, guard journal, native ctx); T12 reads it from the same interpreter context. Checking
  T12's own `journal.jsonl` lines is left to the wave 7 integration.
- **T25 (gates)**: reads `ctx.iteration` in `HumanGate.approve` for the question id.

## Method

Timing is deterministic: calls are held on explicit promises (`Held` natives, `GatedDriver` around
`FakeDriver`, `RecordingRunner`) and released by the test; waiting is a bounded number of event-loop
turns, never a sleep. Modules that T13 changes are loaded by file URL (`loadClaims`, `loadInterpreter`).
`helpers-proof.test.ts` proves every helper, program and path fixture against the current code.

## Red-first state (round 0)

Every test except `helpers-proof.test.ts` and the `(max: 1)` regression guard fails: claim tests at
`WriteClaims` not exported; loop tests because only one iteration runs at a time; iteration tests because
no path reaches calls or natives; `max` tests because bad values are not refused.
