# plan.md: T40 agent sessions carry no personal context
Task: T40 (bug). Branch `v0/T40-no-personal-context` (worktree `C:/git/.ultron-work/v0-T40`), on v0-lang `744c0ff` plus the tester's commit `6f47c53`. Author: Developer subagent (Opus 5.5, effort high), round 1, 2026-11-27.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T40; `tests/acceptance/T40/` (the tester's measured sources and contract, never edited here); `src/session/options.ts`, `sdk-driver.ts`, `manager.ts`, `plan-guard.ts`; `tests/unit/dist-self-contained.test.ts` (T31 r3); the SDK 0.3.331 `Options.env` and `Options.plugins` docs (`sdk.d.ts`); the CLI 2.1.332 plugin API types (`prompt.context`, `PromptContextInput`, `PromptContextResult`).

## Cause (measured by the tester, 7 live calls)
The `claude_code` preset and the CLI add three things on their own, whatever `settingSources` says: (1) the auto-memory index and notes of the object folder's git root, (2) the plan login's account e-mail (session_context `userEmail`), (3) the git status block. Removing them needs one env switch each for (1) and (3) and a CLI plugin hook for (2). No env var, setting or SDK option removes (2).

## The model
"An agent sees only what the program and the class give it" becomes two facts every session's options carry, made in one place (`buildOptions`) so that constructors, methods, repairs, resumes, bound interfaces and `parallel for` iterations all get the same thing:

1. **The child environment** is the parent's with the context switches forced on. `options.env = sessionEnv(process.env)`:
   - every parent key with a defined value is copied unchanged (PATH, HOME/USERPROFILE with spaces, the plan login's variables, the billing variables the Max-plan guard reads). Nothing is added but the switches, nothing removed but other spellings of the switches;
   - then every key that names a switch is dropped: on win32 by case-insensitive name (env names are case-insensitive there, so `claude_code_disable_auto_memory=0` would otherwise sit next to ultron's value and the child gets one of the two); on other platforms by exact name. The name is read as the child reads it (text before the first `=` from index 1, as `plan-guard.ts` `childPair`), so a key `CLAUDE_CODE_DISABLE_AUTO_MEMORY=x` cannot smuggle a value in;
   - then the switches are written LAST, as the string `"1"`.
   - The object has a null prototype (a parent key named `__proto__` is kept as data, never as a prototype).
2. **The plugin list** names exactly one local plugin shipped with ultron: `options.plugins = [{ type: "local", path: CONTEXT_PLUGIN_DIR }]`. Its `prompt.context` hook drops the `userEmail` block and keeps every other block (`currentDate`, `attachedProject`, a `claudeMd` that `settingSources: []` already keeps empty).

### The switch set and why each is there
| Switch | Value | Removes | Why this and not another |
|---|---|---|---|
| `CLAUDE_CODE_DISABLE_AUTO_MEMORY` | `"1"` | (1) auto-memory (the AutoMem instructions file) | Measured call 2. A falsy inherited value (`"0"`, `"false"`) FORCES memory on over any setting, so ultron always writes `"1"` and drops every other spelling. |
| `CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS` | `"1"` | (3) git status block and git workflow text | Measured call 3. The CLI reads the env var before `settings.includeGitInstructions`, so the env var is the one that cannot be overridden by an inherited value. |
| plugin `ultron-context` | `prompt.context` hook | (2) the `userEmail` block | Measured call 7: the only switch that removes the e-mail. |

Not used: the `settings` pair (`autoMemoryEnabled`/`includeGitInstructions: false`) adds nothing once the env switches are set (the env wins over it, measured call 5) and is one more option to keep in step; a plain-string `systemPrompt` (loses Claude Code's tool-use guidance); `excludeDynamicSections` (moves, removes nothing); `CLAUDE_CODE_SIMPLE`/`--bare`, `CLAUDE_CONFIG_DIR`, `ANTHROPIC_UNIX_SOCKET`, `CLAUDE_CODE_SESSION_ORIGIN` (break or reroute the plan login).

### The plugin layout
```
std/plugins/ultron-context/
  .claude-plugin/plugin.json   { "name": "ultron-context", "version": "0.1.0", "description": ... }
  hooks/hooks.json             { "modules": ["./register.ts"] }
  hooks/register.ts            export const register = (on) => on("prompt.context", dropPersonalContext)
```
- `register.ts` imports nothing (the CLI's hooks modules have no Node or DOM; the CLI loads and compiles the `.ts` itself). It exports `register`, `dropPersonalContext` (the hook) and `withoutPersonalBlocks` and `DROPPED_BLOCKS = ["userEmail"]` (for unit tests).
- The hook: `async ($, e, next) => { const r = await next({ ...e, blocks: without(e.blocks) }); return { ...r, blocks: without(r.blocks) } }`. It never mutates `e` (the engine sends it frozen), filters both what the layers below see and what they answer (so a lower layer that re-adds the block is filtered too), keeps order and every other field (`instructionFiles`), and treats a `blocks` that is not an array as empty (fail closed). It adds no `tool.*` hook and no other event.
- What the CLI does with `prompt.context` (CLI 2.1.332 types): it fires once per conversation when the engine computes the context blocks its first user message carries (`claudeMd`, `userEmail`, `attachedProject`, `currentDate`); `next(e)` runs the plugins beneath and the engine's own behaviour and resolves to `{ blocks }`; a block left out of the answer is not sent. The answer stands until a re-read (compaction, `/clear`), when the hook runs again. For `currentDate` and `gitStatus` the engine sends its own copy.

### Where they live
- `src/session/personal-context.ts` (new): `CONTEXT_SWITCHES`, `sessionEnv(parent, platform)`, `CONTEXT_PLUGIN_DIR` (`resolve(DEFAULT_STD_DIR, "plugins", "ultron-context")`, never from the cwd), `contextPlugins()`, `missingPlugins(options)` and `assertPluginsPresent(options)`.
- **Departure (fix commit):** the plan first put the plugin in a new top-level `plugins/` folder found by a new `import.meta.url` read. The T31 acceptance test `tests/acceptance/T31/verify3.test.ts:417` pins the runtime's location reads to exactly `std`, `std/core.ult` and `reference/facts.yaml` (so packaging knows what to ship), and the unit test `dist-self-contained.test.ts` pins the files that use `import.meta`. So the plugin lives inside `std/` (which already ships next to `dist/` in every copy, T29) and its path is derived from the checker's pinned `DEFAULT_STD_DIR`: no new location read, and nothing new to ship. `std/` is loaded by import name (`std/<name>.ult`), so the subfolder is never read as Vision source.
- `src/session/options.ts` `buildOptions`: sets `env` and `plugins`; nothing else changes.
- `src/session/sdk-driver.ts`: before `query()`, `assertPluginsPresent(req.options)` throws when a named local plugin folder has no `.claude-plugin/plugin.json` or no `hooks/hooks.json` (fail closed: a packaged copy without the plugin refuses the session instead of sending the e-mail). Options still pass through unchanged (T06).

## Files
| File | Change |
|---|---|
| `src/session/personal-context.ts` | new: the env merge, the plugin path, the presence check |
| `src/session/options.ts` | `options.env`, `options.plugins` |
| `src/session/sdk-driver.ts` | `assertPluginsPresent` before `query()` |
| `std/plugins/ultron-context/**` | new: the plugin (3 files) |
| `tsconfig.check.json` | include `std/**/*.ts` so lint type-checks the hooks module |
| `tests/unit/dist-self-contained.test.ts` | unchanged in the end (the test commit added a pin; the fix commit restores it, since no new `import.meta` use is made) |
| `tests/unit/personal-context.test.ts` | developer unit tests (TDD) |

## Unit tests (TDD, before the fix)
Env merge: switches `"1"` on every platform; parent falsy values (`"0"`, `"false"`, `""`) replaced; win32 any casing dropped (one entry per switch left), POSIX other casings kept; a `NAME=x` key dropped; every other key kept with its value, `PATH` and a home with spaces; undefined values skipped; nothing added but the switches; billing variables passed through unchanged; the input is not mutated (frozen input works); `__proto__` key kept as data. Plugin: the path is absolute, inside the package, not under the cwd and not under `~/.claude`; the folder has the manifest, `hooks.json` with `modules`, and the module exists; `register` adds exactly one `prompt.context` hook; the hook on a frozen sample context drops `userEmail` (also twice, also when re-added below), keeps `currentDate`, `attachedProject`, order and `instructionFiles`; empty list and non-array blocks. `buildOptions`: `env` and `plugins` set for methods, constructors and resumes, the rest unchanged. `SdkDriver`: refuses a missing plugin folder before `query()`, passes when present.

## Order
1. Commit this plan.
2. Commit failing unit tests.
3. Commit the fix; update this plan in the same commit if the code departs from it.

## Proof
`npm run build`, `npm run lint`, and the allowed vitest run (T40, T31, T30, T29, T28, T26, T24, T06, T16, T17 acceptance and all unit tests). No live call (the orchestrator and the verifying tester do the live check).

## MCPs used
None (the plugin API was read from the CLI's bundled types file, offline).

## Cross-task notes
- **T34 (packaging, parallel):** the plugin is `std/plugins/ultron-context/`, inside `std/`, so a `files` entry `std/` already ships it. If `files` names single std files instead (`std/*.ult`), it must add `std/plugins/**` including the dot folder `.claude-plugin/` (npm keeps dot folders that `files` names; check `npm pack --dry-run` lists `std/plugins/ultron-context/.claude-plugin/plugin.json`). The "dist reads only inside dist/std/reference" guard needs no change (no new location read). Without the folder `SdkDriver` refuses every live session (fail closed). The path is package-relative (`DEFAULT_STD_DIR`, from `import.meta.url`), so it works from a global install path with spaces.
- **T32 / T33:** the transcript scanner in `tests/acceptance/T40/helpers.ts` (`scanTranscript`, `personalFound`) is the check for recorded fixtures; a fresh live transcript should show memory 0, e-mail 0, git status 0, with the working directory and the facts block still present.
- **Max-plan work (decision 59, T21 branch):** if the child environment ever becomes an allow list, both switch names must be on it.

## Risks
- A CLI version that renames `prompt.context` or the `userEmail` block, or stops loading `.ts` hooks modules, makes the e-mail come back silently (the plugin loads but does nothing). Only a live transcript scan shows it; the presence check only proves the files exist.
- The plugin fails to load (a manifest the CLI refuses): the CLI logs it to its debug log only. `claude plugin validate std/plugins/ultron-context` is the check for the verifying tester.
- `personal-context.ts` imports `DEFAULT_STD_DIR` from `src/checker/index.ts`, so the session modules now load the checker (and langium) too; every CLI path already did.
- `options.env` now carries the whole parent environment explicitly (the SDK replaced it before only when absent, so the child saw the same values). Nothing in ultron logs `options`.
- Resumed sessions: the hook runs at the first message of a conversation and after compaction; a resumed session created before this fix keeps its old context.
- Parallel sessions share no state: the env object is built per call; the plugin module keeps no variables.

---

# Round 2 (developer: Fable 5.2, effort high, 2026-11-27)
On `9f1037a` (round 1 fix `7d80ea6`, tester tests `6f47c53`, round 1 verify `9f1037a`). The tester's files under `tests/acceptance/` are never edited here.
Reads this round: `tests/acceptance/T40/verify.test.ts` (the red probe and the live findings in its header); the SDK 0.3.331 types (`sdk.d.ts`: `SDKSystemMessage.plugins`, `SDKSystemMessage.plugin_errors`, `Query.close()`, `SDKControlInitializeResponse.plugins_applied`); the CLI 2.1.332 plugin API types and reference (bundled, offline: `prompt.context`, `Registration.catch`, `HookBudget`, the hooks-module file rules).

## Attempt history (honest)
- **Round 1 (Opus 5.5)** made the two env switches and the plugin, and a fail-closed check, `missingPlugins`, that looked for two fixed files: `.claude-plugin/plugin.json` and `hooks/hooks.json`. Live it worked (8 calls, memory 0, e-mail 0, git status 0).
- **Why it failed:** the check tested a hard-coded pair of files, not what the hook needs. The file that does the work, `hooks/register.ts`, was not in the pair, so a copy without it (a packaging `files` list or an ignore pattern that drops `.ts`) passes the check, the CLI starts the session unfiltered and the e-mail reaches the model with no error. The tester also measured that the CLI's own report of the load (its start-up message) was ignored, and that a hook that fails at run time is skipped by the CLI, which then sends the e-mail (fail open).
- **Round 2 does three things differently:** (1) the required file list is DERIVED from the plugin itself (`hooks.json` is read and every module it names is required), and every required file must be a real, non-empty, regular file inside the plugin folder; (2) the CLI's start-up message is read, and a plugin the CLI did not load, or reports an error for, stops the session; (3) the hook itself can no longer fail open: it catches its own errors and carries the CLI's `.catch` handler, and both answer with an empty context.

## 1. The fail-closed file check (before `query()`)
`inspectPlugin(dir)` in `src/session/personal-context.ts` returns the first problem of one plugin folder, or its manifest name and the files it needs. `pluginProblems(options)`, `missingPlugins(options)` and `assertPluginsPresent(options)` (the last two keep their round 1 names, so `SdkDriver` and the tests keep their calls; `assertPluginsPresent` now returns the verified plugins for check 2) are built on it. A plugin passes only when ALL of this holds:
- the entry in `options.plugins` is `{ type: "local", path: <absolute path> }` (anything else in the list, or a `plugins` value that is not a list, cannot be verified and refuses; an absent `plugins` names nothing and passes, as before);
- the folder, `.claude-plugin/` and `hooks/` are real directories (no link);
- `.claude-plugin/plugin.json` is a regular, non-empty file (no link, no directory) holding a JSON object with a non-empty string `name`;
- `hooks/hooks.json` is the same kind of file, holding a JSON object whose `modules` is a non-empty list of non-empty strings;
- every `modules` entry, resolved relative to `hooks.json` as the CLI resolves it ("one path, relative to that file"), (a) is a relative path that stays inside the plugin folder (no `..` escape; an absolute path is refused even when it points inside), (b) has one of the suffixes the CLI loads, exactly as written (`.ts .tsx .jsx .js .mjs .cjs .mts .cts`; "a file named otherwise is not loaded"; no `.ts` to `.js` guessing), (c) is reached through real directories only, and (d) is a regular file that is not empty or blank and is not a link. (Added in the fix commit: a drive-prefixed entry such as `C:x.ts` counts as not relative, and a required file over 1 MiB is refused unread.)

The list is read from `hooks.json` at every call, so a module added later is covered without touching the runtime, and the register module is covered because it is a named module. Links are refused with `lstat` on every step from the plugin folder down (a link can point outside the package, to a file that is not shipped). Folders ABOVE the plugin are not examined (a temp folder or a home behind a link is normal).

The refusal is one line: `ultron's session plugin is missing or broken: <what> (<plugin folder>); reinstall ultron`. `<what>` names the file and the reason in fixed words ("hooks/register.ts is missing", "hooks/hooks.json is not valid JSON", "the module ../x.ts named in hooks/hooks.json is outside the plugin folder"). It never carries a parser message (Node's JSON errors quote the text), file content or an environment value.

Not checked: what the module's code does, and files a module imports (the shipped module imports nothing, pinned by a unit test and by the tester's probe). That is check 2 and the live check below.

## 2. The start-up message check (in `SdkDriver`, after `query()`)
**What the SDK exposes (0.3.331, `SDKSystemMessage`, `type: "system"`, `subtype: "init"`):**
- `plugins: { name, path, version? }[]`: the plugins the CLI loaded. A plugin that did not load is absent.
- `plugin_errors?: { plugin, type, message, path?, managed_lock? }[]`: load errors; the key is omitted when there are none. `plugin` is `name@marketplace`, or the positional tag `inline[N]` for a `--plugin-dir` / SDK `plugins` entry that failed before it had a name, and then `path` is that entry's path. `type` is from an open set (`path-not-found`, `manifest-validation-error`, `hook-load-failed`, ...).
- **What it does NOT expose:** whether a module's `register` ran, which events were hooked, or whether a hook failed. The tester measured it: a syntax error in the module, a throwing `register` and a renamed event all give a loaded row and no error. Only a missing module file or a bad `hooks.json` give an error. `initializationResult().plugins_applied` says the same thing as the row (loaded at launch), and its reply also carries the account, so ultron does not call it.

`pluginLoadProblem(init, plugins, cwd)` (in `personal-context.ts`; `plugins` is what `assertPluginsPresent` returned) judges one init message for every local plugin `options.plugins` names:
- **an error names it**: `plugin` is its manifest name or `name@...`; or a `managed_lock` on its name; or the error's `path` is its folder; or `plugin` is an `inline[N]` tag with no `path` (with a `path`, the path decides: the owner's `CLAUDE_CODE_PLUGIN_DIRS` folders are `inline` entries too); or the entry cannot be read at all (fail closed). Errors of other plugins (the owner's user-level plugins also load: backlog, not this task) are ignored: refusing on them would be over-refusal;
- **it is not listed**: no row of `plugins` has its manifest name and its folder. Paths are compared as folders (resolved against the session cwd, real path when the folder exists, case-folded on win32), so another spelling of the same folder still counts; a row with the name and no path string counts;
- `plugins` present but not a list, or `plugin_errors` present but not a list: refused (a start-up message ultron cannot read);
- **`plugins` absent: not judged.** The real CLI always sends it. The fake `query()` streams of the acceptance tests (T06, T31, T40 `capture()`) send an init message without it and must keep passing, and a developer may not edit them; so an init message without the key passes. Recorded as a residual risk.

`SdkDriver.run` judges every init message (the CLI sends one per turn). On a problem it calls the stream's `close()` when it has one (SDK `Query.close()`: "terminates the underlying process"), aborts `options.abortController` when one was passed, and throws; leaving the `for await` also calls the iterator's `return()`. No further message is read, no result is mapped, and no progress event is sent for that init message. The error is one line: `ultron's session plugin did not load: <name> is not in the CLI's start-up list (<folder>); session stopped`, or `...: the CLI reported a load error for <name> (<type>) ...`. Only the error's `type` is quoted: its leading run of `[A-Za-z0-9_-]`, 40 characters at most (`unknown` when it has none); the CLI's `message` text is never copied (it is display text that may quote a file). Names and folders pass through `logLine` (T31's one-line cleaner).

**When it aborts (honest):** the init message is the first message of the stream, ahead of every other message of the turn, so the abort lands before any assistant message is read. With a string prompt the CLI does not wait for the host between its init message and its first model request, so ultron cannot prove the first request was not already on its way. What guarantees "never sent" is check 1, which runs before `query()` and covers the two cases the CLI reports as errors (a missing module, a bad `hooks.json`). Check 2 is the second line: it turns a load failure check 1 could not foresee (a CLI that refuses the manifest, a managed-settings lock, a path the CLI cannot read) from a silent leak that lasts the whole session into a stopped session with a clear error at its first message. Holding the first user message back until the init reply was judged needs streaming input and `initializationResult()`; that changes how every session is driven and could not be tried without a live call, so it is not done here (a v0.1 idea if the owner wants a hard gate). **[Round 3 correction: measured live by the round 2 tester, the abort does NOT stop the turn's requests. Check 2 is an alarm after the fact, not a second line of protection; see Round 3, "The alarm".]**

## 3. The hook cannot fail open (the silent cases)
The CLI's rule (plugin API types): "a hook that fails (throws, overruns its budget, answers a wrong shape) is skipped: the hooks beneath and core run in its place". So a failing e-mail filter means the e-mail is sent. A registration takes one `.catch` handler whose answer "stands as the hook's result".

**Decision: a failing hook drops the whole context block list (`{ blocks: [] }`), not just the e-mail block and not the message.** Reasons: (a) a `prompt.context` hook can only answer blocks; it has no way to drop the message or end the session; (b) when the hook has failed it no longer knows which block is the e-mail, so anything it keeps may be the e-mail: only an empty list is certainly clean; (c) an empty list costs an ultron agent nothing it relies on: `settingSources: []` keeps `claudeMd` empty, today's date is in the facts block of the system prompt, and the engine sends its own `currentDate`; (d) the session still runs, so a privacy failure does not become an outage.

In `std/plugins/ultron-context/hooks/register.ts`:
- `withoutPersonalBlocks` keeps only well-shaped blocks (an object with a string `name` and a string `text`) that are not dropped by name; an entry it cannot read (a throwing getter, a revoked proxy) is dropped, never kept. A malformed entry in the answer would make the CLI call the answer a wrong shape and skip the hook.
- `dropPersonalContext` wraps its whole body: an input it cannot read, a `next` that throws or rejects, or an answer it cannot read all give `{ blocks: [] }`.
- `register` adds `.catch(dropAllContext)` to the registration (covers the 10 s budget overrun and anything the body's own guard missed). It tolerates an `on` that returns nothing or a `.catch` that throws, so `register` itself never throws (a throwing `register` is one of the silent cases).

What stays silent: a module the CLI cannot compile, an event the CLI renames, a block the CLI renames. The runtime gets no transcript scanner (owner's instruction). **The check for those is task T33: `npm run test:live` now carries a personal-context check with the T40 scanner (`scanTranscript` / `personalFound` in `tests/acceptance/T40/helpers.ts`); the orchestrator added it to T33.** Run it whenever the SDK or CLI version changes.

## Files (round 2)
| File | Change |
|---|---|
| `src/session/personal-context.ts` | `inspectPlugin` (derived file list, every odd-file case), `missingPlugins`/`assertPluginsPresent` on it, `pluginLoadProblem` (init message) |
| `src/session/sdk-driver.ts` | judge every init message; close the stream, abort, throw |
| `std/plugins/ultron-context/hooks/register.ts` | fail-closed hook, `.catch` handler, tolerant `register` |
| `tests/unit/personal-context-r2.test.ts` | new: the file-check cases, the init-message cases (fake SDK stream), the throwing-hook cases |
| `tests/unit/personal-context.test.ts` | unchanged (round 1's unit tests still hold) |

## Unit tests (before the fix)
File check: the shipped plugin passes and its derived list is exactly manifest, `hooks.json`, `hooks/register.ts`; a copy without the module, with an empty or blank module, a directory in the module's place, a link in its place (file link and directory junction, skipped where the OS refuses links); a second module added to `hooks.json` is required at once (missing: refused; present: passes); malformed `hooks.json` (not JSON, a list, `modules` absent, empty, not a list, a non-string entry, an empty string); a `modules` entry that escapes (`../x.ts`, an absolute path, the folder itself) or has a suffix the CLI does not load; manifest missing, empty, not JSON, without a name; a relative plugin path; an entry that is not a local object; `plugins` not a list; no `plugins` passes; the message is one line, names the file, quotes no file content. `SdkDriver`: each of those refuses with `query()` never called.

Init message: listed and no errors passes; not listed refuses; an error by name, by `name@marketplace`, by `inline[N]`, by path refuses; an error of another plugin passes; `plugins` absent passes; `plugins` or `plugin_errors` of a wrong type refuses; the same folder in another spelling counts; a same-named row at another folder does not; a later (second-turn) init is judged too; on refusal the stream's `close()` is called, the abort controller is aborted, the iterator is returned, no result event is sent, and the message carries neither the CLI's `message` text nor an environment value; options with no plugins are never judged.

Hook: `next` throws or rejects, input `null` or a string or a throwing `blocks` getter, entries with a throwing `name` getter or a revoked proxy, an answer that is a string or a list: each answers `{ blocks: [] }` or drops the entry, never throws, never keeps the e-mail; malformed entries are dropped from the answer; `register` calls `.catch` once with a handler that answers `{ blocks: [] }`; `register` does not throw when `on` returns nothing or `.catch` throws.

## Order
1. Commit this section. 2. Commit the failing unit tests. 3. Commit the fix (and this file again if the code departs).

## Proof
`npm run build`, `npm run lint`, and the allowed vitest run (T40, T31, T30, T29, T28, T26, T24, T06, T16, T17 acceptance and all unit tests), one at a time. No live call and no `claude` program here: the verifying tester does the live check and `claude plugin validate`.

## MCPs used (round 2)
None. The plugin API was read offline from the CLI's bundled types and reference (the `plugin-authoring` skill's files), the SDK from `node_modules`.

## Risks (round 2)
- **The `.catch` registration is unmeasured live.** It is in the CLI 2.1.332 types (`Registration.catch`, "takes one `.catch`"); `register` tolerates its absence. The verifier should run `claude plugin validate std/plugins/ultron-context` and one live call.
- **An init message without `plugins` is not judged** (forced by the fake streams of the acceptance tests). A CLI that stopped sending the key would turn check 2 off silently; T33's live check would still see the e-mail.
- **The abort is a race with the CLI's first request** (see "When it aborts"); check 1 is the guarantee for the cases the CLI reports.
- **The path comparison** trusts that the CLI reports the folder it was given (`sdk.d.ts`: "resolved against the cwd"). Another spelling of the same folder is accepted through the real path; if a CLI reported something that is not a path to the folder at all, every session would be refused (loud, not silent).
- **Old sessions:** a session created before the fix keeps memory and e-mail in its history, and on resume the CLI writes its git status block again (tester's live call 4). Existing `.agents/` objects need a fresh session (`--rebind`, or delete the object); nothing in this task rewrites old transcripts.
- **The owner's user-level plugins** also load into agent sessions: a backlog item, not this task. Their load errors are deliberately ignored by check 2.
- Stricter block filtering drops malformed entries another plugin might add; ultron loads no other plugin.
- **Links:** on the developer's Windows machine a file link cannot be made without a privilege (`EPERM`), so the "link in a file's place" unit test ran only its junction cases there (linked `hooks/`, linked `.claude-plugin/`, linked plugin folder); the file case uses the same `lstat` step and runs where the OS allows links. A hard link is a regular file and passes.
- **`inline[N]` errors without a path** count as ultron's. If the owner has a broken folder in `CLAUDE_CODE_PLUGIN_DIRS` and the CLI reports it without a path, sessions are refused (loud); the SDK types say such an entry carries its path.

---

# Round 3 (developer: Fable 5.2, effort high, 2026-11-27). The last round.
On `6f6ad8f` (round 2 fix `40f8beb`, round 2 verify `6f6ad8f`). The tester's files under `tests/acceptance/` are never edited here.
Reads this round: `tests/acceptance/T40/verify2.test.ts` (the 2 red tests and the 8 live calls in its header); the CLI 2.1.332 plugin API types and reference (bundled with the `plugin-authoring` skill, offline: `On`, `Registration`, `CatchHandler`, `Register`, `prompt.context`); the output of `claude plugin validate std/plugins/ultron-context` on both real CLIs.

## Attempt history (honest)
- **Round 1 (Opus 5.5):** two env switches and the plugin; `register` was the plain statement `on("prompt.context", hook)`. Live it worked (memory 0, e-mail 0, git status 0). Its fail-closed check looked for two fixed files and missed the module that does the work.
- **Round 2 (Fable 5.2):** derived the required files from `hooks.json`, read the CLI's start-up message, and CHANGED the hooks module so a failing hook answers an empty context. To give the registration its `.catch` handler it wrote `const registration = on(...)` and later `handle.call(registration, dropAllContext)`.
- **Why round 2 failed:** that spelling breaks the CLI's load rule for a hooks module. The CLI reads the module's compiled source before it runs it: "the value of on(...) is kept (assigned, passed, read, or returned from a nested function); it takes .catch(handler) where it is called and nothing else". Both real CLIs (PATH 2.1.332, the SDK's bundled 2.1.331) refuse the module; `claude plugin validate` fails with that line; the session's debug log says "hooks module did not load". The start-up message still lists the plugin with no `plugin_errors`, so neither of round 2's checks sees it, and the account e-mail reached the model in EVERY round 2 session. Round 2 was worse than round 1 on the one thing the task is about.
- **The cause behind the cause:** round 2 changed the behaviour of code that only the CLI runs, and proved it only with offline fakes that ultron's own tests wrote (a fake `on` that returns whatever the test wants). Those fakes cannot refuse a spelling. Round 2's plan even listed "the `.catch` registration is unmeasured live" as a risk and left it for the verifier. All of round 2's own tests were green while both real CLIs refused the plugin.
- **Round 3 does this differently:** (1) the registration is the CLI's documented spelling and nothing else, one statement `on(...).catch(handler)`; (2) the developer ran `claude plugin validate` on BOTH real CLIs before committing the fix (allowed this round; not a model call), and the two result lines are below; (3) a unit test checks the registration shape of every module the plugin names against the CLI's load rule; (4) a unit test pins the digest of the plugin's files, so ANY later change to them is red until someone has run the real CLIs again; (5) the plan, the code comments and the error text stop claiming that the start-up check protects.

## 1. The hooks module (`std/plugins/ultron-context/hooks/register.ts`)
```ts
export const register = (on: On): void => {
  try {
    on("prompt.context", dropPersonalContext).catch(dropAllContext);
  } catch {
    // The hook, if `on` took it, guards itself.
  }
};
```
- **The chain at the call** is the spelling the CLI's types document (`Registration`: "`on(...).catch(($, e, next) => ...)`"), the one its example module uses (`examples/tool-call.ts`), and the one the round 2 tester measured live (call 5: the module loaded, and when the hook threw, the `.catch` answer `{ blocks: [] }` stood and no e-mail was sent). No value of `on(...)` is assigned, passed, read or returned.
- **The throwing-hook behaviour is kept** (round 2's decision, unchanged): the handler is `dropAllContext`, which answers `{ blocks: [] }`. The CLI runs it when the hook throws, overruns its budget or answers a wrong shape, and its answer "stands as the hook's result". The hook's own guard (`dropPersonalContext` catches everything and answers `{ blocks: [] }`) is unchanged, and so is `withoutPersonalBlocks`.
- **The `try` around the statement** keeps round 2's rule that `register` never throws (the unit tests of rounds 1 and 2 call it with an `on` that returns nothing, and stay unchanged). It is one statement inside a block, not a kept value; both CLIs validate it and report `hooks: prompt.context` for it. What the `try` costs is listed under Risks.
- `Registration.catch` is now required in the module's own types and `On` returns a `Registration` (as the CLI's `On` does), so the chain type-checks without a cast.
- Nothing else in the plugin changes: `plugin.json` and `hooks.json` are byte-identical.

## 2. This class of failure cannot repeat silently
**What offline tests cannot see.** Whether the CLI loads a hooks module, whether `register` ran, whether a hook fires, and what the model was sent are facts of the real CLI. A fake `on`, a fake `query()` stream and a fake engine chain (the acceptance helpers' `loadPlugin` / `runContextHooks`, the unit tests' recording `on`) accept any spelling: they prove what the hook computes, never that the CLI runs it. **The guard for that is task T33: `npm run test:live` now includes `claude plugin validate` on the plugin and a personal-context check with the T40 transcript scanner (`scanTranscript` / `personalFound`).** Run it after any change to `std/plugins/ultron-context/**` and whenever the SDK or CLI version changes.

Three offline tripwires make sure nobody (a later round, a later task, a packaging step) changes the plugin without meeting that guard:
- **The load-rule check** (`tests/unit/personal-context-r3.test.ts`, TypeScript's parser, no CLI). For every module `hooks.json` names (the list comes from `inspectPlugin`, so a module added later is checked at once): the module has a `register` function whose first parameter is a plain name; every use of that name is a direct call in `register` itself (never in a nested function, never passed, assigned, read or aliased); and each call's value is either dropped (the call is a statement, or the expression body of `register`) or takes exactly one `.catch(handler)` whose own value is dropped. Anything else is reported with its line. The check is stricter than the CLI (it also refuses `return on(...)`, `void on(...)`, `await on(...)`, `on(...)?.catch(h)`, `.catch()` with no handler or two): the shipped module only has to be inside the set the CLI was measured to load. The rule is taken from the CLI's own `plugin validate` message and from the tester's probe (`keptRegistrations` in `verify2.test.ts`); the test runs the tester's five passing and five kept spellings as its own cases, plus more. The shipped registration is pinned as well: exactly one registration, event `prompt.context`, hook `dropPersonalContext`, handler `dropAllContext`. So "make it load by deleting the `.catch`" (back to fail open) is red too.
- **The digest pin:** the test hashes the plugin's files (the derived list; line endings normalised) and compares with a digest recorded next to the CLI versions that validated exactly those bytes. Any change to `plugin.json`, `hooks.json` or a module turns it red with the instruction: run `claude plugin validate` on the PATH CLI and the SDK's bundled CLI, run `npm run test:live`, then record the new digest and versions. It does not prove the CLI loads the file; it proves a change cannot land without someone being told to ask the CLI.
- **The SDK version pin** (added with the test commit): the same record names the SDK version (`0.3.331`, an exact dependency in `package.json`), because the SDK ships the CLI that loads the plugin. An SDK bump is red with the same instruction.

## 3. The `<folder>@inline` tag (secondary, small)
The CLI tags a load error of a `--plugin-dir` entry `<folder name>@inline`, with no `path` (tester's live call 3). `errorNames` matched the manifest name, a path, a managed lock and `inline[N]`, so a plugin whose folder name differs from its manifest name was not matched. Now an error without a `path` whose tag is `<folder>@inline` counts when `<folder>` is the last segment of the plugin's path (as given, and as the real path spells it; case-folded on win32 only, like every other path comparison here). The order is unchanged: name, managed lock, then "with a `path`, the path decides", then `inline[N]` or the folder tag. A `<other folder>@inline` error stays someone else's (the owner's `CLAUDE_CODE_PLUGIN_DIRS` folders). The shipped folder is named as its manifest (`ultron-context`), so it could not hit this; the file checks before `query()` are untouched.

## 4. The alarm (honest wording)
**Measured by the round 2 tester (live call 4):** ultron read the init message at +506 ms, closed the query and aborted at once; the CLI still dispatched both `/v1/messages` requests about 83 ms LATER, and the transcript held the user turn with the e-mail and the model's answer. So:
- **Only check 1 prevents a send.** It runs before `query()`: no CLI process, no request. It covers what can be seen on disk (a missing, empty, linked or misnamed file, a broken `hooks.json` or manifest).
- **Check 2 (the start-up message) prevents nothing in the turn it fires in.** It is an ALARM after the fact: it makes a leak loud and stops ultron's run, so the program does not go on to further turns and sessions with an unfiltered context. Round 2's words "the second line" and "stopped at its first message" claimed more than was measured; a correction is added in place above.
- **Neither check sees a module the CLI refuses to load** (this round's failure): the init message lists the plugin and reports no error. Only `claude plugin validate`, the CLI's debug log and a transcript scan see it (section 2).

The error text now says so, in one line: `ultron's session plugin did not load: <what>; session stopped, but the CLI may already have sent this turn's requests with the account e-mail in them (this check is an alarm after the fact, not a guard)`. It still carries no CLI `message` text, no file content and no environment value. The comments in `sdk-driver.ts` and `personal-context.ts` are reworded the same way. The refusal of check 1 (`... is missing or broken: ...; reinstall ultron`) is unchanged: there nothing was sent.

## Files (round 3)
| File | Change |
|---|---|
| `std/plugins/ultron-context/hooks/register.ts` | the registration is one statement `on(...).catch(dropAllContext)`; `Registration.catch` required; the header comment states the load rule and the re-validate rule |
| `src/session/personal-context.ts` | `errorNames` matches `<folder>@inline`; the alarm wording of `pluginLoadProblem`; comments |
| `src/session/sdk-driver.ts` | comments only (alarm, not prevention) |
| `tests/unit/personal-context-r3.test.ts` | new: the load-rule check, the pinned registration, the digest pin, the folder tag, the alarm wording |
| `tests/unit/personal-context.test.ts`, `personal-context-r2.test.ts` | unchanged (they stay green) |

## Unit tests (before the fix; red at the test commit)
Load rule: the checker's own cases (the tester's five loaded spellings pass; kept, passed, nested, aliased, read, returned, chained-on, optional and wrong-arity spellings are each reported); every module the shipped plugin names obeys the rule (RED on round 2's module); the shipped registration is exactly `prompt.context` / `dropPersonalContext` / `.catch(dropAllContext)` (RED); with a strict fake of the CLI's `on` (one `.catch` per registration, none after `register` returned) the handler is set exactly once during `register` and answers `{ blocks: [] }`; the plugin digest equals the recorded one (RED until the fix); `package.json` names the recorded SDK version; the digest changes with any required file and ignores line endings and files `hooks.json` does not name.
Folder tag: a renamed copy with a `<folder>@inline` error and no path is refused, listed or not, through `pluginLoadProblem` and through `SdkDriver` (closed, aborted) (RED); another folder's tag, a tag with a path elsewhere, a marketplace name equal to the folder, and an empty tag are not ultron's (no over-refusal); the case rule per platform; a trailing separator on the plugin path.
Alarm wording: every `did not load` line says the requests may already have been sent and calls itself an alarm, stays one line, never says the send was prevented (RED); the refusal before `query()` does not carry that sentence.

## Order
1. Commit this section. 2. Commit the failing unit tests. 3. Commit the fix with the two `claude plugin validate` result lines added below (and this file again if the code departs).

## Proof
`npm run build`, `npm run lint`, the allowed vitest run (T40, T31, T30, T29, T28, T26, T24, T06, T16, T17 acceptance and all unit tests), one at a time, and `claude plugin validate std/plugins/ultron-context` on the PATH CLI and on the SDK's bundled CLI. No other `claude` command and no model session: the verifier does the live transcript scans. The developer does not judge the result.

## `claude plugin validate` results (round 3)
Run by the developer on 2026-11-27 in the worktree, on the files of the fix commit (plugin digest `412a754b0bd7f20d10d1a81f4f3f038c3c5a733c7a4a541cf9066f28575b7001`, the value pinned in `tests/unit/personal-context-r3.test.ts`). The command is exactly `claude plugin validate std/plugins/ultron-context`; for the bundled CLI the program is `node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe`.

| CLI | Version | Hooks report | Result line | Exit |
|---|---|---|---|---|
| PATH `claude` | 2.1.332 | `./register.ts hooks: prompt.context` and `./register.ts calls: nothing on $` | `Validation passed with warnings` | 0 |
| SDK 0.3.331 bundled `claude.exe` | 2.1.331 | `./register.ts hooks: prompt.context` and `./register.ts calls: nothing on $` | `Validation passed with warnings` | 0 |

- **Before the fix** (round 2's module, same command, PATH CLI 2.1.332): `Validation failed`, exit 1, with the error "modules../register.ts: ... compiled line 40 [the line `const registration = on("prompt.context", dropPersonalContext);`]: the value of on("prompt.context") is kept (assigned, passed, read, or returned from a nested function); it takes .catch(handler) where it is called and nothing else; ...".
- **The warnings** are the same on both CLIs and are not about loading: the manifest has no `author`; and the "plugin directory" checks (the public catalog, which ultron's plugin is never submitted to) note no LICENSE and no icon and say themselves that they "do not change the result".
- **What this proves and what it does not:** both CLIs accept the module and read one `prompt.context` hook from it. The round 2 tester found that `plugin validate` and the session load fail the same way, so a pass is strong evidence the session loads it. It is not a session: that the hook fires, that `.catch` answers and what the model is sent are for the verifier's live transcript scan.

## MCPs used (round 3)
None. The CLI's plugin API was read offline from the types and reference bundled with the `plugin-authoring` skill (loading that skill wrote nothing into the repo, and no mod was written).

## The lesson for the process
**Round 2's own tests were all green while both real CLIs refused the plugin, and it shipped a privacy regression inside a privacy fix.** A change to code that another program loads (a CLI plugin, a hooks module, a settings file, a manifest) is not verified by tests that fake that program: the fake accepts what its author believes. The rules that follow:
1. When a round changes such a file, the developer runs the other program's own free validator (`claude plugin validate`) on every version ultron meets, before committing, and pastes the result lines into `plan.md`. The round 2 brief forbade every `claude` command to the developer; a no-cost, no-model validator should be allowed from round 1.
2. A risk a plan lists as "unmeasured live" is a stop sign for that change, not a note for the verifier.
3. The repo keeps a tripwire (the digest pin) so the next change to such a file cannot be merged on offline green alone, and T33's live check is run before a wave with such a change is merged.
4. For ultron's design: a contract check must run against the real consumer (the playbook's "only the runtime's own contract run counts"); a recorded fake of a third-party loader needs a date and the version it was recorded from.

## Risks (round 3) and what the verifier should look at
- **A third CLI version.** The load rule is read from 2.1.331 and 2.1.332. The SDK pins its bundled CLI (0.3.331 ships 2.1.331), so the version changes only with the SDK dependency, and the SDK version pin turns that red. T33's live check is the guard, and it must be run on every SDK bump. A user's own PATH CLI is not what sessions run on (the SDK starts its bundled CLI).
- **Load errors that are only in the debug log.** A module the CLI refuses still gives a listed plugin and no `plugin_errors`. ultron does not read the debug log (it may hold personal text) and has no runtime check for it. If the shipped module were refused again, every session would leak the e-mail silently until `test:live` ran.
- **A hook that loads but does not run.** `plugin validate` passing shows the CLI accepts the module and sees one `prompt.context` hook; it does not show the hook fires in an SDK session, that `.catch` answers there, or what the model receives. Only a live transcript scan shows that. The tester's calls 5 and 8 measured the two halves separately (the chained `.catch` on a throwing copy, and round 1's module); the exact round 3 file is unmeasured live until the verifier runs it.
- **The `try` in `register`.** If `on(...)` itself threw at load (an event name a later CLI does not know, should that be a run-time throw and not the static refusal the types describe), the `try` would swallow it and the module would load with no hook and no debug-log line. `claude plugin validate` reads the source and still reports what the module hooks; the transcript scan sees the e-mail. Removing the `try` would trade this for a `register` that throws on an `on` without `.catch`; the unit tests of rounds 1 and 2 pin the non-throwing behaviour, so it stays.
- **Other modules in the plugin.** A module added to `hooks.json` is file-checked (round 2), load-rule-checked and digest-pinned (round 3) at once, but the load-rule check knows one rule of the CLI's loader, not all of them (the validator's message goes on: "$ is always spelled $.noun.event(...) at the call site, ..."). The shipped module calls nothing on `$`. A new module needs the real validator.
- **The load-rule check is a model of the CLI's rule, written from its error message.** Where it is stricter, a valid spelling is refused by ultron's test (loud, harmless). Where the CLI is stricter in a way the message did not show, the test passes and only the real validator fails; that is why the digest pin exists.
- **The folder tag** is matched by name only when the error has no path, so a broken folder of the owner's with the SAME folder name as ultron's plugin folder would stop ultron's sessions (loud). The manifest name already behaved this way.
- **The alarm still races.** Nothing in this round makes check 2 prevent a send; holding the first message until the init reply is judged (streaming input) is still a v0.1 idea for the owner.
- **Old sessions** (rounds 1 and 2, unchanged): a session created by a round 2 build has the e-mail in its history; it needs a fresh session.
