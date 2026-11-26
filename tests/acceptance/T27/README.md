# T27 acceptance tests: the wave gate shows escalations; `changes` re-runs them

Written by the independent tester before any T27 code exists. Developers never edit files in this folder.
Spec refs: 3.6, 5.5, decisions 34, 37, 42, 46-51 (51 supersedes 47); tasks.md T27.

## Contract (implement to this)

### Subject shape

The end-of-wave gate (in `examples/sdlc/sdlc.ult`) asks about **one doc** (a gate's subject is always a doc ref).
Its frontmatter carries:

- the TaskList: either the TaskList doc's own `ult://Decomposer/...` ref as a string value, or its `waves` list;
- every Escalation raised in that wave (and only those): for each, its id (`E<n>`, the Escalation doc's `id`) and
  the id of the task it escalated (`T<n>`, the escalated object's `object.json` `args.task.id`), as string values.

Suggested (not required) names: `doc WaveReport { wave: number, tasks: ref<TaskList>, escalations: WaveEscalation[], body }`
with `type WaveEscalation { id: text, task: text, kind: ErrorKind }` in `std/sdlc.ult`. The tests only search the
frontmatter's string values (whole words), so any field names work.

### What the owner sees (stdout, HumanGate's T14 block)

```
Gate "owner" asks for a decision.
  Question id: <gate id>@[...]
  Subject: ult://<Class>/<id>/public/<file>.md
  File:    <abs path>
  Question: <text with the word "wave">        <- how the tests find the wave gate
  <one line per escalation of this wave, e.g.   E1  T2  CommandFailed  <path>>
Verdict: approve | changes | reject | sendBack (or quit to pause the run)
```

- The wave gate is the question whose `Question:` line holds `wave` as a word (today: `Wave done. Continue?`).
  No other gate's `Question:` line may hold it.
- Inside the block (from `Gate "..." asks` to `Verdict:`), each escalation of **this wave** is shown on one line
  that holds both its id and its task id as whole words. No other `E<n>` id appears in the block. Questions
  before a wave's first gate name no escalation. A wave with no escalation shows no `E<n>`.

### Verdicts at the wave gate

| Answer | Effect |
|---|---|
| `approve` | continue with the next wave; at the end, exit 0 if no task is still escalated, else 3 (see below) |
| `changes` | re-run each task of this wave whose **latest** try escalated, each in a fresh `try (rounds: 3)` (new Tester and Developer objects per round, as in the first try); then ask the wave gate again, showing this wave's escalations, including any new one |
| `reject` | `raise Rejected(comment)`: uncaught, exit 1 (spec 5.5 "runtime error"), `Rejected` on stderr, no `result:` line |
| `quit` / EOF | pause, exit 75 (decision 34); `ultron resume <runId>` re-asks the same question id and shows the same escalations |

**Rule pinned for repeated `changes`:** there is no cap in the program. Each `changes` answer runs exactly one more
`try (rounds: 3)` per still-escalated task (a failed re-run adds exactly one new Escalation, `E<n+1>`), and a
`changes` when no task of the wave is still escalated re-runs nothing and asks again. The loop ends only by the
owner: `approve`, `reject`, or `quit`/EOF (exit 75). So it always terminates on piped input.

**Exit code after a passing re-run:** `changes` with a re-run that passes, then `approve`, exits **0** (the task's
latest try passed). Whether the old `escalation:` line is still printed is not tested.

### Fixtures

| Set | Status | What the tests need |
|---|---|---|
| `examples/sdlc/fixtures/pass` | T17, unchanged | one wave, T1 + T2, exit 0 |
| `examples/sdlc/fixtures/fail` | T17, unchanged | T2 broken in every call, exit 3, one escalation E1 for T2 |
| `examples/sdlc/fixtures/two-waves` | T17, unchanged | waves [T1, T2], [T3]; T3's test needs `unslugify` |
| `examples/sdlc/fixtures/fail-then-fix` | **new (developer)** | like `fail`, but `Developer.build` has at least 5 calls: calls 1-4 hold the fail set's T2 step (broken `unslugify`), calls 5+ the pass set's (working). So the first try of T2 fails 3 rounds (E1) and its re-run passes. Every other key has enough calls for one re-run (at least 5). Generate it in `scripts/gen-sdlc-fixtures.mjs`. |

The tests derive the other sets in the project copy (helpers proven in `helpers-proof.test.ts`):
`padCalls(fail, n)` (every key grown to n calls by repeating its last call, so re-runs keep failing) and
`withTaskBuildFrom(two-waves, fail, "T2")` (two waves with T2 broken, so wave 1 escalates T2 and wave 2 escalates T3).

### Runs

`ultron run examples/sdlc/sdlc.ult --arg "idea=Add a slugify() helper" --arg repo=examples/sdlc/toy-repo --driver fake --fixtures <set> --bind Escalator=FileEscalator`
(no `--bind Gate=...`: the program's own HumanGate), in a temp copy of `std/` + `examples/sdlc/` (path with spaces).
`drive()` answers each question only after its `Verdict:` line is printed: `approve` to every non-wave gate, and a
scripted list to the wave gates. Resume: `ultron resume <runId> --driver fake --fixtures <set> --bind Escalator=FileEscalator`.

| Test | Set, wave-gate answers | Expected |
|---|---|---|
| shows the escalation | fail; approve | exit 3; one wave gate; it shows `E1` + `T2`; subject frontmatter has the TaskList, `E1`, `T2` |
| `changes` re-runs | fail-then-fix; changes, approve | exit 0; 2 wave gates, the first shows `E1`/`T2`; T2 has 4 Testers and 4 Developers, T1 1 each; only `E1`; `node --test` passes |
| reject | fail; reject | exit 1, stderr `Rejected`, no result, T2 still 3 Developers |
| pass unchanged | pass; approve | exit 0, no escalation, wave gate shows no `E<n>` |
| pause + resume | fail; quit, then resume: approve | 75 + hint; resumed gate has the same question id and shows `E1`/`T2`; exit 3, same run id, nothing re-run |
| pause + resume + changes | fail; quit, then resume with `pass` set: changes, approve | exit 0; T2 has 4 Developers |
| two waves | two-waves with T2 broken; approve, approve | exit 3; escalations for T2 then T3; gate 1 shows only T2's id, gate 2 only T3's |
| re-run fails again | fail padded to 12; changes, approve | exit 3; `E1`, `E2` both T2; T2 has 6 Developers; E2 rounds 1,2,3; gate 2 shows `E2`/`T2` |
| repeated changes | fail padded to 20; changes x3, then EOF | exit 75 (not a timeout); 4 wave gates; T2 has 12 Developers; `E1`..`E4`; gate k shows `E<k>` |
| changes with nothing left | fail-then-fix; changes, changes, approve | exit 0; 3 wave gates; T2 still 4 Developers; only `E1` |
| escalation doc deleted while paused | fail; quit; delete `E1.md`; resume: approve | either (a) exit 1 naming `E1`, no result line; or (b) the gate still shows `E1`/`T2` and exit 3. Never a silent pass. |

## Files

| File | Covers |
|---|---|
| `helpers.ts` / `helpers-proof.test.ts` | question parsing, wave-gate matching, escalation docs, fixture derivation, the scripted owner `drive()`; proven on hand-built text and on real runs (pass today) |
| `wave-gate.test.ts` | the two task criteria: fail/fail-then-fix/reject/pass, pause and resume |
| `wave-gate-adversarial.test.ts` | two waves, failing re-run, repeated `changes`, nothing to re-run, deleted escalation doc |

These files are in vitest's `process` project (`vitest.config.ts`), like T17's.

## Safety

Offline only: `--driver fake`, `FileEscalator`, T16's clean child env. The SDK and Jira are never called.

## Ambiguities (tester's choices; the owner may change them)

- **Wave gate question ids repeat.** The plain `for wave` adds nothing to the iteration path, so every wave gate
  (and the intent, spec and tasks gates) has the id `<gate>@[]` (seen today). With `changes` asking again, and with
  two waves, one id now names several questions. The resume test only checks that the re-asked question has the
  same id as the paused one; decision 37's "resume re-asks in iteration order" may need a wave index in the path.
- **Exit code after a fixed re-run** is pinned at 0 (the task text), though an Escalation doc (and in live runs a
  Jira issue) exists for the first try. If the owner wants 3, change the two exit-0 `changes` tests.
- **Deleted escalation doc**: both "refuse with exit 1" and "show it from the journal" are accepted.
- **Which escalations a re-ask shows** after a passing re-run is not pinned (only that a new escalation is shown).
- The non-wave planWork gates inside each `try` round are also HumanGate questions; the scripted owner approves
  them, so the tests do not depend on how many there are.
