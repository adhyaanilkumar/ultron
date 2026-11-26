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
