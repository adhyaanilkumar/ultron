# plan.md — T03 Checker
Task: T03 (wave 4), round 1. Branch `v0/T03-checker` (worktree `C:\git\.ultron-work\v0-T03`), based on the tester's commit e0dd6e7. Author: Developer subagent, 2026-11-25.
Reads: `sdlc/v0/tasks.md` T03, `sdlc/v0/spec.md` §3, §4, §5.1, decisions 19-28, `sdlc/v0/tasks/T02/plan.md` and `T18/plan.md` (grammar departures), `src/language/`, tester's `tests/acceptance/T03/check.test.ts` and fixtures (never edited by the developer).

## Files
| File | Purpose |
|---|---|
| `src/checker/index.ts` | public API: `check(ast, {path, stdDir}) -> Diagnostic[]` (sync, never throws), `checkFile(file, {stdDir})` (parse errors as code `syntax`), types `Diagnostic`, `CheckOptions` |
| `src/checker/modules.ts` | import graph: resolve `std/...` against `stdDir`, others relative to the importing file; implicit prelude `<stdDir>/core.vis`; package of each file (explicit `package`, else its directory); cycle-safe; imported files' syntax errors become `syntax` diagnostics with `file` set |
| `src/checker/rules.ts` | the rules over the AST (names, types, inheritance, overloads, match, Bash, access) |
| `src/checker/pos.ts` | positions from the CST: property, keyword, reference (`$refNode`) and node starts (1-based) |
| `src/language/vision.langium` | **deviation (orchestrator ruling):** `'escalate'` added to the soft-keyword `Name` rule so `Escalator.escalate(e)` can be declared; `try … escalate (e) to x` keeps working |
| `tests/unit/checker.test.ts` | developer unit tests (TDD) |
| `tests/unit/parse-soft-escalate.test.ts` | unit test for the grammar deviation (method named `escalate`; `try … escalate` still parses) |

## Design
- Plain TypeScript over the AST (no Langium validators, no linker): cross-references are read by `$refText` and resolved by the checker's own scope (own decls shadow imported ones; imports are transitive; the prelude is always in scope). `.ref` is never touched.
- Types: primitive, named decl (enum/type/doc/interface/agent), `ref<T>`, list, unknown. Only decidable kinds (number, bool, string family, enum) can give `type-mismatch`; anything unknown is silent (no cascades).
- Bare names resolve to locals (let, params, `for` items, `fn` params), then `lastError`/`round` inside a `try` body, the `escalate (e)` name inside its handler, state fields and params inside `ensures`, then enum values.
- Inheritance walks the `extends` chain with a visited set (cycles terminate). Effective method table root to leaf; interfaces collected over the chain and super-interfaces.
- Access (decision 19): a program reading `o.f` where `f` is private state is denied; protected state is readable only from the same package.
- Every diagnostic points at the token the tester's contract names; one diagnostic per fault, no cascades.
- `check` wraps everything in try/catch and returns an `internal` diagnostic rather than throwing; every AST property access tolerates missing values (recovered partial ASTs).

## Order
1. Commit this plan.
2. Commit failing unit tests (checker + grammar soft keyword).
3. Grammar change + regenerate; checker modules; iterate until unit and T03 acceptance tests pass.
4. lessons.md row; build, lint, test; commit.

## Risks
- Adding `escalate` to `Name` could create an LL(3) ambiguity after a `try` block; the unit test covers both uses, and all earlier grammar tests must stay green.
- Re-parsing imported files on every `check()` call (the robustness test checks every line-prefix of each example): imported files are cached by path, mtime and size.
- Positions: doc comments are part of a node's CST, so names are found by property, not by node start.

## Proof
`npm run build`, `npm run lint`, `npm test` all green; `tests/acceptance/T03/check.test.ts` and earlier suites pass unchanged.

## MCPs used
None planned.
