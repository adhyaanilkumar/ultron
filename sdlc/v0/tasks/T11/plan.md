# plan.md — T11 Interpreter core
Task: T11 (wave 6). Branch `v0/T11-interpreter` from `v0-lang` (1c8ec1d) + tester commit be14dcb. Author: Build subagent (developer), 2026-11-25.
Reads: `sdlc/v0/tasks.md` T11, `sdlc/v0/spec.md` §3, §4, §5.1–5.5, §6.2, decisions 1–33; `sdlc/v0/lessons.md` (T11-tester-1); `tests/acceptance/T11/README.md` (the API contract; developers never edit that folder); T05 `ProgramIR`/`ClassIR`, T09 `newObject`/`NativeRegistry`, T10 `SessionRunner`/`SessionError`, T15 `Escalator`/`ErrorKind`.
MCPs used: none.

## Design
`runProgram(o) → {value, escalations}` in `src/runtime/interpreter.ts`, re-exported from `src/runtime/index.ts`.

Before any statement runs (fail closed, no checker in V0, ESC-11):
1. Options shape (program, classes, runDir, root, runner present).
2. Binds: program `bind`s, then `binds` overrides on top. Each target must be a class in `classes` whose `implements` (inherited ones included, T05 unions them) lists the interface; otherwise refuse, naming the class. Zero driver calls.
3. Args: a plain object with finite numbers, Ajv-valid against `program.input` (closed object, so unknown and missing args fail).

Values: JSON data (string, number, bool, null, list, plain object) plus `ObjHandle` (internal wrapper around a T09 `ObjectRef`, so an object literal can never pose as an object). Handles become the string `vis://<Class>/<id>` when passed as call data (the compiler types agent/interface params as `{type: string, x-vision-handle}`), and a plain `ObjectRef` copy in `RunResult.value`.

Statements: lexical block scopes (`let` in the current block; redeclaring in the same block fails; a block's `let` is gone after it). `assign` needs a declared name. `if`/`while` need a `bool` condition. `for` needs a list (variable or member path); each iteration gets its own scope. `parallel for` runs sequentially here (T13 adds concurrency). `match` compares the subject to case names with `==`, then `_`; no match fails naming the value. `return` is a completion value (not an exception), so `try` never catches it. `fn` calls: named args only, exactly the declared params (missing or unknown names fail naming them); a fn body sees only its params (no closure over program locals); params are assignable locals (values are copied in, so the caller never changes). Expressions: `== !=` (deep equality on data, identity on handles), `< <= > >=` on two numbers, `and or not` on bools (short-circuit), unary minus on numbers. A bare name that is no variable but is an enum value evaluates to that string.

Member access: own fields of plain objects; on a string that is a `vis://<Class>/<id>/<access>/<path>` ref, the doc's YAML frontmatter field (T08 `parseState`, read under `<root>/.agents/`, realpath kept inside it). The ref is parsed by `parseRef` in `src/compiler/schema.ts`, the one parser over T04's `REF_PATTERN` (package-qualified classes take the last segment); T10's `checkDocRef` now uses it too (round 2). Anything else fails closed.

Calls on objects: look up the method in `ClassIR.methods` (vtable). `native` → `natives.invoke` (T09; Ajv on args and result). Prompt method → `runner.call({objectDir, className, method, args, sessionId, allowApiKey})`; the handle's `sessionId` is updated from every result, so the next call resumes. The structured output is the value. A changed session id is also written to the object's `object.json` (`sessionId`), so a later run (T12 resume) finds it: the latest file is read, only `sessionId` is merged in (other tasks' fields such as T23's `sessionCostUsd` stay), written to a temp file in the same dir and renamed over it (round 2). A method whose `ensures` holds an `exec(..)` is refused before the call ("exec exists only in program code").

`new X(..)`: `X` resolved through the effective binds, then `classes`; unknown class or unbound interface fails naming it, nothing created. Then T09 `newObject` (abstract refused, overload by shape). The runner passed to `newObject` is wrapped so a constructor's `SessionError` keeps its kind (a `UsageLimit` in a constructor still pauses the run).

Gates: the compiler already desugars `await approval(s, by: g, ask: q)` to `g.approve(subject: s, ask: q)`, so the interpreter runs an ordinary interface call; a missing gate is an unknown variable, a non-object gate is a call on a non-object. Works with any class that has `approve` (T14's `HumanGate`/`AutoGate` natives, `CriticGate`).

Errors: `VisionError extends Error {kind, fatal, errors, call?}`. Catchable kinds are T15's `ErrorKind`s from `raise` (`raise K(msg)`: kind K only for the user kinds `Rejected`, `CommandFailed`, `Raised`; every other name, including runtime-only kinds such as `UsageLimit`, `Stalled`, `GuardViolation`, `MaxTurns`, becomes `Raised` with the name in the message, so a program cannot fake a pause (round 2, coordinator)), from sessions (`SessionError.kind`), and from objects/natives (`ObjectError` codes `bad-args`, `contract-violation`, `no-constructor-match`, `ambiguous-constructor`, `exists` → `ContractViolation`; `abstract`, `bad-class`, `unknown-factory`, `bad-id`, `bad-state-path`, `unsafe-dir`, `missing-native` → `ProgramError`). A native that throws an error carrying an `ErrorKind` keeps it. Fatal (never caught by `try`, end the run): `UsageLimit` (pause, exit 75), `ProgramError` (unknown names, wrong shapes, bad binds, bad exec options: retrying a program bug cannot help, and escalating it would hide it), `LimitExceeded` (steps, depth), and `Internal` (an unexpected JS error, wrapped with its cause).

`try (rounds: n) { } escalate (e) to t { handler }`: round r runs the block in a fresh scope with `round = r` and `lastError` (`""` in round 1, then `"<Kind>: <message>"` of the previous error). Success ends the `try`. After the last failed round: evaluate `t`; it must be an object whose class has an `escalators` entry, else a `ProgramError` naming the class. Call `escalate` once with `runDir`, `kind` (the last error's), `rounds` (`{round, did, error}`), `lastErrors` and, for a failed method call, its `className`/`method`/`objectId`. `did` says what the round tried: `called C.m on <id>, which failed with <Kind: msg>`, or `raise K("msg")`. A `raise` is attributed to the object whose method ran last in that round (`className`, `objectId`, method `raise`); with none, `className` is the program and `objectId` is omitted (T15's `EscalationInput.objectId` became optional; the doc and Jira summary handle its absence) (round 2). Push the result to `escalations`, run the handler with `e = {kind, message}`, continue.

`exec(cmd, cwd, timeout)` (program code only; `src/runtime/program-exec.ts`): only those three arg names, `cmd` a non-empty string, `cwd` a string (relative to `workspaceRoot ?? root`), `timeout` like `30s`/`1s`/`20m`/`500ms`/`1h` (default 20m). Splitting and spawning sit behind one internal function, `execArgv(cmd)` + `spawnExec(...)`, so after the wave merge they can switch to T23's `splitCommand`/`runCommand` in one place. **Never a shell**: `child_process.spawn(argv[0], rest, {shell: false})`, whitespace split, metacharacters reach the process as plain args. Output goes to a new `<runDir>/exec/<n>.log` (created with `wx`); returns `{exitCode, log: <absolute path>, durationMs}`. Timeout kills the process tree (`taskkill /T /F` on Windows, process-group kill elsewhere) and returns 124. A missing binary returns 127 with the spawn error in the log.

Agent `commands:` never use this runner: they go through the SessionManager's `runCommand` option (T10), which T16's CLI sets to T23's `runCommand` when it builds the SessionManager. The interpreter receives the runner ready-made, so it has nothing to pass on.

Limits: every statement and every loop iteration is a step (default `maxSteps` 1,000,000); `fn` depth default `maxCallDepth` 200. Exceeding either is `LimitExceeded` with "step limit" / "call depth limit (recursion)" in the message. Every 256 steps the interpreter yields to the event loop (`setImmediate`), so timeouts and watchdogs can fire (T11-tester-1). Limits are per run (no module state).

## Files
| File | Purpose |
|---|---|
| `src/runtime/interpreter.ts` | `runProgram`, scopes, statements, expressions, dispatch, try/escalate |
| `src/runtime/values.ts` | `ObjHandle`, `VisionError`, data conversion, deep equality |
| `src/runtime/program-exec.ts` | program `exec`: arg checks, `execArgv`, `spawnExec`, log files, timeout kill |
| `src/runtime/index.ts` | re-exports |
| `tests/unit/interpreter*.test.ts` | unit tests written first |

## Order
1. This plan (commit). 2. Failing unit tests (commit). 3. `values.ts`, `program-exec.ts`, `interpreter.ts`. 4. build, lint, test; fix; commit.

## Risks
- No checker: every name and shape is checked at run time, so a typo surfaces only when its line runs.
- `fn` args are not Ajv-checked against param types (interface-typed params hold handles, which the param schema types as strings); natives and sessions check their own args.
- Program `exec` splits on whitespace only (no quoting) until T23's `splitCommand` replaces `execArgv`. Windows `.cmd` shims (`npm`) do not run without a shell; T23 handles that.
- `parallel for` is sequential until T13.
- The default limits are guesses; T16 may expose flags.

## Proof
`npm run build`, `npm run lint`, `npm test`: all T11 acceptance tests (148) plus every earlier test.
