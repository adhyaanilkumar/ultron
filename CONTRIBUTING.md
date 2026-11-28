# Contributing to ultron

This file is for people who change ultron itself. To use ultron, read [README.md](README.md) and [INSTALL.md](INSTALL.md).

## Build, lint and test

npm (not pnpm), ESM, TypeScript, Langium for the grammar. Tests run offline on the fake agent.

| Command | Does | Success line |
|---|---|---|
| `npm run build` | `langium generate`, then `tsc` to `dist/` | exits 0; `Langium generator finished successfully` |
| `npm run lint` | Biome, a type check, and `scripts/lint-chars.mjs` (BOMs, invisible and control characters, literal unicode escapes) | `lint-chars: N files clean` |
| `npm test` | `vitest run`, offline | `Test Files  N passed (N)` |
| `npm run test:stress` | The process-heavy test files under CPU load | `Tests  N passed (N)` |
| `npm run test:install` | Not part of `npm test`. Packs the project, installs the tarball into an empty temp prefix (needs the npm registry for the dependencies), then runs the installed `ultron --version`, `ultron check` and an offline run of the SDLC example. With `ULTRON_LIVE=1` it also runs `hello.ult` live once | `PASS` per step, `test:install: no step failed` |
| `npm pack` | Builds a fresh `dist/`, then packs exactly the tracked files of `std/`, `reference/` and `examples/`, the build, `README.md`, `INSTALL.md` and `package.json`. It refuses, naming the files, when the list in `package.json` differs from `git ls-files` or npm would pack anything else. Needs npm 9 or newer | `prepack: ok: N files` (on stderr) |
| `npm run pack:files` | Rewrites `files` in `package.json` from `git ls-files`. Run it after adding, removing or renaming a file in `std/`, `reference/` or `examples/`, and commit the result | `pack:files: ... N entries` |
| `npm run pack:check` | The same two checks as `npm pack`, without the build | `pack:check: ok: N files` |

Repo layout:

| Path | Holds |
|---|---|
| `src/language/` | The grammar (`ultron.langium`) and parser |
| `src/checker/`, `src/compiler/` | Language rules; class and program IR, JSON Schemas, contracts |
| `src/runtime/` | Interpreter, objects, journal, `parallel for`, `exec` |
| `src/session/` | Session manager, the SDK driver, the fake driver, the plan check |
| `src/guard/` | Tool allowlist, path guard, doc validator, write claims |
| `src/escalation/`, `src/std/` | Escalation docs and Jira; native code for the standard library |
| `src/cli/` | The `ultron` command |
| `std/` | The standard library in ultron: `core.ult`, `sdlc.ult` |
| `examples/` | `hello.ult`, `reviewers.ult`, and `sdlc/` (program, toy repo, fixtures) |
| `tests/` | `unit/`, and `acceptance/T<nn>/` written by a separate tester per task |
| `reference/` | `facts.yaml`: dated facts (model ids, INR rate, Jira project) the runtime injects |
| `scripts/` | `lint-chars.mjs` and a fixture generator |
| `sdlc/` | The process record: `v0/` (intent, spec, tasks, lessons) and `backlog/` |
| `docs/` | Design requirements from the previous engine |

The project is built with the AI-native SDLC it implements: plan, design, tasks, build in waves, test by a separate tester, deploy through a pull request. `CLAUDE.md` has the rules, and `sdlc/v0/` has the artifacts of this cycle.
