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
- `package` = the module's `package` line, else `options.package`, else (with `options.root`) the file's directory relative to `root` with "/" separators ("." at the root; a file outside root is an error), else `""` with a `no-package` warning. Relative, so the build holds no absolute path; "/" keeps it distinct from a dotted `package` line. Case is kept (T03's checker case-folds absolute dirs on Windows; the runtime should compare the same way).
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

## Round 2 (tester's round-1 verification, 3bd0f88)
| Finding | Fix |
|---|---|
| `Foo` and `foo` overwrite each other's build files on Windows | `class-name-clash` error; `writeBuild` throws before writing anything when names clash by case |
| Duplicate class silently dropped | `duplicate-class` error (the first declaration is used) |
| Concrete class with an inherited abstract method marked instantiable | `instantiable: false`, `missing-implementation` error, no contract or card |
| State `at` climbing out or absolute | `statePathProblem`: refuses empty, `\`, `:` (drives), leading `/`, empty / `.` / `..` segments; `bad-state-path` error and the default path is used |
| Child IR aliased parent objects | `build` works on a `structuredClone` of the parent IR |
| Empty default package | `root` option (above); empty only with a warning |

## Round 3 (tester's round-2 verification, c56a187)
| Finding | Fix |
|---|---|
| Windows-unsafe or unaddressable `at` paths (trailing dot/space, device names, `%`, spaces, control chars) | Allowlist: every segment matches `^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$` (a subset of T04's REF_PATTERN segment) and its part before the first dot is not `CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9` (any case). The default `<name>.md/.json` path obeys the same rule. The `at` source text may not contain a backslash, because the parser turns escapes like `\u0001` into plain letters. |
| Two state fields mapping to one file | After the class's state list is built (inherited fields first), `state-path-clash` when two fields in the same access dir have the same path ignoring case, or one's file is a folder on the other's path. Reported only for fields declared in the class itself, so a parent's clash is reported once, on the parent. |
