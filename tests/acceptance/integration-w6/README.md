# Wave 6 integration acceptance tests (T11 + T14 + T23)

The independent tester wrote these red-first on `v0/wave6-trial` (2c0081a). Developers never edit this folder.
The helpers reuse `tests/acceptance/T11/helpers.ts`.

## Contract

1. **Program `exec` runs through T23's runner** (`exec-runner.test.ts`). Use `splitCommand` and `runCommand`
   from `src/runtime/exec.ts`, or code with the same executable resolution and `.cmd` quoting.
   - `"` groups args: `node args.cjs "a b" c` gives `["a b","c"]`.
   - On Windows, `npm --version` (a `.cmd` shim) runs with exit 0.
   - `npm test & node marker.cjs` is refused before anything spawns. The run either rejects with kind
     `CommandFailed`, or returns a nonzero `exitCode` with a log that names the `&`.
   - A `node.bat` or `node.exe` planted in the cwd never runs for a bare `node`.
   - A timeout kills the whole process tree and returns a nonzero `exitCode`.
   - T11's contract stays:
     - The result is `{exitCode, log, durationMs}`.
     - `log` is a file in `<runDir>/exec/` holding stdout and stderr. T23 returns the text; T11 writes the file.
     - The timeout format is `"30s"`, `"20m"` and so on. A bad one is refused before spawning.
     - No `exec` inside agents.
2. **`doc Escalation` in `std/core.vis` has `object?: text`** (`escalation-doc.test.ts`). The doc that T15
   writes for a bare program `raise` (no `objectId`) validates against the compiled schema. A non-text `object`
   is still refused.
3. **`parseRef` refuses Windows aliases** (`doc-refs.test.ts`). Each path segment follows T05's
   `statePathProblem` rule:
   - `[A-Za-z0-9_-]+` with inner dots only.
   - No leading or trailing dot.
   - No `:`, `*`, `?`, `<`, `|` or `"`.
   - No device name (`con`, `nul`, `aux`, `prn`, `com1-9`, `lpt1-9`, with or without an extension).

   The id follows T09's `idProblem` and the class follows `classNameProblem`. Because `checkDocRef` and the
   interpreter both use `parseRef`, they both refuse such refs even when Windows would open the file
   (`note.md::$DATA`).

## T16 note (no test here)

`runProgram` takes a ready `runner: SessionRunner` and never builds the `SessionManager`. Whoever builds the
manager (the T16 CLI) must pass `runCommand` from `src/runtime/exec.ts` as `SessionManagerOptions.runCommand`.
Without it, an agent's `mcp__ultron__run` returns "no command runner is configured". T16 should test that
`ultron run` with a `commands:` class runs the declared command.
