# plan.md — T25 Wave 6 research follow-ups
Task: T25 (wave 7). Branch `v0/T25-research-followups` (worktree `C:\git\.ultron-work\v0-T25`), from `v0-lang` at 12a021a plus the tester's commit 24736e4. Author: Developer subagent, 2026-11-25.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T25; `sdlc/v0/spec.md` decisions 34-41 and §3.2; `sdlc/v0/lessons.md`; `tests/acceptance/T25/README.md` (the API contract; developers never edit that folder).
MCPs used: none.

## Files
| File | Purpose |
|---|---|
| `src/language/vision.langium`, `sdlc/v0/spec.md` §3.2 | `Case` takes a qualified label: `value=CaseLabel`, `CaseLabel returns string: Name ('.' Name)?` (the IR keeps `value: string`, e.g. `"Verdict.approve"`). Spec block changed identically (T18 sync test). |
| `src/runtime/interpreter.ts` | qualified enum values (`access` on an unbound name that is an enum), qualified case labels, ambiguous bare names, variables that shadow an enum value; `raisedAs`; native ctx `{iteration: []}` on every native call |
| `src/runtime/values.ts` | `VisionError.raisedAs?: string` |
| `src/escalation/types.ts`, `src/escalation/doc.ts` | `EscalationInput.raisedAs?`; frontmatter `raisedAs` only when given; body line |
| `std/core.vis` | `doc Escalation` gains `raisedAs?: text`; new `doc DecisionDoc { verdict: Verdict  to?: text  comment: text }` |
| `src/runtime/natives.ts` | `NativeContext {iteration: number[]}`; `NativeImpl = (self, args, ctx)`; `invoke(classIr, self, method, args, ctx?)` (same shape as T13). Wave 7 merge: the interpreter always passes `{iteration}` (`[]` outside loops); a direct 4-arg call gives the impl `{}` (T13 helper proofs pin it) and natives read a missing path as `[]`. Gate calls set `Effect.question = questionId(..)`; T12's `gateQuestionId` calls `questionId`, so both give one string |
| `src/std/natives.ts` | `questionId(self, iteration?)` = `<id>@[i,j]`; HumanGate prints `  Question id: <id>` before `Verdict:`; `GatePaused.questionId`; decision body names the id; TTY drop |
| `src/std/lines.ts` | `LineReader.drop()`: clears buffered bytes and synchronously drains `stream.read()` |
| `src/runtime/objects.ts` | `processStartTime(pid)`, `lockOwner()`; `makeLock` writes `lockOwner()`; `lockIsStale` checks host and start time |
| `src/runtime/exec.ts` | `snapshotTree(pid)`, `killTree(pid, snapshot?)`; `runCommand` snapshots on abort before the kill |
| `src/runtime/procs.ts` (new; departure) | one OS process listing (pid, ppid, start ms) shared by objects.ts and exec.ts: `listProcesses`, `processStartTime`, `descendantsIn`, `SnapshotHelper`, `acquireSnapshotHelper`/`releaseSnapshotHelper` |
| `tests/unit/t25-*.test.ts` | developer unit tests (TDD) |

## Order
1. Commit this plan.
2. Failing unit tests, commit.
3. Implement items 2, 4 (small), then 1 (grammar + interpreter), 3, 5, 6. Run T02, T11, T14, T18, T23, T25 acceptance after each.
4. `npm run build`, `npm run lint`, `npm test`; commit (plan updated in the same commit if the code departs).

## Design
### 1. Enums
- `access` whose receiver is a `var` with no variable of that name: if the name is an enum, the member must be one of its values (else `ProgramError` naming `Enum.member`); the value is the member text. Not an enum: the existing unknown-name `ProgramError` (names the receiver). A variable of that name wins (normal member access).
- A bare `var` with no variable: the enums holding that value. One: its text. Two or more: `ProgramError` naming each `Enum.value`. None: unknown name.
- Declarations (`let`, program params, `for` item, `fn` params, the `escalate (e)` name) whose name is an enum value: `ProgramError` naming the variable and `Enum.value`. Round 2: a declaration named like an enum (`let Verdict = ..`) is a `ProgramError` too, at the declaration, so `Verdict.approve` can never mean a field. Internal names (`round`, `lastError`) are not checked.
- `match` case label with a `.`: resolved like a qualified value (unknown is a `ProgramError`), then compared. Bare labels stay text.
### 2. `raisedAs`
- `raise K(msg)` with K outside `Rejected | CommandFailed | Raised`: `VisionError("Raised", "K: msg")` with `raisedAs = "K"`. Passed into `EscalationInput.raisedAs` and the handler's `e` (`{kind, message, raisedAs}` only when set). `asVision` keeps the field (same object).
### 3. Gate ids and TTY
- Interpreter passes `{iteration: []}` (T13 fills loop paths). HumanGate: `questionId(self, ctx?.iteration)`.
- TTY (`input.isTTY === true`): `lineReader(input).drop()` right before the question is printed; piped input keeps its buffer.
### 5. Locks
- `processStartTime(pid)` (in `procs.ts`, re-exported by `objects.ts`): Windows `OpenProcess` + `GetProcessTimes` (C# through PowerShell `Add-Type`, script passed as `-EncodedCommand`); POSIX `ps -o lstart= -p`. Undefined when the pid is not alive.
- Departure: the plan said a CIM query. A cold CIM query took 2-3 s (WMI connection), which broke T11's 1 s exec-timeout test (the abort waits for the snapshot); the Toolhelp/`GetProcessTimes` helper takes about 0.4 s. It reads the same kernel creation time CIM reports.
- `lockOwner()`: `{pid, createdAt, startedAt, host}`; own start time from `Date.now() - process.uptime()` at load (process-wide even in worker threads; no process spawn on every `new`). A lock held by this pid is compared with that value directly, with no OS query.
- Stale: `host` set and not ours: never stale. Valid pid dead: stale. Live and `startedAt` parses and the OS start time differs by more than 2 s: stale (reused pid). Otherwise held. No pid: T23 grace rule.
### 6. Tree kill
- `snapshotTree(pid)`: one process list (Windows a Toolhelp32 snapshot, point in time; POSIX `ps -A`), walked by parent pid; a child created before its parent is skipped (pid reuse cannot form a false edge or a cycle).
- `killTree(pid, snapshot?)`: snapshot first when missing, then one `taskkill /T /F /PID <pid> /PID <each snapshot pid>` (POSIX: SIGKILL group and each).
- Departure (`runCommand`, Windows): a snapshot taken by a fresh PowerShell at abort time took 0.4 s idle and 5-9 s under the full test load, so T11's exec-timeout tests (1 s timeout, 2.9 s budget, no late write) failed. `runCommand` uses a `SnapshotHelper`: it loads the C# helper and waits on stdin, so the abort-time snapshot takes milliseconds. Round 2 (tester measured about 80 MB per helper): only commands with an abort signal use one; there is one helper per process, started lazily, shared by all commands (one listing per stdin line; concurrent takes share a listing), closed 2 s after the last command ends, and unref'd (child and pipes) so it never keeps the process alive. It dies with the process (stdin closes, its read loop ends), also on a crash. If the helper is not ready yet when the abort fires (a very short timeout or a busy machine), the kill does not wait: it falls back to `taskkill /T` alone (T23 behaviour). POSIX takes the `ps` snapshot directly.

## Risks
- `runCommand` on Windows runs at most one extra PowerShell process (about 80 MB) while abortable commands run, plus 2 s; an abort before it is ready gets no snapshot.
- The Windows process helper costs about 0.4 s per call (PowerShell start plus an `Add-Type` compile); only stale-lock checks of other pids and aborts pay it. Under heavy load an abort may take longer than T11's 2.9 s budget.
- Snapshot pids could be reused between the snapshot and the kill (sub-second window).
- `helpers-proof.test.ts` "the qualified match case labels do not parse yet" asserts today's grammar fails; it cannot stay green once the grammar takes qualified labels (reported to the orchestrator; the folder is the tester's).
- A grandchild whose parent exited before the abort still survives (out of scope; job objects deferred).
- T13 edits the same `invoke` signature; shapes match so the merge is textual only.

## Proof
`tests/acceptance/T25/*`, plus T02, T11, T14, T18, T23 acceptance and the developer unit tests; build, lint, test result lines in the report.
