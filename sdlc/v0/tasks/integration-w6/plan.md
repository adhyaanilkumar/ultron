# plan.md — Wave 6 integration fixes (T11 + T14 + T23)
Branch `v0/wave6-trial` (T11, T14, T23 merged) + tester commit 458f61e. Author: Build subagent (developer), 2026-11-25.
Reads: `tests/acceptance/integration-w6/README.md` (the contract; developers never edit that folder), T11 and T23 plans.
MCPs used: none.

## Changes
1. `std/core.vis`: `doc Escalation` gets `object?: text`, so the doc T15 writes for a program `raise` with no object (no `objectId`) validates. A non-text `object` is still refused.
2. One source of truth for file names: `src/compiler/names.ts` (no imports) now holds T05's `statePathProblem` and T09's `idProblem`, `classNameProblem` and `MAX_ID_LENGTH`. `compiler/classes.ts` and `runtime/objects.ts` import and re-export them (same function objects), so their callers and tests are unchanged. The module is new because `schema.ts` cannot import `classes.ts` (classes imports schema) or `runtime/objects.ts` (compiler would depend on runtime). `parseRef` (schema.ts) first matches T04's `REF_PATTERN`, then applies `classNameProblem` to the class (last dotted segment), `idProblem` to the id and `statePathProblem` to the path. That refuses trailing dots and spaces, `:` and `::$DATA`, device names, `*?<|"`, leading dots and alias ids. T10's `checkDocRef` and the T11 interpreter's doc-field read get this through `parseRef`.
3. Program `exec` runs through T23's runner: `execRequest` splits with `splitCommand` (so `"` groups args) and keeps the command text; `spawnExec` calls `runCommand` (PATH-only executable resolution, so a `node.bat`/`node.exe` in the cwd never runs; `.cmd` shims through `cmd.exe` with metacharacter refusal; process-tree kill on abort). The T11 contract stays: `{exitCode, log, durationMs}`, the log is a new `<runDir>/exec/<n>.log` (T23 returns the text, which T11 writes with a header), the timeout format is checked before spawning, the timeout aborts the runner and gives 124, a command that cannot start or is refused (`&` for a shim) gives 127 with the reason in the log, and exec inside an agent stays refused. The old whitespace split (`execArgv`) and T11's own spawn and kill code are deleted.

## Risks
- T23 keeps only the last 1 MiB of output, so a long exec log is truncated (with a note).
- The log file is written once the command ends, not streamed, so a hung command's log appears only after the timeout.

## Proof
`npm run build`, `npm run lint`, `npm test`: the 33 integration tests plus every earlier test.
