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
