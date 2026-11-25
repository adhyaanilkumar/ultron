# plan.md — T17 SDLC as a Vision program (V0 proof)
Task: T17 (wave 8). Branch `v0/T17-sdlc` (worktree `C:\git\.ultron-work\v0-T17`), from `v0-lang` at c6e59d4 plus the tester's commit 289fe1f. Author: Developer subagent, 2026-11-25.
Reads: `sdlc/v0/tasks.md` T17 (incl. the wave 7 review note); `sdlc/v0/spec.md` §3.6, §4, §4.1, §5.5, §6.2 SDLC row, §6.3, decisions 1-45; `sdlc/v0/lessons.md` (T17-tester-1); `tests/acceptance/T17/README.md` (the contract; never edited by the developer).

## Files
| File | Purpose |
|---|---|
| `std/sdlc.vis` | Library datatypes: `doc Intent`, `doc Spec`, `type Task` (required `id`, `title`, `criteria`, `test`), `type Wave { tasks: Task[] }`, `doc TaskList { waves: Wave[] }`, `doc Plan`, `type Review`, `interface Revisable { revise(comment: text) -> ref<Doc> }` |
| `std/core.vis` | `interface Escalator { }` (no Vision methods: the runtime calls the native escalator for the target's class), `agent FileEscalator` and `agent JiraEscalator` implementing it, each `constructor(project?: text, epic?: text)` |
| `examples/sdlc/sdlc.vis` | The §3.6 program with the loose ends fixed (decisions 46-49 below) |
| `examples/sdlc/toy-repo/` | Plain CommonJS: `package.json` (no deps), `README.md`, `src/strings.js` + `tests/strings.test.js` (an existing helper that passes). No `slugify` yet, so the Tester's tests fail on the committed code |
| `examples/sdlc/fixtures/{pass,fail,two-waves}/` | `<Class>.<method>.json` per key (T16 format) |
| `src/session/fake-driver.ts` | `{{self}}` in a `structured` value becomes `vis://<Class>/<id>` of the calling object (from the request's `cwd`, the instance dir) |
| `src/runtime/journal.ts` | `RunOptions.prepare?(runDir)`: called once the new run dir exists and is locked, before the program runs (the CLI writes `cli.json` there). Not passed on to `runProgram` |
| `src/cli/main.ts` | `run` goes through T12's `startRun` (journal at `.ultron/runs/<runId>/journal.jsonl`); the default `deps.resume` is T12's `resumeRun` through T16's `ResumeRequest`. Outcome to exit code: finished 0/3, paused 75, failed 1 |
| `src/cli/run.ts` | `JiraEscalator` gets `project`/`epic` from the escalator object's constructor args (object.json), else facts |
| `sdlc/v0/spec.md` | §3.6 updated to the real `sdlc.vis`; decisions 46-49 (dev choice, pending owner review) |
| `tests/unit/t17-*.test.ts` | Developer unit tests (TDD): fake-driver placeholder, `startRun` prepare hook, CLI journal and resume |

## Decisions (dev choice, pending owner review)
- **`lastError` (spec 46).** The interpreter (T11) already declares `round` and `lastError` in each `try` round's block scope: `""` in round 1, then `Kind: message` of the previous round's error. `sdlc.vis` keeps `dev.build(lastError: lastError)` and a comment says where it comes from; spec §3.6/§4 now say so. No new syntax.
- **Wave gate (spec 47).** A gate's subject is a `ref<Doc>` (the `Gate` contract), so the wave gate asks about the TaskList doc: `let w = await approval(tasks, by: owner, ask: "Wave done. Continue?")`, then `raise Rejected` unless it approves. Gates still take only doc refs.
- **Doc refs of loop objects (spec 48).** FakeDriver fills `{{self}}` in `structured` values with `vis://<Class>/<id>` of the calling object, so a static fixture returns `"{{self}}/public/plan.md"`. Only the fake driver changes; file paths in tool steps never hold placeholders.
- **`repo` is text (spec 49).** `--arg` values are text and `uri` is Ajv `format: uri` (a scheme is required), so a relative path fails. `repo` (program, Tester, Developer) is `text`: a path relative to the project root, which is also `exec`'s base. `uri` keeps its meaning.
- **One test run per task (spec 49).** Parallel tasks share the repo, so `node --test` on the whole repo can fail on another task's unfinished tests. Each `Task` names its own check command (`test`, e.g. `node --test tests/acceptance/slugify.test.js`) and the program runs `exec(cmd: t.test, cwd: repo)`. Calls of one fixture key may reach any task (the tasks race), so in each fixture set every `Tester.writeTests` call writes all tasks' test files and every `Developer.build` call writes all tasks' code, with the same content each time (idempotent). In the fail set every `Developer.build` writes a broken `unslugify`, so only that task fails, 3 rounds.
- **Import path.** Imports resolve relative to the importing file (T16), so `sdlc.vis` imports `../../std/sdlc.vis`; §3.6 shows that.
- **Developer workspace.** `workspace: { write: ["**"], deny: ["**/tests/acceptance/**"] }` (decision 22): the deny glob works wherever the repo sits under the project root.
- **Program result.** `Sdlc` returns the TaskList ref, so the `result:` line names what was built.
- **Write claims stay unwired in the CLI** (as in T16): every task writes the same files with the same content, which claims would refuse as `WriteConflict`.

## Order
1. Commit this plan.
2. Commit failing unit tests (`tests/unit/t17-*.test.ts`).
3. Implement: fake-driver placeholder, `prepare` hook, CLI `startRun`/`resumeRun`, std and example sources, toy repo, fixtures, spec. Then `npm run build`, `npm run lint`, `npm test`; commit.

## Risks
- Every task's Tester and Developer rewrite the same files with the same content while another task's `node --test` may read them; a write is a truncate plus a write, so a read in that microsecond window could see a partial file (one failed round, retried). Accepted for fixtures; real agents write their own task's files.
- `startRun` refuses an existing run dir, so the CLI no longer pre-creates it; a run id clash (3 random bytes per second) is retried.
- Resuming runs the source in `cli.json` again; a paused run refuses a changed program (decision 42).
- Child-process e2e runs take tens of seconds each under load; T26 is fixing process-test load flakes in parallel.

## Proof
`npm run build`, `npm run lint`, `npm test`: all of `tests/acceptance/T17/` and every earlier suite (T12 and T16 included).

## MCPs used
None.
