# plan.md — T08 Doc validator hook
Task: T08 (wave 4, round 1). Branch `v0/T08-doc-validator` from `v0-lang` + tester commit ce0b9a9. Author: Build subagent (developer), 2026-11-25.
Reads: `sdlc/v0/tasks.md` T08, `sdlc/v0/spec.md` §3.3, §4 State row, §6.2 Datatypes row; `src/guard/` (T07/T20); `src/compiler/schema.ts` (T04); acceptance tests `tests/acceptance/T08/` (never edited by the developer).

## SDK shape (installed 0.3.331, per the tester's helpers.ts)
- `Write { file_path, content }`, `Edit { file_path, old_string, new_string, replace_all? }`; `NotebookEdit { notebook_path, ... }`; MultiEdit is not in this SDK but is denied for state files anyway.
- `HookCallbackMatcher.onFailure: "block"` so a throwing hook denies.

## Design
- `createDocValidator({ cwd, stateFiles, journal? })` in `src/guard/docs.ts`, exported from `src/guard/index.ts`. Returns `{ hooks: { PreToolUse: [{ matcher: "Write|Edit|MultiEdit|NotebookEdit", hooks: [hook], onFailure: "block" }] } }`.
- At creation (policy fixed, L8): `cwd` and every state path go through the guard's `canonical()` (realpath + case fold on Windows) into a `Map<key, {kind, validate}>`; each schema is compiled once with Ajv 2020 (`allErrors`, ajv-formats). A schema Ajv cannot compile, or a path that cannot be canonicalised, makes the factory throw.
- Hook: target path = `canonical(cwd, file_path)` (the session cwd from ctx, not the hook input). Not a state file → `{}`. State file:
  - Write: `content` must be a string → validate it.
  - Edit: read the current file (utf8); `old_string`/`new_string` strings, `replace_all` boolean or absent; empty `old_string`, 0 matches, or >1 match without `replace_all` → deny; replace literally (index/slice, `split`/`join`, never `String.replace` patterns). A CRLF file is matched after LF normalisation as well (Claude Code's Edit does the same).
  - MultiEdit / NotebookEdit / unknown shape → deny.
  - Missing `tool_input` or path on any of these tools → deny (fail closed).
- Doc parse: strip one leading BOM; first line must be `---`; frontmatter ends at the next line that is exactly `---` (CR stripped, lines rejoined with LF so CR never leaks). YAML via `yaml` 2.x `parseDocument` with core schema, `uniqueKeys`, `merge: false`, no custom tags, `strict`; any error or warning denies. A walk over the parsed nodes denies anchors, aliases (so no billion laughs: nothing is expanded), explicit non-core tags, non-scalar keys, keys that stringify the same, `<<` and `__proto__`. Top level must be a mapping.
- JSON parse: `JSON.parse` for syntax, plus a small token scan that denies duplicate keys (after unescaping) and `__proto__`.
- Validate with Ajv; deny reason lists up to 10 errors as `<instancePath or /> <message>` plus the extra property's name for `additionalProperties`.
- Journal: one entry (`allow`/`deny`, reason, path) for each state-file decision. The decision is wrapped in try/catch (internal error → deny); a throwing journal throws out of the hook and `onFailure: "block"` denies.

## Files
| File | Purpose |
|---|---|
| `src/guard/docs.ts` | validator factory, hook, Edit application |
| `src/guard/docparse.ts` | frontmatter split, safe YAML, JSON with duplicate-key check |
| `src/guard/index.ts` | re-export `createDocValidator` and types |
| `tests/unit/guard-docparse.test.ts`, `tests/unit/guard-docs.test.ts` | developer unit tests (TDD, written first) |

## Order
1. Commit this plan.
2. Unit tests (failing), commit.
3. Implement until unit + T08 acceptance tests pass.
4. build, lint, test; lessons.md; commit.

## Risks
- Hard links to a state file under another name are not detected (realpath does not merge them); the path guard limits where an agent can write.
- Claude Code's Edit also normalises curly quotes; we do not, so such an Edit is denied as "not found" (safe, the agent retries).
- Rejecting all anchors/aliases and explicit tags is stricter than YAML allows; docs never need them.
- Read-then-validate is racy against a concurrent writer (TOCTOU); write claims (T13) own that.

## Proof
`npm run build`, `npm run lint`, `npm test` green incl. `tests/acceptance/T08/`.

## MCPs used
None (SDK shapes from the tester's helpers.ts and installed typings).

## Changes made during build
- `yaml`'s `parseDocument` has no `maxAliasCount` option (tsc caught it); aliases are refused by the node walk before `toJS({ maxAliasCount: 0 })`, so nothing is ever expanded.
- Own unit test fixes before any acceptance run: the temp dir uses `realpathSync.native` (plain `realpathSync` keeps the 8.3 name `ANILKU~1`, `canonical()` returns long names), and a `\u` escape in a test string is built with `String.fromCodePoint(92)` for lint-chars.
- Result: 30 developer unit tests and all 67 T08 acceptance tests pass; full suite 777 passed, 1 known T07 skip.

## Round 2 (tester commit 406a456)
- yaml's `uniqueKeys` check is pairwise (40k keys: 9 s, synchronous, so no hook timeout fires). Now `uniqueKeys: false`; `checkNode` already finds duplicates with a Set per mapping (linear). Hard limits before parsing: frontmatter at most 1 MiB (`MAX_FRONTMATTER_CHARS`) and 100,000 lines (`MAX_FRONTMATTER_LINES`), denied with a reason naming the limit. Parsing is about 10 us per line, so the worst case is about 1 s. Limits sit above the tester's 60k-key case, which must still reach Ajv ("additional properties").
- NaN and +/-Infinity (YAML `.nan`, `.inf`, `-.inf`; JSON `1e400`) are not JSON data and pass Ajv's `number`. `findNonFinite` walks the parsed value (iterative, parent links, linear) and `parseState` denies with `<pointer> must be a finite number`, for docs and JSON.
- Unit tests added for both; a first version of the walk copied the path per node and took 9 s at depth 50k, fixed with parent links.
