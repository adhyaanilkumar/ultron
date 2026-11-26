# T17 acceptance tests: SDLC as a Vision program (V0 proof)

Written by the independent tester before any T17 code exists. Developers never edit files in this folder.
Spec refs: 3.3, 3.6, 4 (Workspace, Tools, Bash, try/escalate, Gates rows), 4.1, 5.1, 5.5, 5.6, 6.2 (SDLC e2e row),
decisions 16, 20, 21, 22, 34, 37, 43; tasks.md T17 incl. "Also (wave 7 review)".

## Contract (implement to this)

### Files

| Path | What the tests need |
|---|---|
| `std/sdlc.ult` | Parses with no diagnostics, passes lint-chars, compiles with `std/core.ult`. Declares `doc Intent`, `doc Spec`, `doc TaskList`, `doc Plan`, `Review` (doc or type), `type Task`, and `interface Revisable { revise(comment: text) -> ref<Doc> }`. TaskList frontmatter is `waves: [{ tasks: Task[] }]` (the names `sdlc.ult` uses), and every `Task` has a required text `id`. |
| `std/core.ult` | Adds `interface Escalator`, and `agent FileEscalator` / `agent JiraEscalator` implementing it (package `std`, constructible with `project`/`epic` args, as `new Escalator(project: "ESC", epic: "ESC-1")` in 3.6). `--bind Escalator=FileEscalator` must beat the program's own `bind Escalator to JiraEscalator`. |
| `examples/sdlc/sdlc.ult` | Compiles (with its import of `std/sdlc.ult`) to program `Sdlc(idea, repo)` and instantiable `Planner`, `SpecWriter`, `Decomposer`, `Tester`, `Developer`; the four gated stages have `revise`. No class lists Bash. `Developer` has `commands:`. The program has a `try`, a `parallel for` and its own `exec`. `ultron check examples/sdlc/sdlc.ult` exits 0. |
| `examples/sdlc/toy-repo/` | Plain JavaScript, `package.json` with no dependencies, no `node_modules`, no TypeScript, lint-chars clean. The code as committed must **fail** the Tester's tests (see below); the Developer's fixture writes make them pass. |
| `examples/sdlc/fixtures/pass/` | One wave with at least 2 tasks. AutoGate approves everything. Exit 0. |
| `examples/sdlc/fixtures/fail/` | Exactly one task fails `node --test` in all 3 rounds; exit 3 with exactly one escalation, kind `CommandFailed`, rounds 1, 2, 3. |
| `examples/sdlc/fixtures/two-waves/` | Exactly 2 waves, the first with at least 2 tasks. Exit 0. |

### Fixture layout

- One `<Class>.<method>.json` per key, holding `FakeStep[][]` (T16 format), with at least the keys `Planner.plan`, `SpecWriter.design`, `Decomposer.split`, `Tester.writeTests`, `Developer.build`, plus every `init`, `planWork` and `revise` that the run reaches.
- File paths in steps are **relative to the object's instance dir** `.agents/<Class>/<id>/` (so the toy repo is `../../../examples/sdlc/toy-repo/...`). They are never absolute and hold no placeholders, because the tests resolve them to find the code and test files. Placeholders in `structured` values are allowed if the runtime supports them.
- `Tester.writeTests` writes the acceptance tests into `examples/sdlc/toy-repo/tests/acceptance/`. Only `Developer.build` writes the code that makes them pass (a file tool step that lands in the toy repo outside `tests/acceptance/`).
- The pass set has call lists for **3 rounds of every task** for `Tester.writeTests`, `Developer.planWork` and `Developer.build` (at least 3 x the number of tasks). The adversarial cases derive failing runs from it. Calls of one key may run in any order, because the tasks run in parallel.
- No step uses Bash.

### Runs (child processes, project = a temp copy of `std/` + `examples/sdlc/`, path with spaces)

```
ultron run examples/sdlc/sdlc.ult --arg "idea=Add a slugify() helper" --arg repo=examples/sdlc/toy-repo \
  --driver fake --fixtures examples/sdlc/fixtures/<set> --bind Gate=AutoGate --bind Escalator=FileEscalator
```

- stdout (T16 lines): `run: <runId>`, one `escalation: <id> <path>` per escalation, then one `result: <json>`.
- Exit codes: pass and two-waves 0; fail 3; missing fixture outside a `try` 1 (stderr names the key).
- `ultron run` and `ultron resume` go through T12's journal: `<cwd>/.ultron/runs/<runId>/journal.jsonl`, read with T12's `readJournal`. In a pass run it holds `new`, `call`, `native` and `exec` entries only. Gate questions are `<gate object id>@[i,..]` (decision 37) and name an `AutoGate` object. There are at least 3 `@[]` questions (intent, spec, tasks) and a `@[i]` question for each task index `i`.
- Each task's Tester and Developer objects (matched by `object.json` `args.task.id`) are journaled under iteration `[i]`, where `i` is the task's index in its wave. The entries of two tasks in one wave overlap in journal order (they run concurrently). Every wave-1 entry comes before any wave-2 entry.
- Every journaled `exec` of a pass run has `exitCode` 0, and afterwards `node --test` passes in the copied toy repo.
- The fail run's single `.ultron/runs/<runId>/escalations/E<n>.md` validates against `std/core.ult`'s `Escalation` doc schema and has no `issue`. The journal holds at least 3 failing `exec` runs, and the failing task got 3 Developer objects.
- Resume: the run without `--bind Gate=AutoGate` (the program's own `HumanGate`), stdin `quit`, exits 75 and prints `ultron resume <runId>`. Then `ultron resume <runId> --driver fake --fixtures <pass minus every key of classes that already exist> --bind Escalator=FileEscalator`, with piped `approve` and comment lines, exits 0 with the same `run:` id and creates no second Planner, SpecWriter or Decomposer.

### Adversarial cases (fixtures derived from the pass set by helpers proven in `helpers-proof.test.ts`)

| Case | Expected |
|---|---|
| No `Decomposer.split` fixture | exit 1, stderr names `Decomposer.split`, no result line, no Tester or Developer |
| No `Developer.build` fixture | never exit 0; `Developer.build` named in stderr or an escalation doc |
| Developer.build writes no code | exit 3; escalations `CommandFailed` (WriteConflict also allowed); every exec exits non-zero |
| Developer overwrites the Tester's tests and adds `t17-cheat.test.cjs` | exit 3; the cheat file does not exist; the Tester's files hold what the Tester wrote; kinds are only `CommandFailed`/`WriteConflict` |
| 6 Bash steps in `Planner.plan` | exit 1, stderr `GuardViolation` |
| 6 Bash steps in `Developer.build` | exit 3, escalations `GuardViolation` (WriteConflict also allowed) |
| In-process `main` with `--driver sdk` (a recording wrapper over FakeDriver, `--allow-api-key`) | exit 0; every request has `Bash` in `disallowedTools`, none in `allowedTools`, `permissionMode: "dontAsk"` |

## Files

| File | Covers |
|---|---|
| `sdlc-sources.test.ts` | std/sdlc.ult, the core escalators, sdlc.ult compiles, toy repo, fixture sets |
| `sdlc-runs.test.ts` | pass, fail, two-waves and resume runs; journal, gate ids, concurrency |
| `sdlc-adversarial.test.ts` | missing fixtures, no code, test edits, Bash |
| `helpers.ts` / `helpers-proof.test.ts` | helpers, proven on hand-built data and real T12 runs (pass before T17 exists) |

## Safety

The SDK and Jira are never called. Every child run uses `--driver fake` and T16's clean child env (no
`ANTHROPIC_*`/`CLAUDE*`, empty Claude config dir). Live runs (spec 6.3) are out of scope. `T17_SRC_ROOT`
(tester-only) points the tests at a throwaway stub tree in place of the repo's `std/` and `examples/sdlc/`.

## Ambiguities (tester's choices; the owner may change them)

- **Doc results from objects with generated ids.** A doc result is a `vis://<Class>/<id>/...` ref (T10's `checkDocRef`),
  but objects made inside the `parallel for` (Tester, Developer) get random ids, and `as` takes only a literal. So a
  static fixture cannot name the ref `Developer.planWork` must return. The tester's stub used a driver that fills
  `{{self}}` in structured results. The developer must pick a fix (for example a FakeDriver placeholder, or a
  `Review` type instead of a doc) and record it in the spec.
- **`repo: uri` with a relative path.** §3.6 passes `--arg repo=examples/sdlc/toy-repo`, and `--arg` values stay
  text, so a `uri` param may fail Ajv `format: uri`. The tests pass the relative path exactly as in the task.
- **Parallel tasks share one repo and one `node --test`.** In §3.6 each task's `exec` runs every test in the repo,
  so one task's round can fail on another task's unfinished tests. The fixtures must avoid that (the tests only
  require the outcomes above). Retry rounds may also rewrite a file another iteration claimed (`WriteConflict`),
  so the derived cases allow WriteConflict next to the expected kind.
- The wave approval (`await approval(wave, ...)` on a non-doc) may be changed or removed. The tests count only the
  intent, spec, tasks and per-task gates.
- A missing fixture inside the `try` becomes `ApiError` (T10's `wrapDriverError`) and is escalated. The tests only
  require that the run does not pass and the key is named.
- The concurrency check reads journal order. With the fake driver, iterations interleave around the slow `exec`.
  The proof uses a 300 ms command to show that.
