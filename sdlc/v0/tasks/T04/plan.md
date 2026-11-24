# plan.md — T04 Datatypes → JSON Schema
Task: T04 (wave 3), round 1. Branch `v0/T04-schemas` (worktree `C:\git\.ultron-work\v0-T04`), based on the tester's commit 7b9adc0. Author: Developer subagent, 2026-11-25.
Reads: `sdlc/v0/tasks.md` T04, `sdlc/v0/spec.md` §3.2, §3.3, §8; `src/language/` (generated AST); tester's `tests/acceptance/T04/` (never edited by the developer); Claude structured-outputs docs (checked 2026-11-25).

## Files
| File | Purpose |
|---|---|
| `src/compiler/schema.ts` | `compileSchemas(module, {mode})` → `{types, docs, diagnostics}`; `typeRefSchema(ref, module, {mode})`; types `JsonSchema`, `SchemaMode`, `SchemaDiagnostic`, `SchemaSet`, error class `SchemaError` |
| `tests/unit/schema.test.ts` | developer unit tests (TDD) |
| `package.json` | `ajv`, `ajv-formats` as direct dependencies (npm) |

## Mapping (spec §3.3)
| Vision | validate mode | output mode (structured-output subset) |
|---|---|---|
| `text`, `code` | `{type: string}` | same |
| `markdown` | `{type: string, contentMediaType: "text/markdown"}` | `{type: string}`, hint in `description` |
| `number`, `bool` | `number`, `boolean` | same |
| `signal` | closed `{value: boolean, confidence: number, minimum 0, maximum 1}` | same shape, no bounds; "0..1" in `description` |
| `embedding`, `uri` | `{type: string, format: uri}` | same |
| `blob<"m">` | `{type: string, format: uri, contentMediaType: m}` | no `contentMediaType`; mime in `description` |
| `ref<T>` | `{type: string, pattern: ^vis://Class/id/(public\|protected\|private)/path$, x-vision-ref: T}` | same pattern (simple regex, no lookaround); `T` in `description` |
| `enum X` | `{enum: [...]}` | same |
| `type X` | closed object, inlined at every use (no `$ref`) | same |
| `doc X` as a value | a `ref<X>` string (a doc is a file, §3.3) | same |
| agent / interface as a value | `{type: string}` object handle, `x-vision-handle: Name` | handle in `description` |
| `T[]` | `{type: array, items: T}` | same |
| `doc X {…}` | closed frontmatter object (fields only, `body` excluded) under `docs` | same |
- `///` → `description`; field defaults → `default`, checked with Ajv against the field schema.
- Top-level schemas carry `$schema` 2020-12 in validate mode; output mode leaves it out (not in the documented keyword list).
- Named types are inlined; recursion through `named` refs is detected by DFS and reported (`ref<T>` is a string, so not recursion).

## Problems
`compileSchemas` never throws for a bad declaration: it adds a diagnostic (`unknown-type`, `recursive-type`, `bad-default`, `invalid-dependency`) naming the declaration and omits that declaration; other declarations still compile. `typeRefSchema` throws `SchemaError` with the same message. Unknown names in agent/method signatures are not checked by `compileSchemas` (that is T03 and the IR compiler, T05).

## Order
1. Commit this plan.
2. Commit failing unit tests (`tests/unit/schema.test.ts`) and the dependency change.
3. Implement `src/compiler/schema.ts` until unit + acceptance tests pass.
4. lessons.md row; build, lint, test; commit.

## Risks
- Parallel T18 changes expression grammar; T04 only reads `TypeRef`, `Field`, `Enum`, `TypeDecl`, `DocDecl` and `Literal`. Unknown literal node kinds give `bad-default`, never a crash.
- Cross-references are not linked by `parseString`; names resolve by `$refText` within the module only (imports are T03/T05).
- Ajv strict mode rejects unknown keywords; vendor keywords use the `x-` prefix (the tests register them).

## Proof
`npm run build`, `npm run lint`, `npm test` all green; `tests/acceptance/T04/*` pass unchanged.

## MCPs used
WebFetch of platform.claude.com structured-outputs docs (keyword limits, regex support). No other MCP.

## Changes made during build
- A declaration stops at its first problem, so it gets exactly one diagnostic.
- Default checks compile the field's validate-mode schema with a module-level Ajv (`strict: false`) and remove it from Ajv's cache afterwards.
- Output-mode hints (markdown, embedding, blob mime, signal bounds, ref target, handles) live in `description`; a field's `///` text comes first, the primitive's hint follows in parentheses.

## Deviation: one grammar change (orchestrator decision, round 1)
- Acceptance test `T04 closed type objects > graph shape` failed at parse time: its `Edge` type has a field named `to`, a hard keyword (`bind I to C`) outside T02's soft-keyword `Name` list.
- Orchestrator allowed one minimal change: `'to'` added to the `Name` rule in `src/language/vision.langium` (nothing else; T18 owns the rest of the grammar and the orchestrator resolves the merge). `bind I to C` still parses (Bind uses the `'to'` keyword directly).
- Unit test `tests/unit/parse-soft-to.test.ts`: a field named `to` parses; `bind Gate to HumanGate` plus `let to = 1` parse.
