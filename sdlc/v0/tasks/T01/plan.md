# plan.md — T01 Scaffold
Task: T01 (wave 1). Branch `v0/T01-scaffold` from `v0-lang` (a6d478f). Author: Build subagent, 2026-11-24.
Reads: `sdlc/v0/tasks.md` T01, `sdlc/v0/spec.md` §5.6, §6, §8; `docs/design-requirements.md` L14, L15.

## Files
| File | Purpose |
|---|---|
| `package.json` | npm, `"type": "module"`, `"engines": {"node": ">=20"}`; scripts `build`, `lint`, `test`, `lint:chars`; deps `zod`, `yaml`; dev deps `typescript` (~5.9), `@biomejs/biome`, `vitest`, `langium`, `langium-cli`, `@types/node` |
| `package-lock.json` | committed lock file |
| `tsconfig.json` | strict, `module`/`moduleResolution` NodeNext, target ES2022, `rootDir` `src`, `outDir` `dist` |
| `tsconfig.check.json` | extends tsconfig, `noEmit`, includes `src`, `tests`, `vitest.config.ts` (for `tsc --noEmit` in lint) |
| `biome.json` | formatter (2 spaces, LF) + recommended lint rules; ignores `dist`, `generated`, `node_modules`, bad fixtures |
| `vitest.config.ts` | `tests/**/*.test.ts`, node env |
| `langium-config.json` | `projectName: Vision`, language `vision`, `fileExtensions: [".vis"]`, grammar `src/language/vision.langium`, out `src/language/generated` |
| `.gitattributes` | `* text=auto eol=lf`; lint-chars bad fixtures marked `-text` so git never rewrites their bytes |
| `.gitignore` | adds `node_modules/`, `dist/`, `generated/`, `.ultron/`, `.agents/` (keeps `*.pdf`) |
| `scripts/lint-chars.mjs` | CLI + exported `scanText`/`scanFiles`. Flags: UTF-8 BOM; zero-width/invisible (U+200B–U+200D, U+2060–U+2064, U+FEFF mid-file, U+00AD, U+180E); bidi controls (U+200E/F, U+202A–U+202E, U+2066–U+2069, U+061C); U+2028/U+2029; C0 controls except tab/LF/CR, DEL, C1 controls; U+FFFD; literal `\u` escape text (L15: edit tools turn escapes into invisible chars, so source uses `String.fromCodePoint(0x...)` instead). Scans `src/ std/ examples/ scripts/ tests/` plus root config files; skips `tests/fixtures/lint-chars/bad/` and generated dirs. Exit 1 with `path:line:col code` lines, else prints `lint-chars: N files clean` |
| `reference/facts.yaml` | `date: 2026-11-24`; model aliases; INR rate (estimate, dated); Jira site/project/epic |
| `src/facts.ts` | Zod schema `FactsSchema`, type `Facts`, `loadFacts(path?)` (default `reference/facts.yaml` at the repo root) |
| `src/index.ts` | placeholder export (version) so the build has an entry |
| `tests/unit/smoke.test.ts` | smoke test |
| `tests/unit/lint-chars.test.ts` | BOM fixture and U+2028 fixture fail; clean fixture and the real repo pass |
| `tests/unit/facts.test.ts` | loads `reference/facts.yaml`; a file without `date:` is rejected |
| `tests/fixtures/lint-chars/bad/bom.ts`, `u2028.ts` | bad fixtures (bytes written by a node one-liner, never by an edit tool) |
| `tests/fixtures/lint-chars/clean.ts` | clean fixture |
| `CLAUDE.md` | "Commands" section |
| `sdlc/v0/lessons.md` | subagent hiccups as design lessons |

## Order
1. Commit this plan.
2. Commit failing tests + fixtures (tests fail: modules missing).
3. Scaffold config, `lint-chars.mjs`, `facts.yaml`, `facts.ts` until green.
4. CLAUDE.md Commands section, lessons.md. Run install/build/lint/test; commit.

## Changes made during build
- Added `scripts/lint-chars.d.mts` (types for the `.mjs` script, so tests type-check under strict).
- lint-chars also scans `reference/`.
- `biome.json` excludes `**/*.md` (Biome 2.6 formats Markdown by default and flagged the SDLC docs) and `.claude/`.
- `.gitattributes` also marks `*.pdf binary`; `.gitignore` also ignores `*.log`.
- Round 2 (tester found 2026-13-01, 2026-02-30, 2026-11-00 accepted): `isoDate` in `src/facts.ts` now also checks a real calendar date (UTC `Date` round-trip); unit test added in `tests/unit/facts.test.ts`.

## Langium
No grammar exists until T02. `langium-config.json` and the dev deps are in place, but `npm run build` runs only `tsc` for now. T02 adds `src/language/vision.langium` and changes `build` to `langium generate && tsc`. (Documented here and in CLAUDE.md.)

## Risks
- Edit tools turning `\u` escapes into literal characters (L14/L15): lint-chars builds its character classes from numeric code points, no `\u` text anywhere; bad fixtures written by `node -e` with `String.fromCodePoint`.
- CRLF/BOM from Windows tools: `.gitattributes eol=lf`, Biome enforces LF.
- TypeScript 7 (native) is `latest` on npm; Langium 4 targets TS 5, so pin `~5.9.3`.
- Path with spaces: scripts use `fileURLToPath`, no shell interpolation.

## Proof
`npm run build`, `npm run lint`, `npm test` pass (result lines in the final report). verify_with: cli-output (build/lint/test), vitest (lint-chars, loadFacts).

## Facts sources
Model ids from the bundled `claude-api` skill model table (cached 2026-11-03): opus `claude-opus-5-5`, sonnet `claude-sonnet-5-5`, haiku `claude-haiku-5-5`. INR rate is an estimate.

## MCPs used
None. (Skill `claude-api` for model ids; npm registry via `npm view`.)
