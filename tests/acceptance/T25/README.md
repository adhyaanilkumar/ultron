# T25 acceptance tests: wave 6 research follow-ups

The independent tester wrote these in round 0, red first, from `sdlc/v0/tasks.md` T25 and `sdlc/v0/spec.md`
decisions 34, 35, 37, 38, 39 and 41. Developers never edit this folder. All T11, T14 and T23 tests must stay
green. When a module or export does not exist yet, the tests load it by file URL (`helpers.ts` `exported`).

## API contract (implement to this)

### 1. Qualified enum values (decision 38): `src/runtime/interpreter.ts` (and the grammar's `Case` rule)
- `Verdict.approve` evaluates to the text `"approve"` anywhere an expression goes: `let`, args (method, native,
  fn, object literal), `match` subject, comparisons. It parses today as member access on the name `Verdict`.
- A `match` case label may be qualified: `Verdict.approve => { .. }`. The grammar's `Case` rule must take it
  (today it fails to parse). A qualified label or value that names no value of that enum (`Verdict.nope`)
  is a `ProgramError` naming `Verdict.nope`. `Nope.approve` (no enum, no variable) is a `ProgramError` too.
- A bare name that is ambiguous is a `ProgramError` (kind `ProgramError`, fatal) whose message names both
  meanings:
  - two enums share the value: the message holds `Verdict.approve` and `Choice.approve`. It fails before
    the call that would have used it.
  - a variable (`let`, program param, `for` item) has an enum value's name: the message holds the qualified
    value (`Tone.formal`) and says it is a variable. The run may fail at the declaration or at the read.
- A qualified name is never ambiguous. A bare name that only one enum has still works (T11).
- Bare `match` case labels are compared as text. Their ambiguity is not pinned here.

### 2. `raisedAs` (decisions 34, 39)
- `raise K(msg)` where K is not `Rejected`, `CommandFailed` or `Raised` gives a `VisionError` with
  `kind: "Raised"` and `raisedAs: "K"` (its own field). The message still holds `msg`.
- The 3 allowed kinds are kept as is and have no `raisedAs`. `raise Raised(..)` has none either.
- In `try … escalate`: `EscalationInput.raisedAs?: string` (`src/escalation/types.ts`) is set, and the
  handler's `e` is `{kind, message, raisedAs}`. `raisedAs` is present only when the raise was mapped.
- `writeEscalationDoc` writes the frontmatter key `raisedAs` only when it is given. `doc Escalation` in
  `std/core.ult` gets `raisedAs?: text`.

### 3. Gate question ids and TTY input (decision 37; format shared with T13 and T12)
- Native call context: `NativeRegistry.invoke(classIr, self, method, args, ctx?)` passes `ctx` to the impl as
  its 3rd arg: `NativeImpl = (self, args, ctx) => ..`, where `ctx = { iteration: number[] }`. The interpreter
  passes a ctx to every native call, with `iteration: []` outside loops. T13 fills the loop path.
- `export function questionId(self: {class: string; id: string}, iteration?: number[]): string` in
  `src/std/natives.ts`. The id is `<gateObjectId>@[<iteration joined by ",">]`, for example `owner@[0,2]`,
  `g1@[0]` or `owner@[]`. It is stable for the same object and path. A missing ctx gives `@[]`.
- HumanGate prints the id with each question (before the `Verdict:` line). `GatePaused.questionId` holds it,
  so T12 can journal it (its `question` field). The decision file's body names it. The frontmatter stays
  exactly the Decision (T14).
- **TTY:** when `input.isTTY === true`, everything already buffered when the question is printed is dropped
  synchronously, before or while the prompt is written. That covers the stream and the shared line reader,
  so leftovers from an earlier question are dropped too. Lines that arrive after the `Verdict:` line are
  read. With nothing new typed, the gate waits.
- **Piped** input (no `isTTY`) keeps its buffer, as in T14.

### 4. `doc DecisionDoc` (decision 35): `std/core.ult`
- `doc DecisionDoc { verdict: Verdict  to?: text  comment: text }`, closed (T04). `Decision` stays a `type`.
- Every file a HumanGate writes validates against `schemas.docs.DecisionDoc`. T08's `createDocValidator` with
  `{[file]: {kind: "doc", schema: DecisionDoc}}` allows a gate-written file. It refuses a bad verdict, an extra
  key and a breaking Edit.

### 5. Lock owner start time and host (decision 41): `src/runtime/objects.ts`
- `export function processStartTime(pid: number): Promise<number | undefined>` gives the OS start time in ms
  since the epoch, within 2 s of the OS value (the tests use PowerShell CIM `Win32_Process.CreationDate`). A
  dead pid gives `undefined`.
- `export function lockOwner(): Promise<{pid, createdAt, startedAt, host}>`: `startedAt` is an ISO time of
  this process's start, and `host` is `os.hostname()`. `new` writes exactly this as `owner.json`. The lock only
  lives inside `claim`, so the tests cannot catch a real one and check `lockOwner()` instead.
- Reclaim only when the owner is gone:
  - same host and a dead pid: reclaim (T23).
  - same host, a live pid, and `startedAt` more than 2 s off its real start time: a reused pid, so
    reclaim at once (no grace).
  - a live pid with a matching, missing or unreadable `startedAt`: `exists` (fail closed; T23).
  - `host` set and not this host: `exists`, whatever the pid. Never reclaimed by pid alone.
  - no `host` (a T23-era lock): treated as this host, so the T23 tests keep passing.

### 6. Tree kill snapshot (decision 41): `src/runtime/exec.ts`
- `export function snapshotTree(pid: number): Promise<number[]>` lists every live descendant of `pid`, by
  parent pid, at call time. It does not include `pid`, and it is `[]` for a pid with no children.
- `killTree(pid, snapshot?)` kills `pid`'s tree and every pid in `snapshot`. With no snapshot it takes one
  first. `runCommand` takes the snapshot when the abort fires, before `taskkill`.
- **In scope:** a grandchild whose parent exits after the snapshot (for example during the kill) is still
  killed. `helpers-proof` shows that plain `taskkill /T` misses it on this machine.
- **Out of scope:** a parent that exited *before* the abort. A snapshot at abort time cannot link that
  orphan to the tree. Windows needs a job object for this, which stays deferred. T23's `round1-verify`
  advisory test (orphan survives) stays as is.

## Files
| File | Covers |
|---|---|
| `enums.test.ts` | item 1 |
| `raised-as.test.ts` | item 2 |
| `gate-id.test.ts` | item 3 (ids, ctx, TTY, piped) |
| `decision-doc.test.ts` | item 4 |
| `locks.test.ts` | item 5 |
| `tree-kill.test.ts` | item 6 (real processes, T23's `tree.mjs`) |
| `helpers.ts`, `programs.ts`, `helpers-proof.test.ts` | helpers, programs, and proofs against today's code (these pass now) |

## Round 0 proof (tester, 2026-11-25)
`helpers-proof` passes: the programs compile, the Windows `taskkill /T` gap is real, and `osStartTime` is right.
A throwaway stub (a CIM parent-pid snapshot, then a kill for each pid) killed the orphaned grandchild. It was
not committed.
