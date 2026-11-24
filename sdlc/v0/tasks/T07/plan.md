# plan.md — T07 Tool allowlist + path guard
Task: T07 (wave 2, round 1). Branch `v0/T07-path-guard` from `v0-lang` + tester commit 151f168. Author: Build subagent (developer), 2026-11-25.
Reads: `sdlc/v0/tasks.md` T07, `sdlc/v0/spec.md` §4 (State, public/protected/private, Workspace, Everything else, Tools, Bash, Errors), §4.2, §6.2, §8, decision 22; acceptance tests `tests/acceptance/T07/` (API in `helpers.ts`; never edited by the developer).

## SDK shape (confirmed 2026-11-25, code.claude.com/docs/en/agent-sdk/hooks)
- `hooks: { PreToolUse: [{ matcher?: string, hooks: HookCallback[] }] }`; no matcher = every tool.
- `HookCallback = (input, toolUseID, { signal }) => Promise<HookJSONOutput>`; `PreToolUseHookInput` has `tool_name`, `tool_input`, `cwd`.
- Deny: `{ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason } }`. Allow: return `{}` so other hooks (T08) and `dontAsk` still apply.
- The SDK is not a dependency yet (T06 adds it), so the guard types these shapes locally and structurally.

## Files
| File | Purpose |
|---|---|
| `src/guard/paths.ts` | The one path module: `canonical(cwd, p)` = absolute path (lexical resolve on Windows, physical `..` walk on posix) + `fs.realpathSync.native` on the longest existing prefix + case-folded `key` on Windows; `isWithin`, `relKey`; Windows rejects `:` streams after the drive. No git, no junction creation |
| `src/guard/glob.ts` | Small glob → RegExp (`**`, `*`, `?`), `x/**` also matches `x`; `staticPrefix(glob)` for "could this glob match under dir D" and for absolute Glob patterns |
| `src/guard/policy.ts` | Pure decision: own dir; `.ultron/` deny; `.agents/<C>/<id>/<access>` rules with `object.json` (public read, Java-like protected read, private deny, cross-object writes deny, missing `object.json` fail closed); workspace modes and `{read, write, deny}` globs, deny wins; search tools (Glob/Grep) deny on ancestors of `.agents/`, `.ultron/` and of deny globs; everything else deny |
| `src/guard/index.ts` | `createGuard(ctx)` → `{ hooks.PreToolUse, denials, check() }`, `GuardViolation`, types `GuardContext`, `WorkspaceRule`, `Guard`, `HookCallbackMatcher`. One no-matcher hook: allowlist (Bash always denied), then path guard for file tools; journal on every decision; denial counter, `check()` throws when > 5 |
| `src/index.ts` | re-export guard API |
| `tests/unit/guard-paths.test.ts`, `tests/unit/guard-glob.test.ts`, `tests/unit/guard-policy.test.ts` | developer unit tests (TDD, written first) |

## Order
1. Commit this plan.
2. Unit tests for glob + paths + policy edge cases (failing), commit.
3. Implement `glob.ts`, `paths.ts`, `policy.ts`, `index.ts` until unit + acceptance tests pass.
4. build, lint, test; lessons.md; commit.

## Risks
- Windows 8.3 short names (`ANILKU~1` in `%TEMP%`) vs long names: both sides go through `realpathSync.native`, which returns long names.
- Junctions/symlinks: realpath of the longest existing prefix; non-existing tail is appended. Posix `link/..` is resolved physically, Windows lexically (matches how each OS opens the path).
- Glob patterns with `..` after a wildcard could escape the static prefix: denied.
- Grep `pattern` is a regex, not a path: only Glob's `pattern` is treated as a path (spec §4.2 "pattern if absolute").
- Write claims (§4.1) are T13, not here.

## Proof
`npm run build`, `npm run lint`, `npm test` all green, including every test in `tests/acceptance/T07/` (the file-symlink case may be a recorded skip on Windows without Developer Mode).

## MCPs used
None. WebFetch (built-in) on code.claude.com for the hook shapes.

## Changes made during build
- `paths.ts` also fails closed on: dangling links (writing through one lands anywhere), Windows UNC/device paths (`\\?\`, `\\.\`), `:` streams after the drive; strips trailing dots/spaces per segment on Windows (Win32 opens `private.` as `private`).
- The hook ignores the hook input's `cwd` and resolves relative paths against the instance dir (policy fixed at creation, L8).
- Own instance dir: reads anywhere, writes only under `public/`, `protected/`, `private/`, so an object cannot rewrite its own `object.json` (class/package spoofing to widen protected reads).
- Besides `Bash`, the shell tools `BashOutput`, `KillShell`, `KillBash`, `PowerShell`, `Monitor` are always denied; `MultiEdit`, `LS`, `NotebookRead` take paths the guard does not check, so they are denied even if listed.
- Search (Glob/Grep) in the workspace: denied if any deny glob could match the dir or below it; otherwise the dir itself must match a read/write glob (so `{read: ["docs/**"]}` denies a search of the workspace root: conservative).
- Allow returns `{}` (no decision), so later hooks (T08) and `dontAsk` still apply.
- Result: 45 T07 acceptance tests pass, 1 recorded skip (Windows file symlink needs Developer Mode, EPERM); the junction case covers realpath.

## Round 2 (tester 49fc2ff: Glob brace alternation `{..,x}/...` climbed out of the cwd)
- Cause: `targetOf()` only looked for a literal `..` segment after the static prefix.
- Fix (`glob.ts` `globMayClimb`, used by `index.ts`): after the static prefix, expand `{a,b}` braces (nested; more than 256 expansions fails closed), then deny if any segment contains `..` or could match `..` as a glob engine reads it (`[.]` classes, `?`, `\` escapes; `\` read both as escape and as separator). Extglob syntax (`( ) |`) is denied outright. `*` is treated as never matching `.`/`..` entries (engines do not list them), so `*.{ts,tsx}` stays allowed.
- The static prefix now also stops at `] } ( ) | ! @ +` (a shorter prefix only makes the check stricter). On posix, a `\` in the static prefix is denied (an escape there is not what `canonical()` sees).
- Unit tests in `tests/unit/guard-glob.test.ts` and `guard-policy.test.ts` cover braces, nested braces, `{.,x}{.,x}`, `[.][.]`, `?.`, `@(..|x)`, `+(.)` and the expansion cap.

## Round 3 (tester efb945c: an absolute path inside a brace branch, `{<abs>,x}/*.md`, jumped to another object's private/ and .ultron/)
- Cause: only the static prefix shared by all branches was resolved and checked, never each branch.
- Fix (`index.ts` `targetsOf` + `globExpansionTarget`): expand braces over the WHOLE pattern first (more than 256 expansions: deny). Each expansion is then its own pattern: deny extglob `( ) |`; deny repeated separators anywhere (UNC, or a branch jumping to an absolute path mid-pattern); deny `:` except a leading `X:\` / `X:/` drive on Windows; deny any segment starting with `~`; run the climb check on the part after its own static prefix; resolve its own static prefix (relative to `path` or the cwd, or absolute) and run the full path-guard decision on it. A bare root (`/*`) or drive (`C:/*`) prefix is searched as that root, never as the cwd or Windows' drive-relative `C:`. Any denied expansion denies the call; the most permissive matcher is assumed.
- Unit tests in `tests/unit/guard-policy.test.ts`: absolute branches (first, last, nested, with `path`) to another object's private/ and .ultron/; `~`, drive letters, colons, `//`, `\\`, `{x,//server/share}`; bare root and drive prefixes; allowed brace globs stay allowed.
