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
| `langium-config.json` | `importExtension: ".js"` (NodeNext ESM) |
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
(Filled in during build.)
