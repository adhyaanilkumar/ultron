# plan.md — T27 Wave gate shows escalations; `changes` re-runs them
Task: T27 (wave 9, spec decision 51; supersedes 47). Branch `v0/T27-wave-gate` (worktree `C:\git\.ultron-work\v0-T27`), from `v0-lang` at 607025a plus the tester's commit fc97be8. Author: Developer subagent, 2026-11-25.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T27; `sdlc/v0/spec.md` §3.6, §4, §5.5, decisions 34-51; `sdlc/v0/lessons.md`; `tests/acceptance/T27/README.md` (the contract; never edited by the developer).

## What the language cannot say today (why `src/` changes at all)
The wave loop is written in Vision (`examples/sdlc/sdlc.vis`). Four things it needs are not expressible in V0:
1. **Which escalation a `try` filed.** The handler's `e` has only `kind`, `message` (and `raisedAs`). The gate must name `E<n>`, so `e` also gets the escalation's `id` and `path` (and `issue` once filed). Interpreter, 3 lines.
2. **Collecting results across a `parallel for`.** Vision has no list append, no `+` and no counters, so a program cannot build "the wave's escalations" or "the still-escalated tasks". A std native class `WaveLog` (in `std/sdlc.vis`, natives in `src/std/wavelog.ts`) keeps one wave's record in its own `public/report.md` (a `WaveReport` doc). It is written by runtime code, never by an agent (facts are injected, L7).
3. **Showing more than one line at a gate.** HumanGate prints only Subject, File and Question, and the `Gate.approve` signature is pinned by T14 (`subject`, `ask`). So HumanGate also prints the subject doc's frontmatter `notes` (a text list), one cleaned line each, under the question. Any doc type may opt in by declaring `notes: text[]`; today only `WaveReport` does.
4. **A later pass closing an escalation.** Exit 3 means "finished with escalations"; after `changes` and a passing re-run the README pins exit 0. `FileEscalator` and `JiraEscalator` get a native `resolve(ids: text[], note: text) -> bool` that writes `resolved: <note>` into the Escalation doc's frontmatter (new optional field of `doc Escalation`). The run's exit code counts only escalations whose doc is not resolved; a missing or unreadable doc counts as open (never a silent pass). `JiraEscalator.resolve` only updates the doc; the Jira issue stays open for the owner (risk below). `resolve` is not added to `interface Escalator`, because several tests declare `agent X implements Escalator { }` and would stop compiling.

## Files
| File | Purpose |
|---|---|
| `std/sdlc.vis` | `type WaveEscalation { id, task, kind: ErrorKind, status: text, doc?: text }`; `doc WaveReport { tasks: ref<TaskList>, wave: text[], passed: text[], escalated: text[], escalations: WaveEscalation[], notes: text[], body }`; native `agent WaveLog` (`constructor(wave: Wave, tasks: ref<TaskList>)`, `due`, `passed`, `escalated`, `fixed`, `report`) |
| `std/core.vis` | `doc Escalation` gets optional `resolved: text`; `FileEscalator`/`JiraEscalator` get `native resolve(id, note) -> bool`; HumanGate doc comment names `notes` |
| `src/std/wavelog.ts` | `registerWaveLog(registry, {root})`: the five natives over `<WaveLog dir>/public/report.md` (sync read-modify-write, so parallel iterations never interleave) |
| `src/std/natives.ts` | HumanGate prints the subject doc's `notes` (at most 50, cleaned, prefixed `- `) |
| `src/escalation/doc.ts` | `resolveEscalationDoc(runDir, id, note)`; `isResolved(result)`; `openEscalations(list)` |
| `src/runtime/interpreter.ts` | handler `e` gets `id`, `path`, `issue?` |
| `src/runtime/journal.ts`, `src/cli/main.ts` | exit 3 only when `openEscalations` is not empty |
| `src/cli/run.ts` | registers WaveLog and the escalator `resolve` natives (the latter need the run dir) |
| `examples/sdlc/sdlc.vis` | per wave: `new WaveLog`, a `while` that runs the due tasks in `parallel for` (each a fresh `try (rounds: 3)`), resolves fixed escalations with one `resolve(ids: log.fixed(), ..)` call, asks the wave gate about `log.report()`; `changes` loops, `reject`/`sendBack` raise `Rejected`, `approve` goes on |
| `scripts/gen-sdlc-fixtures.mjs` | adds `fail-then-fix`: `Developer.build` calls 1-4 broken `unslugify`, 5-6 working; every key at least 5 calls |
| `sdlc/v0/spec.md` | §3.6 matches the new `sdlc.vis`; §4 try/escalation rows, §5.5 exit 3 |
| `tests/unit/t27-*.test.ts` | developer unit tests (TDD) |

## Decisions (dev choice, pending owner review)
- **Verdicts at the wave gate.** `approve` continues; `changes` re-runs every task whose latest try escalated (a fresh `try (rounds: 3)`, new objects per round, no cap; nothing due means nothing runs and the gate asks again); `reject` and `sendBack` raise `Rejected` (sendBack has no stage to go to inside a wave).
- **Re-runs keep the task's iteration index.** The re-run loop iterates the whole wave again and skips tasks that are not due (`if log.due(...)`), so a task's objects always carry its wave index `[i]` (T17 pins that) and its planWork gate keeps the id `owner@[i]`.
- **Question ids.** Wave gates still all have the id `owner@[]` (the sequential `for` adds no path entry). The journal replays one queue per iteration path in order, so resume re-asks the right question; a unit test resumes at the second wave gate of a 2-wave run to prove it. Making ids distinct would change T12/T13/T25/T17 pinned paths, so it is not done here (risk below).
- **What a re-ask shows.** Every escalation of the wave with its status: `open` (the task's latest try), `retried` (a later try escalated again), `fixed` (a later try passed; its doc is resolved).

- **Program shape (departure, round 0).** A first version had `fn build` and a `for` over the fixed ids; T02's acceptance test pins `sdlc.vis` to one fn (`gated`), two `for`s and one `while`, so the try stays inline and `resolve` takes the id list. The wave gate's `changes` loop is a second `while`, which T02 still counts as wrong (it pins T17's shape; decision 51 needs an unbounded loop and Vision has no other).

- **Re-run limit (decision 52, owner, round 2).** At most 3 `changes` re-runs per wave. The count is in Vision: three bool flags in the wave's `while` (no arithmetic in V0). A 4th `changes` raises `Rejected(log.limit(max: 3))`; the new native `WaveLog.limit` returns `Wave <i> of <n> (<task ids>): the re-run limit of 3 was reached ...` (only a native can build text). The run ends `failed` (exit 1), which `ultron resume` accepts; a resume replays the recorded answers, so it stops at the same place unless the cause was fixed outside the journal. This supersedes the tester's round-1 probe that expected the step limit (`LimitExceeded`) to stop an always-`changes` gate.

## Order
1. Commit this plan.
2. Commit failing unit tests.
3. Implement std, natives, interpreter, exit code, program, fixtures; spec §3.6. Run `npm run build`, `npm run lint`, `npm test`, `npm run test:stress`; commit.

## Risks
- `JiraEscalator.resolve` leaves the Jira issue open (only the doc says resolved). Closing it needs a Jira transition: a later task.
- With `--bind Gate=AutoGate`, an invalid `WaveReport` makes AutoGate answer `changes`; decision 52 stops it at the 4th (exit 1).
- Duplicate wave-gate ids (see Decisions).
- `notes` is a convention a doc type opts into; a doc type with an unrelated `notes` field would also be shown at HumanGate.

## Proof
`tests/acceptance/T27/*` (tester), the new unit tests, and every earlier suite green; build, lint, test, test:stress result lines in the report.

## MCPs used
None.
