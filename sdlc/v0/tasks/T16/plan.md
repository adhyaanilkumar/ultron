# plan.md — T16 CLI
Task: T16 (wave 7), rounds 1-2. Branch `v0/T16-cli` (worktree `C:\git\.ultron-work\v0-T16`), from `v0-lang` at 560b45f plus decision 40 (2b0ed3a) and the tester's commit 8cd2350. Author: Developer subagent, 2026-11-25.
Reads: `sdlc/v0/tasks.md` T16; `sdlc/v0/spec.md` §3.1, §5.3, §5.5, §5.6, decisions 1-41 (34, 37, 40); `sdlc/v0/lessons.md` (T16-tester-1); `tests/acceptance/integration-w6/README.md` (T16 note: pass T23's `runCommand`); `tests/acceptance/T16/README.md` (the API contract; never edited by the developer).

## Files
| File | Purpose |
|---|---|
| `package.json` | `"bin": { "ultron": "dist/cli/bin.js" }` |
| `src/cli/bin.ts` | `#!/usr/bin/env node`; `main(process.argv.slice(2))`, waits for stdout/stderr to flush, then `process.exit(code)` (a gate pause ends the process even with stdin open) |
| `src/cli/main.ts` | `main(argv, io, deps)`: never throws, never calls `process.exit`; dispatches `check`, `build`, `run`, `resume`, `objects` |
| `src/cli/args.ts` | Pure argv parser: per-command allowed flags, `--arg k=v` (split at the first `=`, text value, no repeats), `--bind I=C`, `--driver fake|sdk` with `--fixtures`, `--allow-api-key`, `--max-steps`/`--max-depth` (positive whole numbers). Throws `UsageError` (exit 2) |
| `src/cli/output.ts` | `plainWriter` (drops ESC, C0 except TAB/LF, DEL, C1, bidi and invisible characters from every write, on a TTY too), diagnostic formatting `<path>:<line>:<col>: error: <message>` |
| `src/cli/exit.ts` | Exit codes `0 1 2 3 75`; `exitCodeOf(err)`: `UsageLimit` kind or a `GatePaused` anywhere in the `cause` chain is 75, anything else 1; `errorLine(err)` names the kind |
| `src/cli/project.ts` | Loads a `.vis` file: resolves the path against the cwd (relative, absolute, `/` or `\`, spaces, lower-case drive), refuses a missing file or a directory (usage), parses the file alone (parse diagnostics, checker), then `std/core.vis` + the file as one text for the compiler, compiles (`root` = cwd), runs `deps.check` only when there are no parse errors, collects classes, enums and schemas |
| `src/cli/run.ts` | `run` and `resume` wiring: fixtures dir (`<Class>.<method>.json` -> `FakeStep[][]`), driver choice, `SessionManager` with `runCommand` from `src/runtime/exec.ts`, `NativeRegistry` + `registerGates` on io.stdin/io.stdout, escalators by class name (`FileEscalator`, `JiraEscalator`), run id and run dir, `cli.json` (the source path) in the run dir so `resume` can rebuild the classes |
| `src/compiler/index.ts` | Round 2: `moduleSet(modules)` and `compileModules(modules, options)`, the smallest multi-module entry: a view over every module's decls; the last (main) module gives the package line and the file. `compile` is unchanged |
| `tests/unit/cli-*.test.ts` | Developer unit tests (TDD): args, output, exit mapping, project loading, a small in-process run |

## Design
- Root = `io.cwd`. Build in `<cwd>/.ultron/build/`, objects in `<cwd>/.agents/`, runs in `<cwd>/.ultron/runs/<runId>/`. Run id `r-<yyyymmdd>-<hhmmss>-<hex>` (`[A-Za-z0-9_-]+`).
- Order in `run`: parse argv (usage errors first) -> load fixtures (usage) -> load + check + compile (2) -> `writeBuild` -> create run dir, print `run: <id>` -> build driver (`deps.sdkDriver` only for `--driver sdk`/default) -> `runProgram` with `binds`, `allowApiKey`, `limits: {maxSteps, maxCallDepth}` -> print `escalation: <id> <path>` lines and one `result: <json>` line. Exit 0, or 3 with escalations.
- Errors go to stderr as `error: <Kind>: <message>`. A pause prints `paused: ...` and `ultron resume <runId>` on stdout and exits 75.
- **GatePaused wrapped as Internal (tester's finding).** Cause: `runProgram`'s `asVision` (`src/runtime/interpreter.ts`) maps any thrown value that is not a `VisionError`/`ObjectError` and has no known `kind` to `VisionError("Internal")`, keeping it as `cause`; the native call path (`callMethod` -> `asVision(err, site)`) and the outer `runProgram` catch both do this. Choice: **detect `GatePaused` in the `cause` chain in the CLI** (`exit.ts`), and do not edit `interpreter.ts`, because T12 and T13 are editing it in parallel and a pass-through there would also have to change `asVision`'s return type and the `try` statement's rethrow. A pause inside `try` is still not caught (Internal is not catchable), so it reaches the CLI. Follow-up for the owner: give pauses one typed kind end to end (lessons T16-tester-1).
- `resume <runId>`: id must be a plain name (else 2); `<runDir>` must exist (else 1, naming the id, without calling resume). The CLI rebuilds the classes from `cli.json`'s source path, builds the same `SessionManager`, and calls `deps.resume({runId, root, runDir, runner, allowApiKey, binds, ...})`. Extra optional fields (`limits`, `build`, `natives`, `escalators`) are passed so T12 can run without rebuilding them. Default `deps.resume` (T12 not merged): rejects with "resume needs T12", exit 1. `--arg` is refused on `resume` (args come from the run).
- `check`/`build` take exactly one file and no flags; `objects` takes nothing. The file is parsed twice: alone (parse diagnostics and `deps.check` see the user's own lines; the T16 acceptance test gives checker lines as user-file lines) and as core + file for the compiler. Departure from the first draft: `deps.check` (T03, ESC-11) gets the user's own module, not the combined one, so T03 must resolve std/core.vis names itself.
- Output is plain text: every byte written goes through `plainWriter`; no colour code exists, so `NO_COLOR`/`FORCE_COLOR` change nothing.
- No git, network or `process.exit` in `src/cli/main.ts`; the SDK is reached only through `deps.sdkDriver`'s default `new SdkDriver(...)`.

## Order
1. Commit this plan.
2. Commit failing unit tests in `tests/unit/`.
3. Implement until unit and T16 acceptance tests pass; `npm run build`, `npm run lint`, `npm test`; commit.

## Risks
- A file outside the cwd gets T05's `package-outside-root` compile error (exit 2); the cwd is the project root by contract.
- `resume` rebuilds from the source path in `cli.json`; if the source changed, T12 (classHash checks) decides what happens.
- Child-process tests spawn `node dist/cli/bin.js` many times; under load (T01's build test rewriting `dist/`, T24) they can be slow or flaky.
- Windows pipe flushing: `bin.ts` waits for both streams' write callbacks before `process.exit`.

## Proof
`npm run build`, `npm run lint`, `npm test` (all of `tests/acceptance/T16/` and every earlier suite).

## MCPs used
None.

## Round 2 (tester `round1-verify.test.ts`, 3dc932a)
- **Separate modules.** Round 1 joined `std/core.vis` and the user's file into one text, so a `package` first line (spec 3.1) landed mid-file and failed to parse. Now core, every imported file and the user's file are each parsed as their own Langium document (own lines, no offsets) and compiled together with `compileModules` (main module last, so its `package` line and file give the package; T05's root rule is unchanged). `import "x.vis"` resolves relative to the importing file, recursively and depth first (a diamond loads once). A cycle (`import-cycle`), a missing file (`import-missing`) and a path outside the project root (`import-outside-root`, checked with the guard's `canonical()` and `isWithin`) are errors (exit 2). `deps.check` still gets only the user's module.
- **Escaped result line.** Round 1's plain-text filter dropped invisible, bidi and separator characters from the `result:` line, which changed the value. `resultLine` now writes every character `plain` would drop (C0, DEL, C1, bidi, invisible, U+2028/9, U+FFFD) as a JSON escape (backslash, `u`, 4 hex digits, built from char codes), so the line stays plain and `JSON.parse` returns exactly the program's value. The JSON 4-hex form is used instead of the brace form because the acceptance test parses the line as JSON.

## Round 3 (tester `round2-verify.test.ts`, f49a4a4)
- **Per-module packages.** Round 2 gave every class the main file's package, so an imported `package lib` class (or a `tools/` file) widened `protected` access. `compile` now gives each agent the package of the module it was written in (its `package` line, else its folder relative to the root, spec 3.1); `ClassCompiler` takes an optional per-agent package function. `CompileOptions.modulePackage` fixes a module's package: the CLI gives `std/core.vis` the package `std`. `object.json.package` (T09) and the guard context (T10 options) both read `ClassIR.package`, so protected access stays per package end to end.
- **Duplicate names.** `src/compiler/duplicates.ts` checks every enum, type, doc, interface and agent name across the whole module set: a clash is `duplicate-<kind>` (`duplicate-class`, `duplicate-type`, `duplicate-enum`, `duplicate-doc`, `duplicate-interface`) naming both places (`file:line`). It replaces `ClassCompiler`'s message-only `duplicate-class`. A user `enum Verdict` or `type Decision` now clashes with std (exit 2).
