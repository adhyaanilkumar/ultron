# plan.md — T05 Class and program IR compiler
Task: T05 (wave 4), round 1. Branch `v0/T05-ir-compiler` (worktree `C:\git\.ultron-work\v0-T05`), based on the tester's commit 72df36c. Author: Developer subagent, 2026-11-25.
Reads: `sdlc/v0/tasks.md` T05, `sdlc/v0/spec.md` §2, §3, §4, §5.1-5.2; `src/language/` (parse API, T18 expression AST); `src/compiler/schema.ts` (T04); tester's `tests/acceptance/T05/` (never edited by the developer).

## Files
| File | Purpose |
|---|---|
| `src/compiler/ir.ts` | IR types and Zod schemas: `ClassIRSchema`, `MethodIRSchema`, `ProgramIRSchema`, `ExprIR`, `StmtIR` |
| `src/compiler/program.ts` | AST statements/expressions → `StmtIR` / `ExprIR`; desugars `await approval(s, by: g, ask: q)` → `g.approve(subject: s, ask: q)` |
| `src/compiler/classes.ts` | AST agents → `ClassIR`: inheritance chain, prompt chain, tools (child list wins, else inherited), skills/mcps/hooks union (parent first, no duplicates), state merge, constructors, vtable |
| `src/compiler/contract.ts` | `contract.json` and A2A `card.json` per concrete class |
| `src/compiler/index.ts` | `compile(module, options?)`, `writeBuild(root, result)`; re-exports the Zod schemas |
| `tests/unit/compiler.test.ts` | developer unit tests (TDD) |

## Design
- Names resolve by `$refText` within the module (the parser does not link; imports and std are T03/T14).
- Method `input` = closed object of the params (T04 validate-mode schemas, `$defs` hoisted to the root); `output` = `typeRefSchema(result)`.
- State path = `at`, else `<name>.md` for `markdown`/`text`/doc types, `<name>.json` otherwise.
- Vtable order: parent entries first, then the child's new methods; interface methods a class does not declare become abstract entries (`definedIn` = the interface).
- `package` = the module's `package` line, else `options.package`, else `""`. The file directory default (spec §3.1) is left to the CLI/runtime so the build output never depends on absolute paths.
- Contract `errors`: prompt methods may raise `ContractViolation`, `MaxTurns`, `Budget`, `ApiError`, `UsageLimit`, `Stalled`, `GuardViolation`; native methods `ContractViolation`, `Raised`.
- Card: A2A 1.0 fields `name`, `description`, `version`, `capabilities`, `defaultInputModes`/`defaultOutputModes` (`application/json`), `skills` (one per vtable method, with `inputSchema`/`outputSchema` as the Vision extension).
- Constructors: a class with none inherits its parent's; a root class with none gets one implicit no-arg constructor, so the runtime always has a list to choose from.
- IR `if` uses `body` / `else` (Biome forbids a `then` property: thenable objects).
- `compile` never throws: every problem (unknown type, unknown parent, cycle, approval without `by:`) is a diagnostic.
- `writeBuild` writes `JSON.stringify(x, null, 2) + "\n"` (LF, no BOM, insertion-ordered keys built deterministically).

## Order
1. Commit this plan.
2. Commit failing unit tests.
3. Implement until unit and acceptance tests pass; commit the generated snapshot for tester review.
4. Build, lint, test; commit.

## Risks
- Zod recursive types for `ExprIR`/`StmtIR` (`z.lazy`); keep TS types hand-written to avoid inference loops.
- Snapshot size; keep IR free of AST internals (`$container`, `$cstNode`).
- Unknown `$type` expressions or statements give a diagnostic, never a crash.

## Proof
`npm run build`, `npm run lint`, `npm test` all green; `tests/acceptance/T05/*` pass unchanged.

## MCPs used
None planned (A2A card shape taken from the tester's helper notes, checked 2026-11-25).

## Departures found while building (round 1)
- Two acceptance tests fail for test-side reasons (not edited; reported to the tester):
  1. `StyleCritic.review: input is a closed object...`: `find(ast.decls, ...)` walks the Langium AST, whose nodes have enumerable cyclic `$container` / `$cstNode` links, so it overflows the stack before any compiler code runs. The same assertions pass in `tests/unit/compiler.test.ts` with a direct lookup.
  2. `writeBuild writes the build files...`: `listFiles` walks directory entries sorted per directory, so `CriticGate/card.json` comes before `CriticGate.json`, while `expected` is in full-path string order (`.` < `/`). No file layout can satisfy both; the files written are exactly the expected set.
