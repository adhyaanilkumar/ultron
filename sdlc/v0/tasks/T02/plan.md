# plan.md — T02 Grammar + parser
Task: T02 (wave 2), round 1. Branch `v0/T02-grammar` (worktree `C:\git\.ultron-work\v0-T02`), based on the tester's commit ed243b9. Author: Developer subagent, 2026-11-25.
Reads: `sdlc/v0/tasks.md` T02, `sdlc/v0/spec.md` §3.1–3.6, §5.6, §6.2; tester's `tests/acceptance/T02/` (never edited by the developer).

## Files
| File | Purpose |
|---|---|
| `src/language/vision.langium` | the Vision grammar (spec §3.2 plus the departures below); committed |
| `src/language/generated/` | `ast.ts`, `grammar.ts`, `module.ts` from `langium generate`; gitignored (already covered by `generated/` in `.gitignore`) |
| `src/language/vision-module.ts` | core-only Langium services (no language server): generated module + a value converter |
| `src/language/value-converter.ts` | strips `"""` from `PROMPT` (CRLF to LF inside), strips `///` from `DOC_COMMENT` |
| `src/language/parse.ts` | `parse(file) -> Promise<{ast, diagnostics}>`; lexer + parser errors only, 1-based `line`/`column` |
| `langium-config.json` | `importExtension: ".js"` (NodeNext ESM); `chevrotainParserConfig.maxLookahead: 3` (LL(3), departure 9) |
| `package.json` | `build`: `langium generate && tsc -p tsconfig.json` |
| `tests/unit/parse.test.ts` | developer unit tests (TDD), beside the tester's acceptance tests |
| `CLAUDE.md` | Commands: build line now mentions `langium generate` |

## Order
1. Commit this plan.
2. Commit failing unit tests (`tests/unit/parse.test.ts`).
3. Grammar + converter + module + `parse.ts`; iterate until the unit and acceptance tests pass.
4. Update CLAUDE.md, lessons.md; run build, lint, test; commit.

## Risks
- Keyword/identifier clashes (`doc` used as a parameter name). Soft keywords via a `Name` datatype rule.
- `parallel for x in xs (max: 3)`: with free function calls, `xs (max: 3)` reads as a call. Restrict the `for` collection to a variable/member path.
- Parser errors at EOF carry NaN positions; fall back to the previous token's end, else the last line.
- Generated code under `noUncheckedIndexedAccess` / `noImplicitOverride`; lint's `tsc` includes `src/**`.
- Lexer order: `PROMPT` before `STRING`, `DOC_COMMENT` before the hidden `//` comment.

## Proof
`npm run build`, `npm run lint`, `npm test` all green; `tests/acceptance/T02/*` pass unchanged.

## MCPs used
None planned (Langium sources in `node_modules` are enough).

## Grammar departures from spec §3.2
For the spec update after review. The examples in §3.4–3.6 parse unchanged.
1. **Soft keywords** (tester gap 1). `Name returns string` = `ID` or one of `doc type text markdown code number bool signal embedding uri state max rounds approval model tools skills mcps hooks workspace commands maxTurns budget prompt`. Used for field, param, method, fn, state, let, assign, for-item, case, err, named-arg, object-key, enum-value and variable names, so `program Review(doc: ref<Doc>)` parses. Declaration names (`agent X`, `type X`) and type references stay `ID`. Not soft: `body` (clashes with `doc { … body: … }`), statement keywords, modifiers, `constructor`, `at`, `to`, `in`, `true`/`false`.
2. **Free function call** (tester gap 2). `FnCall: fn=Name '(' (args=NamedArgs | positional+=Expr (',' positional+=Expr)*)? ')'`, so `ensures exists(findings)`, `valid(intent)` and `gated(stage: …, out: …, by: …)` parse. Positional args exist only on free calls (receiver calls `x.m(…)` stay named-only); T03 should allow positional args only for the predicates `exists`/`valid`.
3. **`for` collection is a path**: `coll=Path` (a variable plus `.member` steps, no calls). Otherwise `xs (max: 3)` reads as the call `xs(max: 3)`.
4. **No parenthesised expressions**: `'(' Expr ')'` is not in `Primary` (nor in the sketch). Statements need no `;`, so `s.summarize(file)` with a parse failure in the args could otherwise re-parse as `s.summarize` + a statement `(file)`.
5. **Variables are names, not cross-references**: `VarRef: name=Name`, `Assign: target=Name` (sketch: `[Var:ID]`). Resolution is T03's job; the parser reports lexer/parser errors only.
6. **Expression nodes**: `Compare` builds `Binary {left, op ('=='|'!='), right}`; `Access {receiver, member}`; `Call {receiver, method, args}`; literals are `StringLit | PromptLit | NumberLit | BoolLit` (field `value`), plus `ListLit {items}` and `ObjectLit {entries: Entry {name, value}}` (`commands: { test: "…" }`). `Setting.value` is `Literal | ListLit | ObjectLit`.
7. **`If`**: the else branch is `otherwise=(Block | If)` (sketch: `else=`).
8. **Doc comments and values**: `doc=DOC_COMMENT?` on every declaration, field, param, method sig, method, constructor and state; consecutive `///` lines form one token. The value converter strips `///` (plus one space) per line; `PROMPT` drops its `"""` and turns CRLF into LF; `STRING` is single-line.
9. **Lookahead is LL(3)**, not Langium's default ALL(*). ALL(*) chose `Access` over `Call` for `s.summarize(file)` and reported "expecting }" at `(`; LL(k) commits to `Call` on `. Name (` and reports the error at `file`. The grammar builds with no ambiguity warnings.
10. **Numbers**: `DECIMAL` (`2.5`, e.g. `budget`) besides `INT`; `max` and `rounds` stay `INT`.

## Changes made during build
- `parse.ts` also exports `parseString(text, path?)` (no file read). `ParseResult.ast` is typed `Module & Record<string, unknown>` so the acceptance tests' casts to a plain record type-check under `tsc`.
- Parser errors at end of input (Chevrotain position -1) use the end of the previous token; the message says `but found: end of file`.
- `package.json` also gets a `generate` script.
- Round 2 (tester: 1000 unclosed `[` and 300 nested `if` threw `RangeError`, then every later parse failed with "Parser stack is not empty"):
  - `MAX_NESTING = 64` (exported). Before parsing, `parse.ts` lexes the text and counts open `{ [ (` plus `else if` links in the current chain (the grammar nests `If` inside `If`). Deeper input gets one error diagnostic at the offending token ("Nesting too deep: …") and an empty `Module`.
  - The whole parse runs in `try/catch`: any throw becomes an "Internal parser failure" diagnostic at 1:1 and drops the cached services, so the next call builds a fresh parser.
  - A leading UTF-8 BOM is stripped before lexing (line-1 columns unchanged).
  - Unit tests: `tests/unit/parse-robust.test.ts`.
