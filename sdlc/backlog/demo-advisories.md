# Advisories from the Mini build demo (T38, 4 items)

**Status:** parked
**Added:** 2026-11-28, T38 tester (round 1 verify), written down by the T38 developer (round 2)

The demo (`examples/demo/mini-build.ult`) lets the runtime decide with its own `exec(cmd: "node --test", ...)` run. That run is honest about the exit code, but three things around it are weaker than they look. None blocks the demo (the viewer runs code written for his own request, on his own machine); each matters once ultron runs code from agents nobody watches.

## 1. Generated code runs with the viewer's full environment, files and network
**Problem.** The path guard and the tool allowlist cover the agents' tools only. The code the Developer writes (and the tests the Tester writes) then run under `node --test`, started by the runtime as a plain child process: the viewer's whole environment (every variable, the plan login's files in the home folder), every file the user can read or write, and the network. An agent that cannot write outside `project/src/` with its tools can do it one step later from the code it wrote.
**Idea.** A sandbox for `exec`: an allow list for the child's environment, a working folder it cannot leave (Node's permission model `--permission --allow-fs-read/--allow-fs-write`, or a container), no network by default. T38 round 2 only masks secret-looking environment values in the `tail` text that goes back into a prompt (`redactSecrets`, decision 65); the child still sees them.
**Open questions.** Which sandbox works the same on Windows, macOS and Linux without Docker? Is the Node permission model enough when the command is not `node`?

## 2. Generated code can make the runtime's test run pass without being right
**Problem.** The tests and the code load into one Node process. Code under `project/src/` can overwrite the methods of `node:assert/strict` (or `process.exit`, or the test runner's hooks) when it is imported, so every assertion passes and `node --test` exits 0. The runtime's verdict (`passed: true`) is then true about the exit code and false about the code. The Tester cannot stop it: it wrote its tests before the code existed.
**Idea.** Run the tests against the code in a way the code cannot reach: freeze the assert module before the code loads (`--import` a runtime-owned preload that freezes `node:assert` and records results itself), or have the runtime run a second, runtime-owned check (a known-failing probe test that must fail). A reviewer agent that reads the diff is advisory only.
**Open questions.** How far to go for V0? Any in-process defence can be beaten by code in the same process; a separate process per side needs a protocol.

## 3. The result's `files` list is what the agents report, not what the runtime saw
**Problem.** The demo's result holds `files: [tests.files, code.files]`, the structured output of the Tester and the Developer. An agent can leave a file out, or name one it never wrote; the run still prints the list next to the runtime's own `tests` verdict, which makes it look checked. (Design rule: only the runtime's own run counts; agent-reported results are advisory.)
**Idea.** Let the runtime report what was written: the guard's journal already records every allowed Write and Edit with its path, so a native such as `written(by: object)` or a `files` field on the call record could give the program the real list. Until then the demo's guide could say "as reported by the agents".
**Open questions.** Per object, per call or per run? Should deleted or overwritten files be listed?

## 4. A workspace path in a prompt does not resolve from the agent's folder (added by the T38 developer, round 2 live call)
**Problem.** A session's working directory is the object dir (`.agents/<Class>/<id>/`), but a class's `workspace` globs (`project/test/**`) are relative to the project root. A live Tester told to write `project/test/<name>.test.js` wrote it under its own folder (denied 3 times, then into `public/project/test/`), so the runtime's test run found no tests. The demo's prompts now spell the path from the agent's folder (`../../../project/test/`), which every program author would have to know.
**Idea.** The runtime already adds two notes to a prompt (decision 66: the file path of a doc ref, the object's own ref). A third could name the workspace root from the working directory for a class that has workspace globs, or the session could start in the workspace root with the object dir named instead.
**Open questions.** Which working directory is right for an agent with both state files and a workspace?
**Update (T38 developer, round 3, 2026-11-28).** The first full live run failed on exactly this (the haiku Tester wrote to `<demo>/test/`, was denied and wrote nothing). Decision 67 adds the note: a class with workspace globs gets them as full paths in every prompt. Measured on haiku: 3 of 3 Tester calls wrote the test file at the full path with no denied call. Still open: a denial's reason does not say where the class may write (a hint there would help a model that guessed wrong; it changes the guard's messages, so it needs its own task), and the working-directory question above.
