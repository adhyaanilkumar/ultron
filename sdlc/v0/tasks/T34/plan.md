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

---

# Round 2 (developer: Fable 5.2, effort high, 2026-11-27)
Starts from `f002509` (round 1 fix `7ebe4bb`, tester verify `f002509`). Reads: the round 1 plan above, `tests/acceptance/T34/{verify,package}.test.ts` and `helpers.ts` (never edited), `README.md` (the offline SDLC command), `examples/sdlc/`, `.gitignore`, T40's tracked `std/plugins/` files (read only).

## Attempt history
| Round | Model | What it did | Result |
|---|---|---|---|
| 1 | Opus 5.5, high | `files` = the folders `dist`, `std`, `reference`, `examples` + `README.md`, then ten `!` exclusions for names a run or a tool is known to leave (`.agents`, `.ultron`, `node_modules`, logs, ...); `prepack` = `npm run clean && npm run build` | The clean-clone flow passed (300 files, 304,941 bytes). 9 verify probes failed, one cause: anything untracked inside a listed folder ships unless a `!` entry happens to name it |
| 2 | Fable 5.2, high | No folder entry for tracked content and no deny list: `files` names every tracked file, generated from `git ls-files`; `prepack` checks the list against git, builds a fresh `dist`, and compares what npm would pack with the expected set | this section |

## Why round 1 failed
An allow list by **folder** plus a deny list by **name** cannot be complete: the deny list must foresee every file an OS, an editor, a tool or a run can leave (`Thumbs.db`, `.vscode/`, `id_rsa`, `scratch.ult`, the four files the README's own offline SDLC run writes into `examples/sdlc/toy-repo`). Round 1's own risk list said so ("an untracked file the negations do not name would ship") and left it to T37. The rule the consumer needs is the opposite shape: **the tarball is exactly the files of `git ls-files` inside the shipped folders, plus the fresh build of `dist`, plus `README.md` and `package.json`.** Untracked files are never asked about, so none has to be foreseen.

Also found by the verify: the prepack build log lands on stdout before the JSON of `npm pack --json`; `!` entries are ignored by npm 7 and 8 (npm/cli#2441) and nothing pinned an npm version; a failed build left `dist` deleted.

## Measured before the change (npm 10.9.9, Node 22, a scratch copy outside any git repo, `--ignore-scripts`)
- `files` = `dist`, `README.md` + the 73 tracked paths of `std/`, `reference/`, `examples/`, with every probe file of the verify planted: **none** of the planted files in the three folders ships. A path entry with a `/` is anchored at the package root (planted `examples/std/core.ult`, `sdlc/core.ult`, `examples/dist/x.js` did not ship).
- A bare `README.md` entry matches a `README.md` in **any** walked folder (planted `std/README.md`, `examples/README.md` shipped). `./README.md` and `/README.md` match the root one only. So the entry is written `./README.md`.
- npm adds root files named `readme*`, `licen[cs]e*`, `copying*` by itself whatever `files` says: planted untracked `README.old.md`, `readme.txt`, `LICENSE.draft` shipped. No `files` list can stop this; only a check of the real pack list can.
- With `--json`, npm prints its own `> ultron@0.0.1 prepack` banner on **stderr**; stdout is only the JSON when the script itself writes nothing to stdout.
- A root `.npmignore` does not override `files` (npm docs), and a tracked `.npmignore` inside `std/` would itself be a tracked file that npm never ships, which breaks the pinned set (`expectedFiles()` = every tracked file of `std/`). So ignore files are not the mechanism.
- The README's offline SDLC run writes four **new, untracked** files into `examples/sdlc/toy-repo` (`src/slugify.js`, `src/unslugify.js`, `tests/acceptance/slugify.test.js`, `tests/acceptance/unslugify.test.js`) and `.agents/`, `.ultron/` at the root; it changes no tracked file. The fixtures name the toy repo by the relative path `examples/sdlc/toy-repo`, so `--arg repo=` cannot point elsewhere without changing the fixtures.

## The mechanism: candidates (b) + (a) together, one script
`scripts/pack-files.mjs` (dev only, never shipped), three commands:

| Command | npm script | Does |
|---|---|---|
| `write` | `npm run pack:files` | Rewrites `files` in `package.json` from `git ls-files`: `dist`, `./README.md`, a tracked root license file if one exists, then every tracked file under `std/`, `reference/`, `examples/` (sorted). Only the `files` array text changes |
| `check` | `npm run pack:check` | (1) `files` equals that generated list; (2) what `npm pack --dry-run --json --ignore-scripts` lists outside `dist/` equals the expected set. No build, so `dist/` is not judged (it may be stale or absent) |
| `prepack npm run build` | `prepack` | (1) the list check; (2) a fresh build with the old `dist` kept aside; (3) the pack-list check against the fresh `dist` |

Why both layers:
1. **The `files` list is the enforcement npm itself applies** (candidate b), on every pack, with or without scripts, with or without git: a file that is not tracked is not named, so it does not ship. This is what makes the verify probes hold (they pack with `--ignore-scripts` in a copy that is not a git repo). It uses no `!` entry, so it does not depend on npm 9's negation support.
2. **The list cannot drift** because `prepack` (and a unit test, and `pack:check`) compares it with `git ls-files` and refuses the pack with one message: which tracked files are not listed, which listed files are not tracked, and `run npm run pack:files`.
3. **The pack-list check** (candidate a) closes what no `files` list can express: root files npm adds by itself (`README.old.md`, an untracked `LICENSE`), a tracked file npm never ships (`.gitignore`, `*.orig`, ...), a tracked file deleted from the working tree, a case twin of a tracked name on a case-sensitive file system, and any npm whose pack list differs from the expected one for whatever reason. It asks the npm that is packing (`npm_execpath`), silently (stdout to a pipe), and refuses with one message naming the extra and the missing files.

Candidate (c), a staging folder, was not chosen: `npm pack` in the repo root would stop being the real thing, T36 and T37 would have to pack from elsewhere, and the acceptance tests pack the root.

`dist` stays the one folder entry: it is build output, not tracked. With scripts enabled it is rebuilt from an empty folder on every pack, so it holds exactly the build. With `--ignore-scripts` npm ships `dist` as it is on disk: the packer chose to skip the build; T37 must not publish that way.

### Dirty checkout and clean clone
- **Dirty checkout** (untracked files anywhere, a previous SDLC run, editor folders, a stale `dist`): untracked files inside `std/`, `reference/`, `examples/` are not listed, so they do not ship and the pack succeeds (no over-refusal). An untracked root file that npm would force in (`README.old.md`) refuses the pack by name. A modified tracked file ships with its working-tree content (the rule is about the file set; T37's gate should ask for a clean tree).
- **Clean clone**: `npm ci`, `npm pack`: the list equals git, the build runs, the pack list equals the expected set.
- **No git** (a copy of the tracked files, a source zip, the acceptance tests' scratch copies; also a folder inside *another* repo, such as a `.t24-build` copy): git cannot be asked, so the committed `files` list is trusted (it was generated from git and checked by the unit test on every run in a checkout); the pack-list check still runs. One stderr line says so.
- Git is authoritative only when the package root is the top of a git work tree and `package.json` is tracked there.

### `prepack` details
- **stdout stays clean.** The script writes only to stderr; the build child's stdout is wired to stderr; the nested `npm pack --dry-run` is captured. `npm pack --json` therefore prints only JSON on stdout.
- **A failed build does not cost `dist`.** The old `dist` is renamed to `.dist-prepack-backup` (gitignored), `npm run build` runs, and on failure the partial `dist` is removed and the backup renamed back; on success the backup is deleted. A backup found at start means an earlier pack was killed mid-build: it is restored first. If `dist` cannot be moved aside (in use on Windows) the pack stops before anything is deleted. Chosen over "build into a temp folder and swap" because the build command stays exactly `npm run build` (one definition of the build, no `--outDir` override that depends on the script's shape).
- The command after `prepack` must be `npm run <script>`; it is run through the npm that started the pack. `package.json` keeps the words `npm run build` in `prepack`, which T34's acceptance test reads.
- **`engines.npm: ">=9"`.** The pack list is measured on npm 10 and the acceptance tests run on the npm of Node 20+ (9.6 or newer). npm 7 and 8 compute the pack list differently (they ignore `!` in `files`; not tested here). The pin is advisory for a consumer (npm warns), and the pack-list check is the hard gate for whoever packs. `package-lock.json` gets the same line.
- A tracked name with a glob character (`* ? [ ] { } \`, or `+(`, `@(`, `!(`) is refused by `write` and `check` with its name: npm reads `files` entries as patterns. A tracked symlink or submodule inside a shipped folder is refused too (read from the index modes of `git ls-files --stage`, so it also works where a link is checked out as a plain file).
- The script imports only Node built-ins and finds its package from its own location, so a copy of the package runs it unchanged (the unit tests copy it into temp packages). The two lists are compared in Unicode normal form C.
- In a tree without git, `write` refuses (it would empty the list); `check` and `prepack` also refuse a committed list that holds a pattern, a `!` entry, a folder other than `dist`, or a path outside the three folders.

### The README's offline SDLC command
The command is unchanged (the fixtures name `examples/sdlc/toy-repo`; changing where it writes would change what the fixtures test). The paragraph after it now says: which four files it writes, to run it in a copy (copy `examples/` and `std/` into an empty folder and run the same command there), how to remove the files from a checkout (`git clean -fd examples/sdlc/toy-repo`), and that a package is not affected either way because a pack ships tracked files only. The Developing table gets the `npm pack`, `npm run pack:files` and `npm run pack:check` rows.

## Removed from round 1
The ten `!` entries (a deny list is not the mechanism any more, and npm 7/8 ignore it), the `clean` script (the script moves `dist` aside itself), the folder entries `std`, `reference`, `examples`.

## Acceptance assertions that cannot hold with this model (left red, never edited)
| Where | Asserts | Why it cannot hold |
|---|---|---|
| `tests/acceptance/T34/package.test.ts:250` | `files` has the literal entries `std` and `reference` | A folder entry is the root cause: with it `std/desktop.ini` and `reference/credentials.json` ship (`verify.test.ts` lines 107, 139). `files` names every tracked file of both folders instead |
| `tests/acceptance/T34/verify.test.ts:279` | with the `!` entries removed, a planted `examples/.agents/` or `std/.ultron/` ships | It pins round 1's mechanism. Nothing untracked ships now, with or without `!` entries (there are none) |
| `tests/acceptance/T34/verify.test.ts:227-228` | files planted (untracked, no git) at `std/plugins/ultron-context/...` ship | By the rule an untracked file never ships; the probe cannot tell this folder from `std/desktop.ini`. The real property (a **tracked** dot folder under `std/` ships) is proven by a unit test with a real git index, and this probe goes green at the T40 merge once `npm run pack:files` has added T40's three tracked files |

## Cross-task note: T40 (replaces round 1's note)
T40 tracks `std/plugins/ultron-context/{.claude-plugin/plugin.json,hooks/hooks.json,hooks/register.ts}`. After merging T40 with T34: run `npm run pack:files` and commit `package.json` (three new entries). Until then the unit test "the files list equals git" and `prepack` fail by name, which is the intended reminder. The same holds for any later change to `std/`, `reference/` or `examples/`.

## Files
| File | Change |
|---|---|
| `scripts/pack-files.mjs`, `scripts/pack-files.d.mts` (new) | the three commands and their exported functions |
| `package.json` | `files` generated; `prepack`, `pack:files`, `pack:check`; `clean` removed; `engines.npm` |
| `package-lock.json` | root `engines.npm` |
| `.gitignore` | `.dist-prepack-backup/` |
| `README.md` | the SDLC paragraph; two rows in the Developing table |
| `tests/unit/t34-pack-files.test.ts` (new) | the round 2 unit tests (below) |
| `tests/unit/t34-package.test.ts` | the round 1 `files` and `prepack` pins replaced by the round 2 shape |
| `vitest.config.ts` | the new unit file joins `PROCESS_FILES` (it spawns git and npm) |

## Order
1. Commit this section.
2. Commit failing unit tests: the expected-set computation in a temp package with a real git index; one planted-junk case per file class of the verify; a tracked dot folder, a name with spaces and a non-ASCII name ship; list drift; root extras; stdout empty while the build prints; `dist` kept on a failed build and after an interrupted one; a stale `dist` replaced; no git; a folder inside another repo; the real `package.json`.
3. Commit the fix; update this section if the code departs from it.

## Proof
`npm run build`, `npm run lint`, then `npx vitest run --project process --project default tests/acceptance/T34 tests/acceptance/T31 tests/acceptance/T29 tests/acceptance/T28 tests/acceptance/T26 tests/acceptance/T24 tests/acceptance/T16 tests/unit` (memory limit: no full `npm test`). A real `npm pack` into a temp folder for the size and count. Temp folders deleted. Nothing published; no login.

## MCPs used
None.

## Risks (for the verifier)
- **`--ignore-scripts`** skips `prepack`: the `files` list still holds for tracked content, but `dist` ships as it is on disk and a root `README.old.md` or untracked `LICENSE*` would ship.
- **npm 7 and 8**: not measured (running another npm through `npx` was not permitted in this session). Path entries are plain names, so no negation is needed, but the pack-list check is the only proof on such an npm, and whether they read `./README.md` as the root file is unknown.
- **Case-insensitive matching**: npm matches `files` entries without regard to case, so on a case-sensitive file system an untracked `examples/HELLO.ult` next to the tracked `examples/hello.ult` would ship under `--ignore-scripts`; with scripts the pack-list check refuses it. Not measurable on Windows.
- **Symlinks**: an untracked link is not listed, so it does not ship; npm does not follow links. A tracked link is refused by name.
- **Windows long paths and locked files**: moving `dist` aside is one rename of a folder; if a file in it is open the pack stops with `dist` untouched. A path over 260 characters inside `dist` would fail the build or the rename the same way as today.
- **`git` missing at pack time, or a shallow or sparse clone**: without git the committed list is trusted (stated on stderr). A shallow clone has a full index, so nothing changes. A sparse checkout that leaves a tracked shipped file out refuses the pack (the file "would not ship").
- **Non-ASCII tracked names** on a file system that changes their normal form (macOS) could differ between git and npm; the pack-list check would refuse by name. No such tracked file exists today.
- **The list is long** (75 entries) and must be regenerated when a shipped file is added, removed or renamed; forgetting is caught by the unit test and by `prepack`, never silently.
