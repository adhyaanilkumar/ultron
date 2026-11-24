# plan.md — T18 Expressions + spec grammar sync
Task: T18 (wave 3), round 1. Branch `v0/T18-expressions` (worktree `C:\git\.ultron-work\v0-T18`), based on the tester's commit e6bf1cd. Author: Developer subagent, 2026-11-25.
Reads: `sdlc/v0/tasks.md` T18, `sdlc/v0/spec.md` decision 23 and §3.2, `sdlc/v0/tasks/T02/plan.md` (grammar departures), tester's `tests/acceptance/T18/expressions.test.ts` (never edited by the developer).

## Files
| File | Purpose |
|---|---|
| `src/language/vision.langium` | expression rules: `Or`, `And`, `Not`, `Compare`, `Neg`, `Paren`; `and`/`or`/`not` become reserved keywords |
| `src/language/parse.ts` | nesting pre-count also counts runs of `not` (the `Not` rule recurses); message names `not` |
| `tests/unit/expressions.test.ts` | developer unit tests (TDD): AST shape, precedence, errors, `not` run limit |
| `sdlc/v0/spec.md` | §3.2 grammar block replaced by the real grammar; notes list the departures (the one spec edit T18 may make) |
| `sdlc/v0/lessons.md` | one row for this run |

## Grammar (decision 23)
Precedence low to high: `or`, `and`, `not`, comparisons (`== != < <= > >=`, one level), unary minus, member/call.
- `Or`/`And`/`Compare`: `X ({infer Binary.left=current} op=… right=X)*`, so chains are loops (left-associative, no recursion per operator).
- `Not`: `{infer Unary} op='not' operand=Not | Compare` (stacks: `not not a` is allowed).
- `Neg`: `{infer Unary} op='-' operand=Postfix | Postfix`: does not stack, so `--1` is a syntax error. `-1` is `Unary{-, NumberLit 1}`.
- `Paren infers Expr: '(' Expr ')'` in `Primary`: transparent (no wrapper node).
- Langium 4 `infix` rules were considered and not used: they name the operator property `operator` and the node type after the rule, while T02 already ships `Binary {op}` (departure 6) and the tests read `op`.

## Order
1. Commit this plan.
2. Commit failing unit tests.
3. Grammar + `parse.ts`; iterate until unit + acceptance tests pass.
4. Spec §3.2 sync; lessons.md; build, lint, test; commit.

## Risks
- Stray `not` / `a and` / `or a` were silent (each word an expression statement). Making `and`, `or`, `not` real keywords (not soft `Name`s) means they can never be a variable or start a bad statement. No example uses them as names.
- Parens bring back departure 4's worry (`s.summarize(file)` re-parsed as `s.summarize` + `(file)`). LL(3) commits to `Call` on `. Name (`, so the error stays at `file`; the tester's regression test checks it.
- Deeper recursion per paren level (about 9 rule calls); 64 levels is still far below the stack limit.
- `not not … a` recurses once per `not` with no bracket, so the pre-count must count `not` runs or 5000 of them overflow (caught, but as "Internal parser failure").
- `-` next to `->`: the lexer takes the longest keyword, so `a<-1` lexes as `<`, `-`, `1`.

## Proof
`npm run build`, `npm run lint`, `npm test` all green; `tests/acceptance/T18/*` and earlier acceptance suites pass unchanged.

## MCPs used
None planned (Langium sources in `node_modules` are enough).

## Changes made during build
