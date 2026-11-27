# plan.md: T30 the output schema sent to the real CLI is one it accepts
Task: T30 (bug). Branch `v0/T30-cli-schema` (worktree `C:/git/.ultron-work/v0-T30`), from `v0-lang` at 720950e plus the tester's commit 86bfb9b. Author: Developer subagent (Opus 5.5, effort high), round 1, 2026-11-27.
Reads: `CLAUDE.md`; `sdlc/v0/tasks.md` T30; `tests/acceptance/T30/` (the tester's contract and the measured rule, never edited here); `src/compiler/schema.ts`, `classes.ts`, `program.ts`; `src/session/options.ts`, `manager.ts`, `sdk-driver.ts`, `fake-driver.ts`, `contracts.ts`, `types.ts`; `src/runtime/ajv.ts`.

## Cause
The compiler emits each method's output as a standalone JSON Schema 2020-12 document (`$schema` 2020-12, `x-ultron-ref` / `x-ultron-handle` annotations, any root type). That exact object went to `options.outputFormat.schema` (`buildOptions`), which the SDK hands to the CLI as `--json-schema`. The CLI validates it with Ajv 8 (draft-07, strict), so it refuses the 2020-12 dialect URI and every unknown keyword, and the API behind it takes only object roots. The offline fake driver never looked at the schema, so nothing caught it.

## The model: the compiled schema is the contract; the CLI gets a derived copy
The compiled schema stays the single source of truth: the IR, `contract.json` and `card.json` keep `$schema` 2020-12 and `x-ultron-*`, and the runtime validates the method's result against it with its 2020-12 Ajv exactly as before. What crosses the SDK boundary is a **CLI view** built from it, fresh on every request, never by mutating it:

`cliOutputSchema(compiled)` in a new `src/session/cli-schema.ts`:
1. Walks the compiled schema by its schema positions only (`properties/*`, `items`, `additionalProperties` when an object, `$defs/*`), building new objects (`put`, so odd names stay own data properties). The input is never written to (it may be frozen).
2. Keeps only the measured keywords (`CLI_KEYWORDS`: type properties required additionalProperties description items enum const pattern format contentMediaType minimum maximum default $defs $ref); `format` only when it is `uri`. Every other keyword is dropped at any depth: `$schema` (R1: absent is accepted), `x-ultron-ref`, `x-ultron-handle`, and anything a later compiler change might add. Values of `enum`, `const`, `default`, `required` are deep copies.
3. A dropped `x-ultron-ref` / `x-ultron-handle` becomes a `description` hint when the node has none (`ref<Note>: a ult://<Class>/<id>/<access>/<path> URI.`, `Handle of a Probe object.`), the same text the compiler's output mode uses.
4. Every `$defs` entry, at any depth, is hoisted to one root `$defs` (sorted by name, first one wins on a clash); `$ref`s stay `#/$defs/<Name>`.
5. Root: when the compiled root is `type: "object"` it is sent as is (minus the dropped keywords). Otherwise (bool, number, text, list, enum, ref, handle, or no type) it is wrapped: `{type: "object", properties: {value: <converted root>}, required: ["value"], additionalProperties: false, $defs}` (R3). The wrapper key is `CLI_WRAPPER_KEY = "value"`.

The conversion is idempotent (a converted schema converts to itself: object root, nothing left to drop), so a schema is never wrapped twice.

`cliWrapperKey(compiled)`: `"value"` when the root is wrapped, undefined otherwise (the same test as step 5).

`unwrapOutput(structured, key)`: when `key` is set and the answer is a plain object whose only own key is `key`, returns that property's value; otherwise returns the answer unchanged. Unwrapping is unambiguous: only non-object roots are wrapped, so a valid raw result is never an object. A non-wrapping driver (FakeDriver fixtures, scripted test drivers) that returns the raw value keeps working; a malformed wrapper (`{}`, `{value, extra}`) is passed on unchanged and then fails the compiled schema (an object is not a bool / list / string), so it is repaired and refused exactly like any other wrong output.

## Where each rule is enforced
| Rule | Where |
|---|---|
| R1 no 2020-12 `$schema` | `cliOutputSchema` drops `$schema` at every depth |
| R2 measured keywords only | `cliOutputSchema` allowlist (`CLI_KEYWORDS`, `CLI_FORMATS`), applied at every schema position |
| R3 object root, one required closed wrapper, root `$defs` | `cliOutputSchema` root wrap and `$defs` hoist |
| R4 correct / wrong told apart | the CLI view keeps every validating keyword the CLI accepts; the manager unwraps the answer and validates it with the unchanged compiled 2020-12 schema (`contractProblems`), then `checkDocRef` reads `x-ultron-ref` from the compiled schema |

## Wiring
- `src/session/options.ts` `buildOptions`: `options.outputFormat = { type: "json_schema", schema: cliOutputSchema(x.output) }`. `x.output` stays the compiled schema; constructors still pass none, so no `outputFormat`.
- `src/session/manager.ts` `run()`: after each request, when `cliWrapperKey(method.output)` is set, `r.structured` is replaced by `unwrapOutput(...)` (on a copy of the result) before `contractProblems`; the program, the journal and the repair prompt see the raw value and the unchanged error lines.
- `SdkDriver` and `FakeDriver` are unchanged (T06: options pass through unchanged).

## Files
| File | Change |
|---|---|
| `src/session/cli-schema.ts` | new: `CLI_KEYWORDS`, `CLI_FORMATS`, `CLI_WRAPPER_KEY`, `cliOutputSchema`, `cliWrapperKey`, `unwrapOutput` |
| `src/session/options.ts` | `outputFormat.schema` is `cliOutputSchema(x.output)` |
| `src/session/manager.ts` | unwrap before the contract check |
| `src/session/index.ts` | export the new functions |
| `tests/unit/session/cli-schema.test.ts` | developer unit tests (TDD): `$schema` and `x-ultron-*` stripping at any depth, unknown keywords and formats, root wrap and its inverse, `$defs` hoisting, no mutation (frozen input), idempotence, unwrap cases, every example method's view under an Ajv draft-07 strict model |

## Order
1. Commit this plan.
2. Commit failing unit tests (`tests/unit/session/cli-schema.test.ts`).
3. Commit the fix; update this plan in the same commit if the code departs from it.

## Proof
`npm run build`, `npm run lint`, and the allowed vitest run (T30 plus T04, T05, T06, T09, T10, T11, T14, T16, T17, T26, T28, T29 acceptance and all unit tests). No live call (the orchestrator does the one live proof).

## Risks
- Dropping a keyword the CLI refuses also drops its constraint on the CLI side; the runtime still validates the full compiled schema and repairs, so nothing wrong gets through, it only costs a repair. Today the compiler emits no such keyword besides `$schema` and `x-ultron-*`.
- A `format` other than `uri` is dropped (not measured); the runtime still checks it.
- Tolerant unwrap: a hand-built output schema with no root `type` is wrapped, and a raw answer that is exactly `{value: x}` would be read as `x`. Compiled schemas always carry a root type.
- `$defs` name clashes while hoisting keep the first entry; the compiler names definitions after unique declarations, so clashes do not occur in compiled schemas.
- The `$ref` + sibling keywords (`description`, `default`) the compiler writes on fields of a named type: draft-07 Ajv 8 accepts them (measured #6 had `$ref` items).

## MCPs used
None.
