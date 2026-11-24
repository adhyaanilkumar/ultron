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
- **Stack cost per nesting level.** The first grammar (one rule per precedence level, `Expr: Or`, a separate `Primary`) made 62 nested `new X(a: ...)` overflow the stack on a cold parse in vitest (T02 limits test: "Internal parser failure"). Measured with `node --stack-size`: the old T02 grammar needed about 700-800 KB for that input, the first T18 grammar more than the default 984 KB. Fix: `Expr` inlines the head of every level (`not` / `-` / `Postfix`) and runs the operator loops high to low (compare, `and`, `or`), so a plain operand is `Expr` then `Postfix` (Primary alternatives inlined, `'(' Expr ')'` among them). Per level of `new`: 5 rule calls (T02: 7). Now 62 nested `new` parses cold at 700 KB; 62 parens at 500 KB. `And`, `Not`, `Compare`, `Neg` remain for right operands; `CompareOp` names the six comparison operators; `Primary`, `Or` and `Paren` rules are gone (parens are transparent, no wrapper).
- **`not` runs** count toward MAX_NESTING in `parse.ts` (`Not` recurses once per `not`). A level's open `not`s end at `and`, `or`, `,`, `=`, `=>`, `:`, a statement keyword, `{`, or the level's closer. The diagnostic message now names `'not'`.
- **`to` is a soft keyword** (coordinator, from T04: `Edge { to: ... }`): `'to'` appended to the `Name` alternatives, same form as T04's branch. Unit tests: a field and a param named `to`; `bind Gate to HumanGate` still parses.
- **Spec §3.2** (the one allowed spec edit): heading now "Grammar (Langium; synced with `src/language/vision.langium`, T18)"; the block is the real grammar minus its file header; Notes list the expression rules, the nesting limit and the T02 departures.
- **Acceptance test issue (not edited):** `specGrammarBlock()` in `tests/acceptance/T18/expressions.test.ts` ends the §3.2 section at `rest.slice(1).search(/^##+ /m)`, but `rest.slice(1)` starts with `## 3.2 ...`, so the match is at 0 and the section is just `#`. The three spec-sync tests ("every rule ... is defined", "no rule that vision.langium lacks", "names the new operators") cannot pass for any spec text. With the section search starting after the heading line, the block matches: 69 rules, none missing, none stale, all nine operators present (checked with a scratch script).
- **Flaky (rerun passes):** T01 `scaffold.test.ts` build/lint tests and T02 `build.test.ts` build test fail now and then: they run `npm run build` (which rewrites `src/language/generated/` and `dist/`) while other suites import the generated parser. Recorded in lessons.md.

## Round 2 (tester: 65 flat `not a` statements gave a false "Nesting too deep")
- Cause: a level's `not`s stayed open until a token from a fixed list (`and`, `or`, `,`, statement keywords ...), so `not a` newline `not a` summed across expression statements (no keyword between them).
- Fix (`parse.ts`): a `not` run is contiguous. Consecutive `not`s count, also through `(` and `[` (`not (not [a])` nests); any other token at that level ends the run (the fixed `NOT_ENDS` list is gone); `{` and the level's closer end it as before. Real nesting (`not` chains, brackets, `else if`) still counts.
- Unit tests: 200 flat `not a` statements, mixed `not a.b < c` / `(not a)` statements and a 200-item list of `not a` parse clean; 40 nested `not [` still hit the limit.
