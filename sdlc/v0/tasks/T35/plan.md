# plan.md: T35 a CLI someone who did not write it can use
Task: T35. Branch `v0/T35-cli-usability` (worktree `C:/git/.ultron-work/v0-T35`), on the tester's commit 09203f1 (based on `v0-lang` 744c0ff). Author: Developer subagent (Opus 5.5, effort high), round 1, 2026-11-27.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T35; `tests/acceptance/T35/` (never edited here); `src/cli/*`; `src/session/plan-guard.ts`; `src/runtime/exec.ts`; `tests/acceptance/T16`, `T28`, `T29` (what they pin); `README.md` (commands and flags).
MCPs used: none.

## The model
The CLI has three kinds of answer, decided before anything is built or written:
1. **Help and version** (stdout, exit 0). Parsed first, so they work with no `claude`, any Node and any file.
2. **Usage errors** (stderr, exit 2): the first line names the offender (`ultron: unknown option --bogus for run.`), then the help of that command (or the top-level help). **File problems** (exit 2) are a kind of usage error with exactly two lines: the problem naming the file, then one line of advice, and no help dump.
3. **Setup problems** (stderr, exit 1): exactly two lines, problem then advice, plain words, never a value.

## Files
| File | Change |
|---|---|
| `src/cli/args.ts` | `Command` gets `{ cmd: "help"; topic?: CommandName }` and `{ cmd: "version" }`. `help`, `--help`, `-h` first give help (a topic after them, `--help`/`-h` repeated is ignored); `--help`/`-h` anywhere after a command (not as the value of a value flag) gives that command's help before anything else is parsed. `--version` alone gives the version. New `FileProblem extends UsageError` (`advice`), thrown for `check`/`build`/`run` with no file or an empty file name (still `instanceof UsageError`, so `tests/unit/cli-args.test.ts` holds). Every flag shown in help is a quoted literal here (the T35 indirection test). |
| `src/cli/help.ts` (new) | `TOP_HELP`, `COMMAND_HELP[cmd]`, `helpFor(cmd?)`. Every README command and run flag, plus `--help` and `--version`, one example each (`ultron run examples/hello.ult --arg file=file:///path/to/notes.md`, ...). `--allow-api-key` says it bills per call. Lines under 120 characters. `USAGE` in args.ts becomes the top help (kept as an export). |
| `src/cli/setup.ts` (new) | Pure message builders and checks: `checkNodeVersion(version)`, `billingVarsSet(env, platform)`, `billingProblem(names)`, `readLoginStatus(stdout, code)`, `loginProblem(probe, allowApiKey)`, `canStartSession(program, classes, binds)`; and the default probe `probeClaudeLogin({ env, cwd, timeoutMs })`. |
| `src/cli/project.ts` | `resolveSource` throws `FileProblem`: no such file, a folder, an empty name, a name not ending in `.ult` (any case). |
| `src/cli/main.ts` | Prints help/version (`ultron <version>`, read from the package.json next to `std/`, found through project.ts's `CORE_PATH`: `tests/unit/dist-self-contained.test.ts` pins the files that use `import.meta`, so main.ts adds none); the Node check; `FileProblem` as two lines; the setup checks in `run` and `resume`; `CliDeps.probeLogin` and `CliDeps.nodeVersion`. |
| `src/session/plan-guard.ts` | `BILLING_VARS = [...PLAN_AUTH_VARS, "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"]` (see Risks for why `PLAN_AUTH_VARS` keeps its two names). |
| `tests/unit/cli-setup.test.ts`, `tests/unit/cli-help.test.ts` (new) | Developer unit tests (TDD). |

## Where each check runs, and in what order
- **Every command but help and version:** after the argv is parsed, `checkNodeVersion(deps.nodeVersion ?? process.version)`. Usage errors are found first (parsing needs no Node feature).
- **`run`:** resolve the file (file problems, exit 2), load and check it (diagnostics, exit 2), the no-program line (unchanged, exit 2), then **the session checks**, then the build, `run:` and the run.
- **`resume`:** the run-id dir, `cli.json` and source checks (unchanged), load, then **the session checks**, then `run:` and the resume.
- **The session checks** run only when `canStartSession` is true: some class the program can create (each `new C` in the program body and its fns, through program binds and `--bind`; an interface or abstract name counts every class that implements or extends it) has a constructor with a prompt or a method that is neither native nor abstract. So T16's ECHO and GATED (a native HumanGate) need no `claude`, and an imported but unused agent class does not count. In order:
  1. **Billing variables** (both drivers, since T16 already refuses a key on the fake driver; skipped with `--allow-api-key`): the `BILLING_VARS` names set to a non-blank value in `process.env` overlaid by `io.env` (plan-guard's `effectiveChildEnv`: the env the session guard reads; win32 names fold to upper case).
  2. **The `claude` program** (real driver only): `resolveExecutable("claude", cwd, io.env)` (PATH, and PATHEXT on Windows).
  3. **The login** (real driver only): `claude auth status --json` in the project cwd, env `io.env`, stdin and stderr ignored, stdout kept up to 64 KB, killed (whole tree, exec.ts's `killTree`) after **20 s**; the answer waits for the kill (at most 3 s more), so no `claude` ultron started outlives the check. A `.cmd`/`.bat` runs through `cmd.exe /d /s /c` with exec.ts's `cmdLine` (refuses `%`, `&`, ... in the path: reported as "could not read").
- **Never** for `check`, `build`, `objects`, help, version, or a program that cannot start a session; steps 2 and 3 never on `--driver fake`.

## How the login probe is injected
`CliDeps.probeLogin?: (o: { env, cwd, timeoutMs }) => Promise<LoginProbe>`, where `LoginProbe` is `{ kind: "missing" }` (no `claude`), `{ kind: "timeout" }`, `{ kind: "failed" }` (could not start) or `{ kind: "exited", code, stdout }`. Default: `probeClaudeLogin`. When `deps.sdkDriver` is injected and `deps.probeLogin` is not, steps 2 and 3 are skipped (in-process tests that inject a driver never start the real `claude`). In-process callers without PATH in `io.env` get "not found", never the host's `claude`.

## Reading the status (`readLoginStatus`)
JSON.parse of the trimmed stdout (a repeated key: the last one wins, as in any JSON reader). It must be a plain object with a boolean `loggedIn` and a string `authMethod` at the top level, else **unreadable**. `loggedIn: false`, `authMethod: "none"`, or a non-zero exit with readable JSON: **logged out**. `claude.ai`: **plan**. `api_key`: **API key**; `third_party`: **cloud**; anything else: **other**. Only `loggedIn`, `authMethod` and the exit code are read; nothing from the status is printed or kept. With `--allow-api-key`, any logged-in method passes.

## The exact messages
- Node: `ultron needs Node 20 or newer, but this is Node 18.19.0.` / `Install Node 20 or newer from https://nodejs.org, then run ultron again.`
- Billing (one): `ANTHROPIC_API_KEY is set, so this run would bill per call instead of using your Claude plan.` / `Unset it to use your Claude plan, or pass --allow-api-key. To unset it: unset ANTHROPIC_API_KEY (bash, zsh) or Remove-Item Env:ANTHROPIC_API_KEY (PowerShell).` Two names: `A and B are set, ...` / `Unset them ..., or pass --allow-api-key. To unset them: unset A; unset B (bash, zsh) or Remove-Item Env:A; Remove-Item Env:B (PowerShell).` The sentence T16 pins, `Unset it to use your Claude plan, or pass --allow-api-key.`, is kept exactly.
- No `claude`: `Claude Code (the claude program) was not found on PATH.` / `Install it with: npm install -g @anthropic-ai/claude-code, log in by running claude, then run ultron again.`
- Logged out: `Claude Code is not logged in.` / `Start claude and type /login to log in with your Claude plan, then run ultron again.`
- API key / cloud / other login: `Claude Code is logged in with an API key, not with a Claude plan.` (`a cloud provider account`, `a login ultron does not know`) / `Start claude and type /login to log in with your Claude plan, or pass --allow-api-key to bill per call.`
- Unreadable: `ultron could not read the login status from claude auth status.` / `Run claude auth status yourself to see what is wrong, then run ultron again.`
- Hang: `Claude Code did not answer claude auth status within 20 seconds, so ultron could not read the login status.` / `Run claude auth status yourself to see what is wrong, then run ultron again.`
- `run` with no file: `ultron: run needs a program file (a .ult file).` / `Give the path of a .ult file, for example: ultron run examples/hello.ult --arg file=file:///path/to/notes.md`. `check`/`build` with no file keep T16's first line, which T29 pins (`ultron: check takes exactly one file, got 0.`), plus the same kind of advice.
- Empty name: `The program file name is empty.` / `Give the path of a .ult file, for example: ...`
- Missing: `ultron: no such file: <abs>` / `Check the name and the folder; a relative path starts in the current folder.` (the first line is T16's, pinned by T29)
- Folder: `ultron: not a file: <abs> (it is a folder)` / `Give the path of a .ult file inside it.` (T29 pins `ultron: not a file: <abs>`)
- Not `.ult`: `ultron: not a .ult file: <abs>` / `ultron runs Vision programs, whose files end in .ult; rename the file or pick another one.`
- A `resume` of a run whose `run.json` says `finished` skips the session checks (it starts no session; T12 answers "already finished", which `tests/unit/t17-sdlc-wiring.test.ts` pins on the real driver).

## Order
1. Commit this plan.
2. Commit failing unit tests (`tests/unit/cli-setup.test.ts`, `tests/unit/cli-help.test.ts`).
3. Commit the fix; run build, lint, and the allowed vitest command.

## Risks
- **T29 vs T35 (one assertion cannot hold):** `tests/acceptance/T29/verify.test.ts:306-307` pins the no-program stderr to exactly one line, `<file>: error: the file has no program to run.`; T35 (`cli-usability.test.ts` "a file with no program block") wants two lines. The task text names "a run started with no program file" (no file given), which T35 also tests and this plan covers; earlier work must not break, so the no-program line stays as T29 pins it and that one T35 test stays red.
- **`PLAN_AUTH_VARS` stays two names:** `tests/unit/session/plan-guard.test.ts:160-161` pins it to `[ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN]` (T19's developer test), and the session guard for the cloud switches is the parked T21 work (ESC-12). The CLI check uses `BILLING_VARS` beside it. T30 and T31 tests stub `PLAN_AUTH_VARS` to blank; a host with `CLAUDE_CODE_USE_BEDROCK` set would now refuse their in-process runs at the CLI (they inject `sdkDriver`, so only the billing step runs).
- A non-blank `CLAUDE_CODE_USE_BEDROCK=0` counts as set (fail closed).
- An unknown plan login method (for example a `CLAUDE_CODE_OAUTH_TOKEN` login, if its `authMethod` is not `claude.ai`) is refused as "a login ultron does not know"; `--allow-api-key` gets past it.
- A `claude` path holding `%`, `!`, `^`, `&` on Windows cannot be run through cmd.exe safely: "could not read".
- The 20 s limit: a very slow first `claude` start could hit it.
- `canStartSession` cannot see an object that reaches a program only as an argument; V0 programs create their objects with `new`.

## Proof
`npm run build`, `npm run lint`, and `npx vitest run --project process --project default tests/acceptance/T35 tests/acceptance/T16 tests/acceptance/T19 tests/acceptance/T28 tests/acceptance/T26 tests/acceptance/T29 tests/acceptance/T31 tests/unit`.
