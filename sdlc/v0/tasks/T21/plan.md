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
