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
| `src/runtime/natives.ts` | `NativeContext {iteration: number[]}`; `NativeImpl = (self, args, ctx)`; `invoke(classIr, self, method, args, ctx?)`, ctx defaults to `{iteration: []}` (same shape as T13) |
| `src/std/natives.ts` | `questionId(self, iteration?)` = `<id>@[i,j]`; HumanGate prints `  Question id: <id>` before `Verdict:`; `GatePaused.questionId`; decision body names the id; TTY drop |
| `src/std/lines.ts` | `LineReader.drop()`: clears buffered bytes and synchronously drains `stream.read()` |
| `src/runtime/objects.ts` | `processStartTime(pid)`, `lockOwner()`; `makeLock` writes `lockOwner()`; `lockIsStale` checks host and start time |
| `src/runtime/exec.ts` | `snapshotTree(pid)`, `killTree(pid, snapshot?)`; `runCommand` snapshots on abort before the kill |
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
- Declarations (`let`, program params, `for` item, `fn` params, the `escalate (e)` name) whose name is an enum value: `ProgramError` naming the variable and `Enum.value`. Internal names (`round`, `lastError`) are not checked.
- `match` case label with a `.`: resolved like a qualified value (unknown is a `ProgramError`), then compared. Bare labels stay text.
### 2. `raisedAs`
- `raise K(msg)` with K outside `Rejected | CommandFailed | Raised`: `VisionError("Raised", "K: msg")` with `raisedAs = "K"`. Passed into `EscalationInput.raisedAs` and the handler's `e` (`{kind, message, raisedAs}` only when set). `asVision` keeps the field (same object).
### 3. Gate ids and TTY
- Interpreter passes `{iteration: []}` (T13 fills loop paths). HumanGate: `questionId(self, ctx?.iteration)`.
- TTY (`input.isTTY === true`): `lineReader(input).drop()` right before the question is printed; piped input keeps its buffer.
### 5. Locks
- `processStartTime(pid)`: Windows one PowerShell CIM query (`Win32_Process.CreationDate` as Unix ms); POSIX `ps -o lstart= -p`. Undefined when not found.
- `lockOwner()`: `{pid, createdAt, startedAt, host}`; own start time from `performance.timeOrigin` (no process spawn on every `new`).
- Stale: `host` set and not ours: never stale. Valid pid dead: stale. Live and `startedAt` parses and the OS start time differs by more than 2 s: stale (reused pid). Otherwise held. No pid: T23 grace rule.
### 6. Tree kill
- `snapshotTree(pid)`: one process list (Windows CIM `ProcessId, ParentProcessId, CreationDate`; POSIX `ps`), walked by parent pid; a child created before its parent is skipped (pid reuse cannot form a false edge or a cycle).
- `killTree(pid, snapshot?)`: snapshot first when missing, then `taskkill /T /F` on `pid` and each snapshot pid (POSIX: SIGKILL group and each).

## Risks
- PowerShell CIM costs about 1 s per call; only stale-lock checks and aborts pay it.
- A grandchild whose parent exited before the abort still survives (out of scope; job objects deferred).
- T13 edits the same `invoke` signature; shapes match so the merge is textual only.

## Proof
`tests/acceptance/T25/*`, plus T02, T11, T14, T18, T23 acceptance and the developer unit tests; build, lint, test result lines in the report.
