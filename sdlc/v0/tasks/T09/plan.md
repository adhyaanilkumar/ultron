# plan.md — T09 Objects + constructors + overloads
Task: T09 (wave 5), round 1. Branch `v0/T09-objects` (worktree `C:\git\.ultron-work\v0-T09`), from `v0-lang` at 8cf3a91 plus the tester's commit bcb7842. Author: Developer subagent, 2026-11-25.
Reads: `sdlc/v0/tasks.md` T09; `sdlc/v0/spec.md` §3.3, §3.5, §4 (Object, Constructor, Abstract agent, Polymorphism: constructors, Native methods), §5.1-5.3, §6.2 Objects row; `sdlc/v0/lessons.md`; `tests/acceptance/T09/README.md` (the API contract; never edited by the developer).

## Files
| File | Purpose |
|---|---|
| `src/runtime/ajv.ts` | One shared Ajv 2020 + formats instance; `validatorFor(schema)` cached by schema text; a schema that does not compile gives `undefined` (callers fail closed) |
| `src/runtime/objects.ts` | `ObjectRef`, `NewObjectOptions`, `ObjectError` (+ codes), `chooseConstructor`, `classHash`, `newObject`, name checks (`classNameProblem`, `idProblem`) |
| `src/runtime/classhash.ts` | Byte-for-byte copy of `sdlc/v0/tasks/shared/classhash.ts` (orchestrator, 2026-11-25), shared with T10 so both compute one hash; re-exported from `objects.ts` |
| `src/runtime/natives.ts` | `NativeRegistry` (`register`, `get`, `invoke` with Ajv input/output checks) |
| `src/runtime/index.ts` | Re-exports |
| `tests/unit/runtime-objects.test.ts`, `tests/unit/runtime-natives.test.ts` | Developer unit tests (TDD) |

## Design
- `chooseConstructor`: args must be a plain object. Candidates = constructors whose required names are a subset of the given names and the given names a subset of all params (own keys, so `__proto__` is just an unknown name); then Ajv on `input`. One wins; zero gives `no-constructor-match`, more gives `ambiguous-constructor`. `factory` (any string, matched exactly against `name`, unnamed ctors never match) skips the choice; a name-set or Ajv failure gives `bad-args`.
- `newObject` order (every refusal before any write): class name and chain (`bad-class`: ASCII ID, not a Windows device name, `chain` non-empty ASCII IDs ending in the class name, `package` a non-empty string, fail closed), abstract (`abstract`: `abstract`, `!instantiable`, or any abstract vtable entry), id (`bad-id`, allowlist `[A-Za-z0-9_-][A-Za-z0-9_.-]*`, at most 64, no trailing dot, no device name with or without extension), state paths (`bad-state-path`: compiler's `statePathProblem`, access in the three dirs, case-folded clash between two files or a file and a folder), constructor choice, then `exists`.
- Exists and races: list `.agents/<Class>/` and compare ids ignoring case; then a non-recursive `mkdir` of the instance dir (EEXIST = `exists`), so of two concurrent calls only one creates it. After `mkdir`, the parent is listed again; if another case variant appeared (case-sensitive file systems), ours is removed and `exists` raised (fail closed).
- Generated id: `o-` + 16 random hex chars, retried on a clash.
- Layout: `public/ protected/ private/`, then state templates (written with flag `wx`): `init` string = file text, other `init` = JSON; `markdown`/`text` without init = empty file; doc fields (schema `x-vision-ref` equal to the field type, or a non-text field at a `.md` path) = `---\n---\n` frontmatter skeleton; other (struct/list/number) fields without `init` are not created.
- `object.json` = `{ class, id, package, classChain, ctor, args, sessionId: null, classHash, createdAt }` (args deep-copied), written before the constructor call. A prompted constructor runs once via `runner.call({ objectDir, className, method: "init", args, allowApiKey? })`; success saves `sessionId` in `object.json`; a non-success subtype, a missing session id or a throw raises `constructor-failed` and `object.json` records `failed` (the dir is kept for inspection).
- `classHash` = SHA-256 hex of the IR as JSON with sorted keys, from the shared `classhash.ts` (orchestrator note: T10 checks the same hash before resume, so T09 does not write its own algorithm).
- Natives: `register` refuses duplicates (`duplicate-native`); `invoke` reads `methods[method]` with an own-property check (`not-native` when missing or not native), finds the impl under `definedIn` (`missing-native`), Ajv-checks args (`bad-args`, impl not called) and the result (`contract-violation`).
- No git, Bash or network in `src/runtime/`.

## Order
1. Commit this plan.
2. Commit failing unit tests.
3. Implement until unit and acceptance tests pass; build, lint, test; commit.

## Risks
- `package: ""` (compiled with no package line and no root) is refused as `bad-class`; later tasks must compile with a package.
- Case-variant race on case-sensitive file systems may fail both calls (fail closed, never two objects).
- A junction planted at `.agents/<Class>` would redirect writes; the guard keeps agents out of `.agents/`, and T10 re-checks paths. Not re-checked here.
- Segment length (over 255) is not checked here; Windows refuses the write (fails closed).

- The shared `classhash.ts` builds its sorted copy with `out[key] = ..`, so an IR key named `__proto__` would be dropped from the hash; the compiler and Ajv refuse that name today.

## Proof
`npm run build`, `npm run lint`, `npm test` all green; `tests/acceptance/T09/*` pass unchanged.

## MCPs used
None.
