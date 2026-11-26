# plan.md — T21 Max-plan check: other non-plan auth
Task: T21 (spec decision 27). Branch `v0/T21-other-auth` from v0-lang 8f7eb71 plus tester commit 4a14a50. Author: Build subagent (developer), 2026-11-26.
Reads: `sdlc/v0/tasks.md` T21 and T19, `sdlc/v0/spec.md` decision 27, `sdlc/v0/tasks/T19/plan.md`, `src/session/plan-guard.ts`, tester's `tests/acceptance/T21/other-auth.test.ts` (interpretation at its top).

## Design
1. Env sources: append `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, `ANTHROPIC_PROFILE` to `PLAN_AUTH_VARS`. They are checked through T19's one view, `effectiveChildEnv` (process.env plus options.env via `for...in`, '=' cut, win32 fold). No second view. "Non-blank" is literal, so `=0` refuses (fail closed).
2. apiKeyHelper: a non-blank string `apiKeyHelper` in a settings source the SDK child (0.3.331) would load:
   - `options.settings`: an object; a string whose trimmed text starts with `{` is JSON; any other string is a file path, resolved against cwd.
   - `options.settingSources` (omitted or not an array = `["user","project","local"]`, the SDK default; `[]` = none):
     user = `<dir>/settings.json` for each non-blank `CLAUDE_CONFIG_DIR` value in the effective env, plus `<home>/.claude/settings.json` when no value is non-blank or one is blank (the child falls back to home); home = `homedir()` plus non-blank `HOME`/`USERPROFILE` values from the effective env (the child computes its own home). Project = `<cwd>/.claude/settings.json`, local = `<cwd>/.claude/settings.local.json`, cwd = `options.cwd` (non-blank string) else `process.cwd()`.
   - A missing, unreadable or unparseable file has no helper (the CLI cannot use it either). A getter that throws on `apiKeyHelper` counts as set (fail closed).
3. Options: `AssertPlanAuthOptions` gains `settings`, `settingSources`, `cwd` (SDK names). `assertPlanAuth` reads exactly these plus `allowApiKey` and `env`. `withPlanGuard`, `SdkDriver` and `SessionManager` pass them from the request's SDK options.
4. One error: every set env name, then `apiKeyHelper (<source>)` for each helper source (`options.settings`, `user settings <path>`, ...), then `--allow-api-key`. Never a value. Env-only messages keep T19's exact format.
5. `allowApiKey === true` is the only opt-out (unchanged).

## Files
| File | Purpose |
|---|---|
| `src/session/plan-guard.ts` | new vars, settings sources reader, combined message, new option fields |
| `src/session/sdk-driver.ts` | pass `settings`, `settingSources`, `cwd` from `req.options` |
| `src/session/manager.ts` | same, from the built options (which set `settingSources: []`) |
| `tests/unit/session/plan-guard.test.ts` | update the `PLAN_AUTH_VARS` list test |
| `tests/unit/session/plan-guard-t21.test.ts` | TDD unit tests: each source, message, temp home only |

## Order
1. Commit this plan.
2. Commit failing unit tests.
3. Implement; build, lint, T21 + T19 acceptance, full test, stress; commit.

## Risks
- **Real settings reads:** once `settingSources` is omitted, bare `assertPlanAuth()` and drivers called without `settingSources` read `homedir()/.claude/settings.json` and `<process.cwd()>/.claude/`. Ultron sessions build options with `settingSources: []` (`src/session/options.ts`), so production is unaffected. Older tests (T06, T19, unit) that call the guard without `settingSources` will read the owner's real home; they only change result if the owner adds an `apiKeyHelper` there. Measure with a temporary (uncommitted) read log during a full run and report the files; do not edit acceptance tests.
- Message regression for T19: env-only path keeps the old text.
- Path in the message: settings paths are names of sources, not secrets; the helper value is never printed.

## Settings-read risk: measured (2026-11-26)
A temporary, uncommitted read log in `readSettingsFile` (paths outside `tmpdir()`) over one full `npm test` (198 files, all passed) found real reads only from guard calls without `settingSources`:
- Owner's `~/.claude/settings.json`: acceptance `T06/drivers`, `T06/round1`, `T06/round2`, `T19/auth-token`, `T19/round1`..`round3`, `T19/round4-verify`, `T19/round5-verify`; unit `plan-guard`, `fail-closed`, `manager-r2`, `sdk-driver`.
- `<repo>/.claude/settings.json` and `settings.local.json` (via `process.cwd()`): the same files, plus `T21/other-auth` (bare `assertPlanAuth()` calls; its home is a temp dir, so it never reads the real home).
Today none of those files has an `apiKeyHelper`, so results do not change; they would if the owner adds one (or one lands in the main checkout's `.claude/settings.local.json`). Acceptance tests are the tester's to fix; reported, not edited.
Unit fix: `tests/unit/session/isolated-settings.ts` points HOME, USERPROFILE, CLAUDE_CONFIG_DIR and `process.cwd()` at a temp dir in the four unit files above; one collection-time call in `plan-guard.test.ts` passes `settingSources: []`. A rerun of `tests/unit` logged zero real reads.
Ultron's own sessions: `buildOptions` (`src/session/options.ts`) always sets `settingSources: []`, and `SessionManager` passes that to the guard, so a user-level `apiKeyHelper` never blocks `ultron run` (T21 CLI acceptance test).

## Proof
`npm run build`, `npm run lint`, `npx vitest run tests/acceptance/T21 tests/acceptance/T19`, `npm test`, `npm run test:stress`.

## MCPs used
None.

## Round 2 (2026-11-26): decisions 53 and 54
Round 1 failed verification: 14 apiKeyHelper bypasses from mirroring the CLI's option parsing. The owner chose to fail closed (spec decisions 53, 54). Tests: tester's `tests/acceptance/T21/round2.test.ts` and updated `round1-verify.test.ts` (d90f3f3).

### Design (replaces round 1's `helperSources`)
1. One function, `planAuthReasons(platform, opts)`, collects every reason in two lists, over T19's one env view (`effectiveChildEnv`: inherited keys, '=' names, win32 case fold):
   - `bill` (set, so it bills): PLAN_AUTH_VARS non-blank; `CLAUDE_CODE_MANAGED_SETTINGS_PATH` with any value (blank too) and the `managedSettings` option set at all; `apiKeyHelper (<source>)`; `<VAR> (env in <source>)` for a settings `env` block key that names a PLAN_AUTH_VARS variable (win32: any case) with a non-blank value.
   - `unread` (decision 53, no CLI mirroring): `extraArgs` keys whose name (leading dashes, `=…` and case dropped) is `settings`, `setting-sources`, `project-config-root` or `managed-settings`; `projectConfigRoot` set; `settings` not resolvable; `settingSources` not omitted and not an array of exactly `user`/`project`/`local` (holes refused); a blank `CLAUDE_CONFIG_DIR` value in the effective env.
2. `settings` resolves when it is a plain object (prototype Object.prototype or null), read through `JSON.stringify` as the SDK sends it (toJSON applies; a throwing getter or cycle is unreadable), or a string that is JSON object text, or else a path (against cwd) to a readable file holding a JSON object. `null`, `""`, numbers, arrays, Maps and class instances are unreadable.
3. Sources read for helper and env blocks: the resolved `settings` (always), then per `settingSources` (all three when omitted or unreadable) the user files `settings.json` and `cowork_settings.json` under each candidate config dir, and the project and local files under cwd. Unparseable settings FILES still count as not loaded (the CLI cannot load them).
4. One message: `<bill> is/are set, so this session would bill per call.` then `The Max-plan check cannot read <unread>, so this session might bill per call.` then `Unset it/them … or pass --allow-api-key.` Env-only keeps T19's text. Never a value.
5. `AssertPlanAuthOptions` and `sdkAuthOptions` gain `extraArgs`, `projectConfigRoot`, `managedSettings`; `withPlanGuard`, `SdkDriver` and `SessionManager` already pass `sdkAuthOptions(req.options)`. Ultron's own `buildOptions` sets none of them and `settingSources: []`, so its sessions proceed.

### Files
| File | Change |
|---|---|
| `src/session/plan-guard.ts` | `planAuthReasons`, `resolveSettings`, `settingsFiles`; new option fields |
| `tests/unit/session/plan-guard-t21-r2.test.ts` | new TDD unit tests (decisions 53, 54) |
| `tests/unit/session/plan-guard-t21.test.ts` | round-1 tests that expected now-refused shapes to proceed |

### Risks
- Over-refusal: a caller passing `settings: null` or `settingSources: "user"` is now refused. Intended (fail closed); ultron never does.
- `cowork_settings.json` is always read in user dirs (superset of the child's choice).

## Round 3 (2026-11-26): decision 55
Round 2 verification found executableArgs and UTF-16LE settings bypasses and the POSIX git-root local file (cb13f3f); the owner widened the scope (decision 55, 5a30676). Tests: tester's `tests/acceptance/T21/round3.test.ts` (dcbe770) and `round2-verify.test.ts`.

### Design
1. One snapshot (e): `snapshotOptions(options)` reads every top-level value once (for...in keys plus any auth field `in` the options). The auth fields become plain data: `env` a string record (values as the child gets them), `settings` a JSON round trip (toJSON applies once; non-plain prototypes, cycles, throws: unreadable), `settingSources`/`executableArgs` dense arrays, `extraArgs` a plain record, `cwd` a string. A throw or an unusable shape becomes an `UNREADABLE` mark the check refuses as `<field> (unreadable)`. Other values (hooks, canUseTool, abortController) keep their identity. `SdkDriver` and `withPlanGuard` check the snapshot and hand that same object to `query()` / the inner driver. The check itself also works on a snapshot, so it reads each getter once.
2. Exception, for T19 round 4 ("query() gets the very options.env object it checked"): an env that is already plain data (no Proxy, plain prototype, every for...in key an own data property holding a string) is kept by identity. Since `prepareFailClosedHooks` runs after the check (T06 round 2 order) and may run a matcher getter, `SdkDriver` re-runs the check when the env text changed during it.
3. (a) `executableArgs`: not a list is refused; an entry starting with `-` whose flag name (dashes, `=…`, case dropped) is a settings flag is refused, naming `executableArgs`.
4. (b) Settings files are read as bytes and decoded with a fatal UTF-8 `TextDecoder` (a UTF-8 BOM dropped), then `JSON.parse`. Missing (ENOENT, ENOTDIR) or a directory (EISDIR) is no file; any other read error, invalid UTF-8 or non-JSON text is refused as `<source> settings file <path> (not UTF-8 JSON)`.
5. (c) When the platform the check is told is not win32 and the local source is read, it also reads `.claude/settings.local.json` under the nearest dir holding `.git` above cwd and above cwd's real path (no owner or home-dir test: superset).
6. (d) `PLAN_AUTH_VARS` gains the eleven names (so env, options.env and settings `env` blocks cover them); `HELPER_KEYS` = `apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, `gcpAuthRefresh` (non-blank strings).
7. (f) `ManagedPolicyProbe { files(platform), registryKeyExists(key) }`, `DEFAULT_MANAGED_POLICY_PROBE`, `setManagedPolicyProbe(p | undefined)`. Default files: `<dir>/managed-settings.json` and `<dir>/managed-settings.d` for `C:/Program Files/ClaudeCode`, `/Library/Application Support/ClaudeCode`, `/etc/claude-code`, plus the older `C:/ProgramData/ClaudeCode/managed-settings.json`. Anything existing there refuses. On win32 the check asks for `HKLM\SOFTWARE\Policies\ClaudeCode` and `HKCU\...`; the default reader runs `C:\Windows\System32\reg.exe query <key>` with execFileSync (no shell, 15 s timeout): exit 0 exists, 1 absent, anything else counts as existing (fail closed). Read-only; on a non-win32 host it answers false.
8. Still one reasons collector, `planAuthReasons`, and one message.

### Files
| File | Change |
|---|---|
| `src/session/plan-guard.ts` | snapshot, executableArgs, strict file reads, git root, new vars and keys, managed probe |
| `src/session/sdk-driver.ts` | check the snapshot, pass it to `query()`, re-check a changed plain env after the hook check |
| `tests/unit/session/plan-guard-t21-r3.test.ts` | new TDD unit tests |
| `tests/unit/session/plan-guard.test.ts`, `plan-guard-t21.test.ts`, `fail-closed.test.ts` | list of vars; invalid JSON file now refused; query() gets a snapshot (hooks keep identity) |

### Risks
- Acceptance conflict: `round1-verify.test.ts` "comments or a trailing comma ... proceeds" expects a UTF-8 non-JSON file to proceed; decision 55 (b) and `round3.test.ts` ("UTF-8 but not JSON: refused") require refusal. Decision 55 wins; the tester must update the round 1 test.
- On win32 every check with the default probe runs reg.exe twice (about 25 ms each). Ultron checks once per session request; tests install a stub where they can.
- Over-refusal: an empty or JSONC settings file is now refused; a `managed-settings.d` dir refuses even if empty.

## Round 4 (2026-11-26): one inert value, checked and handed over (ESC-12)
Developer: Claude Fable 5.2, medium effort (rounds 1-3: Opus 5.5). Tests: tester's `tests/acceptance/T21/round3-verify.test.ts` (591474f).

### What failed
Three probes against the real SDK `query()`: (1) a write to the caller's env while `SdkDriver` awaited the SDK import; (2) a `hooks` getter adding an env value whose `toJSON` is undefined; (3) a `hooks` getter adding an accessor that answers the re-check blank and `query()` the key.

### Root cause
Round 3 kept a plain `options.env` **by identity** (to satisfy T19 round 4's `expect(passed).toBe(env)`) and tried to detect later changes (`envText`, a re-check). So the value checked and the value the child read were two reads of a live caller object, with caller code and an `await` in between. Any detector reads the object again, and a later read can always answer differently. The same holds for `process.env` when the caller omits `env`: SDK 0.3.331 reads it inside `query()`, after the check.

### What this round does differently from rounds 1-3
No detection, no re-check. The runtime **builds** the value the SDK gets:
1. `snapshotOptions(options)` reads the caller's options exactly once and returns a runtime-built, frozen, null-prototype object (registered in a private WeakSet). Every auth field in it is inert data built by the runtime: null-prototype records and arrays of primitives, deep frozen, with no accessor, Proxy, `toJSON`, prototype key or caller object inside. Never the caller's object, plain or not.
2. `SdkDriver` also **pins what the child would take from this process** (`pinChild`): when the caller gave no env, the snapshot's `env` is a frozen copy of `process.env` taken in the same synchronous step, and `cwd` becomes the absolute path the check resolves. SDK 0.3.331 uses `{...options.env}` instead of `process.env` when given, so the child env is always the checked record (plus the SDK's own fixed additions). Proven needed: without the pin, a getter the SDK reads inside `query()` (`workspaceTrust.accepted`, `systemPrompt.type`) can set a key in `process.env` before the SDK copies it, and the child gets it (unit test, run against the real `query()` with the pin off: failed; with it: passes).
3. The check runs on that registered snapshot itself (no second copy), and the same object goes to `query()`.
4. `SdkDriver` loads the SDK **before** reading the request. Then, in one synchronous step with no `await`: `readOptionsOnce` (the one read of the caller's top-level values), hook preparation (it may run caller getters, so it runs before the inert copy is made and sees only the caller's objects; its error is thrown after the check so a refused session still reports PlanAuthError first, the T06 order), `snapshotOptions` (the inert copy, the last touch of any caller object in an auth field), the check, `query()`. `req.key` and `req.prompt` are read before the copy too. So a hook getter that writes a key into the caller's env is seen by the copy and refused (round3-verify "covered" case), and nothing the runtime calls runs caller code between the copy and `query()`.
5. With `allowApiKey: true` the check is off, so the options are only read once into a frozen top-level copy with the caller's values kept (the caller opted out; a `managedSettings` object must still work).

### Caller-to-child paths (SDK 0.3.331 `sdk.mjs`: `iP`, `ProcessTransport.initialize`) and how each is closed
| # | Path | SDK use | Closed by |
|---|---|---|---|
| 1 | `options` itself (getter, Proxy, inherited keys, a `req.options` getter) | destructured in `query()`; the rest pattern takes own keys | read once (for...in keys plus auth fields `in`); the SDK gets a new frozen null-prototype object with own data properties only |
| 2 | `env` (object, Proxy, getters, inherited keys, `=` in names, values with `toString`/`valueOf`/`Symbol.toPrimitive`/`toJSON`, non-string values) | `{...env}` at `query()`; Node spawn writes `${value}` | each key read once via for...in, each value turned into its string once (the child's read form; `toJSON` plays no part); stored in a new frozen null-prototype record. A value whose read or string conversion throws is stored as the text `<unreadable>` (non-blank, so a billing name is refused by name, as T19 expects); a key listing that throws: `env (unreadable)`, refused. A truthy primitive env is copied the same way (`Object(v)`); a falsy one counts as omitted |
| 3 | `env` omitted: `process.env` changes after the check (the import gap, a hook getter) | `{...process.env}` at `query()` | `SdkDriver` pins a frozen copy of `process.env`, taken with the snapshot, as `env` |
| 4 | `settings` (object with `toJSON`/getters/Proxy, class instance, string) | `JSON.stringify` to `--settings`; a string is sent as is | object: one JSON round trip (the serialised form is the checked form), rebuilt as frozen null-prototype data, so a second stringify gives the same text; non-plain prototype, function, cycle, throw: refused (decision 53). String: a primitive. A path string: the file is read at check time (file state, see residual) |
| 5 | `settingSources`, `executableArgs` (Proxy array, holes, object entries) | held by identity, `join(",")` / spread at spawn | `Array.from` once, object entries turned into their string once, frozen; not an array: refused |
| 6 | `extraArgs` (getters, inherited keys, object values) | `{...extraArgs}`, `String(value)` | new frozen null-prototype record, values primitives |
| 7 | `cwd` (omitted, blank or relative: follows a later `process.chdir`, which a getter read inside `query()` can call; project and local settings live under it) | passed to spawn | string or undefined, else refused; `SdkDriver` pins it to the absolute path the check resolved |
| 8 | `projectConfigRoot`, `managedSettings` | flags | refused when not undefined (decisions 53, 54), so they never reach `query()` under the check |
| 9 | `sandbox` | merged under the `sandbox` key of `--settings` | cannot set a top-level settings key; passed through (rule below) |
| 10 | Time gap: `await import()` between check and `query()` | | import first; snapshot to `query()` is synchronous |
| 11 | Time gap: hook preparation reads caller getters after the check | | runs before the inert copy and the check |
| 11b | Time gap: caller getters in by-identity values that the SDK reads inside `query()` before it builds the child (`systemPrompt`, `workspaceTrust`, `outputFormat`, ...) | | they can reach only `process.env`, `process.chdir` and files; env and cwd are pinned (rows 3, 7) |
| 12 | Other option fields (`hooks`, `canUseTool`, `abortController`, `mcpServers`, `agents`, `stderr`, `spawnClaudeCodeProcess`, `pathToClaudeCodeExecutable`, `executable`, `plugins`, `additionalDirectories`, `model`, ...) | callbacks, handles, flags that carry no settings or env | passed by identity (rule below) |
| 13 | The consumer's view | the child reads its env block and argv | T19's `effectiveChildEnv` (names cut at `=`, win32 fold, every candidate value) now runs over the pinned record; argv flags that load settings are refused (decisions 53, 55 a) |

### Parts that cannot be inert data: refuse or pass
| Part | Decision | Why |
|---|---|---|
| Accessors, Proxies, inherited keys on `options` and the auth fields | read once, result stored as data | after the one read nothing refers to the caller's object, so a second answer cannot exist; refusing would break T19's inherited-blank and round 3's "read exactly once" cases |
| A getter, trap, `toString` or `toJSON` that throws; a cycle; a BigInt in settings | refused (`<field> (unreadable)`) | no value to check |
| env value objects | turned into their string once | that string is what Node gives the child |
| `settings` that is a function, class instance, Map, array, null | refused | decision 53; no defined serialised form the check understands |
| `settingSources`/`executableArgs` not arrays; `cwd` not a string | refused | fail closed |
| Functions and handles in non-auth fields (`canUseTool`, `hooks` callbacks, `stderr`, `abortController`, sdk MCP server instances) | passed by identity | they are code or live handles and must keep identity to work (round 3 acceptance); in SDK 0.3.331 they do not build the child's env, settings or settings flags |
| `spawnClaudeCodeProcess`, `pathToClaudeCodeExecutable`, `executable` | passed by identity | they choose the program that runs; code that starts another program is outside what a check of the stock CLI's inputs can decide. Listed for the owner in proposed decision 56 |
| Non-auth plain data (`hooks` matchers, `mcpServers`, `agents`, `outputFormat`, `sandbox`) | passed by identity | not auth inputs; `prepareFailClosedHooks` sets `onFailure` in place on the caller's matchers (T06), so copies would change that contract |

### Decision 56 (proposed by this round; approved by the owner 2026-11-26 and now in `spec.md`, deny list kept until a tester gets a flag past it)
56. The Max-plan check builds the value it checks. (a) `SdkDriver` reads the request's options once and hands `query()` a runtime-built frozen object; its `env`, `settings`, `settingSources`, `cwd`, `extraArgs` and `executableArgs` are new plain data (never the caller's objects, so T19 round 4's "query() gets the very `options.env` object" is replaced by "query() gets an equal frozen copy"). (b) `SdkDriver` always passes an explicit `env` (the caller's, or a copy of `process.env` taken with the snapshot) and an absolute `cwd`, so `query()` can get an `env` or `cwd` key the caller did not pass (T06's "options pass through with the same keys" becomes "the same keys plus pinned `env` and `cwd`"). (c) Accessors and Proxies in those fields are read once and stored as data; a part that throws or has no checkable form is refused as `<field> (unreadable)`. (d) Nothing awaits and no caller code runs between the check and `query()`. (e) Callbacks, handles and non-auth data pass by identity; `spawnClaudeCodeProcess`, `pathToClaudeCodeExecutable` and `executable` choose the program and are not checked. (f) Settings files and the registry are read at check time; a change made after the check is outside the check. Open for the owner: whether `extraArgs`/`executableArgs` should move from a deny list of settings flags to an allow list (not built).

### Files
| File | Change |
|---|---|
| `src/session/plan-guard.ts` | `readOptionsOnce`; `snapshotOptions` rebuilt (inert, frozen, registered; `pinChild`, `unchecked`); `assertSnapshotPlanAuth` checks a registered snapshot without copying; `isPlainStringRecord` and the identity exception removed |
| `src/session/sdk-driver.ts` | import first; one read, hooks, inert copy with pinned env and cwd, check, `query()` in one synchronous step; `envText` and the re-check removed |
| `tests/unit/session/plan-guard-t21-r4.test.ts` | new TDD unit tests, three of them against the real SDK `query()` with a spawn stub (earlier unit tests needed no change) |

### Order
1. This plan. 2. Failing unit tests. 3. The fix; build, lint, T21 + T19 acceptance, full test, stress.

### Risks
- **Acceptance conflicts (3 assertions red, not edited, reported for the tester):** (1) `tests/acceptance/T19/round4-verify.test.ts` line 248, `expect(passed).toBe(env)`, demands the caller's env object by identity. That is the exact cause of ESC-12 and cannot hold together with decision 55 (e); an equality check fits. (2) `tests/acceptance/T06/drivers.test.ts` line 484-485 and (3) `tests/acceptance/T06/round1.test.ts` line 189 expect `query()`'s options to equal the caller's with the same keys; the pinned `env` is one more key. Without the pin the `process.env` bypass above is open, so the pin stays; `toMatchObject(options)` fits.
- Frozen options: the SDK or a driver that writes to the options object would throw. SDK 0.3.331 only destructures and copies; checked with the real `query()` in the acceptance probes.
- Pinned env: `query()` now always gets an `env` key from `SdkDriver`. SDK behaviour is the same (`{...env}` in place of `{...process.env}`), except that it no longer drops stray `CLAUDE_CODE_QUESTION_*` names from an inherited env (it does that only when `env` is omitted).
- Residual, not closable from options: a settings file, managed file or registry key written after the check; a caller-supplied program or spawn function; CLI or runtime flags outside the deny list (for example Node's `--env-file` in `executableArgs` when a JS CLI path is set).

### Proof
`npm run build`, `npm run lint`, `npx vitest run tests/acceptance/T21 tests/acceptance/T19`, `npm test`, `npm run test:stress`.

### MCPs used
None. Read `node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs` (0.3.331) for the option flow.

## Round 5 (2026-11-26): check where the child starts, and an allow list (decisions 57, 58)
Developer: Claude Fable 5.2, xhigh effort. Tests: tester's `tests/acceptance/T21/round5.test.ts` (d6cc2e4; 62 of 74 red) and the 3 red `[toctou]` probes of `round4-verify.test.ts`.

### What failed in round 4
The check read the caller's options. But the child's real input is built later, inside the SDK's `query()`: a plain env object that inherits `Object.prototype` (a key put there by a getter the SDK reads reaches the child), names an OpenTelemetry propagator writes into it, and on a sessionStore resume a config dir chosen after `store.load()` and copied to a `claude-resume-*` temp dir. Node flags in `executableArgs` (`--env-file`, `--require`) passed the deny list.

### What this round does differently from rounds 1-4
Rounds 1-4 all checked a model of what the SDK would build. Round 5 adds a second check on the thing itself: the `{command, args, cwd, env}` the SDK hands to the function that starts the child. One rule set (`collectReasons`, the former `planAuthReasons`), two places it runs:
1. **First check (kept, the fast refusal before `query()`):** the frozen snapshot of the options, as in round 4, plus decision 58's allow list.
2. **Spawn check (new, decision 57):** `SdkDriver` gives `query()` its own `spawnClaudeCodeProcess`. When the SDK calls it, and before any child exists, it reads the SDK's request once into inert text (`command`, every arg, `cwd`, every env name and value), checks that, and starts the child with exactly that.

### Design
**Spawn check (`assertSpawnPlanAuth` in `plan-guard.ts`).** Input: the SDK's spawn request. It builds a "child view" from it and runs the same reasons collector as the first check:
- *Env:* every `for...in` key of the SDK's env object (own and inherited), each value read once and turned into its string once (as Node's spawn does). Names are read as the child reads them (cut at the first `=`, upper-cased on win32, every candidate value). `process.env` plays no part: the child gets only this block. The child's env is a new frozen null-prototype record of exactly these names.
- *Argv:* the real args, each turned into text once. Any token that starts with `-` is a flag (SDK 0.3.331 writes values that start with `-` in the `--name=value` form). `--settings` (attached or next token): its value is resolved like `options.settings` (JSON object text, or a file read now) and checked for helpers and auth `env` blocks. `--setting-sources`: none = all three sources; exactly one `--setting-sources=<list>` of `user`/`project`/`local` = that list; any other form is refused and all three are read. `--project-config-root`, `--managed-settings`, `--managed-settings-in-initialize`, and `--initialize-fields` naming `settings` are refused.
- *Files, re-read at this moment:* the user files (`settings.json`, `cowork_settings.json`) under each `CLAUDE_CONFIG_DIR` value in the child's env (the SDK's `claude-resume-*` copy on a resume); when it is unset or blank, under `<home>/.claude` (see sub-point 2); the project and local files under the spawn `cwd`; on POSIX the local file under the git root; the managed files and policy keys.
- A failure throws `PlanAuthError`. The driver also keeps it, so the caller of `run()` gets that error whatever the SDK does with a throw from the spawn function (swallowed, or replaced by another error), and it closes the query. On a refused resume the SDK deletes its `claude-resume-*` copy, which holds a copy of the credentials file (a unit test checks the copy is gone).
- `allowApiKey: true`: no wrapper at all. `query()` gets the caller's options and the stock SDK path.

**Starting the child (`spawn-guard.ts`).** The caller's `spawnClaudeCodeProcess` is read once with the other options and called once with the checked request. A truthy value that is not a function is a `TypeError` before `query()` (the stock SDK throws one too, when it tries to call it). With no caller function, the wrapper does what SDK 0.3.331 `ProcessTransport.spawnLocalProcess` does: `spawn(command, args, { cwd, stdio: ["pipe","pipe","pipe"], signal, env, windowsHide: true })`; stderr decoded as UTF-8 and passed to the caller's `stderr` callback (always drained, so the child cannot block on a full pipe); `exit` delivered after stderr closes or 200 ms; the same returned shape (`stdin`, `stdout`, `killed`, `exitCode`, `signalCode`, `kill`, `on`, `once`, `off`). The SDK's internal `hostSpawn` and `onProcessSpawned` options are honoured the same way. One more thing a set `spawnClaudeCodeProcess` changes in SDK 0.3.331: on `resume`/`continue` with the bundled CLI it stops passing `--await-initialize`. Ultron resumes a session on every method call, so the wrapper adds that flag back under the SDK's own condition (resume or continue, no caller program path, no caller spawn function). A unit test compares the wrapper's spawn call with the stock SDK's, so an SDK upgrade that changes the default path turns it red.

**Decision 58 again at the spawn (departure from the first draft of this plan, same commit as the code).** The SDK reads most options from a plain copy of the options object, after it has run caller getters (`systemPrompt.append`). A field the caller left out is then read from `Object.prototype`. Proven against the stock SDK: a getter that plants `Object.prototype.extraArgs`, `executableArgs` or `projectConfigRoot` inside `query()` puts `--settings`, `--env-file=...` and `--project-config-root=...` into the child's argv, and none of it was in the snapshot the first check read. The first draft closed this by giving the snapshot every auth field as an own key (`undefined` when not given). That broke three acceptance assertions that say ultron's own sessions carry no such key (`round2.test.ts` 620, `round2-verify.test.ts` 334, `round3.test.ts` 860), and decision 56 (b) allows only `env` and `cwd` as added keys. So the snapshot is unchanged (plus the driver's `spawnClaudeCodeProcess`), and the allow list runs a second time in the spawn check, on what the SDK really used:
- *Before the SDK's own flags:* the SDK's argv always starts its own part with `--output-format stream-json --verbose --input-format stream-json` (the check takes the last such run, so a planted copy in front hides nothing). What stands before that is `executableArgs` and, for a JS program, the program path. Those tokens must pass the `executableArgs` rules; a JS program's path must be the last of them and equal the checked `pathToClaudeCodeExecutable`. An argv without those leading flags is refused.
- *The SDK's `extraArgs`:* SDK 0.3.331 calls the spawn function as a method of its transport options, whose own `extraArgs` is the record it wrote the argv's last flags from. The spawn function reads that `this`; its own keys must pass the `extraArgs` rules (`workload` is the SDK's own addition). A call without such a `this` is refused.
Both rest on SDK 0.3.331 internals. If an SDK upgrade changes them, every session is refused (fail closed) and the unit tests that run the real `query()` turn red.

**Allow list (decision 58).** `SAFE_CLI_FLAGS: ReadonlyMap<string, string>` in `plan-guard.ts`, five flags (reasons in the code):
| Flag | Why it cannot load settings, env or code |
|---|---|
| `model` | Claude CLI: the model name, never a path. Node has no such flag and exits before it runs anything |
| `max-old-space-size` | V8 heap limit, a number. The Claude CLI does not know it |
| `debug` | Claude CLI: debug logging, optional category filter. Node rejects it at startup |
| `debug-to-stderr` | Claude CLI: debug log to stderr, no value. Node has no such flag |
| `verbose` | Claude CLI: verbose output; the SDK passes it on every run. Node has no such flag |

Rules (the same list for both options; enforcement reads a private frozen copy, so a write to the exported Map changes nothing):
- `extraArgs`: `undefined`, or a record whose keys are exactly listed names (no dashes, no `=`, exact case). A value is `null`, or text for a flag that takes its value from the next argument (`model`, `debug`). Anything else (a string, a number, an unknown key) is refused.
- `executableArgs`: `undefined`, or a list of text entries. An entry that starts with `-` must be `--<listed>` or `--<listed>=<value>`. An entry that does not start with `-` is accepted only directly after a bare `--model` or `--debug`, and only when the program is the native CLI (a `.js`/`.mjs`/`.ts`/`.tsx`/`.jsx` program path, or a path that is not text, means a JS runtime gets these args, where a stray entry is the script to run). Every other entry is refused.
- Messages name the option and the flag as written before any `=` (`executableArgs (--require is not a known-safe flag)`), never a value: a flag name that is not letters, digits and dashes, and every entry that is not a flag, is described, not printed.
- `settingsDelivery: "initialize"` is refused (see sub-point 4).

### Spec gaps the tester flagged: proposed sub-points for the owner
1. **57 (a), sources.** The spawn check follows the sources the child will really get: the `--setting-sources` flag in its argv, never the option. No flag = all three (the CLI default); a flag in any form but `--setting-sources=<list of user, project, local>` is refused. So ultron's own sessions (`--setting-sources=`) read no user, project or local file, and a user-level helper still does not block `ultron run` (T21's accepted behaviour). The stricter reading (always read the user files, whatever the flag says) was not built: it would refuse every ultron session for an owner whose user settings hold a helper or an auth env block.
2. **57 (b), home fallback.** With no non-blank `CLAUDE_CONFIG_DIR` in the child's env, the check reads `<home>/.claude` for every home the child can resolve: every `HOME` and `USERPROFILE` value in its env (both names on every platform), and, when the name its platform reads is missing or blank, the home the OS gives such a child (win32: this process's `USERPROFILE`, which libuv copies into the child, else the account profile; POSIX: the account's passwd home). A relative home is resolved against the child's cwd; a blank one also reads `<cwd>/.claude`.
3. **58 (a), positionals.** An `executableArgs` entry that is not a flag is refused, except the value directly after `--model` or `--debug` for the native CLI.
4. **57 (c), settings over stdin.** `settingsDelivery: "initialize"` (and `--initialize-fields` naming settings in the child's argv) is refused: those settings reach the child over stdin after it starts, where the spawn check cannot see them.
5. **58 (b), the allow list where the child starts.** The spawn check applies the allow list to what the SDK really used (the argv before the SDK's own flags, and the SDK's own `extraArgs` record), so an `extraArgs` or `executableArgs` the SDK read from somewhere other than the checked snapshot is refused too.
6. **57 (d), other settings flags at the spawn.** Besides the config dir, the spawn check re-reads the project, local and `--settings` files and refuses `--project-config-root` and `--managed-settings*` in the child's argv (decisions 53-55 applied to the real request).
7. **57 (e), `NODE_OPTIONS` as the child reads it.** SDK 0.3.331 deletes `NODE_OPTIONS` from the child's env, but only the exact own key. A key the child still reads under that name (inherited from `Object.prototype`, another case on win32, a name cut at `=`) makes a JS runtime load `--require` and `--env-file`, the flags decision 58 refuses in `executableArgs` (checked with a real Node 22 child on win32: all three forms ran the preload). The spawn check refuses a non-blank one, naming `NODE_OPTIONS`. Not built into the first check, which runs before the SDK's delete.

### Caller-to-child paths and how each is closed after round 5
"L1" = first check on the snapshot. "L2" = spawn check on the SDK's request.
| # | Path | Closed by |
|---|---|---|
| 1 | The options object (getter, Proxy, inherited keys) | L1: read once into a frozen null-prototype snapshot (round 4) |
| 2 | `env` given (object, Proxy, getters, `=` names, value objects) | L1: inert copy (round 4). L2: the env the SDK built is read once more and replaced by a frozen null-prototype copy |
| 3 | `env` omitted (`process.env` changes later) | L1: pinned copy (round 4). L2 as row 2 |
| 4 | A key on `Object.prototype` that the SDK's plain env object inherits (round 4 fail) | L2: `for...in` reads inherited names; refused, or passed on as an own key of a null-prototype env |
| 5 | Names an OpenTelemetry propagator writes into the SDK's env object | L2 |
| 6 | Any other change the SDK or caller code makes to the env object inside `query()` | L2 |
| 7 | sessionStore resume: config dir picked after `store.load()`, copied to `claude-resume-*` (round 4 fail) | L2: reads the settings under the child's `CLAUDE_CONFIG_DIR` |
| 8 | `CLAUDE_CONFIG_DIR` unset: home fallback (round 4 fail) | L2: sub-point 2 |
| 9 | User, project, local or `--settings` file written after L1 and before the spawn | L2 reads them again |
| 10 | `settings` option (toJSON, getters, Proxy) | L1: one JSON round trip into frozen data. L2: the `--settings` value in the real argv is parsed and checked |
| 11 | `sandbox` merged into `--settings` by the SDK (through `JSON.stringify` of a plain object, so a polluted `Object.prototype.toJSON` could rewrite it) | L2: checks the JSON in the real argv |
| 12 | `settingSources` | L1: frozen list of exact names. L2: reads the argv flag |
| 13 | `cwd` | L1: pinned absolute. L2: reads files under the spawn `cwd` and passes that absolute path on |
| 14 | `projectConfigRoot`, `managedSettings` | L1: refused. L2: their flags in the argv are refused |
| 15 | Auth fields the caller left out, read by the SDK from `Object.prototype` (`extraArgs`, `executableArgs`, `projectConfigRoot`, `settings`, `managedSettings`, `settingSources`, `settingsDelivery`) | L2: the allow list on the argv before the SDK's own flags and on the SDK's own `extraArgs`; the settings flags and the sources read from the real argv |
| 16 | `extraArgs` (any CLI flag: `--settings`, `--plugin-dir`, `--sdk-url`, ...) | L1: allow list. L2: allow list on the SDK's own record |
| 17 | `executableArgs` to a JS runtime (`--env-file`, `--require`, `--import`, `--loader`, `--inspect`, `-e`, `-r`) | L1: allow list. L2: allow list on the argv before the SDK's own flags |
| 18 | A positional in `executableArgs` (a JS runtime runs it as the script) | L1: refused. L2: refused, except a JS program's own checked path |
| 19 | `settingsDelivery: "initialize"` | L1: refused. L2: `--initialize-fields` naming settings refused |
| 19b | `NODE_OPTIONS` that outlives the SDK's delete (inherited, case variant on win32, `=` in the name) | L2: refused |
| 20 | The caller's `spawnClaudeCodeProcess` (getter, Proxy, called twice, not a function) | Read once, called once with the checked request; not a function: `TypeError` before `query()` |
| 21 | No caller spawn: the SDK's own spawn (plain env to `child_process.spawn`) | Replaced by the wrapper's copy of it, started with the checked env |
| 22 | The time between L1 and the child's start (the SDK import, hook getters, option getters, `store.load()`) | L2 runs at the start itself; nothing awaits between L2 and `spawn()` |
| 23 | `allowApiKey` truthy but not `true` | Both checks stay on |

### Files
| File | Change |
|---|---|
| `src/session/plan-guard.ts` | `SAFE_CLI_FLAGS` and the allow list; the reasons collector split into "build a child view" (`optionsView`, `spawnView`) and "collect" (`collectReasons`); `assertSpawnPlanAuth` (the spawn check); `snapshotOptions` takes the driver's `spawn` |
| `src/session/spawn-guard.ts` (new) | the driver's `spawnClaudeCodeProcess`: check, then the caller's spawn or a copy of the SDK's own |
| `src/session/sdk-driver.ts` | builds the wrapper, hands it to `query()`, rethrows a spawn refusal, closes the query |
| `src/session/index.ts` | exports `SAFE_CLI_FLAGS` |
| `tests/unit/session/plan-guard-t21-r5.test.ts`, `spawn-guard-t21-r5.test.ts` (new) | TDD unit tests (the own-key tests of the first draft replaced by tests of the allow list at the spawn) |
| `tests/unit/session/plan-guard-t21-r3.test.ts` | `--no-warnings` (not on the list) replaced by a listed flag in the one test that expects it to proceed |

### Order
1. This plan. 2. Failing unit tests. 3. The fix; build, lint, T21 + T19 + T06 + T26 acceptance, full test, stress.

### Risks
- **Acceptance conflict (4 assertions in 2 tests, not edited, reported for the tester):** `tests/acceptance/T06/drivers.test.ts` lines 486-487 and `tests/acceptance/T06/round1.test.ts` lines 192-193 expect `query()`'s options to equal the caller's plus `env`, with exactly those keys. Decision 57 says `SdkDriver` always gives `query()` its own `spawnClaudeCodeProcess`, and the SDK only sees an enumerable own key (it copies the options with a rest pattern), so the key list must grow by that one key. The diff of both failures is that key alone.
- **SDK internals the spawn check rests on (0.3.331):** the five leading flags of the SDK's argv; the spawn function being called as a method of the transport options, with an own `extraArgs`; the conditions for `--await-initialize`. A change refuses every session until the code follows; `spawn-guard-t21-r5.test.ts` runs the real `query()` and compares with the stock default spawn, so an upgrade shows it.
- **The wrapper stands in for the SDK's own spawn.** Known differences from the stock default path: no `--debug-file` from the SDK's own debug mode (`DEBUG_CLAUDE_AGENT_SDK`); the SDK's exit error no longer carries the stderr tail (it is internal to the transport; stderr still reaches the caller's `stderr` callback); a one-time `DeprecationWarning` when external MCP servers are passed without `mcpServersDelivery`. `--await-initialize` is restored (above).
- **Real home on POSIX:** a child whose env has no `HOME` uses the passwd home, so the spawn check reads `<passwd home>/.claude/settings.json` there. Tests that pass an env without `HOME` and leave the user source on read it on POSIX (on win32 libuv copies the test's `USERPROFILE`, so they stay in the temp home).
- **Over-refusal:** any flag outside the five; `settingsDelivery: "initialize"`. Ultron's own sessions pass no `extraArgs` or `executableArgs`.
- **Cost:** on win32 the default probe runs `reg.exe` twice more per session (the spawn check).

### Residual paths (open; for the next tester and the owner)
- Billing names outside the decisions' list in the env (for example `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, `CLAUDE_CODE_REMOTE_SETTINGS_PATH`, `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST`, the workload-identity names `ANTHROPIC_FEDERATION_RULE_ID`/`ANTHROPIC_ORGANIZATION_ID`/`ANTHROPIC_SERVICE_ACCOUNT_ID`, cloud SDK credentials). The check is still a list of names.
- Env names that make the child load code, other than `NODE_OPTIONS`: `BUN_OPTIONS` (the native CLI is a Bun program; not testable here), `LD_PRELOAD`/`DYLD_INSERT_LIBRARIES`, `NODE_PATH`, and `PATH` (which `node` a JS program runs under). Not checked.
- Other files in the child's config dir: `.claude.json` (`primaryApiKey`), `.credentials.json`, `state/hybrid-settings*.json` and the signed `remote-settings.json` are not read by the check (the SDK copies the first three kinds into its `claude-resume-*` dir).
- Option fields outside the auth fields that the SDK reads from the same plain copy (`plugins`, `additionalDirectories`, `mcpServers`, `debugFile`, `permissionMode`, `pathToClaudeCodeExecutable`, `executable`, `getHostAuthToken`): caller code inside `query()` can plant them on `Object.prototype`. That gives it nothing it could not pass directly (decision 56 e), but they are not checked. A flag the SDK itself writes for such an option (`--plugin-dir`, `--mcp-config`, `--add-dir`) is not on the allow list and is not refused in the argv.
- What the SDK writes to the child's stdin after it starts (the `initialize` request, later control requests). In-process code that replaces built-ins (`Object.prototype.toJSON`, `JSON.stringify`, `child_process.spawn`, `String.prototype.trim`) can change those or the check itself.
- Callbacks that hand the child credentials: `getHostAuthToken` (the SDK sets `CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH`), `getOAuthToken`.
- A caller's own `spawnClaudeCodeProcess`, `hostSpawn`, `pathToClaudeCodeExecutable` or `executable`: they choose the program (decision 56 e). The caller's function gets the checked env; what it starts is its own.
- Files changed between the spawn check and the child's own read (decision 56 f); `plugins`, `additionalDirectories`, `mcpServers` (not auth inputs).
- Bun and Deno as `executable`: the reasons for the five flags were checked against Node 22 only.

### Proof
`npm run build`, `npm run lint`, `npx vitest run tests/acceptance/T21 tests/acceptance/T19 tests/acceptance/T06 tests/acceptance/T26`, `npm test`, `npm run test:stress`.

### MCPs used
None. Read `node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs` (0.3.331): `iP` (query), `r5e`/`vX` (sessionStore resume), `ProcessTransport.initialize` and `spawnLocalProcess`.
