# plan.md: T38 the "Mini build" demo
Task: T38. Branch `v0/T38-mini-build` (worktree `C:/git/.ultron-work/T38`), on v0-lang plus the tester's commit `5559720`. Author: Developer subagent (Opus 5.5, effort low), round 1, 2026-11-28.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T38; `tests/acceptance/T38/helpers.ts` (the contract; never edited here); `INSTALL.md`; `README.md`; `std/sdlc.ult`, `examples/sdlc/`, `examples/main/`; `src/runtime/program-exec.ts`, `interpreter.ts`, `journal.ts`; `src/chars.ts`; `src/std/natives.ts` (the gate printer).

## The model
- **The program** (`examples/demo/mini-build.ult`, 55 non-blank lines, `main(request: text)`, no import): `doc Spec { notes, body }`, `type Files { files }`, and three agents with no constructor (so no init session): Planner (haiku, reads `project/**`, writes only its own `public/spec.md`), Tester (haiku, writes `project/test/**`), Developer (sonnet, writes `project/src/**`). No Bash anywhere. A `HumanGate` named `viewer` shows the spec: the gate already prints a subject doc's frontmatter `notes`, so the Planner puts one line per behaviour there. `changes` loops to `Planner.revise(comment)`; anything but `approve` raises `Rejected` before any Tester or Developer object exists.
- **The runtime decides.** Inside `try (rounds: 3)`: `dev.build(spec, failure: lastError)`, then the program's own `exec(cmd: "node --test", cwd: "project/test", report: "node-test", tail: 100)`. `cwd` is `project/test`, so Node's default file search counts every test file there and nothing a Developer drops in `src/`. A round passes only on `r.passed` (decision 50). After 3 failed rounds the try escalates to a `FileEscalator` (no Jira, no `--bind`) and the program raises `CommandFailed` (a non-zero exit, no `result:` claiming a pass).
- **The failure text (the one runtime change, decision 65).** `exec(..., tail: N)` (1 to 200) adds `tail` to the result: the last N lines of the output plus the runtime's notes (timeout, could not start, why node --test did not pass), without the log header, each line cleaned with `logLine` (src/chars.ts), joined with LF, at most 8 000 characters from the end with a note of what was left out. The program raises `CommandFailed(r.tail)`, so the try's `lastError` (decision 46) carries what `node --test` printed into the next Developer prompt. The agents' tools are unchanged; the log file stays the full record. Without `tail` the result and journal line are exactly as before. Grammar and compiler need nothing (exec takes named args); the checker still types `exec` as unknown and leaves its args to the runtime; journal replay accepts `tail` only as text.
- **Result:** `{ spec: <ult:// ref>, files: [tester files, developer files], tests: { passed, exitCode, log } }`. `files` is what the agents report (advisory); `tests` is the runtime's own verdict.
- **Package:** a run writes `.agents/`, `.ultron/` and `project/` next to where it starts, so DEMO.md has the viewer copy `<package>/examples/demo` to a working folder (the helpers' pinned choice). `package.json` `files` regenerated with `npm run pack:files`.

## Files
1. `src/runtime/program-exec.ts` (`tail` option, `tailText`, `TAIL_MAX_LINES`, `TAIL_MAX_CHARS`), `src/runtime/interpreter.ts` (passes `tail` through), `src/runtime/journal.ts` (replay check).
2. `tests/unit/exec-tail.test.ts` (developer unit tests for decision 65).
3. `examples/demo/`: `mini-build.ult`, `DEMO.md`, `project/` (package.json `type: module`, README.md, `src/.gitkeep`, `test/.gitkeep`), `fixtures/{pass,fail-then-fix,edge-case}/` (`Planner.plan`, `Planner.revise`, `Tester.writeTests`, `Developer.build`, 3 call lists each, plus `request.txt`). `fail-then-fix` round 1 writes a `slugify` that only joins on spaces; `edge-case` is `titleCase` with the empty-string case.
4. `examples/main/demo/mini-build.ult`: the T41 rule (a copy of every shipped example in `examples/main/`) now covers the demo; it is already in `main` form, so the copy is the file plus a header line. No test pin changed.
5. `README.md` (link to DEMO.md, one line on `tail`), `sdlc/v0/spec.md` (§5.4 exec text, decision 65), `package.json` `files`.

## Risks
- Live output differs from the fixtures (Notes, file names): the live expect blocks use `...` and `<files>` spans, and their offline twin runs prove the shape.
- `tail: 100` of TAP output: with several failures the earliest may be cut; 100 lines hold about four failure blocks, and the cap keeps the prompt under 8 000 characters.
- `node --test` with `cwd: project/test` relies on Node's default test-file search (Node 20 and 22 both search the cwd recursively).

## Proof
`npx vitest run tests/acceptance/T38` (each file alone), `tests/unit/exec-tail.test.ts`, the neighbouring folders one at a time (T09-T14, T16, T17, T25, T28, T29, T41, T34, T36) and the interpreter/journal unit files, `npm run build`, `npm run lint`. No live calls here (the orchestrator runs the live rehearsal, capped at 6 full runs).

## MCPs used
None.
