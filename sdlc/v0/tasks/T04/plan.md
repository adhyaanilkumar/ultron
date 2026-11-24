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

## Round 2 (tester round-1 verify, commit 8c2bfa9)
1. **Size blow-up.** Inlining every use of a named type was 2^depth for diamond chains (depth 30 hung Vitest). Now each `type` declaration is built once and emitted once under the top-level `$defs`, referenced with local `#/$defs/<Name>` refs; `$defs` holds only the transitive closure, sorted. A root that is a bare named type is inlined at the root. Enums, docs-as-values and handles stay inline (constant size). Output mode uses the same `$defs`/`$ref`: the Claude structured-outputs docs (checked 2026-11-25) list `$ref`, `$defs` and `definitions` as supported (no external refs, no recursion), so no size cap was needed. Recursion is still a `recursive-type` diagnostic. A field's `///` text sits beside its `$ref` as `description`.
2. **ref<T> escapes.** `REF_PATTERN` now builds the path from segments that are never empty, `.` or `..`, and contain no `/`, `\`, `%` or whitespace (so no percent-encoded dots either). Class is `Name(.Name)*`; id starts with a non-dot. No lookaround: a segment starts with a non-dot, or is a dot plus a non-dot, or two dots plus at least one more character (`...`, `..x` are ordinary names). Same pattern in both modes.
3. **`__proto__`.** Record writes (`properties`, `$defs`, `types`, `docs`) use `Object.defineProperty`, so names such as `prototype`, `toString`, `valueOf` are own properties. A field or declaration named `__proto__` gets a new `reserved-name` diagnostic: Ajv 8's `additionalProperties` check rejects a declared `__proto__` property even when the data is valid, and the runtime would risk prototype pollution reading such frontmatter. The tester's test accepts "kept or reported". `constructor` is a hard grammar keyword, so it cannot name a field or type at all (unit test pins the parse error).

## Round 3 (tester round-2 verify, commit 86c07ae)
- **Bug:** round 2 found the `$defs` to emit by walking the emitted JSON and skipping the keys `default`/`const`/`enum`. Those keys are also legal field names inside `properties`, so `type T { default: In }` lost `In` from `$defs` and Ajv could not resolve the `$ref`.
- **Fix:** dependencies now come from the type graph. While a `type` definition (or a doc, or a `typeRefSchema` root) is built, `named()` records each `type` it turns into a `$ref` in the current collecting set (`withDeps`); `deps` maps every built `type` to its direct dependencies. `top(schema, deps)` takes the transitive closure over that map. The emitted JSON is never walked for `$ref`s any more (`refsIn` removed). Field defaults are checked against a standalone schema built the same way.
- **Unit tests:** every type and doc schema in both modes, and a `typeRefSchema` list root, have only resolvable `$ref`s and compile in strict Ajv, over 22 field names that are JSON Schema keywords (`default`, `const`, `examples`, `type`, `items`, `properties`, `required`, `patternProperties`, `definitions`, `anyOf`, `description`, …), nested and in lists. `enum` and `ref` are hard Vision keywords and `$ref` is not an identifier, so none of these can be field names.
