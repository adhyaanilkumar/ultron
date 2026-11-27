# plan.md — T34 The package ships exactly what ultron needs
Task: T34 (wave 14). Branch `v0/T34-package` (worktree `C:/git/.ultron-work/v0-T34`), from `v0-lang` at 744c0ff plus the tester's commit 74ccbb2. Author: Developer subagent (Opus 5.5, effort high), round 1, 2026-11-27.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T34; `tests/acceptance/T34/{package.test,helpers}.ts` (the contract; never edited by the developer); `package.json`; `src/facts.ts`; `src/cli/{main,run}.ts` (where facts are loaded and errors printed); `sdlc/backlog/dist-self-contained.md`; `tests/unit/dist-self-contained.test.ts`; `.gitignore`; T40's `tests/acceptance/T40/` and `sdlc/v0/tasks/T40/plan.md` in `C:/git/.ultron-work/v0-T40` (read only, for the plugin folder name).

## The bug
`package.json` has no `files` list, so `npm pack` ships the whole checkout (738 files, 1.23 MB: `src/`, `tests/`, `scripts/`, `sdlc/`, configs). `langium`, which the built parser imports at run time, is a devDependency, so an install without dev dependencies cannot start the CLI. Nothing builds before a pack, so a stale `dist/` could ship.

## Measured before the change (npm 10.9.9, Node 22)
- With a `files` list, npm does **not** apply the root `.gitignore` inside a listed folder: planted `examples/.agents/`, `examples/sdlc/toy-repo/.ultron/`, `examples/sdlc/toy-repo/node_modules/`, `std/.agents/`, `examples/*.log` and `examples/*.local.md` all shipped. (A listed folder that the root `.gitignore` names, `dist/`, also ships; that part is wanted.)
- `!` entries in `files` exclude: with the negations below every planted file was left out (300 files, 304 KB packed, 1.46 MB unpacked).
- The bare imports of `dist/` are exactly `@anthropic-ai/claude-agent-sdk`, `ajv`, `ajv-formats`, `langium`, `yaml`, `zod`: the `dependencies` set once `langium` moves.
- `src/facts.ts` already finds the facts file from its own location (`<dist>/../reference/facts.yaml`), a path the T34 guard accepts; it is outside the package today only because `reference/` does not ship. A missing file throws Node's raw `ENOENT: no such file or directory, open '...'`.

## The fix (the model, not the cases)
1. **One allow list, in one place: `package.json` `files`.** Folders and files the installed CLI reads, then exclusions for what a run or a tool can leave inside them:
   ```json
   "files": [
     "dist", "std", "reference", "examples", "README.md",
     "!**/node_modules", "!**/.agents", "!**/.ultron", "!**/.t24-build",
     "!**/*.log", "!**/*.local.md", "!**/*.tgz", "!**/*.pdf", "!**/.env*", "!**/.mcp.json"
   ]
   ```
   | Entry | Why |
   |---|---|
   | `dist` | the CLI and library, built from `src/` (`.js`, `.d.ts`, `.js.map`; the maps' `sourceMappingURL` targets ship with them) |
   | `std` | `std/core.ult` (the prelude, `CORE_PATH`) and `std/sdlc.ult` (`DEFAULT_STD_DIR`) |
   | `reference` | `reference/facts.yaml` (`DEFAULT_FACTS_PATH`), read when a session or a Jira escalation starts |
   | `examples` | the tracked examples: the install guide (T36) and the Mac check (T39) run "a shipped example" from the install; about 70 small files |
   | `README.md` | the package page; npm adds `package.json` itself |
   | `!` entries | run folders (`.agents/`, `.ultron/`), nested `node_modules/`, T24 build copies, logs, local notes, tarballs, PDFs, env files and MCP configs never ship, even when a run or a tool leaves one inside a listed folder (measured above: the root `.gitignore` does not protect them) |
   No license file and no `license` field (the owner has not chosen one). `private: true`, the name `ultron`, `type`, `bin` and `engines.node >=20` stay as they are.
2. **`langium` moves to `dependencies`** (same range `~4.4.2`); `langium-cli` stays a devDependency (only `npm run build` uses it). `package-lock.json` is updated to match (the root entry, and `dev: true` dropped from langium and the packages only it needs), offline, from the existing lock and cache.
3. **A pack always ships a fresh, clean `dist/`.** `"clean"` removes `dist/` (a one-line `node -e`, no shell-specific command) and `"prepack": "npm run clean && npm run build"`. So a pack never ships stale output, and never an orphan of a deleted source. `build` itself is unchanged (the checkout flow and T24's build copies stay as they are).
4. **A missing facts file is a clear error.** `loadFacts` reads the file in a `try`: `ENOENT` becomes `the facts file is missing (ENOENT): <path>. ultron reads its dated facts (date, model names, INR rate, Jira site) from reference/facts.yaml in its package; reinstall ultron or restore the file.`, any other read error `the facts file cannot be read (<errno code>): <path>`. The errno code stays before the path (departure from the first draft, which dropped it): T31's `verify3.test.ts:868` pins `/ENOENT[^\n]*reference[/\\]facts\.yaml/` for this run, and the code is useful when grepping. The CLI already prints a thrown error as one `error: ...` line with exit 1, no stack (`main.ts` `failed`). The path constant keeps its shape (`join(<root const>, "reference", "facts.yaml")`), which the T34 guard reads; the root const is renamed `REPO_ROOT` to `PACKAGE_ROOT` (it is the installed package in an install), nothing else about it changes.
5. **`vitest.config.ts`**: `tests/acceptance/T34/**/*.test.ts` and `tests/unit/t34-package.test.ts` go into `PROCESS_FILES`. The acceptance file spawns `npm pack` (dry run and real), `npm install` of the tarball into a temp prefix and up to 11 CLI children; the unit file spawns the CLI in a T29 package copy. Like T28's CLI files, they run in the `process` project, two files at a time, not in the parallel default pool.

## Cross-task note: T40's plugin folder
T40 (parallel, branch `v0/T40-no-personal-context`) adds `plugins/ultron-context/` (`.claude-plugin/plugin.json`, `hooks/hooks.json` and a module) that the installed CLI passes to the SDK as a local plugin, so it must ship. At merge: add `"plugins"` to the `files` list (one entry, after `reference`); the negations already keep run folders out of it. The T34 acceptance test pins the exact file set (`expectedFiles()`) and its guard allows only `dist/ std/ reference/ node_modules/`, so the merge tester adds `plugins/` to both (`tests/acceptance/T34/helpers.ts` `expectedFiles` and `ALLOWED_TOPS`). My unit tests do not pin the exact list and do not forbid such a folder: they require the entries above and refuse only `src/`, `tests/`, `scripts/`, `sdlc/`, `docs/`.

## Conflict with an older acceptance test (for the tester, not fixed here)
`tests/acceptance/T31/verify2.test.ts:737` (T31 round 2 era) requires that a `files` list, if any, names `scripts`, because in round 2 `dist/chars.js` imported `scripts/lint-chars.mjs`. T31 round 3 removed that import, and T34 requires that `scripts/` does not ship (its tests at `package.test.ts:109` and `:117`). Both cannot hold; developers never edit acceptance tests, so this test stays red until the tester updates or retires that line (its own comment at 741-744 already says the round 3 rule is the opposite).

## Files
| File | Change |
|---|---|
| `package.json` | `files`; `langium` to `dependencies`; `clean` and `prepack` scripts |
| `package-lock.json` | root dependency lists and `dev` flags to match |
| `src/facts.ts` | `loadFacts`: clear error for a missing or unreadable file |
| `vitest.config.ts` | `PROCESS_FILES` += the T34 acceptance glob and the T34 unit file |
| `tests/unit/dist-self-contained.test.ts` | the pinned `devOnly` list becomes `[]` (its comment said so) |
| `tests/unit/t34-package.test.ts` (new) | developer unit tests: dependency parity, the `files` list, prepack, facts path in a package copy, the missing-facts error in-process and from the CLI |

## Order
1. Commit this plan.
2. Commit failing unit tests (`tests/unit/t34-package.test.ts`, the `devOnly` pin).
3. Commit the fix (`package.json`, lock, `src/facts.ts`, `vitest.config.ts`); update this plan if the code departs from it.

## Proof
`npm run build`, `npm run lint`, then (memory limit: no full `npm test`) `npx vitest run --project process --project default tests/acceptance/T34 tests/acceptance/T31 tests/acceptance/T29 tests/acceptance/T28 tests/acceptance/T26 tests/acceptance/T24 tests/acceptance/T16 tests/unit`. A real `npm pack` into a temp folder to report size and count. Temp prefixes deleted. Nothing published; no login.

## MCPs used
None (npm and git locally; the public registry is reached only by the tester's `npm install` of third-party dependencies in a temp prefix).

## Risks
- **Stray files in the checkout.** An untracked file the negations do not name (say `examples/scratch.ult`) would ship from that checkout. T37's pre-publish scan is the gate for a real publish; the acceptance test catches it in CI-like runs.
- **`npm` versions.** `!` entries in `files` are an npm-packlist feature (measured on npm 10.9.9). An older npm that ignored them would ship run folders only if a run left some.
- **prepack deletes `dist/`.** If the build then fails, `dist/` is gone until the next good build; the pack fails loudly either way. The acceptance tests pack with `--ignore-scripts`, so they never trigger it.
- **Clean clone.** `prepack` needs dev dependencies (`langium-cli`, `typescript`): a pack from a clone needs `npm install` first, as every build does.
- **Lock edit.** Done with npm offline; if npm cannot do it offline, by hand (root lists and `dev` flags only); `npm ci` checks it.
- **T40 merge**: see the cross-task note.
