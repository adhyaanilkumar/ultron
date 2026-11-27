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

# Round 2 (2026-11-27)
Author: Developer subagent (Fable 5.2, effort high), on the tester's verify commit ef3256d. Reads: the round 1 plan above; `tests/acceptance/T35/verify.test.ts` (4 red) and `cli-usability.test.ts` (1 red); `tests/acceptance/T29/verify.test.ts:296-313` (the tester's updated no-program assertion); `tests/acceptance/T16` (what it pins about a key on the fake driver). MCPs used: none.

## Attempt history
- **Round 1 (Opus 5.5, 70a7ec7)** wrote ONE billing check for every case: all four `BILLING_VARS` names, "set" meaning any non-blank value, run on both drivers before the driver was even looked at. It also kept the no-program message at one line, because T29 pinned one line then.
- **Why it failed (tester, ef3256d):**
  1. The fake driver starts no Claude Code program, so a cloud switch cannot bill there; `v0-lang` runs `--driver fake` with `CLAUDE_CODE_USE_BEDROCK=1` (exit 0) and round 1 refused it: a regression for offline demos. Only a key or token was ever refused on the fake driver (the session guard, `PLAN_AUTH_VARS`; T16 pins it).
  2. `CLAUDE_CODE_USE_BEDROCK=0` was refused as "would bill per call", which is untrue: Claude Code reads `0` as off (the tester's live call). Round 1 treated a boolean switch like a credential.
  3. The no-program message had no advice line. The owner decided (2026-11-27): T29's first line stays, plus exactly one advice line; the tester changed T29's assertion to accept that.
- **What round 2 does differently:** the model has two axes that round 1 folded into one. (a) **Which driver**: the fake driver's check set is the session guard's own (`PLAN_AUTH_VARS`, the same predicate, one shared function), nothing more. (b) **Which kind of variable**: a credential is set when non-blank; a provider switch is a boolean read the way Claude Code reads it, with a third state, "unclear", that fails closed.

## The model
| | Credential variables (`PLAN_AUTH_VARS`: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`) | Provider switches (`PROVIDER_SWITCH_VARS`: `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`) |
|---|---|---|
| A problem when | any non-blank value (a key is a key whatever it says: `0` and `false` are set) | **on**, or **unclear** |
| `--driver fake` | checked (as `v0-lang`'s session guard does; T16) | **not looked at** (no Claude Code program starts) |
| real driver | checked | checked |
| `--allow-api-key` | skipped | skipped |

**Reading a switch** (`readSwitch(value)`), matching Claude Code: the bundled CLI (`@anthropic-ai/claude-agent-sdk-win32-x64` 0.3.331, `claude.exe`) holds exactly one truthy reader, `.toLowerCase().trim();return["1","true","yes","on"].includes(` (found with `grep -c -a -F`, count 1; its twin for `["0","false","no","off"]` also 1), and reads `process.env.CLAUDE_CODE_USE_BEDROCK` only as the argument of a call (`(process.env.CLAUDE_CODE_USE_BEDROCK)` found; no `!!process.env...` and no `===`). So: lower-case, trim, then
- **on**: `1`, `true`, `yes`, `on` (the same normalisation as the CLI, so whatever the CLI reads as on, ultron reads as on);
- **off**: `0`, `false`, `no`, `off`, empty, blank; an unset variable is off;
- **unclear**: anything else (`2`, `maybe`, a long value). The 0.3.331 CLI reads these as off, but ultron does not lean on that: it refuses, names the variable and says the value is not understood (fail closed; another CLI version could read them differently).

A name with several candidate values (plan-guard's `effectiveChildEnv`: `process.env` overlaid by `io.env`, win32 names folded to upper case) is on when any value is on, else unclear when any is unclear, else off.

## Files
| File | Change |
|---|---|
| `src/session/plan-guard.ts` | `PROVIDER_SWITCH_VARS` (the two switches); `BILLING_VARS = [...PLAN_AUTH_VARS, ...PROVIDER_SWITCH_VARS]` (same four names, same order; `PLAN_AUTH_VARS` untouched). New exported `planAuthVarsSet(sessionEnv, platform)`: the `PLAN_AUTH_VARS` names with a non-blank value; `assertPlanAuthOn` calls it (its filter moved, behaviour unchanged), so the CLI's fake-driver check and the session guard are one predicate. |
| `src/cli/setup.ts` | `readSwitch(value)`; `billingVars(env, platform, driver)` returns `{ set, unclear }` (names only) and replaces `billingVarsSet`; `billingProblem(set, unclear = [])` words the unclear case. |
| `src/cli/main.ts` | `sessionChecks` passes the driver to `billingVars`; the no-program message gets its advice line. |
| `tests/unit/cli-billing.test.ts` (new), `tests/unit/cli-setup.test.ts`, `tests/unit/cli-help.test.ts` | Developer unit tests (below). |

## The exact messages (round 2 additions; the round 1 messages stay)
- A switch on, or a credential set: unchanged (`CLAUDE_CODE_USE_BEDROCK is set, so this run would bill per call instead of using your Claude plan.` / `Unset it to use your Claude plan, or pass --allow-api-key. To unset it: ...`).
- Unclear only: `CLAUDE_CODE_USE_BEDROCK has a value ultron does not understand (on is 1, true, yes or on; off is 0, false, no or off), so this run could bill per call instead of using your Claude plan.` (two names: `A and B have values ultron does not understand (...)`), then the same advice line.
- Both kinds: `ANTHROPIC_API_KEY is set, and CLAUDE_CODE_USE_VERTEX has a value ultron does not understand (...), so this run would bill per call instead of using your Claude plan.` The advice line lists every name (set first, then unclear).
- No program block: `<file>: error: the file has no program to run.` (T29's line, unchanged) / `Add a program block to it (see examples/hello.ult), or run a file that has one.` Exit 2, nothing after it, the same advice for every file (`std/core.ult` too).
- Never a value, in any of them.

## Order
1. Commit this section.
2. Commit failing unit tests: every switch spelling (`1 true TRUE yes on 0 false FALSE no off ""`, blank, spaces around, `2`, `maybe`, a very long value); credentials with `0` and `false` still set; `billingVars(..., "fake")` equals the session guard's refusal for a matrix of envs and never has an unclear name; through `main`: the fake driver runs with a switch on or unclear and still refuses a key in two lines; the real driver runs with a switch off and refuses on and unclear without printing the value; the no-program advice line.
3. Commit the fix; run build, lint and the allowed vitest command.

## Risks
- A CLI version whose reader differs from 0.3.331's (for example one that reads `enabled` as on) is covered only by the fail-closed rule: every value outside the two lists is refused. A version that read `0`, `false`, `no` or `off` as on would get past the variable check, but the login check (`claude auth status --json` says `third_party`) would still refuse it on the PATH `claude`.
- The switch check reads the environment only. A switch set in a Claude Code settings file (`env` in `settings.json`) is not seen here; the login check is what catches it. Other provider switches (for example Foundry) are not in the list: the parked Max-plan hardening work (ESC-12).
- win32 folds variable names to upper case, so `claude_code_use_bedrock=1` is the same switch there; elsewhere a lower-case name is a different variable (as the OS and Claude Code see it).
- On the fake driver a key is refused by the CLI check (two lines, before anything is written) where `v0-lang` refused it at the first session (one `error:` line after `run:`). Same set of variables and values; a fake-driver program that can create an agent object but never does is refused here and ran on `v0-lang` (round 1's behaviour, pinned by T35's "on the fake driver too" test).
- An in-process caller that injects `sdkDriver` still gets the switch check (the driver is the real one as far as the flags say); on a host with a switch on, T30/T31's in-process runs would be refused (unchanged from round 1).
- `plan-guard.ts` is guard code: the change there is a moved filter and two exports; T19's tests are in the proof run.

## Proof (round 2)
The same three commands as round 1.
