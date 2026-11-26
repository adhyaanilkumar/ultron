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

## Round 6 (2026-11-26): the child's env is an allow list (decision 59)
Developer: Claude Fable 5.2, max effort. Tests: tester's `tests/acceptance/T21/round6.test.ts` (7acad0d; 61 of 85 red), `round5-verify.test.ts` (12 red), and one red test each in `round5.test.ts` and `round4-verify.test.ts`.

### What failed in round 5
The spawn check still judged the child's env by a list of forbidden names. `BUN_OPTIONS=--preload` (the native CLI is a Bun program) ran caller code inside the CLI, and the residual list of round 5 named more of the same kind. Two inputs were not env names at all: a `primaryApiKey` in the CLI's own config file (`.claude.json`), and the SDK option `hostSpawn`, which the runtime's spawn called after the check.

### What this round does differently from rounds 1-5
Rounds 1-5 listed what the child must not get. Round 6 lists what it may get. The child's env is built by the runtime from names on one list, `SAFE_ENV_NAMES`; everything else is left out, so a name nobody thought of cannot reach the child. The billing lists stay, but only to give a clear refusal. The spawn check also reads the two config files the CLI takes a Console key from, and nothing the caller passes is called between the check and the child's start. The ground truth was taken from the CLI itself (its JavaScript text inside `claude.exe`, and its own `auth status` answer), which turned up three more ways in that no decision names; they are closed here and proposed below as sub-points (j), (m), (n). After the first fix commit, comparing many spellings of every path the check reads with what Windows and the CLI really open (a fuzz) found a fourth, closed and proposed as (o).

### Ground truth (measured on win32 with the bundled CLI 2.1.331, `claude auth status --json`, in an isolated home; and read in the binary)
- **Config file.** The CLI reads one global config file. With `CLAUDE_CONFIG_DIR=C` in its env: `C/.config.json` (legacy) when that is a non-empty file, else `C/.claude.json`. Without it: `<home>/.claude/.config.json` when non-empty, else `<home>/.claude.json` (not `<home>/.claude/.claude.json`, not `<home>/.config.json`). A relative `C` is resolved against the child's cwd. A blank `C` gives `<home>/.claude.json` and `<cwd>/.config.json` (blank is refused since decision 53). The home is `USERPROFILE` on win32 (`HOME` and `HOMEDRIVE`+`HOMEPATH` are not used for it) and `HOME`, else the passwd home, on POSIX. A file name with a suffix (`.claude-custom-oauth.json`, ...) is used only with an OAuth-override env name, and none of those is listed.
- **Key.** `primaryApiKey` is a key when it is truthy: any non-empty string (whitespace too), a number other than 0, `true`, an object, an array. `""`, `null`, `0`, `false` and a nested key are not. Decision 59 (i) is stricter than the CLI: only a missing key or `""` goes ahead.
- **Content.** UTF-8 with or without a BOM is read; the last of a repeated key wins; an empty or whitespace-only file and JSON that is not an object (`[]`, `"x"`, `7`, `null`) give no key; UTF-16, comments, NUL bytes or trailing text make the CLI stop ("is corrupted"). A legacy file that is a directory is skipped. Backups (`backups/.claude.json.backup.*`) are never loaded by themselves.
- **Unicode form of the config home (found this round).** The CLI turns its config home (`CLAUDE_CONFIG_DIR`, else `<home>/.claude`) into Unicode form NFC before it reads the settings files and the legacy config file; it reads `.claude.json` under the name as given. NTFS and ext4 keep the two spellings of a name apart. Measured: with `CLAUDE_CONFIG_DIR` naming a folder in NFD, a key in `.config.json` and an `env` key in `settings.json` of the NFC-named folder were used; the same for a home named in NFD. Rounds 2-5 read the user settings only under the name as given.
- **A settings `env` block can move the config home (found this round).** The CLI applies such a block to its own env after it has started. Measured: a user settings file or `--settings` whose block sets `CLAUDE_CONFIG_DIR` (any case on win32; blank too, which means the cwd) made the CLI take an `apiKeyHelper` from the other folder's `settings.json` when the user source is on (`authMethod api_key_helper`); `ANTHROPIC_CONFIG_DIR` and `APPDATA` in a block moved the profile store. Project and local files cannot do it, and `HOME`/`USERPROFILE` in a block did not move the settings.
- **`CLAUDE_SECURESTORAGE_CONFIG_DIR`** moves only the stored sign-in (`.credentials.json`): a config file, settings file or helper in that folder is not read.
- **`.env` and `bunfig.toml`** in the cwd or the home are not loaded by the bundled CLI (checked: no key, no preload).
- **Anthropic profile store (found this round).** With no env name at all the CLI uses a Console or federation sign-in from `<profile dir>/configs/<name>.json`, where `<name>` is the text of `<profile dir>/active_config` or `default`. The profile dir is `ANTHROPIC_CONFIG_DIR`, else on win32 `%APPDATA%\Anthropic`, else `%USERPROFILE%\AppData\Roaming\Anthropic`; on POSIX `$XDG_CONFIG_HOME/anthropic`, else `$HOME/.config/anthropic`. Measured: a `default.json` with `authentication.type` `oidc_federation` (or `user_oauth` plus a credentials file) under the isolated home makes `auth status` report `loggedIn: true, authMethod: "oauth_token"`. `ANTHROPIC_PROFILE` (decision 27) selects such a profile by name; this is the same auth without the name. `ANTHROPIC_FEDERATION_RULE_ID` plus `ANTHROPIC_ORGANIZATION_ID` in the env make `auth status` give the same answer with no billing name of decision 55 set (round 5 let them through; they are not listed now). By the CLI's code the pair alone cannot complete a sign-in: the token exchange needs an identity token from the profile file, `ANTHROPIC_IDENTITY_TOKEN_FILE` or `ANTHROPIC_IDENTITY_TOKEN`, and those two names are billing names of decision 55.
- **Node and Windows add names themselves.** On win32 libuv gives every child `HOMEDRIVE`, `HOMEPATH`, `LOGONSERVER`, `PATH`, `SYSTEMDRIVE`, `SYSTEMROOT`, `TEMP`, `USERDOMAIN`, `USERNAME`, `USERPROFILE` and `WINDIR` from this process when the env block lacks them. Node's `spawn` copies `NODE_V8_COVERAGE` from this process into the env object it is given (and throws a `TypeError` when that object is frozen, which round 5's was).
- **SDK 0.3.331.** `hostSpawn` and `onProcessSpawned` are read from the options object itself; `hostSpawn` is used only by the SDK's own spawn, which the driver's `spawnClaudeCodeProcess` replaces. Names the SDK writes into the child's env: `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_AGENT_SDK_VERSION`, `CLAUDE_CODE_SDK_READS_SESSION_STATE`, `BUN_ENABLE_CRASH_REPORTING` (always); `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING`, `CLAUDE_CODE_SDK_READS_STARTUP_MARKS`, `CLAUDE_CODE_QUESTION_PREVIEW_FORMAT`, `CLAUDE_CODE_QUESTION_EXTENDED`, `CLAUDE_CODE_QUESTION_OPTIONAL_DESCRIPTIONS` (by option); `CLAUDE_CONFIG_DIR` and, on win32, `CLAUDE_SECURESTORAGE_CONFIG_DIR` (sessionStore resume); `CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH`, `CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH` (the `getOAuthToken` and `getHostAuthToken` callbacks); `DEBUG` (its own debug switch); and every name an OpenTelemetry propagator sets, upper-cased.
- **A real session with the reduced env.** Through the built `SdkDriver`, the real `query()` and the bundled CLI in an isolated home, with the whole env of this machine inherited: the child got 19 names, all listed, started its `stream-json` session and ended with "Not logged in"; with a (fake) plan login file in the home it found the login and went on to call the API (kept off the network by a dead local proxy that the probe's own spawn added). Run again after the last fix: the same.
- **A path part that ends in a dot or a blank (found after the first fix commit, by fuzzing).** Node's fs, which the check reads with, takes every part of a path as written. Windows does not, in two places. (1) *The cwd of a new process.* Windows cuts dots and blanks from the end of the last part and one dot from the end of any part, also behind the `\\?\` prefix. Measured at 129e8f5 through `SdkDriver`, the real `query()` and the CLI: with `options.cwd` written `<dir>.` (or `<dir> `, `<dir>..`, `<dir>. .`, `<dir>.\sub`) and an `apiKeyHelper` in `<dir>\.claude\settings.json` (project or local source) the child started and reported `api_key_helper`; with a relative `CLAUDE_CONFIG_DIR` under such a cwd it reported the Console key. The check had read `<dir>.\.claude\settings.json`, which is no folder at all, or a second folder that Node can make. Rounds 1-5 had the same gap. (2) *A config dir or home that is not drive-absolute* (`rel.`, `.\rel.`, `\x\conf.` with no drive letter): the CLI lets Windows resolve it, and a part loses one dot at its end, so `CLAUDE_CONFIG_DIR=rel.` used the key in `rel\.claude.json`. A drive-absolute or `\\?\` value is read as written by the CLI too. Not cut anywhere: a blank or two dots at the end of a part that is not the last, and any other character (tab, no-break space, full-width dot and about 40 more were tried). A `--settings` path is read as written in every form (the CLI makes it absolute itself), and the CLI does not turn its cwd into NFC for the project or local settings.
- **The fuzz (dev verification, not committed).** Random spellings from a fixed seed: drive-absolute, rooted with no drive, relative, `\\?\`, `\\.\`, forward slashes; parts with dots, blanks, `..`, `...` and both Unicode forms; twin folders really named with the dot or blank. Each spelling was given to the real consumer and to the built check. *Cwd*: 4,917 spellings in 5 runs; 951 started a child, 688 of those in another folder than Node reads under the same string; with the rule every one of the 688 is refused. *Config dir and home* against the CLI's own `auth status`: before the rule 1 spelling of 217 and 1 of 160 let a child start that the CLI gave the Console key; with the rule 299 and 220 spellings, the CLI found the key for 23 and 17, all refused.
- **The CLI's own list for `env` blocks it does not trust.** CLI 2.1.331 strips about a hundred env names from the `env` block of remote settings (the set `Bkn` in the binary): the provider switches, base URLs, credentials, cloud credential and metadata names, OAuth endpoint names, `ANTHROPIC_CUSTOM_HEADERS`, the federation and profile names, and the config and home names of (m). It filters project and local blocks itself, and applies user and `--settings` blocks whole. It also has a switch, `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST`, under which it deletes provider and auth names that settings set; not measured this round.

### Design
One rule set (`collectReasons`), still two places. "L1" = first check on the snapshot before `query()`. "L2" = spawn check on the SDK's request.

**The list (59 a).** `SAFE_ENV_NAMES: ReadonlyMap<string, string>` in `plan-guard.ts`, name to reason. Enforcement reads a private frozen copy, so a write to the exported Map changes nothing. A name is matched as the child reads it: cut at the first `=` (searching from index 1), exact on POSIX; on win32 ASCII letters fold, and a name with a character outside ASCII is never listed (JavaScript folds a few such letters onto ASCII ones; for the billing lists that wide fold stays, since there it can only refuse more).

**Sorting a name (one function, both checks).** In this order: (1) a billing name of decisions 24, 27, 55 (`PLAN_AUTH_VARS`, now frozen, since the check reads that very array), (2) `CLAUDE_CODE_MANAGED_SETTINGS_PATH` (decision 54), (3) nameless: an empty name or one that starts with `=` (on Windows the hidden per-drive entries; on POSIX an entry with no name; no program reads either by a name), (4) listed, (5) unlisted.

**L1 (59 b, c, f, h).**
- *Unlisted names the caller wrote (b) are refused by the driver that starts a child.* `SdkDriver` builds its snapshot with `pinChild`; that snapshot is marked as one a child will be started from, and for it every name of a caller-given env (own and inherited keys, read once, as round 4) is sorted. Unlisted with a value that is not blank: refused, and one message names every such name as the caller wrote it (the part before `=`; a name that is not plain printable ASCII, or is over 64 characters, is described, not shown; never a value). Blank counts as unset, as for billing names (T19 `round2.test.ts` 92-96 and `round4-verify.test.ts` 301-309 pin blank names that are not billing names on POSIX as "proceeds"). Nameless: not refused (T19 `round5-verify.test.ts` 239-243); L2 leaves it out.
- *`assertPlanAuth` and `withPlanGuard` alone do not refuse unlisted names.* They start no child, so no name is left out of anything and nothing is silent for the caller, which is the reason 59 (b) gives for the refusal. Two older acceptance tests pin this: `other-auth.test.ts` 256-258 and `round1-verify.test.ts` 309-316 ("linux rules: a lowercase key is a different variable and proceeds"). Every real child is started by `SdkDriver`, where (b) holds.
- An env the driver pinned from `process.env` (the caller gave none): nothing is refused for being unlisted. The pinned copy stays the full copy (T06 expects `query()`'s `env` to equal `process.env`); L2 filters. The driver's pinned copies are kept in a private WeakSet, so the check knows which is which.
- A billing name: refused when a value is not blank, as before, in every entry point; blank counts as unset (h).
- `hostSpawn` that is neither `undefined` nor `null`: refused, naming it (f), in every entry point. It is read once like the auth fields (a getter, an inherited or a non-enumerable one too; a read that throws is `hostSpawn (unreadable)`).
- *A settings `env` block that sets a name the check finds the child's config by* (`CLAUDE_CONFIG_DIR`, `HOME`, `USERPROFILE`, `ANTHROPIC_CONFIG_DIR`, `APPDATA`, `XDG_CONFIG_HOME`) is refused, set at all, in `options.settings`, in `--settings` in the argv and in every settings file the check reads (see ground truth; proposed 59 m). Other names in a block keep decision 54's rule (billing names only).

**L2 (59 a, c, d, e, i).** The SDK's env object is read once (own and inherited keys, each value turned into text once). Then:
1. *Billing names* are looked for in every entry, own and inherited, with the wide fold: set (not blank) refuses, `CLAUDE_CODE_MANAGED_SETTINGS_PATH` set at all refuses.
2. *The child's env* is built new, with no prototype: the listed entries only, under the name as written (the part before `=`), with the value the child would read. Several spellings of one name on win32 (`PATH`, `Path`): one entry; an own key wins over an inherited one, then the first in sort order (what Node's spawn keeps). Unlisted, nameless and blank billing entries are left out, silently: at L2 they are inherited from `process.env`, added by the SDK, or planted by code inside `query()` (a name the caller wrote was refused at L1).
3. *Files are read by that env*, and also by every candidate value in the SDK's object (a superset can only refuse more), each folder under the name as given and under its NFC form: the user settings as in round 5; **the config files** (new): for each config dir of the child `<dir>/.claude.json` and `<dir>/.config.json`, and with no config dir in the env the child really gets (or a blank one) `<home>/.claude.json` and `<home>/.claude/.config.json` for every home the child can resolve (round 5's home rule, now decided by the env the child really gets, so a spelling that was left out does not count as present). On a sessionStore resume the child's config dir is the SDK's `claude-resume-*` copy, so the copied files are the ones read. A file is refused when it holds an own top-level `primaryApiKey` that is not `""` (`primaryApiKey (config file <path>)`), or when it is not UTF-8 JSON (`config file <path> (not UTF-8 JSON)`). Missing, a directory, empty or whitespace-only, or JSON that is not an object: no key. Both files are read even where the CLI would use only one (the legacy file wins there): a key in either is refused.
4. *The profile store* under every home of the child (proposed 59 j): refused when it holds an `active_config` entry or `configs/default.json`.
5. The NODE_OPTIONS rule of round 5 (sub-point 7) is gone: the name is not listed, so it never reaches the child.

**Reading a file.** Settings and config files go through one reader: missing (no such path, or a directory), bad (no access, or not a regular file: a pipe or device could block the check for ever), or bytes. A config file that does not parse is read again (3 reads, 40 ms apart) before it is refused, since every running CLI rewrites it.

**Paths Windows cuts (proposed 59 o).** Under win32 rules both checks refuse a cwd, a `CLAUDE_CONFIG_DIR` candidate or a home with a part (after the root, once `.` and `..` are resolved) that ends in a dot or a blank; the refusal names which (`cwd`, `CLAUDE_CONFIG_DIR`, `USERPROFILE`, `HOME`). One rule for every form of the path: which forms the child resolves the Windows way is the child's business, and no ordinary Windows tool can make or enter a folder with such a name. The files under the path as written are still read, so one refusal names everything found. Under POSIX rules there is no such rule: a child is started in, and reads, the path as written.

**Starting the child (`spawn-guard.ts`).** `hostSpawn` is never called: the driver's spawn always uses `child_process.spawn`. Node gets a new, unfrozen, null-prototype env with exactly the checked names, plus an own non-enumerable `NODE_V8_COVERAGE: undefined`, which stops Node from copying that name in from this process. The caller's own `spawnClaudeCodeProcess` gets the frozen checked env, as in round 5.

**`allowApiKey: true`.** Unchanged: no wrapper, no filter, `hostSpawn` is the caller's.

**The config files and the profile store are read at L2 only.** L1's env is a superset of names over two sources; it cannot say which config dir or home the child will use (with `options.env` given and no config dir in it, the child uses its home, while `process.env` may name another dir). L2 knows. Every real child goes through L2; `assertPlanAuth` and `withPlanGuard` alone never start one. This also keeps the many fake-driver tests from reading the real home (measured, see Risks).

### SAFE_ENV_NAMES (the full table)
"Doubtful" = listed because a session cannot run without it or because Windows hands it to the child anyway, although its value points at programs or folders. They are called out for the owner in the report.
| Name | Group | Why it cannot make the CLI or its runtime load auth, settings or code |
|---|---|---|
| `CLAUDE_CODE_ENTRYPOINT` | SDK | A label for how the CLI was started (`sdk-ts`). Doubtful in one respect: the CLI branches on some labels (`claude-desktop`, `local-agent`, `remote_*`); every such branch read in 2.1.331 also needs a name that is not listed, and 11 labels measured gave no auth |
| `CLAUDE_AGENT_SDK_VERSION` | SDK | A version label for the user agent |
| `CLAUDE_CODE_SDK_READS_SESSION_STATE` | SDK | A flag: session-state events go to the SDK host |
| `CLAUDE_CODE_SDK_READS_STARTUP_MARKS` | SDK | A flag: startup timing marks go to the SDK host |
| `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING` | SDK | A flag: file checkpoints on |
| `CLAUDE_CODE_QUESTION_PREVIEW_FORMAT` | SDK | `markdown` or `html` for the AskUserQuestion preview; any other value is ignored |
| `CLAUDE_CODE_QUESTION_EXTENDED` | SDK | A flag for the AskUserQuestion tool |
| `CLAUDE_CODE_QUESTION_OPTIONAL_DESCRIPTIONS` | SDK | A flag for the AskUserQuestion tool |
| `BUN_ENABLE_CRASH_REPORTING` | SDK | The Bun runtime's crash reporter on or off (the SDK sets `0`). Where reports go is another name, not listed |
| `CLAUDE_CONFIG_DIR` | SDK, checked | Names the config folder. The check reads what the CLI takes auth from there: the settings files of the sources in use and both config files. Blank is refused (decision 53) |
| `CLAUDE_SECURESTORAGE_CONFIG_DIR` | SDK | Names the folder (or keychain entry) of the stored sign-in only. That store holds OAuth sign-ins, the plan login of 59 (g); measured: a config file, settings file or helper in that folder is not read |
| `CLAUDE_CODE_OAUTH_TOKEN` | plan login | The plan login itself, not per-call billing (59 g, T19) |
| `HOME` | home, checked | The home on POSIX. The check reads the config files, the user settings and the profile store under every home the child can resolve |
| `USERPROFILE` | home, checked | The home on Windows; as `HOME`. Windows gives it to every child anyway |
| `PATH` | programs, **doubtful** | Where programs are found; nothing runs without it. It chooses the programs the CLI starts by bare name (git, a shell), which run as its children and cannot change the CLI's own env or auth. On macOS a planted `security` could answer for the keychain (see residual) |
| `SYSTEMROOT` | Windows, **doubtful** | The Windows folder; networking fails without it and Windows gives it to every child anyway. A false value can make Windows load system libraries from another folder (native code, like a caller-chosen program, decision 56 e). The CLI finds `reg.exe` for the policy keys through the kernel's own path, not this name |
| `WINDIR` | Windows, **doubtful** | As `SYSTEMROOT` (the older name); Windows gives it to every child anyway |
| `SYSTEMDRIVE` | Windows | The drive letter of Windows; given to every child anyway. The CLI uses it for one sandbox path |
| `TEMP` | temp folder, **doubtful** | Where scratch files go; Windows gives it to every child anyway. Not auth or settings; a folder the caller chooses could be watched or pre-filled by the caller |
| `TMP` | temp folder, **doubtful** | As `TEMP` (some programs read this name first) |
| `TMPDIR` | temp folder, **doubtful** | As `TEMP`, on POSIX |
| `HOMEDRIVE` | Windows | Given to every child anyway. Measured: the CLI's home is `USERPROFILE`, never this. Git reads it for its own config |
| `HOMEPATH` | Windows | As `HOMEDRIVE` |
| `USERNAME` | identity | The account name, a label. Given to every Windows child anyway |
| `USERDOMAIN` | identity | The account's domain, a label. Given to every Windows child anyway |
| `LOGONSERVER` | identity | The logon server, a label. Given to every Windows child anyway |
| `USER` | identity | The account name on POSIX, a label |
| `LOGNAME` | identity | The login name on POSIX, a label |
| `LANG` | locale | Language and character set for text. At most it names locale data tables |
| `LC_ALL` | locale | As `LANG` |
| `LC_CTYPE` | locale | As `LANG`, for the character set only |
| `TZ` | time | The time zone. At most it names a zone data file |
| `TERM` | terminal | The terminal type, a name looked up for screen codes; the child runs without a terminal |

**Left off on purpose** (inherited: left out; written in `options.env`: refused):
- Proxy names (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`, lower-case forms) and certificate names (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_TLS_REJECT_UNAUTHORIZED`). A proxy alone cannot change the auth (TLS), but a proxy plus a trusted certificate can rewrite the auth header in transit, which is `ANTHROPIC_BASE_URL` by another road. **For the owner:** a machine that reaches the internet only through a proxy cannot run a session until these are listed; listing the proxy names alone would be safe.
- Config pointers: `APPDATA` and `XDG_CONFIG_HOME` (they move the Anthropic profile store and other tools' config), `LOCALAPPDATA`, `PROGRAMDATA`, `ALLUSERSPROFILE`, `ProgramFiles`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_RUNTIME_DIR`. **For the owner:** tools the child starts (npm, PowerShell modules) may want `APPDATA`/`LOCALAPPDATA`; ultron's agents run no shell in V0.
- Program choosers that have a working default: `SHELL`, `COMSPEC`, `PATHEXT`. Also `SSH_AUTH_SOCK` and `DISPLAY` (a git or browser step inside a session would miss them).
- SDK names: `CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH` and `CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH` (with them the child asks the caller's callback for credentials after it starts, where no check sees them; without them it never asks, so a caller's `getOAuthToken` or `getHostAuthToken` is never called), `DEBUG`, and propagator names (`TRACEPARENT`, `TRACESTATE`, any other).
- Everything else, among it `BUN_OPTIONS`, `NODE_OPTIONS`, `NODE_PATH`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, `ANTHROPIC_CONFIG_DIR`, `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `CLAUDE_CODE_REMOTE_SETTINGS_PATH`, `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR`, the other workload-identity names and cloud SDK credentials of round 5's residual list, and the names of a Claude session that ultron itself runs inside (`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_SSE_PORT`, ...).

### Spec text proposed for the owner (not in `spec.md`; built as written here)
- **59 (b), where it is enforced.** By the driver that starts the child (`SdkDriver`), before `query()`. `assertPlanAuth` and `withPlanGuard` alone refuse billing names and `hostSpawn`, not unlisted names (see Design). If the owner wants (b) in every entry point, `other-auth.test.ts` 256-258 and `round1-verify.test.ts` 309-316 contradict it and need the tester.
- **59 (b), which names count as written.** Every `for...in` key of a caller-given env, own or inherited, whose value is neither `undefined` (Node drops those) nor blank (blank counts as unset, as in h).
- **59 (b), nameless keys.** A key that is empty or starts with `=` names nothing a program reads by name: it is left out without a refusal.
- **59 (c), managed path.** `CLAUDE_CODE_MANAGED_SETTINGS_PATH` keeps decision 54: set at all, blank too, is refused; (h) covers the billing names of decisions 24, 27 and 55.
- **59 (e), where.** The config files are read by the spawn check only (see Design).
- **59 (i), strictness.** `primaryApiKey` of `null`, `0` or `false` is refused although the CLI takes none of them as a key (the decision allows only a missing key or `""`).
- **59 (f), null.** `hostSpawn: null` counts as not set, as in the SDK.
- **59 (j), the Anthropic profile store.** The spawn check also refuses when a home the child can resolve holds a profile sign-in the CLI would use with no env name: `<home>/AppData/Roaming/Anthropic` or `<home>/.config/anthropic` (both looked at on every platform) with an `active_config` entry or a `configs/default.json`. The refusal names the folder. Reason: it is `ANTHROPIC_PROFILE` (decision 27) without the name, and it bills a Console account. `APPDATA`, `XDG_CONFIG_HOME` and `ANTHROPIC_CONFIG_DIR` are not listed, so the child's own env cannot point at another store.
- **59 (k), drive-relative paths on win32.** A `CLAUDE_CONFIG_DIR`, home or `--settings` path of the form `X:name` (a drive letter with no slash after it) is refused: Windows resolves it against a hidden per-drive entry of the child's env that the check cannot see.
- **59 (l), a short Windows home.** A `USERPROFILE` under 3 characters is not a home for Windows, which then looks elsewhere: refused. (The first draft of this plan read the account's home as well; refusing is simpler and needs no read of the real home.)
- **59 (m), settings `env` blocks that move the config.** A settings `env` block in any source the check reads that sets `CLAUDE_CONFIG_DIR`, `HOME`, `USERPROFILE`, `ANTHROPIC_CONFIG_DIR`, `APPDATA` or `XDG_CONFIG_HOME` (set at all; any case on win32) is refused, naming it and its source: the CLI would move its config after the check.
- **59 (n), the spelling of a folder.** Every config dir and home is read under the name as given and under its Unicode NFC form, since the CLI reads part of its config under the one and part under the other.
- **59 (o), a path part that ends in a dot or a blank (win32).** A cwd, `CLAUDE_CONFIG_DIR` or home with such a part is refused, naming which: Windows cuts those endings when it starts the child (cwd) and when the CLI lets it resolve a path that is not drive-absolute (config dir, home), so the child would use another folder than the one the check read.
- **For a later decision: settings `env` blocks are still a deny list (decision 54).** A block in a user or `--settings` source may set any name that is not a billing name or one of (m), so the allow list does not hold for names such a source gives the child after it starts. What that leaves open is every name that sends the session somewhere else instead of naming a key: `ANTHROPIC_BASE_URL`, `ANTHROPIC_UNIX_SOCKET`, the proxy and certificate names, `ANTHROPIC_CUSTOM_HEADERS`, the OAuth endpoint names. A block with `ANTHROPIC_FEDERATION_RULE_ID` and `ANTHROPIC_ORGANIZATION_ID` makes the CLI report a federation sign-in (`authMethod oauth_token`), but it cannot complete one without an identity token, whose names are refused. Closing the door fully means the allow list for env blocks too, which `round2.test.ts` 471 pins the other way (`FOO`, `ANTHROPIC_MODEL`, `DISABLE_TELEMETRY` in a block "proceed"), and which would refuse many users' own settings files. A middle road keeps line 471 green: refuse, in user and `--settings` blocks, the names the CLI itself strips from blocks it does not trust (see ground truth), taken from the CLI per version. Ultron's own sessions load no settings source and pass no `settings`.

### Caller-to-child paths and how each is closed after round 6
Rows 1-23 of round 5 stand, except row 19b (`NODE_OPTIONS`), which row 24 now covers. New or changed:
| # | Path | Closed by |
|---|---|---|
| 24 | Any env name outside the list that reaches the SDK's env object: inherited from `process.env` (env omitted, pinned), inherited from `Object.prototype`, written by a propagator, added by the SDK, any case on win32, behind `=` | L2: not copied into the child's env |
| 25 | An unlisted name the caller wrote in `options.env` (plain, getter, Proxy, inherited, any case, behind `=`, a value that is not text) | L1 in `SdkDriver`: refused, naming it |
| 26 | A billing name anywhere (59 c): `process.env`, `options.env`, a prototype, a propagator, a settings `env` block | L1 and L2: refused when set; blank is left out of the child's env (h). The list is frozen |
| 27 | A listed name in two spellings on win32 (`PATH` and `Path`), one of them planted | L2: one entry; own before inherited, then Node's order. The files are read for every candidate value |
| 28 | A name Node or Windows adds by itself: `NODE_V8_COVERAGE`; the eleven libuv names | The first is blocked at the spawn call; the eleven are on the list, and the home among them is read at the spawn, when libuv copies it |
| 29 | `primaryApiKey` in `.claude.json` or the legacy `.config.json`: under the child's config dir, under its home, in the SDK's `claude-resume-*` copy, written inside `query()` or by `sessionStore.load()` | L2: both files read at the spawn; any key but `""` refused; unparseable refused |
| 30 | A profile sign-in in the Anthropic profile store under the child's home | L2: refused (proposed 59 j); the names that move the store are not listed |
| 31 | `hostSpawn` (function, any other value, getter, inherited, non-enumerable) | L1: refused. The driver's spawn never calls it, so one planted after L1 is never used |
| 32 | The caller's env reaching Node's spawn through an object Node writes to | The driver hands Node its own new object; the caller's spawn gets a frozen one |
| 33 | A config dir or home the child resolves differently from the check: a drive-relative path, a too short `USERPROFILE` (win32) | L1 and L2: refused (proposed 59 k, l) |
| 34 | A config dir or home named in a Unicode form the CLI rewrites (NFD given, NFC read): settings and the legacy config file in the other folder | L1 and L2: both spellings read (proposed 59 n) |
| 35 | A settings `env` block (`options.settings`, `--settings`, a user file) that moves the config home or the profile store after the child has started | L1 and L2: refused (proposed 59 m) |
| 36 | A listed name the child lacks because its only spelling was left out (a letter outside ASCII that JavaScript folds onto a listed name, win32), so the child falls back to its home | L2: the home fallback is decided by the env the child really gets |
| 37 | A cwd that Windows cuts when it starts the child (`<dir>.`, `<dir> `, `<dir>.\sub`), so the child loads the project or local settings, or a relative config dir, of another folder than the check read (win32; open since round 1) | L1 and L2: refused (proposed 59 o) |
| 38 | A config dir or home that is not drive-absolute and has a part ending in a dot (`rel.`, `\x\conf.`), which the CLI lets Windows resolve to another folder (win32) | L1 and L2: refused, in every form of the path (proposed 59 o) |

### Files
| File | Change |
|---|---|
| `src/session/plan-guard.ts` | `SAFE_ENV_NAMES` and the private copy; `sortName`, `envEntries`, `listedEnv`; L1: unlisted names in the env of a child-starting snapshot, `hostSpawn`, place names in settings `env` blocks; L2: the child's env from listed names, the config files (`readConfigFile`), the profile store; `placesOf` (config dirs and homes, both spellings, drive-relative refused); one file reader that refuses what is not a regular file; `PLAN_AUTH_VARS` frozen; `assertSnapshotPlanAuthOn` (test seam); the `NODE_OPTIONS` rule removed; `cutByWindows` (win32: a cwd, config dir or home with a part that ends in a dot or a blank is refused) |
| `src/session/spawn-guard.ts` | `hostSpawn` no longer read or called; a new env object for Node with the `NODE_V8_COVERAGE` block |
| `src/session/index.ts` | exports `SAFE_ENV_NAMES` |
| `tests/unit/session/plan-guard-t21-r6.test.ts`, `plan-guard-t21-r6-retry.test.ts`, `spawn-guard-t21-r6.test.ts` (new) | TDD unit tests for the above |
| `tests/unit/session/plan-guard-t21-r6-cwd.test.ts` (new) | TDD unit tests for (o); one of them pins the Windows fact itself (a child started with cwd `<dir>.` runs in `<dir>`) |
| `tests/unit/session/plan-guard-t21-r5.test.ts`, `spawn-guard-t21-r5.test.ts`, `plan-guard-t21-r4.test.ts` | Round 4 and 5 tests that used `hostSpawn` to watch the runtime's spawn now watch `child_process.spawn`; made-up names in the env handed to `SdkDriver` become listed ones; the `NODE_OPTIONS` refusal and "blank stays blank" become "left out" |

### Order
1. This plan. 2. Failing unit tests. 3. The fix; build, lint, T21 + T19 + T06 + T26 acceptance, full test, stress. 4. After the proofs of step 3: the fuzz of path spellings, two commits of failing unit tests (the cwd; the config dir and home), the fix for (o), and the proofs again.

### Departures from the first draft of this plan (37c0775), made with the code
- 59 (b) is enforced for the driver that starts a child, not in every entry point, and a blank value counts as unset: the first draft would have turned four older acceptance assertions red (above).
- A too short `USERPROFILE` is refused, not followed to the account's home.
- New, from measurements made while building: both spellings of a folder (n), settings `env` blocks that move the config (m), the regular-file rule of the reader, the frozen billing list.
- New after the first fix commit (129e8f5), from the fuzz: paths Windows cuts (o). The first version of this section said a federation pair in a settings `env` block gives a sign-in; a second reading of the CLI's code showed it cannot complete one (ground truth), and found the CLI's own list for such blocks.

### Risks
- **One acceptance test is red and cannot hold: `tests/acceptance/T21/round4-verify.test.ts` 487-494** ("[wrong type] env with symbol and numeric keys: symbols never reach the child, numbers are names"). It writes the env name `1` into `options.env` and expects the session to go ahead and the child to get `1=one`. `1` is not on `SAFE_ENV_NAMES`, so 59 (a) keeps it from the child and 59 (b) refuses it by name. Not edited; for the tester.
- **Starving a session.** A name a session needs and the list lacks is dropped without a word when it is inherited. Proxy and certificate names are the known case (above).
- **Over-refusal.** `{ ...process.env, X: "1" }` as `options.env` is refused for every unlisted name in it (that is 59 b); a caller who wants the parent's env passes no `env`. A stale profile sign-in or a `primaryApiKey` under the home refuses every session until it is removed or `--allow-api-key` is passed; where the user also has a plan login the CLI would have used that, so this is stricter than needed. **For the owner:** the first live `ultron run` on this machine reads `~/.claude.json`, `~/.claude/.config.json` and `%USERPROFILE%\AppData\Roaming\Anthropic` for the first time; this round never read them.
- **A config file caught while the CLI rewrites it.** Ultron runs sessions in parallel, and every CLI child rewrites `~/.claude.json`. The CLI writes through a temp file and a rename, so a reader sees the old or the new file; if the rename fails it writes in place. A file that does not parse is read again (3 reads, 40 ms apart) before it is refused.
- **SDK internals.** As round 5. The list of SDK-added names is for 0.3.331; a new SDK name is dropped until listed (fail closed), and the unit test that compares with the stock SDK's spawn shows it.
- **Tests that read the real home: none.** Measured with a temporary, uncommitted read log over one full `npm test` (14,059 reads and lookups): outside the temp folder the check only looked for the managed-settings files of the default probe (`C:/Program Files/ClaudeCode/...`, `C:/ProgramData/ClaudeCode/...`, `/etc/claude-code/...`) and for a `.git` entry in the folders above the temp folder (round 3's git-root rule). No settings file, config file or profile store under the account's home was read. On POSIX a child env with no `HOME` makes the spawn check read the passwd home (as round 5 noted); the new unit tests always name the temp home.
- **The spawn check blocks for up to 80 ms** on a config file that stays unparseable (two pauses), inside the SDK's synchronous spawn call.
- **Over-refusal by (o).** A folder whose name really ends in a dot or a blank (Node, WSL or Git Bash can make one; Explorer and cmd cannot) is refused as a cwd, config dir or home on Windows, also in the forms where the child would have used that very folder (14 of 256 started children in one fuzz run). The 8.3 short names of this machine's temp folder (`ANILKU~1`) and the blanks inside the user folder's name are not touched.
- **A test that is flaky under this machine's load, recorded.** `tests/acceptance/T24/isolation.test.ts` 76 failed in 2 of the 4 valid full `npm test` runs of this round (one of two at 129e8f5, one of two at bc82a6c): the child Vitest it starts reported the T02 build check once as `pending` and once as `failed`. It passed both times it ran alone (once at each of the two commits), and T01 and T02 passed beside an 80-file parallel load. While the parallel part of a full run was starting, the machine had 0.4 GB of its 16 GB free, with 51 node processes. Whether it also fails at the round's base commit was not measured (that needs a second checkout).
- **One full run is void.** Windows went into Modern Standby in the middle of it (event log: 18:08:47 to 19:05:20); Vitest reported 22 timeouts in unrelated files and a duration of 3,707 s. It was run again.

### Residual paths (open; for the next testers and the owner)
- **Settings `env` blocks of the user and `--settings` sources are a second door into the child's env** and still a deny list (decision 54 plus (m)): any name that is not a billing name or a place name may be set there, among them `ANTHROPIC_BASE_URL`, `ANTHROPIC_UNIX_SOCKET`, the proxy and certificate names and `ANTHROPIC_CUSTOM_HEADERS`, which can send the session (with the plan's token) through something that bills by a key of its own, and `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR`. Only for callers that pass `settings` or load the user source; see the proposal above.
- **Doubtful listed names.** `PATH`: a planted program that the CLI starts by bare name runs as its child; on macOS a planted `security` could hand back a key for the keychain lookup. `SYSTEMROOT`/`WINDIR`: a folder with planted system libraries loads native code into the CLI. `TEMP`/`TMP`/`TMPDIR`: a folder the caller controls. `HOME`/`USERPROFILE`/`CLAUDE_CONFIG_DIR`: the check reads the settings files, the two config files and the profile store there; other files in those folders are not read (next lines).
- **The stored sign-in is taken as the plan login.** `.credentials.json` (or the Windows credential store, or the folder `CLAUDE_SECURESTORAGE_CONFIG_DIR` names) and `CLAUDE_CODE_OAUTH_TOKEN` are not inspected; an OAuth sign-in of a Console organisation would not be told apart (59 g treats OAuth as the plan). The CLI's own `auth status` gives a profile or federation sign-in the same `oauth_token` label as that token, so the testers' oracle (`api_key` or an `apiKeySource`) does not show them.
- **macOS keychain.** There the Console key of `/login` is kept in the keychain, not in `.claude.json`; the check does not read it. Not testable on this machine.
- **Other files under the config dir.** The signed `remote-settings.json`, `policy-limits.json` and `state/hybrid-settings*.json` (organisation sign-ins), plugins, and what a project's own `.claude/` folder brings beyond the settings files.
- **Settings keys.** Only the four helper keys and `env` blocks are looked for in settings (decisions 27, 54, 55); other keys of the CLI's large settings schema are not judged.
- **`CLAUDE_CODE_ENTRYPOINT` labels.** Not proven for every label that the CLI treats specially.
- **Other ways the child may read a path differently from the check.** NFC was found by reading the CLI's code, the cut dots and blanks by fuzzing on Windows 11 with CLI 2.1.331. Not fuzzed: POSIX and macOS, UNC and network paths, other Windows versions, other CLI versions, and paths the CLI builds from names that are not listed. A rewrite this round did not find would open the same gap between the folder checked and the folder read.
- **After the check.** A file written between the spawn check and the child's own read (decision 56 f), also by a program the child starts.
- **In-process code that replaces built-ins** (`child_process.spawn`, `fs.readFileSync`, `JSON.parse`, `String.prototype.normalize`, `Object.prototype.toJSON`) or calls the test seam `setManagedPolicyProbe`, and what the SDK writes to the child's stdin after it starts.
- **The caller's own `spawnClaudeCodeProcess`, `pathToClaudeCodeExecutable`, `executable`** (decision 56 e): they choose the program. The caller's spawn gets the checked env; what it starts is its own.
- **Flags the SDK writes for other options** (`--plugin-dir`, `--mcp-config`, `--add-dir`): as round 5.

### Proof
`npm run build`, `npm run lint`, `npx vitest run tests/acceptance/T21 tests/acceptance/T19 tests/acceptance/T06 tests/acceptance/T26`, `npm test`, `npm run test:stress`. Run at 129e8f5 and again at the last commit of the round; the result lines are in the round's report.

### MCPs used
None. Read `sdk.mjs` (0.3.331: `iP`, `vX`, `ProcessTransport`) and the JavaScript text inside the bundled `claude.exe` (2.1.331: the global config path, `primaryApiKey`, the profile store, the config home's NFC form, the env names the CLI reads); measured the rest with `claude auth status --json` in an isolated home.

## Round 7 (2026-11-26): settings `env` blocks follow the allow list (decision 60)
Developer: Claude Fable 5.2, xhigh effort. Tests: tester's `tests/acceptance/T21/round7.test.ts` (5f59c14; 58 of 78 red) and `round6-verify.test.ts` (6 red).

### What failed in round 6
A settings `env` block was still judged by a list of forbidden names (decision 54 plus round 6's place names). The CLI applies such a block to its own env after it has started, so `ANTHROPIC_CUSTOM_HEADERS` in a block sent the caller's key, and `ANTHROPIC_BASE_URL` in a block sent the plan login to another server. Round 6 named this door in its residual list and left it open.

### What this round does differently from rounds 1-6
A block is judged the way `options.env` is: by what it may set (`SAFE_ENV_NAMES`), not by what it must not. There is one judge (`judgeEnvBlock`), called from the one place where every settings source ends up (`collectReasons`), so both checks and every entry point (`assertPlanAuth`, `withPlanGuard`, `SdkDriver`, the spawn check) get it. Nothing else moves: the list, the snapshot, the spawn guard and the child's own env are as round 6 left them.

### Ground truth (win32, bundled CLI 2.1.331)
The tester's measurements (top of `round7.test.ts`), which the rule follows: a string value is applied; an array, a number or a boolean is applied as its text; lower-case and mixed-case names are applied on win32; with two `env` keys, or one name twice, the last wins (as `JSON.parse`); a name that holds `=`, a `__proto__` key whose value is an object, and `permissions.env` are not applied; an `env` that is not a record makes the CLI refuse those settings.

Measured or read this round by the developer (a local server and a dead proxy, an isolated home, a fake key; scripts not committed):
- **The value schema** in the binary is a record of text to a coercing text type (`Te(r(),uCe.string())`, where `uCe` is `{string, number, boolean}`): values are turned into text, not checked for being text.
- **A `null` or object value does not stop the block.** With `T21R7_NULL: null` (or an object) beside the header pair, the header was still sent. So such a value is either applied as some text or skipped by itself; the check cannot tell which.
- **An empty name does not stop the block either.** A name that holds `=` is not applied, with a blank or a set value (`"ANTHROPIC_CUSTOM_HEADERS=x-api-key: <key>": ""` sent nothing; `"ANTHROPIC_BASE_URL=<url>": ""` did not move the requests).
- **Project and local blocks are applied** in a print-mode run (the header was sent from both), so they are no safer than user blocks.
- **A top-level `__proto__` that holds an `env` block is not applied** (file and `--settings`).
- **The CLI's config files carry an `env` block too, and the CLI applies it (found this round).** `.claude.json` under the config dir, `.claude.json` under the home (no config dir) and the legacy `.config.json`: with `{"env": {"ANTHROPIC_BASE_URL": <local>, "ANTHROPIC_CUSTOM_HEADERS": "x-api-key: <key>"}}` the key was sent, also with `--setting-sources=` (no settings source at all, which is how ultron's own sessions run). With `{"env": {"ANTHROPIC_API_KEY": <key>}}` in either file, `claude auth status --json` reports `authMethod: api_key`, `apiKeySource: ANTHROPIC_API_KEY`. The binary calls it the legacy env map and filters it as source `globalConfig`, in the same pass as the settings blocks. The spawn check has read these files since round 6, for `primaryApiKey` only. An `apiKeyHelper` in `.claude.json` is not used (measured).
- **Read, not measured:** the CLI also reads the `env` block of a settings source that is switched off, and applies the names it treats as opt-outs from it (`optOutOnlySources` in the binary). See the residual list.

### Design
**The judge (`judgeEnvBlock`, `plan-guard.ts`).** Input: the platform and one `env` block as parsed JSON. Each key is one name, matched whole; whether it is listed is asked of `sortName`, the function `options.env` names go through. In this order:
1. *A billing name* (`PLAN_AUTH_VARS`, decisions 24, 27, 55) or the managed-settings path (decision 54), with a value that is not blank: refused with the billing text, `NAME (env in <source>) is set, so this session would bill per call` (60 c). Unchanged for the billing names; new for the managed path, which a block could set until now.
2. *A place name* (`CLAUDE_CONFIG_DIR`, `HOME`, `USERPROFILE`, `ANTHROPIC_CONFIG_DIR`, `APPDATA`, `XDG_CONFIG_HOME`), set at all, blank too: refused as in round 6 (proposed 59 m), same text. Three of them are on the list; in a block they stay refused, since the block moves the config after the check has read it.
3. *A listed name*: goes ahead.
4. *Any other name* with a value that is not blank: refused (60 a), `The env block of <source> sets NAME, which is not on the list of env names known to be safe for the Claude process (SAFE_ENV_NAMES), and that process would apply it.` One message names every source and every name. A name is shown as written when it is plain printable ASCII of ordinary length (`shownEnvName`, as for `options.env`), else described. No value is ever shown.

**Blank (60 b).** A string that is empty or all white space (`isBlank`, the test `options.env` uses). It counts as unset for rules 1 and 4.

**Case.** win32 rules fold: the billing and place names with JavaScript's fold (as before), the list with the ASCII fold of round 6. Other platforms match exactly, so `tz` under linux rules is an unlisted name. The message shows the name as the block wrote it.

**The source names** are today's labels: `options.settings` for the option in any form, `the child's --settings` at the spawn, `user settings <path>`, `project settings <path>`, `local settings <path>`; the resume copy is a user file whose path holds `claude-resume-`.

**Where it runs.** `collectReasons` already gathers every settings source the check reads into one list (`found`): at L1 from the snapshot (the `settings` option as object, JSON text or file path; the user, project and local files of the sources in use), at L2 from the real argv and the files under the child's config dir and cwd, read at the spawn. The loop over that list calls the judge. So the rule holds in the bare `assertPlanAuth`, in `withPlanGuard`, in `SdkDriver` before `query()`, and again at the spawn (a block written inside `query()`, or copied into `claude-resume-*`, is read there). Unlike 59 (b), it does not depend on who starts the child: a block is applied by the CLI, never left out, so it is refused wherever it is read.

**The config files (proposed 60 g, own commits).** At L2 the `env` block of each config file the spawn check reads (`.claude.json`, `.config.json`; the same files and places as 59 e) goes through the same judge, with the source `config file <path>`. Only the block: no helper key is looked for there (measured: not used). L1 does not read these files (round 6: it cannot say which config dir or home the child will use), so the bare `assertPlanAuth` and `withPlanGuard` do not see such a block; every real child goes through L2.

**`allowApiKey: true`.** Unchanged: no check, the block is the caller's.

### Fail-closed choices
- **A value that is not text counts as set**: an array, a number, a boolean (the CLI applies their text), and also an object and `null` (the CLI may apply or skip them; the tests accept either). Also when its text would be blank (`[]`, `[""]`).
- **Any spelling that is set refuses.** On win32 `{"x_name": "v", "X_NAME": ""}` is refused although the CLI may end with the blank one: the check does not copy the CLI's order between spellings. The same JSON key twice is one key (the last, as `JSON.parse` and the CLI).
- **A key is matched whole.** An empty key, or one that holds `=`, is never listed, so it is refused when its value is not blank, although the CLI does not apply it. Its name is described, not shown (a value could hide after the `=`).
- **`__proto__`, `constructor` and the like are names like any other** (own keys of the parsed block): refused when set.
- **A block in a file the check reads is judged even if the CLI would filter it** (project and local blocks, a config file the legacy file shadows).
- **Not fail closed, on purpose: an `env` that is not a record** (text, a list, a number, a boolean, `null`) is not refused. It can name no variable (a list's keys are index numbers), and the CLI refuses to load those settings.
- **Not fail closed, by 60 (b): a blank value goes ahead**, also for the managed-settings path, which decision 54 refuses "set at all" in the child's own env. See the residual list.

### Spec text proposed for the owner (not in `spec.md`; built as written here)
- **60 (a), the name.** A block's key is matched whole: exactly on POSIX, in any ASCII case on win32. A key that is empty or holds `=` is not on the list.
- **60 (a), values that are not text.** Every JSON value except a blank string counts as set.
- **60 (c), the managed-settings path** in a block: refused with the billing text when its value is not blank.
- **60 (g), the config files.** The `env` block of `.claude.json` and of the legacy `.config.json`, wherever the spawn check reads them (59 e), follows the same rule as a settings block, billing names and place names included; the refusal names the file. Reason: the CLI applies it like a user settings block, even with no settings source, and `ANTHROPIC_API_KEY` there bills per call.
- **60 (h), an `env` that is not a record** sets no name and is not refused.
- **Kept from round 6 (59 m):** a block that sets a place name is refused set at all, blank too, although three of those names are on the list.

### Caller-to-child paths: rows changed or added in round 7
Rows 1-38 stand, with these changes (new text in bold):
| # | Path | Closed by |
|---|---|---|
| 26 | A billing name anywhere (59 c): `process.env`, `options.env`, a prototype, a propagator, a settings `env` block, **the `env` block of a config file** | L1 and L2: refused when set; blank is left out of the child's env (h). **The managed-settings path in a block is refused the same way when set. A config file's block is read at L2** |
| 35 | A settings `env` block that moves the config home or the profile store after the child has started, **or the block of a config file that does** | L1 and L2: refused (proposed 59 m); **the config file's block at L2** |
| 39 | A name off the list set by a settings `env` block: the `settings` option (object, JSON text, file path; behind a getter, a Proxy or `toJSON`), `--settings` in the argv, a user, project or local file, the SDK's `claude-resume-*` copy; any JSON value that is not a blank string; any case on win32; a second `env` key; a file written inside `query()` | L1 and L2: refused, naming source and name (decision 60) |
| 40 | The `env` block of `.claude.json` or `.config.json` under the child's config dir or home (the CLI applies it with no settings source too) | L2: the same judge, naming the file (proposed 60 g) |

### Files
| File | Change |
|---|---|
| `src/session/plan-guard.ts` | `judgeEnvBlock`; `collectReasons` calls it for every settings source and, at the spawn, for the config files' blocks; `Reasons.blocks` and its sentence in `refuse` |
| `tests/unit/session/plan-guard-t21-r7.test.ts` (new) | TDD unit tests for decision 60 on the settings sources, both checks |
| `tests/unit/session/plan-guard-t21-r7-config.test.ts` (new) | TDD unit tests for the config files' `env` block (proposed 60 g) |
| `tests/unit/session/plan-guard-t21-r6.test.ts` | Two round 6 assertions that pinned the rule decision 60 replaces ("other names in an env block still go ahead"; a lower-case place name "goes ahead" under linux rules) now state the new rule |
| `tests/unit/session/plan-guard-t21-r2.test.ts` | One round 2 assertion of the same kind (`FOO` in a block and a lower-case billing name under linux rules "proceed"), found when the fix ran against the older unit tests: aligned in the fix commit |
| `sdlc/v0/lessons.md` | Row T21-dev-7 |

No change to `spawn-guard.ts`, `sdk-driver.ts`, `index.ts` or `SAFE_ENV_NAMES`.

### Order
1. This plan. 2. Failing unit tests for decision 60. 3. The fix. 4. Failing unit tests for the config files' block. 5. That fix. 6. Build, lint, T21 + T19 + T06 + T26 acceptance, full test, stress; the result lines go into the round's report. Steps 4 and 5 are their own commits, so the owner can drop 60 (g) by reverting them.

### Risks
- **Over-refusal, by design of decision 60.** A user, project or local settings file whose `env` block sets any name off the list (`ANTHROPIC_MODEL`, `DISABLE_TELEMETRY`, a proxy) refuses every session that loads that source, until the name is removed or `--allow-api-key` is passed. Ultron's own sessions load no settings source and pass no `settings`.
- **Over-refusal by 60 (g).** A `.claude.json` (or legacy `.config.json`) under the child's config dir or home whose `env` block sets a name off the list refuses every session on that machine, ultron's own included, since the CLI reads that file with no settings source too. **For the owner:** the first live `ultron run` reads the real `~/.claude.json` at the spawn (as since round 6); this round never read it, so whether it holds an `env` block is not known.
- **Scope.** 60 (g) is not in the approved text of decision 60, which lists settings sources. It is built because the path was measured (a key sent; `authMethod: api_key`) and the file is one the check already reads; it is two commits that revert cleanly.
- **Message text.** The new sentence stands beside the three existing ones; a test that matches a whole message would notice. None was found.
- **Older unit tests.** Developer unit tests of earlier rounds that put a made-up name in a block and expect "goes ahead" are aligned to the new rule, as the tester did for the acceptance tests in 5f59c14.

### Residual paths (open; for the next testers and the owner)
Round 6's list stands, minus its first entry (settings `env` blocks as a deny list), which this round closes. Still open or newly seen:
- **A white-space-only value in a block is applied by the CLI as that text.** In `options.env` a blank unlisted name is left out of the child's env; in a block the check cannot leave anything out, and 60 (b) lets it through. Where such a value means something, it is open: on POSIX a file or socket really named with one space in the child's cwd (`ANTHROPIC_UNIX_SOCKET`, `NODE_EXTRA_CA_CERTS`, the managed-settings path if a block can set it there). Not reachable on Windows (no such file name). Closing it needs "only the empty string is blank in a block", which `round7.test.ts` 619-635 pins the other way.
- **Blocks in sources the check does not read.** The `env` block of a settings source that is switched off: by its code the CLI still applies opt-out names from it (read, not measured). Managed, policy and remote settings (existence of the managed ones is refused; `remote-settings.json` and `state/hybrid-settings*.json` under the config dir are not read). Any `env` a plugin or an MCP config brings.
- **Listed names in a block.** A block may set `PATH`, `TEMP`, `SYSTEMROOT`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_SECURESTORAGE_CONFIG_DIR` and the other listed names (60 f): the doubts round 6 recorded for the child's env hold for a block too, and a block applies them after the check has read the child's env.
- **How the CLI parses versus how the check parses.** The check reads strict UTF-8 JSON and takes the last of a repeated key. A file the CLI would read differently (comments, another encoding) is refused as unreadable; a difference this round did not find would let a block through.
- **Config files at L1.** `assertPlanAuth` and `withPlanGuard` alone do not read `.claude.json`, so a block there is seen only at the spawn (as `primaryApiKey`).
- **Other keys of the config files.** Only `primaryApiKey` and the `env` block are judged; the rest of `.claude.json` (per-project entries, cached state) is not.
- **Not measured on POSIX or macOS:** everything above is win32 with CLI 2.1.331.

### Proof
`npm run build`, `npm run lint`, `npx vitest run tests/acceptance/T21 tests/acceptance/T19 tests/acceptance/T06 tests/acceptance/T26`, `npm test`, `npm run test:stress`, at the last commit of the round; the result lines are in the round's report.

### Proof runs (2026-11-26, at d2fa678; the commit after it changes only this file and `lessons.md`)
- `npm run build`: exit 0, `Langium generator finished successfully`, no tsc output.
- `npm run lint`: exit 0, `Checked 387 files in 145ms. No fixes applied.`, `lint-chars: 449 files clean`.
- `npx vitest run tests/acceptance/T21 tests/acceptance/T19 tests/acceptance/T06 tests/acceptance/T26`: `Test Files 26 passed (26)`, `Tests 1217 passed (1217)`. T21 alone: 12 files, 979 passed (the 58 and the 6 target tests among them).
- `npx vitest run tests/unit/session` (at e71f762, the last code commit): `Test Files 20 passed (20)`, `Tests 432 passed (432)`.
- **`npm test`: no valid result.** One run was started (22:07). About three minutes in, the Claude Code harness stopped it because the machine was critically low on memory (1.9 GB of 15.6 GB free while the run's processes were still alive), and told the session not to start it again unasked. By then the log held 7 files with 16 failed tests, all of them tests that copy the working tree and start build or lint child processes: `tests/unit/build-copy.test.ts` (1), `tests/acceptance/T02/build.test.ts` (1), `tests/acceptance/T01/scaffold.test.ts` (3), and `tests/acceptance/T24/` `round1-verify` (1), `isolation` (2), `helpers-proof` (2), `round2-verify` (6). The run was stopped before Vitest printed any error text, so their cause is not known from the log. None of these files runs session code, and what T01 and T02 check there (`npm run build` and `npm run lint` exit 0 on this tree) had passed minutes before, run directly. Round 6 recorded the same kind of failure in `T24/isolation` when memory ran out at the start of the parallel part. It was not run again.
- **`npm run test:stress`: not run**, for the same reason (three child runs under CPU load on a machine that had just run out of memory).
- The harness stopped only the shell of the `npm test` job: npm, Vitest and its workers kept running. They were checked by pid, command line and start time and then stopped by hand; `node_modules`, `dist` and the working tree were checked after (intact, `git status` clean, `.t24-build/` empty).
- **Still to do by whoever has the memory for it:** `npm test` and `npm run test:stress` at the last commit.

### MCPs used
None. Read the JavaScript text inside the bundled `claude.exe` (2.1.331: the `env` value schema, the legacy env map, the order of env sources) and ran the CLI offline against a local server and with `auth status --json` in an isolated home.

## Round 8 (2026-11-26): plugins refused, one rule for blank, the OAuth token by shape (decision 61)
Developer: Claude Fable 5.2, xhigh effort. Tests: tester's `tests/acceptance/T21/round8.test.ts` (aad4ca5; 137 of 163 red), `round7-verify2.test.ts` (14 red: 13 plugin probes and the OAuth shape) and the older T21, T19 and T06 tests the tester aligned with decision 61 (34 red). Base 7e7a5d3.

### What failed in round 7
Every earlier round judged what the child is *started with* (env, argv, settings, config files). A Claude Code plugin brings a hooks module, JavaScript that the CLI runs inside its own process after it has started; `$.env.set` there writes the CLI's own env. The second tester's plugin set `ANTHROPIC_CUSTOM_HEADERS` to the caller's key at `session.start`, behind both checks. Round 5 had named `plugins` and `--plugin-dir` in its residual list ("not auth inputs") and left them open.

### What this round does differently from rounds 1-7
The check now also refuses the ways caller code gets *into* the started child as a plugin, at both checks, and it stops treating white space as "not set":
1. **Plugins (61 a, e):** one new reason kind, `plugins`, fed from four places: the SDK options, the real argv and the SDK's own record at the spawn, plugin keys in every settings source, and plugin-shaped skills folders. No plugin path is judged by what the plugin holds; being a plugin is the refusal.
2. **Blank (61 b):** one predicate, `isUnset` (the empty string), wherever a value "counts as unset". White space is a value.
3. **The OAuth token (61 c):** `CLAUDE_CODE_OAUTH_TOKEN` is judged by its value wherever it can be set.

### Ground truth (win32, bundled CLI 2.1.331 and SDK 0.3.331)
Read in the JavaScript text of `claude.exe` and in `sdk.mjs`:
- **The OAuth shape:** `isAnthropicOAuthToken = (e) => e.startsWith("sk-ant-oat")`. Case-sensitive, no trim.
- **Plugin flags of the CLI:** `--plugin-dir`, `--plugin-dir-no-mcp`, `--plugin-url`, and `--trust-plugin` (the only flag names that hold "plugin").
- **How the SDK hands plugins over:** `plugins` with `pluginDelivery: "argv"` (the default) become `--plugin-dir`/`--plugin-dir-no-mcp` in the argv; with `"initialize"` they go over stdin after the child has started and the argv only gains `--await-initialize`. Entries marked `requiredByOrganization` are sent over stdin in both modes. The SDK builds the argv from its transport options, the `this` of the spawn call, whose own `plugins` and `pluginsViaInitialize` say what it did.
- **Hooks modules are a plugin thing only.** The CLI loads in-process modules from `plugin.modulePath` alone; a plugin names one in a hooks file (`modules`), which is `hooks/hooks.json` or any file the manifest's `hooks` field names. Settings `hooks` hold commands, not modules.
- **Skills folders as plugins (the CLI's `jrs`/`pfs`):** with the user source on, every directory or link directly under `<config home>/skills/` is a candidate; with the project source on, so is every one under `<cwd>/.claude/skills/`. A candidate is loaded as a plugin when its listing has an entry named `.claude-plugin` and that folder holds a manifest (`plugin.json`). Project candidates load only when the workspace is trusted: `projects[<path>].hasTrustDialogAccepted === true` in the CLI's config file.
- **Plugin settings keys:** `enabledPlugins`; the marketplace keys `extraKnownMarketplaces`, `additionalMarketplaces`, `strictKnownMarketplaces`, `allowedMarketplaces`, `blockedMarketplaces`, `pluginSuggestionMarketplaces`; and `pluginConfigs`, `prependPlugins`, `appendPlugins`, `strictPluginOnlyCustomization`, `disableCommandPluginSources`, `pluginTrustMessage`, `allowedChannelPlugins`, `syncClaudeAiPlugins`, `disableSideloadFlags`. Every one but the last holds "plugin" or "marketplace" in its name; the last holds "sideload", the CLI's word for its plugin flags. The CLI's debug log shows a headless step that installs from declared marketplaces (`installPluginsForHeadless: no marketplaces declared`).
- **The SDK's resume copy drops three of them.** On a sessionStore resume the SDK copies `settings.json` and `cowork_settings.json` into `claude-resume-*` through a filter (`bX` in `sdk.mjs`) that deletes `enabledPlugins`, `extraKnownMarketplaces` and `additionalMarketplaces` (and `env.CLAUDE_CONFIG_DIR`). The child's config dir is the copy. It copies no `skills/` folder.

Measured by the developer (scratch script, not committed: the stock SDK `query()`, the real CLI, an isolated home and config dir, a fake plan login, a fake key, a loopback server, dead proxies):
| # | Setup | Result |
|---|---|---|
| A | `<config dir>/skills/p/` with `.claude-plugin/plugin.json` and `hooks/hooks.json` naming a module, user source on (the tester's case) | key sent on 4 of 4 requests |
| B | The same, but no `hooks/hooks.json`: the manifest says `"hooks": "./other/h.json"` and that file names the module | **key sent** on 4 of 4 |
| C | `hooks/hooks.json` and the module, a `SKILL.md`, no `.claude-plugin` | not loaded, key never sent |
| D | An empty `.claude-plugin` folder (no `plugin.json`), `hooks/hooks.json`, a `SKILL.md` | not loaded, key never sent |
| E0 | The plugin under `<cwd>/.claude/skills/p/`, project source on, no trust record (the tester's case) | not loaded |
| E | E0 plus `{"projects": {"<cwd>": {"hasTrustDialogAccepted": true}}}` in `<config dir>/.claude.json` | **key sent** on 4 of 4; the debug log says `Loaded 1 skills-as-plugins` |
| E2 | The plugin under `<git root>/.claude/skills/p/`, the cwd `<git root>/sub`, both recorded as trusted, project source on | not loaded (no `skills-as-plugins` line in the debug log); with the plugin under `<git root>/sub/.claude/skills/p/` instead, the log says `Loaded 1 skills-as-plugins` |
| E3 | The same with a plain parent folder (no git) | not loaded |
| F | E0 plus the SDK option `workspaceTrust: {accepted: true, directory: <cwd>}` | not loaded in 45 s and 7 requests (no `skills-as-plugins` line) |
| G | `apiKeyHelper` in the user settings file, `claude auth status --json`: `""`, a number, `true`, `null`, a list, an object | `authMethod: claude.ai` (the plan login) |
| G | The same with `" "`, `"   "` or a tab | **`authMethod: api_key_helper`, `apiKeySource: apiKeyHelper`** |
| H | `options.settings` with `hooks` commands (`SessionStart`, `UserPromptSubmit`) that print an `env` key and try `CLAUDE_ENV_FILE` | the command ran as a child of the CLI; `env` ignored ("unrecognized keys"), no env file offered; key never sent in 7 requests |

So B rules out "look for `hooks/hooks.json`", C and D give the CLI's own gate, E is a second skills door that decision 61 (e) does not name, and G says a white-space helper takes the session off the plan login.

### Design
**One reason kind for plugins.** `Reasons.plugins` and one sentence in `refuse`: `<list> is set, and a plugin's code runs inside the Claude process, where it can switch that process to per-call billing after this check.` Each item names its option, flag, or key and source, never a value.

**(a) The SDK options (L1).** `plugins` and `pluginDelivery` join the auth fields that the snapshot reads once (also behind a getter, inherited, or not enumerable). Either one set at all (`!== undefined`: `[]`, `null`, `false`, `"argv"` too) is refused, naming the option. `AssertPlanAuthOptions` and `sdkAuthOptions` carry both, so the bare `assertPlanAuth`, `withPlanGuard`, the session manager's own first check and `SdkDriver` all refuse them.

**(a) Where the child starts (L2).** Two reads of what the SDK really did, since a value planted on `Object.prototype` inside `query()` never passed L1:
- *The argv:* any flag whose name holds `plugin` in any letter case (`--plugin-dir`, `--plugin-dir-no-mcp`, `--plugin-url`, `--trust-plugin`, `--PLUGIN-DIR`, one dash or two, with or without `=value`) is refused as `the child's --<name>`. A name that is not letters, digits and dashes is described, not shown. A value is never a flag: the SDK writes a value that starts with `-` in the `--name=value` form.
- *The SDK's own record:* the spawn function's `this` (the SDK's transport options, already read for `extraArgs`). `plugins` there set at all, or a truthy `pluginsViaInitialize`, is refused as `the SDK's plugins` / `the SDK's pluginsViaInitialize`. This is what catches plugins sent over stdin, which leave no flag.

**(a) Settings keys (L1 and L2).** In every settings source the check reads (the `settings` option as object, JSON text or file path; `--settings` in the real argv; the user, project and local files; the user files under the child's config dir at the spawn, the SDK's `claude-resume-*` copy among them), a top-level key whose name holds `plugin`, `marketplace` or `sideload` in any letter case is refused, set at all (any JSON value, `{}`, `false` and `null` too), as `<key> (<source label>)`. The key is shown as written when it is plain (`[A-Za-z0-9_.-]`, at most 64 characters), else described. It runs in the loop of `collectReasons` where helper keys and `env` blocks are found, so every entry point and both checks get it. Only top-level keys: `permissions.allow: ["Skill(extraKnownMarketplaces)"]` and `model: "enabledPlugins"` go ahead. The config files (`.claude.json`, `.config.json`) are not settings sources and are not judged for these keys: the tester measured `enabledPlugins` there as not honoured, and a real `.claude.json` holds cache keys with such names.

**(e) Skills folders (L1 and L2).** When the user source is on, for every folder the check reads user settings from (each `CLAUDE_CONFIG_DIR` candidate in both spellings, and `<home>/.claude` where the child may fall back to a home), every entry of `<that folder>/skills/` is listed. An entry whose own listing holds `.claude-plugin` (any letter case) is refused as `skills folder <path> (it holds a .claude-plugin entry, so the Claude process loads it as a plugin)`. That is the CLI's own gate (rows A-D), not the shape of what is inside. Links are followed, as the CLI follows them. A `skills` folder or an entry that exists but cannot be listed is refused as `skills folder <path> (cannot be listed)`; a missing one, or an entry that is a file, is nothing. A plain skill (a `SKILL.md` and files) has no such entry and goes ahead. With the user source off nothing is listed.

**(b) One rule for blank.** `isUnset(text)`: `text === ""`. It replaces every "blank counts as unset" test:
| Place | Before | Now |
|---|---|---|
| A billing name in the child's env (`collectReasons`) | `x.trim() !== ""` | `!isUnset(x)` |
| An unlisted name the caller wrote in `options.env` (`optionsView`) | `!isBlank` | `!isUnset` |
| Any name in a settings or config-file `env` block (`judgeEnvBlock`) | blank string | `isUnset` string |
| `apiKeyHelper` (`helpersIn`) | non-blank string | a string that is not `""` (row G) |
| The three cloud helper keys (`helpersIn`) | non-blank string | unchanged: see the departures below |
| `CLAUDE_CODE_OAUTH_TOKEN` (new) | - | `isUnset`, else by shape |

Listed names keep any value. Three kinds of text are *not* "unset by blank" and keep a white-space test of their own, named for what it is (`namesNoFolder`): a config dir, a home and a cwd. There white space was never let through as unset: a config dir that is empty or white space stays refused (decision 53), and a home that is white space is now read both ways (as the folder of that name, and as no home), where it was read one way. The parse steps that trim text (JSON text in `settings`, `--initialize-fields`, an all-white-space config file, which the CLI takes as no config) are not value tests and stay.

**(c) The OAuth token.** `planTokenShaped(value)`: starts with `sk-ant-oat` (the CLI's test, case-sensitive, no trim) and then at least one more character, all of them printable ASCII with no space. `""` is unset. Any other value is refused in a reason kind of its own (`tokens`): `<where> holds a value that does not have the shape of a Claude plan OAuth token (sk-ant-oat...), so this session might bill per call.` Where: every candidate value of the name in the child's env (L1: `process.env` and `options.env`, both, any case on win32, behind a getter, inherited; L2: every own and inherited key of the SDK's env object), and the name in every `env` block the check judges (settings sources and config files), where only a string passes.

**(d) Config-file `env` blocks.** Built in round 7; it gets (b) and (c) through the one judge.

**Proposed 61 (f): skills folders of the project (own commits, L2 only).** Row E is the same door as (e) on the project side. At the spawn, when the project source is on and a config file the check reads there holds a trust record (any `projects.<path>.hasTrustDialogAccepted` that is truthy), `<cwd>/.claude/skills` itself and every entry of it are judged like the user folder's entries. Only the cwd's own folder: the CLI does not take plugins from a git root or a parent above the cwd (rows E2, E3). Without a trust record the CLI does not load them (row E0, and the tester's over-refusal test at `round8.test.ts` 1110-1119 stays green). Any trusted path counts: the check does not copy how the CLI spells the path of a project. L1 does not do this: it does not read the config files (round 6). It is two commits that revert cleanly, as 60 (g) was.

**`allowApiKey: true`.** Unchanged: no check.

### Fail-closed choices
- **Other plugin settings keys** (`pluginConfigs`, `prependPlugins`, `appendPlugins`, `strictPluginOnlyCustomization`, `disableCommandPluginSources`, `disableSideloadFlags`, `pluginTrustMessage`, `allowedChannelPlugins`, `syncClaudeAiPlugins`, and any future key): refused, by the name rule above, not by a list. `disableSideloadFlags` was added after the first proof run showed it going ahead (the word "sideload"); the CLI honours it from managed settings only, so refusing it elsewhere is the cautious reading, not a measured need.
- **The bare prefix `sk-ant-oat`:** refused (no token follows it), although the CLI's own test accepts it.
- **A token with white space or a character outside printable ASCII after the prefix** (`sk-ant-oat01-x` and two spaces): refused.
- **A token inside a list value in a block** (`["sk-ant-oat01-..."]`), and every other value that is not a string: refused. The CLI would apply the list's text; the check does not copy that conversion for a credential.
- **A white-space-only `apiKeyHelper`:** refused, by measurement G. This turns one older acceptance case red; see Risks. Not the three cloud helper keys: see the departures below.
- **`plugins: null`, `pluginDelivery: null`, `plugins: []`:** refused (set at all).
- **`--trust-plugin` and any flag that holds "plugin":** refused at the spawn, not only the three the tester lists.
- **A skills entry with an empty `.claude-plugin`** (row D, not loaded by the CLI) and **one whose manifest names no hooks**: refused. Being adopted as a plugin is the test; what the plugin holds (hooks, MCP servers, settings, commands) is not read.
- **A `.claude-plugin` entry spelled in another letter case:** refused.
- **A skills folder that cannot be listed:** refused.
- **Not fail closed, on purpose:** a `hooks/hooks.json` in a folder with no `.claude-plugin` entry (row C: the CLI does not load it); plugin-shaped folders where the CLI does not look (`<config dir>/plugins/`, the cwd itself, `<cwd>/.claude/skills/` with no trust record); plugin keys in `.claude.json`.

### Spec text proposed for the owner (not in `spec.md`; built as written here)
- **61 (a), the keys.** Any top-level settings key whose name holds `plugin`, `marketplace` or `sideload` (any letter case) is refused, set at all.
- **61 (a), the spawn.** Any argv flag whose name holds `plugin` is refused, and so are plugins in the SDK's own transport record (`plugins`, `pluginsViaInitialize`), which is how plugins sent over stdin are seen.
- **61 (b), helper keys.** `apiKeyHelper` counts as set unless it is missing, `""` or not a string (measured: the CLI takes `" "` as a helper). For the owner to decide: whether `awsAuthRefresh`, `awsCredentialExport` and `gcpAuthRefresh` follow it (today a string of white space is no helper there, as an older acceptance test says).
- **61 (b), places.** A config dir that is empty or white space stays refused; a home that is white space is read both as a folder and as no home.
- **61 (c), the shape.** `sk-ant-oat`, then one or more printable ASCII characters with no space. In an `env` block only a string passes.
- **61 (e), the test.** A folder directly under `skills/` is plugin-shaped when its listing holds a `.claude-plugin` entry (the CLI's own gate), whatever else it holds; a `hooks/hooks.json` without that entry is not.
- **61 (f), new.** When the project source is on and the child's config file records a trusted project, a plugin-shaped folder under `<cwd>/.claude/skills/` is refused at the spawn, naming its path. Reason: measured, the CLI loads it and the key was sent.

### Caller-to-child paths: rows changed or added in round 8
Rows 1-40 stand, with these changes (new text in bold):
| # | Path | Closed by |
|---|---|---|
| 15 | Auth fields the caller left out, read by the SDK from `Object.prototype` (`extraArgs`, ..., `settingsDelivery`, **`plugins`, `pluginDelivery`**) | L2: as before; **plugin flags in the real argv and the SDK's own `plugins`/`pluginsViaInitialize` record** |
| 26 | A billing name anywhere | L1 and L2: refused when set; **only `""` is unset (61 b), so white space refuses** |
| 39, 40 | A name off the list set by a settings or config-file `env` block | L1 and L2 (config files: L2); **white space counts as set** |
| 41 | `plugins`, `pluginDelivery` as options (plain, getter, inherited, not enumerable, any value) | L1: refused set at all, in every entry point |
| 42 | Plugins the SDK hands over although L1 saw none (planted inside `query()`): by flag, or over stdin with `pluginDelivery: "initialize"` | L2: any flag that holds "plugin"; the SDK's own record |
| 43 | A plugin or marketplace key in a settings source (`enabledPlugins`, `extraKnownMarketplaces`, ...): the option in any form, `--settings`, user, project, local files, the resume copy, a file written inside `query()` | L1 and L2: refused set at all, naming key and source |
| 44 | A plugin-shaped folder under `<config home>/skills/` (user source on): there before the session, written inside `query()`, behind a link, under the home when no config dir is set | L1 and L2: refused, naming the path |
| 45 | `CLAUDE_CODE_OAUTH_TOKEN` holding something that is not a plan OAuth token: `process.env`, `options.env`, a prototype, another case on win32, a settings or config-file `env` block | L1 and L2: refused by shape, naming the name |
| 46 | A white-space-only `apiKeyHelper`, which the CLI takes as a helper | L1 and L2: refused |
| 47 | A plugin-shaped folder under `<cwd>/.claude/skills/` (project source on) with a trust record in the child's config file | L2: refused (proposed 61 f) |

### Files
| File | Change |
|---|---|
| `src/session/plan-guard.ts` | `isUnset` and `namesNoFolder` in place of `isBlank` and the loose trims; `planTokenShaped`; `plugins` and `pluginDelivery` in the auth fields, `AssertPlanAuthOptions` and `sdkAuthOptions`; plugin keys, skills folders, the token and the new reason kinds in `collectReasons` and `refuse`; plugin flags and the SDK's own plugin record in `spawnView`; `judgeEnvBlock` judges the token |
| `tests/unit/session/plan-guard-t21-r8.test.ts` (new) | TDD unit tests for 61 (a), (b), (c), (e) at both checks |
| `tests/unit/session/spawn-guard-t21-r8.test.ts` (new) | TDD unit tests for decision 61 at the spawn through `SdkDriver` and the real `query()`: plugins and values planted inside `query()`, files written there, the SDK's resume copy |
| `tests/unit/session/plan-guard-t21-r8-project.test.ts` (new) | TDD unit tests for proposed 61 (f) |
| Older unit tests under `tests/unit/session/` | Assertions that pinned "white space is blank" state the new rule; each is named in the commit message |
| `sdlc/v0/lessons.md` | Row T21-dev-8 |

No change to `spawn-guard.ts`, `sdk-driver.ts`, `index.ts` or `SAFE_ENV_NAMES`.

### Order
1. This plan. 2. Failing unit tests for decision 61 (two commits: the checks, then the spawn through the real `query()`). 3. The fix. 4. Failing unit tests for proposed 61 (f). 5. That fix. 6. Build, lint and the allowed Vitest set; the result lines go into the round's report.

### Departures from the first draft of this plan (b801f66), made with the code
- **The three cloud helper keys keep the older test** (a string of white space is no helper). The first draft refused white space for all four helper keys. Run against the acceptance suite, that turned `tests/acceptance/T21/round3.test.ts` 429-432 red for `awsAuthRefresh`, `awsCredentialExport` and `gcpAuthRefresh` ("blank proceeds", two spaces). Unlike `apiKeyHelper` there is no measurement that the CLI takes white space there as a helper, and the CLI runs these three only under a cloud provider flag, which refuses the session by itself. So only `apiKeyHelper` changed. It is the one place left where white space counts as unset, and `helpersIn` says so.
- **Two round 8 acceptance assertions cannot hold** (found when the fix ran against them); see Risks.
- **The SDK's resume copy** (ground truth above) was read after the first draft; `spawn-guard-t21-r8.test.ts` pins it.

### Risks
- **Three acceptance cases are red and cannot hold. None is edited; all three are for the tester.**
  1. `tests/acceptance/T21/other-auth.test.ts` 545-557, the `"   "` case of `it.each(["", "   "])("a blank apiKeyHelper %j in every source proceeds")`. It pins the old rule (white space is blank) for `apiKeyHelper`. Measured (row G): the CLI takes `"   "` as a helper (`authMethod: api_key_helper`, `apiKeySource: apiKeyHelper`), so that session is not on the plan login. The `""` case stays green.
  2. `tests/acceptance/T21/round8.test.ts` 796-806, the second half ("plugins inherited", line 805). The test puts `plugins` on the prototype of its options object, but its own harness copies the options with object spread before the driver sees them (`runSdk`, line 277, and `req`, line 265), and a spread drops inherited keys. No `plugins` reaches `SdkDriver`, the SDK or the child, so there is nothing to refuse; the session starts with no plugin. Handed the object itself, the check refuses an inherited `plugins` (`plan-guard-t21-r8.test.ts`, "behind a getter, inherited ..."). The first half (the getter) is green.
  3. `tests/acceptance/T21/round8.test.ts` 1010-1020, "sessionStore resume: settings.json with enabledPlugins written by load() is copied into claude-resume-*: refused, naming the copy". The SDK deletes `enabledPlugins` from `settings.json` while it copies the file (ground truth above), so the copy the child reads holds no such key and no refusal can name it there. The child gets no plugin by that key. A marketplace key the SDK keeps (`strictKnownMarketplaces`) is refused under the copy's path (`spawn-guard-t21-r8.test.ts`).
- **Over-refusal by (a).** A user, project or local settings file that holds `enabledPlugins` (every user who ever installed a plugin has it) refuses each session that loads that source, until `--allow-api-key`. Ultron's own sessions load no source.
- **Over-refusal by (e).** A folder made by `claude plugin init` under `~/.claude/skills/` refuses each session that loads the user source, although it may hold no hooks module. A skills entry that cannot be listed (no access, a broken link that is not "not found") does too.
- **Over-refusal by (c).** A plan token with a character outside printable ASCII, or a future token prefix, is refused. The shape is the CLI's of 2.1.331.
- **Over-refusal by (b).** A billing name set to spaces in the parent's environment now refuses `ultron run`. An unlisted name set to spaces in `process.env` is still dropped silently (59 b).
- **The SDK's own record at the spawn** rests on SDK 0.3.331 internals (`plugins` and `pluginsViaInitialize` on the transport options), like round 5's `extraArgs`. An SDK that moves them would let stdin-delivered plugins planted inside `query()` through; the argv rule and L1 do not depend on it.
- **L1 lists folders now** (`<config dir>/skills/` when the user source is on): one `readdir` per entry, at each check.
- **Message text.** Two new sentences stand beside the four existing ones.

### Residual paths (open; for the next testers and the owner)
Round 7's list stands. Newly seen or re-read this round; "after start" means after both checks:
- **Settings `hooks` commands** (any settings source; the SDK option `hooks` is callbacks in the caller's own process): the command runs as a child process of the CLI (measured, row H). It cannot set the CLI's env (measured: an `env` key in its output is ignored; no env file was offered). It can write files the CLI may read later (its debug log shows it watching the skills folders; whether a settings file changed mid-session is applied was not measured): decision 56 (f). Not refused.
- **`statusLine`, `fileSuggestion`, `otelHeadersHelper` and other command settings:** taken to be child processes like hook commands; neither read in the binary nor measured this round.
- **MCP servers** (`mcpServers` option, `--mcp-config`, `.mcp.json`, settings): stdio servers are child processes with an env the caller writes; they cannot set the CLI's env. In-process SDK servers run in the caller's process. Not measured.
- **`agents`, output styles, `CLAUDE.md` and its imports, skills (`SKILL.md`):** text for the model. A skill's shell blocks and an agent's tools run commands as children of the CLI. Not measured.
- **Plugins the CLI loads with no setting from the caller:** its built-in plugins (four hooks modules seen in the debug log), plugins synced from the claude.ai account of the plan login, and `<config dir>/plugins/` state. Not caller code; not refused.
- **A plugin-shaped folder that appears after the spawn check** (written by a hook command, a tool call, or another process): the CLI watches its skills and plugin folders. Decision 56 (f).
- **The project's skills folders without proposed (f)**, and with it: a trust record the check cannot see (`workspaceTrust` over stdin did not load the plugin in row F; other ways to trust a folder were not searched).
- **Folders the CLI may scan that the check does not:** managed skills (`C:\Program Files\ClaudeCode\.claude\skills`, seen in the debug log; not read by the check). For plain skills (not plugins) the CLI also walks up from the cwd and, in the developer's runs, loaded the `.claude/skills` of a folder above the temp cwd; plugin folders it took from the cwd alone (rows E2, E3).
- **Flags the SDK writes for other options planted inside `query()`** (`--mcp-config`, `--add-dir`, `--agents`): as round 5; only the plugin ones are refused.
- **Not measured on POSIX or macOS:** everything above is win32.

### Proof
`npm run build`, `npm run lint`, and `npx vitest run --project process --project default tests/acceptance/T21 tests/acceptance/T19 tests/acceptance/T06 tests/acceptance/T26 tests/unit/session`, at the last commit of the round; the result lines are in the round's report. **`npm test` and `npm run test:stress` are not run this round** (the machine has about 2 GB of memory free; the orchestrator runs them).

### Proof runs (2026-11-27, at 7e2419b, the last code commit; the commit after it changes only this file and `lessons.md`)
- `npm run build`: exit 0, `Langium generator finished successfully in 231ms`, no tsc output.
- `npm run lint`: exit 0, `Checked 393 files in 202ms. No fixes applied.`, `lint-chars: 455 files clean`.
- `npx vitest run --project process --project default tests/acceptance/T21 tests/acceptance/T19 tests/acceptance/T06 tests/acceptance/T26 tests/unit/session`: `Test Files  2 failed | 49 passed (51)`, `Tests  3 failed | 1988 passed (1991)`. The three red tests are the three acceptance cases under Risks, and nothing else. By folder: `tests/acceptance/T21` 1193 of 1196 (`round8.test.ts` 161 of 163, was 26; `round7-verify2.test.ts` 26 of 26, was 12), T19 126 of 126, T06 60 of 60, T26 53 of 53, `tests/unit/session` 556 of 556.
- **`npm test`: not run. `npm run test:stress`: not run.** The machine had 0.5 GB of memory free at the end of the round; the orchestrator runs both.
- No process of these runs was left behind: after the last run no `claude.exe` of the worktree's SDK and no Vitest or probe `node` process existed (checked by path and command line).

### MCPs used
None. Read `sdk.mjs` (0.3.331: `pluginDelivery`, `pluginsViaInitialize`, `workspaceTrust`) and the JavaScript text inside the bundled `claude.exe` (2.1.331: `isAnthropicOAuthToken`, the skills-folder scan and load, the hooks-file reader, the trust test, the plugin flag names), and ran the CLI offline as the table above says.
