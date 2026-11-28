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
| `tests/unit/runtime-objects.test.ts`, `tests/unit/runtime-natives.test.ts`, `tests/unit/runtime-objects-round2.test.ts` | Developer unit tests (TDD) |

## Design
- `chooseConstructor`: args must be a plain object. Candidates = constructors whose required names are a subset of the given names and the given names a subset of all params (own keys, so `__proto__` is just an unknown name); then Ajv on `input`. One wins; zero gives `no-constructor-match`, more gives `ambiguous-constructor`. `factory` (any string, matched exactly against `name`, unnamed ctors never match) skips the choice; a name-set or Ajv failure gives `bad-args`.
- `newObject` order (every refusal before any write): class name and chain (`bad-class`: ASCII ID, not a Windows device name, `chain` non-empty ASCII IDs ending in the class name, `package` a non-empty string, fail closed), abstract (`abstract`: `abstract`, `!instantiable`, or any abstract vtable entry), id (`bad-id`, allowlist `[A-Za-z0-9_-][A-Za-z0-9_.-]*`, at most 64, no trailing dot, no device name with or without extension), state paths (`bad-state-path`: compiler's `statePathProblem`, access in the three dirs, case-folded clash between two files or a file and a folder), constructor choice, then `exists`.
- Round 2 (tester's `round1-verify.test.ts`, spec decision 29):
  - Links: the root is realpath'd; `.agents`, `.agents/<Class>`, `.failed` and the instance dir must be real folders (no link or junction, `lstat`) whose `canonical()` key (T07 `guard/paths.ts`) equals the same path under the real root, before and after `mkdir`; otherwise `unsafe-dir` (new code). `ObjectRef.dir` stays under the root as given.
  - Failed id reuse: a folder matching the id (ignoring case) whose `object.json` (a real file) has `failed` is moved to `.agents/<Class>/.failed/<name>-<yyyymmddThhmmssZ>-<4 hex>/`, then a fresh object is built. Any other folder (no or unreadable `object.json`, a link) raises `exists`.
  - The claim step holds a lock dir `.agents/<Class>/.lock-<id lower case>` (atomic `mkdir`), so concurrent `new` calls on one id, case variants included, cannot both pass, and a retry cannot move another call's fresh object. This replaced the round-1 relist-after-mkdir check.
  - Non-finite numbers (NaN, Infinity) anywhere in args are refused (`no-constructor-match`, or `bad-args` for a named factory); the native registry refuses them in args (`bad-args`) and results (`contract-violation`).
  - Two constructors with one factory name: `new C.f(..)` raises `ambiguous-constructor`.
  - `classhash.ts` re-copied byte for byte (null-prototype copy keeps `__proto__` keys).
- Exists and races (round 1, see round 2): list `.agents/<Class>/` and compare ids ignoring case; then a non-recursive `mkdir` of the instance dir (EEXIST = `exists`), so of two concurrent calls only one creates it. After `mkdir`, the parent is listed again; if another case variant appeared (case-sensitive file systems), ours is removed and `exists` raised (fail closed).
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
- Case-variant ids racing on a case-sensitive folder share one lock, so at most one object is made.
- A process killed while holding `.lock-<id>` leaves that id refused with `exists` (the message names the lock dir) until someone removes it. `.failed/` and `.lock-*` sit next to object folders; T07/T10 listings must skip dot-names (ids never start with a dot).
- The link check runs before and after each `mkdir`; a link swapped in between (a live attacker in `.agents/`) is a remaining TOCTOU window. Agents cannot write `.agents/` (guard).
- Segment length (over 255) is not checked here; Windows refuses the write (fails closed).

## Proof
`npm run build`, `npm run lint`, `npm test` all green; `tests/acceptance/T09/*` pass unchanged.

## MCPs used
None.
