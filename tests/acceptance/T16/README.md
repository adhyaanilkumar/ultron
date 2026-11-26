# T16 acceptance tests: the CLI

Written by the independent tester before any T16 code exists. Developers never edit files in this folder.
Spec refs: 3.1 (`std/core.ult` is implicit), 5.2, 5.3 (Max plan), 5.5 (CLI, exit codes, plain text), 5.6,
6.2 (Max plan guard row), decisions 13, 16, 34, 37, 40; `tests/acceptance/integration-w6/README.md` (T16 note).

## Invocation (implement to this)

- `package.json` gets `"bin": { "ultron": "dist/cli/bin.js" }`.
- `src/cli/bin.ts` is the entry. Its first line is `#!/usr/bin/env node`. It calls `main(process.argv.slice(2))`
  with the real stdio, then **`process.exit(code)`**. A gate pause must end the process even when stdin still
  holds type-ahead lines (T14-tester finding). The tests leave stdin open after `quit` and expect exit 75.
- `src/cli/main.ts` exports `main` (below). It never calls `process.exit` and never throws.
- The child-process tests run `node dist/cli/bin.js ...`. Run `npm run build` first. `assertBuilt()` fails
  with "run npm run build first" when any `dist/*.js` is older than its `src/*.ts`, so a stale build cannot
  pass or fail a test for the wrong reason.

## API contract: `src/cli/main.ts`

```ts
main(argv: string[], io?: Partial<CliIO>, deps?: CliDeps): Promise<number>   // the exit code

interface CliIO {
  stdout: { write(s: string): unknown; isTTY?: boolean };   // default process.stdout
  stderr: { write(s: string): unknown; isTTY?: boolean };   // default process.stderr
  stdin: NodeJS.ReadableStream;                              // HumanGate input; default process.stdin
  cwd: string;       // the project root; default process.cwd()
  env: Record<string, string | undefined>;   // NO_COLOR etc.; the plan check itself reads process.env (T06/T10)
}
interface CliDeps {
  sdkDriver?: (o: { allowApiKey: boolean }) => AgentDriver;  // default: new SdkDriver(o). Never called for --driver fake
  resume?: (r: ResumeRequest) => Promise<RunResult>;         // T12's resume; default: T12's library function
  check?: (ast: Module, file: string) => CheckDiagnostic[];  // T03's checker; default: none
}
interface ResumeRequest {
  runId: string; root: string; runDir: string;   // runDir = <root>/.ultron/runs/<runId>
  runner: SessionRunner;                         // the SessionManager the CLI built (driver + runCommand)
  allowApiKey: boolean; binds: Record<string, string>;
}
interface CheckDiagnostic { severity: "error" | "warning"; code: string; message: string; line?: number; column?: number }
```

## Commands, flags, exit codes

- **The project root is the cwd.** Objects go in `<cwd>/.agents/`, the build in `<cwd>/.ultron/build/`, and
  runs in `<cwd>/.ultron/runs/<runId>/`. Files are given as relative, absolute, forward-slash or backslash
  paths, with spaces, and with a lower-case drive letter.
- **`std/core.ult` is implicit** (spec 3.1). `examples/reviewers.ult` checks, builds and runs as it is. Parse
  diagnostics give the line in the user's own file, not in `core.ult` + file.
- `ultron check <file>` parses, compiles (writes nothing) and calls `deps.check` when there are no parse
  errors. Exit 0, or 2 on any error. Each diagnostic prints as `<path>:<line>:<col>: error: <message>`. A
  compile diagnostic has no position, so its line must name its code (e.g. `multiple-programs`). Warnings are
  printed but exit 0. **T03 is not merged (ESC-11)**: until it is, only parse and compile diagnostics exist,
  and T03 plugs in as `deps.check` (or its default).
- `ultron build <file>` does the same, then T05's `writeBuild(cwd, ...)`. Exit 0 or 2. On error no
  `program.json` is written.
- `ultron run <file> [--arg k=v]... [--bind I=C]... [--driver fake --fixtures <dir>] [--allow-api-key]
  [--max-steps <n>] [--max-depth <n>]` builds, then runs `runProgram` with:
  - a `SessionManager` built with **`runCommand` from `src/runtime/exec.ts`**, so agent `commands:` work;
  - `registerGates` on io.stdin/io.stdout;
  - escalators by class name (`FileEscalator` is T15's FileEscalator, `JiraEscalator` is T15's);
  - `binds`, `allowApiKey`, and `limits: { maxSteps, maxCallDepth }`.
- Run output on stdout: a line `run: <runId>` (the id matches `[A-Za-z0-9_-]+`), one line
  `escalation: <id> <path>` per escalation, and on finish exactly one line `result: <JSON.stringify(value)>`
  (`null` for no value). Errors go to stderr and name the kind (e.g. `CommandFailed: boom on purpose`).
- `ultron resume <runId> [same flags as run]` checks that the id is a plain name (else 2) and that the run dir
  exists (else exit 1, naming the id, without calling resume). It then calls `deps.resume` and maps its
  outcome like `run` does.
- `ultron objects` prints one line per object in `.agents/<Class>/<id>/`. The line holds the class, id and
  session id as whitespace-separated words. `.failed` and other dot dirs are skipped. Exit 0.
- Exit codes:
  - 0: ok.
  - 1: runtime error. This includes T11's fatal `ProgramError`/`LimitExceeded`/`Internal`, an uncaught
    `Rejected`, a bad or missing program arg (runProgram's input check), `--bind` to a missing class, a
    missing fixture, a plan-check refusal, or an unknown run id.
  - 2: check or build errors, **and usage errors**. Usage errors include an unknown command or flag, a flag
    the command does not take, a missing file or a directory, and a malformed `--arg`/`--bind` (no `=`,
    empty name, missing value, a repeated `--arg` name). They also include `--driver` other than `fake`/`sdk`,
    `--driver fake` without `--fixtures` or the reverse, a missing fixtures dir or malformed fixture JSON, and
    `--max-steps`/`--max-depth` that are not a positive whole number (`abc`, `0`, `-1`, `1.5`, empty). A
    usage error starts no run and creates no object.
  - 3: finished with escalations.
  - 75: paused. That is a `UsageLimit` or a `GatePaused` (quit, EOF). The output then contains
    `ultron resume <runId>`. Note that runProgram wraps a GatePaused as `VisionError("Internal")` with the
    GatePaused as its `cause`; that case must still exit 75.
- `--arg k=v` splits at the first `=`, and the value stays text.
- `--fixtures <dir>` holds one `<Class>.<method>.json` per key, holding `FakeStep[][]` (one step list per call
  index, spec 6.1).
- Output is plain text: no ESC/ANSI, no C0 controls except TAB/LF/CR, no C1, even on a TTY with `FORCE_COLOR`,
  and with `NO_COLOR`.

## Safety

The SDK is never invoked. Every child `run` uses `--driver fake`. The child env is built from scratch: OS
basics, an empty fake home and `CLAUDE_CONFIG_DIR`, and no `ANTHROPIC_*`/`CLAUDE*` variables. In-process tests
always inject `sdkDriver`. `T16_CLI_MODULE`/`T16_CLI_BIN` (tester-only) point the helpers at a throwaway stub.

## Ambiguities (tester's choices; the owner may change them)

- Usage errors exit 2 (§5.5 names 2 only for check/build errors).
- A missing or unknown program arg is exit 1 (it is runProgram's ProgramError), not 2.
- An unknown run id on `resume` is exit 1.
- The stdout line formats (`run:`, `result:`, `escalation:`) and the fixtures-dir layout are not in the spec.
- `--arg` values are always text. Typed parsing (a `number` param) is not tested.
- `std/core.ult` has no `Escalator`/`FileEscalator` yet (§5.1 lists them). `escalatingSource()` declares them
  only when core.ult does not.
- `ANTHROPIC_AUTH_TOKEN` (decision 24) is not tested here. T19 is ESC-10.
- Risk: T01's build test rewrites `dist/` while other suites run (T24 fixes that in this wave), so a child test
  could see a half-written `dist/`.
