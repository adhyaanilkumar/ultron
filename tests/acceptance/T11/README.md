# T11 acceptance tests: interpreter core

Written by the independent tester (round 0, red first) from `sdlc/v0/tasks.md` T11 and `sdlc/v0/spec.md`
§3.2, §3.4, §3.5, §4 (try/escalate, Errors, Polymorphism: dispatch, Gates rows), §5.1, §5.4, §6.2 (Inheritance /
dispatch, try / escalate, Exec rows). Developers never edit this folder.

## API contract (implement to this)

Module `src/runtime/interpreter.ts` (the tests load it by file URL; also re-export it from `src/runtime/index.ts`).

```ts
import type { ClassIR, ProgramIR } from "../compiler/index.js";
import type { EscalationResult, Escalator, ErrorKind } from "../escalation/index.js";
import type { SessionRunner } from "../session/index.js";
import type { NativeRegistry, ObjectRef } from "./index.js";

export interface RunProgramOptions {
  program: ProgramIR;
  classes: Record<string, ClassIR>;      // every compiled class by name (T05), abstract ones too
  enums: Record<string, string[]>;       // enum name -> values; a bare name that is no variable but is an enum
                                         //   value evaluates to that string (`new Summarizer(tone: plain)`)
  args: Record<string, unknown>;         // program params; Ajv-checked against program.input before anything runs
  root: string;                          // project root: objects in <root>/.agents/ (T09 newObject)
  workspaceRoot?: string;                // a relative exec `cwd` resolves here (default: root)
  runDir: string;                        // .ultron/runs/<run>: exec logs in <runDir>/exec/; EscalationInput.runDir
  runner: SessionRunner;                 // prompt methods + prompted constructors (T10 SessionManager in e2e)
  natives?: NativeRegistry;              // native methods (T09 registry: gates, escalators)
  binds?: Record<string, string>;        // --bind I=C; wins over the program's `bind`
  escalators?: Record<string, (target: ObjectRef) => Escalator>; // by the class of the `escalate … to` object
  allowApiKey?: boolean;                 // passed on to newObject / SessionCall
  limits?: { maxSteps?: number; maxCallDepth?: number };  // both have finite defaults
  log?: (line: string) => void;
}
export interface RunResult { value: unknown; escalations: EscalationResult[] }
export function runProgram(o: RunProgramOptions): Promise<RunResult>;
```

A failed run rejects with an `Error`. Errors from `raise` and from sessions carry `kind: ErrorKind`.

## Behaviour the tests pin

- **Statements**: `let` binds in the current block; a `let` inside a block is not visible after it. Assigning an
  undeclared name fails. `fn` params are assignable locals; the caller's variable does not change. `return`
  leaves the fn or the program, also from inside `if`/`while`/`try`. A program with no `return` gives `value`
  `undefined` or `null`. `for` needs a list (a variable or member path); `match` compares the subject to the
  case names, then `_`. No match and no `_` fails with the value in the message.
- **Expressions**: `== != < <= > >=`, `and or not`, unary minus, parentheses, object and list literals.
- **Fail closed** (no checker in V0): unknown variable, fn, fn arg, method, class or unbound interface; a missing
  fn arg; a method call on a non-object; bad args. Each fails with an error that names the problem.
- **Limits**: every statement and every loop iteration counts as a step (`while true { }` must stop).
  Too many steps fails with "step" or "limit" in the message. Too deep `fn` recursion fails with "depth" or
  "recursion", never a `RangeError`. A later run is not affected.
- **bind / dispatch**: `new I(..)` builds the bound class. `binds` overrides `bind`. An override that names an
  unknown class, or a class whose `implements` does not include `I`, is refused before any driver call. A
  method call looks the method up in the object's `ClassIR.methods`. Native methods go to
  `natives.invoke`. Prompt methods go to `runner.call` with the object's `sessionId`, which the interpreter keeps
  up to date, so the second call resumes the session.
- **Doc refs**: member access on a `vis://<Class>/<id>/<access>/<path>` value reads that field of the doc's YAML
  frontmatter (`n.status`, as in sdlc.ult's `tasks.waves`).
- **Gates**: `await approval(..)` is the compiler's `g.approve(subject, ask)`. It works with any `Gate` class.
  A missing gate, or one that is not an object, fails with no call.
- **try / escalate**: each round runs the block in a fresh scope with `round` (1-based) and `lastError` (`""`
  in round 1, then text holding the previous error). On success the `try` ends. After the last round failed:
  evaluate the target. It must be an object whose class has an `escalators` entry; otherwise the run fails. Call
  `escalate(EscalationInput)` once with `runDir`, `kind` (the last error's), all `rounds` (`round` 1..n,
  `error` text) and `lastErrors`. For a failed method call, also send `className`, `method` and `objectId` of
  that call. Push the result to `RunResult.escalations`. Then run the handler with `e` = `{kind, message}`
  and continue after the `try`. `return` inside `try` is not an error. `UsageLimit` is never retried or
  escalated: the run fails with `kind: "UsageLimit"` (pause, exit 75).
- **raise** (spec decision 34, corrected by T25): user code may raise only 3 kinds: `Rejected`,
  `CommandFailed` and `Raised`. `raise K(msg)` with one of them has `kind: K`. Any other name (a runtime-only
  kind like `UsageLimit`, or an unknown name) gives `kind: "Raised"` with `raisedAs: "K"` (decision 39, T25).
  The message holds `msg`.
- **exec** (program code only): `exec(cmd, cwd, timeout)` splits `cmd` on whitespace and spawns argv with **no
  shell**. Metacharacters reach the process as plain args. It writes stdout and stderr to a new
  `<runDir>/exec/<n>.log` and returns `{exitCode, log, durationMs}`, where `log` is an absolute path or a
  `file://` URL. `timeout` looks like `"30s"`, `"1s"` or `"20m"`. On timeout it kills the process and returns a
  nonzero `exitCode`. Any other arg (for example `shell: true`), or no `cmd`, is refused before spawning. A
  missing binary gives a nonzero exit or kind `CommandFailed`. `exec` inside an agent (an `ensures exec(..)`)
  is refused with "exec" in the message, with no request for that method and no spawn. Agent `commands:` use
  the SessionManager `runCommand` option (T23), never the interpreter's own spawn.
- **Examples**: `hello.ult` and `reviewers.ult` (with the std stub, as in T05) run end to end on FakeDriver through
  the real `newObject` and `SessionManager`.

## Files

| File | What |
|---|---|
| `helpers.ts`, `programs.ts`, `fixtures.ts` | Loader, the shared declarations (`DECLS`), test programs, worlds, the recorder natives, the stub escalator, FakeDriver fixtures |
| `helpers-proof.test.ts` | Proves the helpers, programs and fixtures against the real T02-T10/T15 code. It passes before T11 exists |
| `statements.test.ts`, `dispatch.test.ts`, `try.test.ts`, `exec.test.ts`, `examples.test.ts` | The criteria |

Note: if a limit test hangs instead of failing, the interpreter's loop never yields to the event loop and doesn't
count steps per iteration, so Vitest's timeout can't fire.
