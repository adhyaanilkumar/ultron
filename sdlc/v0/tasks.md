# tasks.md — Vision language and ultron runtime, V0
Author: Claude (Stage 3, Tasks), for adhyaanilkumar. Date: 2026-11-24. Status: approved by owner 2026-11-24.
Reads: `sdlc/v0/spec.md` (approved 2026-11-24, decisions 1–28). Section refs (§) point into the spec.

v2 note: v1 squeezed the spec into 12 tasks to fit a ~20 h budget, which made several tasks too big to finish in 3 rounds (the session manager, the interpreter). Following the owner's instruction (2026-11-24), this version splits on natural seams instead. The hours are honest estimates for agent-built work with owner reviews, not targets.

Rules for every task (CLAUDE.md): own subagent, branch `v0/T<nn>-<slug>`, worktree, `plan.md`, TDD (failing tests committed first), at most 3 rounds then escalate under ESC-1. All tests run offline on `FakeDriver`. Run `npm run build`, `npm run lint`, `npm test` before reporting done. No git calls in `src/`. Interfaces that a parallel task in the same wave needs are named in the task (for example `SessionRunner`), so tasks don't wait on each other's code.

## Wave table
| Wave | Tasks (run in parallel) | Needs | Est. h |
|---|---|---|---|
| 1 | T01 | — | 1.5 |
| 2 | T02, T06, T07, T15 | T01 | 4 + 3 + 4 + 2.5 |
| 3 | T04, T18, T19, T20 | T02, T06, T07 | 3 + 2.5 + 0.5 + 2.5 |
| 4 | T03, T05, T08, T22 | T04, T18, T20 | 4 + 4 + 2 + 1.5 |
| 5 | T09, T10 | T05, T06, T07, T08 | 3 + 5 |
| 6 | T11, T14, T23 | T09, T10 | 5 + 2 + 2 |
| 7 | T12, T13, T16, T24, T25 | T11 | 4 + 3 + 2 + 1 + 2 |
| 8 | T17, T26 | T12–T16, T24 | 5 + 1.5 |
| 9 | T19 (round 4), T27 | T17 | 1 + 2 |
| 10 | T28, T29 | T03, T16 | 2 + 0.5 |
| 11 | T30 | T28 | 1 |
| 12 | T31 | T30 | 1 |
| 13 | T32, T33 | T31 | 2 + 1.5 |
| 14 | T34, T35, T40 | T31 | 2 + 2 + 2 |
| 15 | T36, T41 | T33, T34, T35 (T41: wave 14 merged) | 1.5 + 3 |
| gate | T37 publish (owner approval, not a build task) | T36 | owner (done 2026-11-28) |
| 16 | T38, T39 | T36 (and T37 for the demo on his machine) | 3 + 3 |
Total ≈ 100 h over 16 waves, 40 tasks plus the T37 owner gate (T38-T39: the demo for the owner's father, who uses a Mac, owner, 2026-11-27; T34-T37: how a user gets and runs ultron, owner, 2026-11-27; T30-T31 from the first live run; T32-T33 from lesson LIVE-1, 2026-11-27; T28–T29 added 2026-11-27 from the README check; T18–T20 added 2026-11-25 from wave 2 testing; T21–T22 from wave 3; T23 from wave 5; T24–T25 from wave 6; T26 from wave 7; T27 from wave 8). T21 is unblocked (ESC-10 fixed 2026-11-25). Owner review after each wave. **Wave 10 (T28, T29) merged into `v0-lang` 2026-11-27 (820b834)** after a separate tester each (T29 round 1, T28 round 2) and a merge tester; 204 test files, 3344 passed, 3 skipped, stress passed. Open: T21 parked in the backlog. **Wave 17 (T37a) merged into `v0-lang` 2026-11-28 (85ad9fb, head before 52fb31e):** the build part of the T37 publish gate (owner: package `ultron-lang`, MIT, keep the name ultron). Passed its tester in round 1. The package is named `ultron-lang` (command stays `ultron`), `LICENSE` ships, `prepublishOnly` forces a fresh build and the pack check, and the Jira site moved out of `reference/facts.yaml` into `ULTRON_JIRA_SITE`, `ULTRON_JIRA_PROJECT` and `ULTRON_JIRA_EPIC`. Trial run in 46 chunks green, stress passed, tarball scan 0 findings; live `ULTRON_LIVE=1 npm run test:install` passed all 6 steps. `private: true` stays: T37 itself (the owner reads `npm publish --dry-run`, then the owner publishes) is still the owner gate. **Wave 16 (T38, T39) merged into `v0-lang` 2026-11-28 (a184add, head before 7291f2c):** T38 needed 4 rounds (3 plus one owner-approved extra round after Jira ESC-14), T39 needed 3 (Linux half only; the macOS dry run needs a person on a real Mac). The first full live run of the demo FAILED (the haiku Tester wrote no test file); the fix was full paths in prompts and a runtime `ensures exists("<glob>")`; then two full live runs passed (slugify 36 s, titleCase 31 s, exit 0, no deny). T39 found that Node 20 cannot run ultron and set the minimum to Node 22.22.2. Trial run in 43 chunks green apart from one load flake and one inventory update; stress passed. **Wave 15 (T36, T41) merged into `v0-lang` 2026-11-28 (a5b2c06, head before d4f2fd4):** T36 passed its tester in round 1 after the tester fixed its own test bugs (a shared temp folder, `runIf`) and moved three older pin files and a unit test to ship `INSTALL.md`; T41 needed 2 rounds (round 1 missed the `escalate (main)` binding; round 2 put every program-scope name through one helper). Trial run in 43 chunks green after one pin fix, stress passed; live: `examples/main/hello.ult` and `main/oop/01-class.ult` exit 0 (run.json says `main`), and `ULTRON_LIVE=1 npm run test:install` passed all 6 steps. The plain `main(...)` entry is now in the language; `program` still works. **Wave 13 (T32, T33) merged into `v0-lang` 2026-11-28 (e0f6565, head before 730f796):** T32 needed 3 rounds (round 1: the SDK throws after an error result and the driver lost it, plus a scrubber that missed encoded paths and corrupted fixtures for short user names), T33 needed 4 (3 plus one extra round approved by the owner after Jira ESC-13: live-folder rule on junctions and files). Final trial run in 38 chunks all green, stress passed; the first real `npm run test:live` passed all 6 checks in 7 of 8 calls. **Wave 14 (T34, T35, T40) merged into `v0-lang` 2026-11-27 (132fb0b):** T34 and T35 needed 2 rounds, T40 needed 3 (round 2 shipped a plugin module both real CLIs refused to load; only a live transcript scan caught it). Final trial run in 38 chunks: 233 test files, 4234 passed, 3 skipped, stress passed; live `hello.ult` from `v0-lang` exit 0 with a clean personal-context scan. **Waves 11-12 (T30, T31) merged into `v0-lang` 2026-11-27 (80e0db1)** with `examples/oop`: T30 needed 1 round, T31 needed 3 (round 1 live-verified but its log lines passed control characters; round 2 passed but its shared sanitiser imported a lint script that a copied `dist` does not have, found only when the merged tree ran T29's tests). Final run: 215 test files, 3653 passed, 3 skipped, stress passed; live `hello.ult` and the 11 OOP programs passed.

## Tasks
| ID | Title | Depends on | Ships independently | Est. h | Jira |
|---|---|---|---|---|---|
| T01 | Scaffold | — | yes | 1.5 | |
| T02 | Grammar + parser | T01 | yes | 4 | |
| T03 | Checker | T02, T18 | yes | 4 | ESC-11 (failed 3 rounds; round 4 passed and merged 2026-11-25) |
| T04 | Datatypes → JSON Schema | T02 | yes | 3 | |
| T05 | Class and program IR compiler | T04, T18 | yes | 4 | |
| T06 | Drivers + Max-plan guard | T01 | yes | 3 | |
| T07 | Tool allowlist + path guard | T01 | yes | 4 | |
| T08 | Doc validator hook | T04, T07, T20 | yes | 2 | |
| T09 | Objects + constructors + overloads | T05, T06 | yes | 3 | |
| T10 | Session manager | T05, T06, T07, T08 | yes | 5 | |
| T11 | Interpreter core | T09, T10 | yes | 5 | |
| T12 | Journal + resume | T11 | yes | 4 | |
| T13 | `parallel for` + write claims | T11 | yes | 3 | |
| T14 | Gates | T09, T10 | yes | 2 | |
| T15 | Escalation | T01 | yes | 2.5 | |
| T16 | CLI | T11 | yes | 2 | |
| T17 | SDLC as a Vision program (V0 proof) | T12, T13, T14, T15, T16 | no (the demo) | 5 | |
| T18 | Expressions + spec grammar sync | T02 | yes | 2.5 | |
| T19 | Max-plan check: ANTHROPIC_AUTH_TOKEN | T06 | yes | 0.5 | ESC-10 (failed 3 rounds; round 4 failed on `=` in env names; round 5 passed and merged 2026-11-25) |
| T20 | Path guard: junction walk + filtered searches | T07 | yes | 2.5 | |
| T21 | **PARKED in the backlog 2026-11-27** (`sdlc/backlog/max-plan-check-hardening.md`): Max-plan check: Bedrock/Vertex/Foundry/profile/apiKeyHelper | T19 (ESC-10) | yes | 1 | ESC-12 (failed 3 rounds 2026-11-26: options.env kept by identity can change after the check; branch `v0/T21-other-auth`, with the owner). Round 4 (decision 56, Fable 5.2) FAIL 2026-11-26, verify `7a53a9a`: caller code that runs inside the SDK's `query()` (an `Object.prototype` key; `CLAUDE_CONFIG_DIR` or home changed in `sessionStore.load()`) still gives the child billing auth. Round 5 (decisions 57-58, Fable 5.2 xhigh) FAIL 2026-11-26, verify `6ca0fcf`: `BUN_OPTIONS` preload, `.claude.json` `primaryApiKey`, and the SDK's `hostSpawn` hook. Round 6 (decision 59, Fable 5.2 max) FAIL 2026-11-26, verify `c5157bd`, one cause: a settings `env` block with `ANTHROPIC_CUSTOM_HEADERS` carries the caller's key (settings env blocks are still a deny list). Round 7 (decision 60, Fable 5.2 xhigh) 2026-11-26: Opus 5.5 tester PASS (`53ebdcb`), extra Fable 5.2 tester FAIL (`1813ccb`), one cause: a plugin's hooks module (`plugins` option, `enabledPlugins` in settings) sets the key inside the started child. Full `npm test` and stress not run (machine memory). Round 8 (decision 61, Fable 5.2 xhigh) 2026-11-27: Opus 5.5 tester PASS (`c4832dd`); extra Fable tester pass pending; open: a SessionStart hook in the user `settings.json` can rewrite that file with the key (outside 56 f) |
| T22 | Consistent filtered search for write grants | T20 | yes | 1.5 | |
| T23 | Command runner, stale locks, cross-process cost | T09, T10 | yes | 2 | |
| T24 | Build tests never touch shared generated files | T01, T02 | yes | 1 | |
| T25 | Wave 6 research follow-ups | T11, T14, T23 | yes | 2 | |
| T26 | Process-heavy tests stable under load | T24 | yes | 1.5 | |
| T27 | Wave gate shows escalations; `changes` re-runs them | T17 | yes | 2 | |
| T28 | `ultron check`, `build` and `run` call the T03 checker | T03, T16 | yes | 2 | |
| T29 | `ultron check std/core.ult` does not load core twice | T16 | yes | 0.5 | |
| T30 | The output schema ultron sends the real CLI is one the CLI accepts | T28 | yes | 1 | |
| T31 | The tool guard lets the CLI's built-in structured-output tool through | T30 | yes | 1 | |
| T32 | Recorded real CLI messages replay in the fake driver | T31 | yes | 2 | |
| T33 | `npm run test:live`: the live smoke test of the CLI boundary | T31 | yes | 1.5 | |
| T34 | The package ships exactly what ultron needs | T31 | yes | 2 | |
| T35 | The CLI is usable by someone who did not write it | T31 | yes | 2 | |
| T36 | Install guide and a clean-machine proof | T33, T34, T35 | yes | 1.5 | |
| T38 | Demo program "Mini build": agents write a small piece of software and the runtime proves it with tests | T36 | yes | 3 | |
| T39 | ultron runs on Linux and macOS | T36 | yes | 3 | |
| T40 | Agent sessions carry no personal context | T31 | yes | 2 | |
| T41 | A plain `main` entry point next to `program` | wave 14 merged | yes | 3 | |

### T01 — Scaffold
npm (not pnpm), ESM, Node 20+, TypeScript, Biome, Vitest, Langium dev deps, `.gitattributes eol=lf`, `scripts/lint-chars.mjs`, `reference/facts.yaml` (dated: model aliases, INR rate, Jira site/project/epic). Layout per §5.6. Add build/lint/test commands to CLAUDE.md.
- `npm run build`, `npm run lint`, `npm test` pass with one smoke test. *verify_with: cli-output*
- `lint-chars` fails on a BOM fixture and a U+2028 fixture; passes clean files. *verify_with: vitest*
- Typed `loadFacts()` (Zod) reads `facts.yaml`, which has a `date:`. *verify_with: vitest*

### T02 — Grammar + parser
`src/language/vision.langium` per §3.2 (incl. `package`, `parallel for … (max: n)`, no `trusted`); `parse(file) → {ast, diagnostics}`. No language server.
- `hello.vis`, `reviewers.vis`, `sdlc.vis` (from §3.4–3.6) parse with zero diagnostics. *verify_with: vitest*
- Each `tests/fixtures/bad/syntax-*.vis` gives its expected diagnostic and line. *verify_with: vitest*
- Generated code is gitignored and produced by `npm run build`. *verify_with: cli-output*

### T03 — Checker
Pure functions over the AST (§5.1): names and imports, `package` resolution, types, inheritance rules (§4), abstract, `implements` completeness, overload ambiguity, `match` coverage, Bash forbidden.
- One bad program per rule gives its `Diagnostic.code`: unknown name, `new` on abstract, tools widened in child, state retyped/removed, missing interface method, ambiguous overloads, a class listing `Bash`, non-exhaustive `match`. *verify_with: vitest*
- All three examples check clean. *verify_with: vitest*

### T04 — Datatypes → JSON Schema
Map every Vision type to JSON Schema 2020-12 per §3.3: `text/markdown/code`, `number`, `bool`, `signal`, `embedding`, `blob<mime>`, `uri`, `ref<T>`, enums, closed `type` objects, lists, `doc` frontmatter schemas. Conservative subset for structured outputs (no recursion, no `oneOf` on outputs).
- One test per type: emitted schema matches §3.3 and compiles in Ajv. *verify_with: vitest*
- A valid and an invalid sample per type pass/fail Ajv as expected. *verify_with: vitest*

### T05 — Class and program IR compiler
AST → `ClassIR`, `ProgramIR` (Zod); method tables (vtables) with inheritance resolved; prompt chain parent→child; tool narrowing; skills/MCPs/hooks union; `contract.json`, A2A `card.json`; desugar `await approval`. Writes `.ultron/build/`.
- Snapshot tests of IR, contract and card for `reviewers.vis`. *verify_with: vitest*
- `StyleCritic`'s vtable resolves `review` to its override; its prompt is `Critic` + `StyleCritic`. *verify_with: vitest*
- `await approval(x, by: g, ask: q)` compiles to `g.approve(subject: x, ask: q)`. *verify_with: vitest*

### T06 — Drivers + Max-plan guard
`AgentDriver` interface, `FakeDriver` (§6.1; passes every tool call through supplied hook callbacks), `SdkDriver` wrapping `query()`, `ANTHROPIC_API_KEY` refusal with `allowApiKey` opt-in (§5.3). Also defines the `SessionRunner` interface used by T09. Confirm SDK option names against current docs first.
- Max-plan guard row of §6.2. *verify_with: vitest*
- `FakeDriver` replays tool calls, structured output and each error subtype, calling hooks on every tool use. *verify_with: vitest*
- `SdkDriver` passes options through unchanged (asserted on a stubbed `query`); no live call. *verify_with: vitest*

### T07 — Tool allowlist + path guard
`PreToolUse` callbacks (§4, §4.2): no-matcher tool allowlist; path guard (resolve + realpath + case fold; public/protected/private with Java-like `protected` (subclass or same package reads); workspace modes incl. path-level `read`/`write`/`deny` globs where deny wins (spec decision 22); `.ultron/` and transcripts denied); denial counter → `GuardViolation`; journal hook for every decision.
- Access-modifier and tool-allowlist rows of §6.2, incl. subclass and same-package protected reads and `..`/absolute/symlink escapes. *verify_with: vitest*
- Paths with spaces (temp dirs like `…\Anil Kumar ML\…`) work. *verify_with: vitest*
- Six denials in one call raise `GuardViolation`. *verify_with: vitest*
- With `workspace: { write: ["**"], deny: ["tests/acceptance/**"] }`, Write/Edit to `tests/acceptance/T01/x.test.ts` is denied and to `src/x.ts` allowed. *verify_with: vitest*

### T08 — Doc validator hook
`PreToolUse` on Write/Edit for state files: parse would-be content (Edit applied in memory), validate frontmatter/JSON with T04 schemas, deny with Ajv errors.
- Datatypes row of §6.2 (bad frontmatter denied, valid allowed, breaking Edit denied). *verify_with: vitest*

### T09 — Objects + constructors + overloads
`new` → `.agents/<C>/<id>/{public,protected,private}`, `object.json` (class, package, class chain, ctor, args, sessionId, classHash), state templates, overload choice by name set then Ajv (§4), `new C.factory(...)`, constructor prompt run through `SessionRunner`. Native method registry.
- Objects/constructors row of §6.2 (dir tree, overload by shape, zero/two matches raise). *verify_with: vitest*
- `new` on an abstract class refused at runtime too. *verify_with: vitest*

### T10 — Session manager
Implements `SessionRunner`: options per §5.3 (`cwd`, prompt chain + facts, `settingSources: []`, `disallowedTools`, `dontAsk`, hooks, in-process `ultron` MCP server for `commands:`), `resume` per call, input/output Ajv checks, up to 2 repairs, `ensures`, error mapping to `ErrorKind`, heartbeat, stall watchdog, `classHash` check, cost in INR.
- Sessions and Contracts rows of §6.2. *verify_with: vitest*
- Each SDK error subtype maps to the right `ErrorKind`; stall → one resume, second stall → `Stalled`. *verify_with: vitest*
- `classHash` change refuses resume without `--rebind`. *verify_with: vitest*

### T11 — Interpreter core
Runs `ProgramIR`: `let`, assign, `if`, `while`, `for`, `match`, `fn`, `bind` + `--bind` override, interface dispatch, `try (rounds) … escalate` (with an `Escalator` interface), `raise`, `exec` runner (§5.4).
- Inheritance/dispatch, try/escalate (stub escalator) and Exec rows of §6.2. *verify_with: vitest*
- `hello.vis` and `reviewers.vis` run end to end on fake fixtures. *verify_with: vitest*

### T12 — Journal + resume
Also (decisions 36–37): a fatal program bug still journals, so resume continues after a fix; gate question ids are journaled so resume re-asks in iteration order.
`journal.jsonl` per run (seq, iteration index, input hash, output); `resume` replays recorded effects without driver calls and goes live at the first unrecorded one; usage limit → exit 75.
- Journal/resume row of §6.2. *verify_with: vitest*
- A changed input hash on replay stops with a clear error instead of replaying stale output. *verify_with: vitest*

### T13 — `parallel for` + write claims
`parallel for x in xs (max: n)` per §4.1: concurrency cap (default 3), per-iteration errors, write-claim table in the path guard, `WriteConflict`, iteration index in the journal.
- `parallel for` row of §6.2. *verify_with: vitest*

### T14 — Gates
`std/core.vis` `Gate`, `Decision`, `Verdict`; natives `HumanGate` (stdin; quitting pauses with exit 75, `resume` re-asks) and `AutoGate`.
- Gates row of §6.2. *verify_with: vitest*

### T15 — Escalation
`Escalation` doc writer (every round with what it did), `FileEscalator`, `JiraEscalator` (REST, `JIRA_EMAIL` + `JIRA_API_TOKEN`, Bug vs Story, parent ESC-1, reopen a closed epic first). Implements T11's `Escalator` shape from §4.
- `JiraEscalator` against a stubbed `fetch`: right project, parent, issue type; reopen first; missing env vars → clear error. *verify_with: vitest*
- No live Jira call in tests; one live test issue only after owner approval (§6.3).

### T16 — CLI
Also (decision 40): `--max-steps` and `--max-depth` flags.
`ultron check | build | run | resume | objects`, flags and exit codes per §5.5, plain text, no ANSI.
- Exit codes per §5.5 on fixture programs. *verify_with: cli-output*
- `--allow-api-key`, `--bind`, `--driver fake --fixtures` reach the runtime. *verify_with: vitest*

### T17 — SDLC as a Vision program (V0 proof)
Also (wave 7 review): add `Escalator`, `FileEscalator`, `JiraEscalator` declarations to `std/core.vis` (spec §5.1) so `bind Escalator to ...` works. Runs on the fake driver without T03 (ESC-11). Resolve the §3.6 example's loose ends (`lastError` is undefined; `await approval(wave, ...)` passes a non-doc) and record the fix in the spec.
`std/sdlc.vis`, `examples/sdlc/sdlc.vis`, plain-JS `toy-repo` with `node --test` (decision 21), fixtures for a pass run and a 3-round failure run.
- SDLC e2e row of §6.2: pass run exits 0; failure run exits 3 with one escalation. *verify_with: cli-output*
- A wave's tasks run through `parallel for` on the fake driver. *verify_with: vitest*
- Live runs (`hello.vis`, then `sdlc.vis` with `HumanGate`) only after the owner approves a usage estimate (§6.3).

## Notes for the owner
- **No task cap or deadline** (owner, 2026-11-24): the 12-task cap and the 15–25 h / 2026-12-06 limits were lifted, so all 17 tasks stay.
- **Self-hosting:** `sdlc.vis` needs waves 1–7, so self-hosting starts after V0, not from wave 3–4.
- **MCPs per task:** T06/T10 read the Agent SDK docs (WebFetch or `claude-code-guide`); T15 may inspect ESC with the Atlassian MCP, read-only. Per spec §7.

### T18 — Expressions + spec grammar sync (spec decision 23)
Extend the grammar: parentheses, `<` `<=` `>` `>=`, `and` `or` `not`, unary minus; precedence per decision 23. Keep the nesting limit (parens count). Update spec §3.2 to match the real grammar, incl. T02's departures in `sdlc/v0/tasks/T02/plan.md`.
- Precedence table: one test per level, e.g. `a or b and not c < -1` parses to the expected tree. *verify_with: vitest*
- Parenthesised and negative-number expressions parse; `--1`, `( )`, `a <` give diagnostics, never throws. *verify_with: vitest*
- All examples still parse; spec §3.2 matches `vision.langium` rules (reviewed by the tester). *verify_with: vitest*

### T19 — Max-plan check: ANTHROPIC_AUTH_TOKEN (spec decision 24)
`assertPlanAuth` also refuses a non-blank `ANTHROPIC_AUTH_TOKEN` in `process.env` or `options.env`, with an error naming the variable; `allowApiKey` still opts out.
- Token set in either place → refused with zero driver requests; blank → proceeds; opt-in → proceeds. *verify_with: vitest*

### T20 — Path guard: junction walk + filtered searches (spec decisions 25, 26)
Glob/Grep results are realpath-checked; hits that resolve outside the allowed set are filtered (PostToolUse) or the call is denied if filtering isn't possible. With path-level read globs, searching from a non-matching folder is allowed but results are limited to allowed, non-denied files.
- A wildcard through an existing junction into another object's `private/` or a denied subtree returns no such hit. *verify_with: vitest*
- `read: ["**/*.md"]`: Glob from the workspace root lists only `.md` files; `deny` files never appear. *verify_with: vitest*
- All T07 acceptance tests still pass. *verify_with: vitest*

### T21 — Max-plan check: other non-plan auth (spec decision 27)
Waits for the owner's ESC-10 fix on T19. Refuse when `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY` or `ANTHROPIC_PROFILE` is set (non-blank, case-insensitive on Windows, incl. inherited keys) in `process.env` or `options.env`, or an `apiKeyHelper` is configured; `allowApiKey` opts out.
- Each source refused with zero driver requests and an error naming it; blank → proceeds. *verify_with: vitest*

### T22 — Consistent filtered search for write grants (spec decision 28)
Any read or write grant allows Glob/Grep from a folder containing denied or ungranted paths; results go through T20's filter. Climb, absolute-path and brace checks stay.
- `write: ["**"], deny: ["tests/acceptance/**"]`: Glob/Grep from the root is allowed and never lists or shows content from `tests/acceptance/`. *verify_with: vitest*
- All T07 and T20 acceptance tests still pass, except T07 cases that decision 28 supersedes, which the tester updates and lists. *verify_with: vitest*

### T23 — Command runner, stale locks, cross-process cost (from wave 5 review, 2026-11-25)
Gaps left by T09/T10. (1) A default `runCommand` for `SessionManager` (no shell: argv spawn in the object dir) that kills the whole process tree when its `AbortSignal` fires (decision 30's 20-minute limit), on Windows too. T11 uses it for agent `commands:`. (2) A stale `.lock-<id>` folder under `.agents/<Class>/` (its process is gone) is reclaimed by `new`, never a live one. (3) `SessionManager` cost is right when a session resumes in a new process: persist each session's last `total_cost_usd` in `object.json` and add only the increase.
- A timed-out command's process tree is gone after the abort (no orphan child). *verify_with: vitest*
- A stale lock is reclaimed; a lock held by a live process still raises `exists`. *verify_with: vitest*
- Resuming a session in a fresh `SessionManager` adds only the cost increase. *verify_with: vitest*

### T24 — Build tests never touch shared generated files (from wave 6 review, 2026-11-25)
T01/T02 tests run `npm run build` inside the suite, which regenerates `src/language/generated/` while other test files import it, so a full run can fail dozens of suites (lessons T18-dev-1, wave 6). Run those build/lint checks against a temporary copy of the repo (or a separate sequential Vitest project that runs before the rest), so no test writes to the working tree.
- Ten full `npm test` runs in a row pass with no build-related failure. *verify_with: vitest*
- No test writes inside the repo outside temp dirs (checked by comparing the tree before and after a run). *verify_with: vitest*

### T25 — Wave 6 research follow-ups (spec decisions 35, 37–39, 41; owner, 2026-11-25)
(1) Qualified enum values `Verdict.approve`; an ambiguous bare enum name is a `ProgramError` naming both meanings. (2) A user raise mapped to `Raised` keeps `raisedAs: <original>`; T11's README is corrected to the 3 allowed kinds. (3) Gates print a stable question id (gate object + iteration path from the interpreter) and expose it for the journal (T12 records it); on a TTY, lines typed before the question is printed are dropped. (4) A `doc` schema for the decision `.md` files gates write. (5) Lock `owner.json` adds process start time and host; reclaim only when pid, start time and host all show the owner is gone. (6) The tree kill snapshots descendants by parent pid before `taskkill`.
- Each item has an acceptance test; all T11, T14 and T23 tests still pass. *verify_with: vitest*
- A reused pid (same pid, different start time) no longer holds a lock. *verify_with: vitest*

### T26 — Process-heavy tests stable under load (from wave 7 review, 2026-11-25)
Exec-timeout, tree-kill, crash-probe and temp-dir tests (T11, T23, T25, T24) fail about one full run in three under load, then pass alone. Put process-heavy suites in their own sequential Vitest group, replace fixed waits and timeouts with explicit signals, and retry temp-dir deletes on `EBUSY`/`EPERM` with a short bounded backoff. Never weaken an assertion.
- Ten full `npm test` runs in a row pass. *verify_with: vitest*
- No acceptance assertion is removed or loosened (diff reviewed by the tester). *verify_with: vitest*

### T27 — Wave gate shows escalations (spec decision 51; owner, 2026-11-25)
In `examples/sdlc/sdlc.vis` (and `std/sdlc.vis` if a doc type is needed), the end-of-wave gate's subject carries the TaskList plus the Escalation docs raised in that wave. `changes` re-runs the wave's escalated tasks (each in a fresh `try (rounds: 3)`), then asks again; `approve` continues; `reject` raises `Rejected`.
- Fail fixture: the wave gate's subject lists the one escalation; `changes` re-runs that task once, then `approve` finishes. *verify_with: cli-output*
- Pass fixture unchanged (exit 0); resume after a pause at the wave gate still works. *verify_with: vitest*

### T28 — `ultron check`, `build` and `run` call the T03 checker (bug found 2026-11-27, owner: "do it now")
`src/cli/bin.ts` starts `main` without a `check` function, so the CLI only parses and compiles; every T03 checker rule (tools narrowing, `new` on an abstract class, Bash or widened tools, overload ambiguity, enum `match` coverage, ...) is silently skipped. `ultron check` printed `ok` for a program the checker rejects. Wire T03's checker into the real command so `check`, `build` and `run` all use it; a program with checker errors exits 2 and `run` starts no session.
- For each of these fixtures, one per checker rule family (tools widened beyond the parent, `new` on an abstract class, Bash in `tools`, two overloads with the same required names, a non-exhaustive `match` on an enum): the real `ultron check <file>`, run as a child process, prints the checker's diagnostic line with its rule id and exits 2, and `ultron build` and `ultron run --driver fake` exit 2 with the same line and start no session. *verify_with: cli-output*
- `ultron check` on `examples/hello.ult`, `examples/reviewers.ult` and `examples/sdlc/sdlc.ult` still prints `ok` and exits 0 (if a shipped example now fails a checker rule, fix the example in the same change and list it in `plan.md`; do not weaken a rule). *verify_with: cli-output*
- `tests/acceptance/T16` and `T03` pass unchanged. *verify_with: vitest*

### T29 — `ultron check std/core.ult` does not load core twice (bug found 2026-11-27, owner: "do it now")
`std/core.ult` is the implicit prelude of every program (`src/cli/project.ts`). Checking the file directly loads it once as the prelude and once as the user's file, so the checker reports `duplicate-enum`, `duplicate-doc` and `duplicate-type` errors for every declaration in it and exits 2. Checking or building `std/core.ult` (and `std/sdlc.ult`, which imports it) must not load it a second time. This is the same on `v0-lang` before the language rename.
- `ultron check std/core.ult` prints `ok` and exits 0; `ultron build std/core.ult` exits 0. *verify_with: cli-output*
- `ultron check std/sdlc.ult` has no duplicate-declaration diagnostics from `std/core.ult`. A file that really declares a name twice still reports it (a two-line fixture). *verify_with: cli-output*
- If T28 lands first, the checker must still pass on `std/core.ult`. *verify_with: vitest*

### T30 — The output schema ultron sends the real CLI is one the CLI accepts (bug found by the first live run, 2026-11-27)
The first live run of `examples/hello.ult` (`ultron run`, real SDK driver, plan login) failed in 9 seconds: `Summarizer.summarize: driver failed: Claude Code process exited with code 1. stderr: Error: --json-schema is not a valid JSON Schema: no schema with key or ref "https://json-schema.org/draft/2020-12/schema"`. The compiler stamps every schema with that `$schema` (`DIALECT` in `src/compiler/schema.ts`, `input.$schema` in `src/compiler/program.ts`) and `src/session/options.ts` passes it as `outputFormat.schema`; the real CLI's validator does not know that dialect. The offline fake driver never validates a schema against the real CLI, so no test caught it. Fix at the boundary to the CLI (what ultron sends), not the runtime's own validation, which keeps using 2020-12.
- For every method output schema of `examples/hello.ult`, `examples/reviewers.ult` and `examples/sdlc/sdlc.ult`, the schema passed to the SDK (`outputFormat.schema`) is accepted by the real CLI. The tester finds, by a few tiny real `claude -p ... --json-schema` calls on the plan login, exactly which dialect URI and keywords the CLI accepts, and pins that list as a rule. *verify_with: vitest* (offline, against the pinned rule)
- The runtime still validates a method's output with its own 2020-12 validator (T04/T05 unchanged); contracts, `contract.json` and `card.json` unchanged. *verify_with: vitest*
- A live `ultron run examples/hello.ult --arg file=<a small markdown file>` finishes with exit 0 and a schema-valid `Summary`. Run once by the orchestrator after the fix, on the plan login (a few turns). *verify_with: cli-output*

### T31 — The tool guard lets the CLI's built-in structured-output tool through (second bug of the first live run, 2026-11-27)
With T30 fixed, the live `ultron run examples/hello.ult` reached the model (35 s) and then failed: `Summarizer.summarize output still breaks its contract after 2 repairs: no structured output was returned`. Hypothesis, to confirm first: when `--json-schema` is set the CLI gives the model a built-in tool named `StructuredOutput` to return the answer; ultron's guard (`src/guard/index.ts` `decideCall`: `if (!allowed.has(tool)) deny "X is not in this class's tools: allowlist"`) and `permissionMode: "dontAsk"` with `allowedTools` / `disallowedTools` (`src/session/options.ts`) deny it, so the answer never arrives as `structured_output` on the result message (`src/session/sdk-driver.ts` reads `msg.structured_output`). The run log shows only `repair ... 1 problem(s)`: the denial is invisible. Fix so the one tool that only returns the typed answer is allowed exactly when the method has an output schema, with every other tool rule unchanged.
- The tester confirms the cause with the real CLI (at most 6 tiny live calls on the plan login, the same limits as T30): which tool name is called, and which of the two layers (the hook, `allowedTools`/`dontAsk`) denies it. *verify_with: cli-output*
- Offline tests: for a method with an output schema, the guard and the options let that tool through and nothing else new; for a constructor (no schema) nothing changes; a class whose `tools:` omits it still cannot call any other undeclared tool; Bash and every shell tool stay denied; a denied call shows its reason in `run.log` (the denial was invisible: add a line so the next one is not). *verify_with: vitest*
- A live `ultron run examples/hello.ult --arg file=<a small markdown file>` finishes with exit 0 and a schema-valid `Summary`. Run once by the orchestrator after the fix (a few turns on the plan). *verify_with: cli-output*

### T32 — Recorded real CLI messages replay in the fake driver (lesson LIVE-1, owner, 2026-11-27)
The fake driver and the fake `query()` used by the tests never behaved like the real CLI, so about 3,300 offline tests passed over two live bugs. Record the real SDK messages once, keep them as fixtures, and let the fake driver replay them so the offline tests see the shapes the real CLI produces.
- An opt-in recorder script (`scripts/record-live.mjs`, never run by `npm test`) makes a few tiny live calls on the plan login (the live smoke rule limits apply: at most 8 calls, haiku, 1 turn, isolated temp folder, no API key) and writes the raw SDK messages (system init, assistant messages, result with `structured_output` and `permission_denials`) to `tests/fixtures/live/<name>.jsonl`. Session ids, absolute paths, user names, cost and timing are scrubbed. *verify_with: vitest* (offline, on the scrubber with a sample)
- At least four recorded cases are committed: a structured success (hello's `Summary`), a structured success with a wrapped non-object result (T30), a tool denied by the hook (`permission_denials` non-empty), and an error subtype (`error_max_turns`). A scan test fails the build if any fixture contains `sk-ant-`, an e-mail address, or a home-folder path. *verify_with: vitest*
- `FakeDriver` (or a small `ReplayDriver` next to it) replays a recorded message list so `SdkDriver`'s result mapping (`resultOf` in `src/session/sdk-driver.ts`) and `SessionManager.run()` handle exactly what the real CLI sent; the hello fixture yields a schema-valid `Summary` end to end offline, and the denial fixture produces the T31 `deny` line in `run.log`. *verify_with: vitest*
- The existing offline tests stay green and unchanged. *verify_with: vitest*

### T33 — `npm run test:live`: the live smoke test of the CLI boundary (lesson LIVE-1, owner, 2026-11-27)
A one-step, opt-in check of what ultron sends to and reads back from the real Claude CLI, to run whenever the SDK or CLI version changes and before any longer live run. It is not part of `npm test`.
- `npm run test:live` refuses to run unless opted in (`ULTRON_LIVE=1`), refuses when any billing variable or API key is set (it reuses the Max-plan check), makes at most 8 tiny calls (haiku, 1 turn, isolated temp folder), and prints a one-screen report: CLI and SDK versions, calls made, and pass or fail per check, with no secrets. Exit code non-zero on any failure. *verify_with: cli-output*
- Its checks: (1) the converted output schema of one example method per distinct shape (object, wrapped list, wrapped enum or bool, ref, `$defs`) is accepted by the CLI; (2) a call with a schema returns `structured_output` through the `StructuredOutput` tool; (3) a call whose tool the guard denies shows the `deny` line and a non-empty `permission_denials`; (4) a plain call with no schema still succeeds; (5) the personal-context check from T40: a fresh session's transcript, scanned with the T40 scanner (`tests/acceptance/T40/helpers.ts`), contains no auto-memory, account e-mail or git-status category, so a CLI upgrade that stops loading the ultron plugin or renames its hook is caught by this one command; and (6) `claude plugin validate std/plugins/ultron-context` passes on the installed CLI and on the SDK's bundled CLI (not a model call): T40 round 2 shipped a plugin module that no offline test could tell was refused by both real CLIs ("hooks module did not load"), so the e-mail leaked in every session until a live scan caught it. *verify_with: cli-output*
- The CLI and SDK versions it ran against are written to `tests/fixtures/live/versions.json`; a plain offline test warns (not fails) when the installed versions differ from the recorded ones. *verify_with: vitest*
- Offline tests (with a fake `query()`) pin the script's own rules: the call cap, the opt-in, the billing-variable refusal and the report format. `npm test` does not run it. *verify_with: vitest*

### T34 — The package ships exactly what ultron needs (owner, 2026-11-27: "how would a user run this")
Today ultron runs only from a checkout. `package.json` has no `files` list, is named `ultron` (taken on npm by an unrelated package, as is `ultron-cli`; `ultron-lang` and `ultronlang` were free on 2026-11-27), has no license, and is `private: true`. The built `dist` also reads `reference/facts.yaml` from outside `dist` (`src/facts.ts`) and imports `langium` at run time while it is listed under `devDependencies` (backlog item `dist-self-contained.md`).
- `package.json` gets a `files` list (`dist`, `std`, `reference`, `README.md`, and a license file once the owner chooses one), `langium` and any other runtime import move to `dependencies`, and the facts file is found from a path that exists inside the package. `private: true` STAYS until task T37. *verify_with: vitest* (pins the list from `npm pack --dry-run --json` and fails on a missing or extra file; no `src/`, `tests/`, `.agents`, `.ultron` or scratch files in the tarball)
- A guard test fails if any file in `dist` reads or imports something outside `dist`, `std`, `reference` or `node_modules` (extends T31 round 3's guard). *verify_with: vitest*
- A tarball made by `npm pack` is installed into an empty temporary prefix (needs the public npm registry for third-party dependencies only; nothing is published) and `ultron check examples/hello.ult` from that install exits 0 on Windows. *verify_with: cli-output*

### T35 — The CLI is usable by someone who did not write it (owner, 2026-11-27)
`ultron --help` currently prints `unknown option "--help" before the command`; usage appears only after a mistake. Setup errors are written for developers.
- `ultron --help`, `ultron <command> --help` and `ultron --version` print usage, the commands and flags, one example, and exit 0. An unknown command or flag prints the same usage and exits 2. *verify_with: cli-output*
- First-run problems are told in plain words with the fix: Node older than 20; the `claude` program not found; not logged in (detected through `claude auth status`, parsed for the login method only, never printing account details); a billing variable or API key set (names the variable and says how to unset it, and that `--allow-api-key` exists and bills per call); a run started with no program file. Each message is one line plus one line of advice, free of internal terms. *verify_with: cli-output*
- Offline tests use a fake `claude` and a fake environment; the live smoke rule applies to the login check: at most 8 tiny live calls by the tester. *verify_with: vitest*

### T36 — Install guide and a clean-machine proof (owner, 2026-11-27)
- `INSTALL.md` (linked from the README): what to install first (Node 20 or newer, Claude Code, a plan login), how to install ultron from the package, the first program (hello) step by step with expected output, where the logs are, how to answer a gate, and the five commonest errors with their fixes. *verify_with: cli-output* (every command in the guide is run by the test and its output compared)
- `npm run test:install` packs the project, installs the tarball into an empty temp prefix, then runs `ultron --version`, `ultron check`, and an offline `ultron run --driver fake` of a shipped example from there; with `ULTRON_LIVE=1` it also runs `hello.ult` live (one tiny run). *verify_with: cli-output*

### T37 — Publish (owner gate, not a build task)
Only after T36 passes, and only on the owner's explicit go-ahead at that moment: choose the package name (`ultron-lang` or another; the owner also decides about the Marvel name question) and the license; remove `private: true`; the owner reads the `npm publish --dry-run` file list; then publish. Publishing is public and cannot be fully undone, so the agent never runs it on its own, and any account or token for it is the owner's own. **Pre-publish scan (added 2026-11-27 from the T34 tester's finding):** before the dry run the tarball is scanned for personal data: `reference/facts.yaml` holds the owner's Jira site name today and would be published; e-mail addresses, site or organization names, tokens, absolute home paths and the owner's name must not be in any shipped file. The owner decides how the Jira site is configured instead (an environment variable or a local, unshipped config). **Publish with scripts ON (added from the T34 round 2 verify):** `npm pack --ignore-scripts` and `npm publish --ignore-scripts` skip `prepack`, so they ship `dist` as it is on disk (stale, half built or missing) and untracked root files such as `README.old.md` or `LICENSE`; the publish command is documented with scripts enabled, and a `prepublishOnly` step that runs the pack check is considered before the first publish. A branch and a PR to `main` stay the gate for the code, as before.

**Done 2026-11-28 (owner go-ahead).** `ultron-lang` 0.0.2 is live on npm (`latest`), tag `v0.0.2`, GitHub pre-release; PRs #1 to #6 carried the code to `main`. What happened:
- `private: true` came out in `92e2cd8`; the owner read the `npm publish --dry-run` list (360 files, 363.7 kB) first. The pre-publish scan of the tarball was clean.
- **0.0.1 shipped the old README.** The first tarball was built from a local `v0-lang` that was 3 commits behind GitHub. npm does not reuse a version number, so the fix was 0.0.2, built from a clean checkout of `main` in `C:/git/.ultron-work/release-0.0.2`. 0.0.1 stays on npm (it works; only its README is stale).
- **npm 12 changes:** publishes of a new package are staged (a placeholder `0.0.0-stage` shows for a few minutes while npm validates). The account has 2FA with a security key only, so the publish runs in a real terminal with `npm publish <tgz> --auth-type=web` (the Claude Code `!` shell cannot wait for the browser step). npm 12 also prints `npm pack --json` as an object, not an array, which broke our prepack guard; fixed in PR #6.
- Install check from the registry passed: `ultron --version` 0.0.2, `ultron check`, an offline SDLC run (exit 0), no personal data in the installed files.
- Still open: T39 macOS dry run (needs a person on a Mac), `npm deprecate` of 0.0.1 (owner's choice), live Claude run from the installed package.

### T38 — Demo program "Mini build" (owner, 2026-11-27: a demo for the owner's father, a software developer, on his own Mac, after publishing; not urgent)
A short, readable ultron program (about 40 lines) in `examples/demo/mini-build.ult` that builds a tiny piece of software with real agents and lets the viewer take part. The viewer types a one-line feature request (for example "a `slugify(text)` function: lowercase, trim, join words with dashes"). A Planner agent writes a short spec; a human gate asks the viewer to approve it (`approve`, `changes` with a comment, `reject`); a Tester agent writes the tests first; a Developer agent writes the code in a small prepared project; the runtime runs the tests through `exec` (`node --test`) and decides pass or fail itself, retrying up to twice with the failure text (`try (rounds: 3)`); the program prints a result with the spec, the files written and the test outcome. Agents use `haiku` or `sonnet` as needed to keep one run to a few minutes of plan usage. **Rehearsal cap (owner, 2026-11-27): at most 6 full runs in total.** Because the owner's account holds usage credits that a run can draw on once a plan limit is hit, and ultron cannot see whether extra usage is on, every run stops at the first usage-limit message and asks the owner before continuing.
- `ultron check` is `ok`, and an offline run with the fake driver and a fixture set finishes with exit 0 and a passing test run, so the demo has a no-network fallback. *verify_with: cli-output*
- One live run on the plan login (the live smoke rule: at most 8 tiny calls by the tester, plus one full run by the orchestrator, which the owner approves with a stated estimate) finishes with exit 0, the tests written by the Tester pass against the Developer's code, and `run.log` has no unexpected `deny` line. A second request type (for example a function with an edge case) is tried once to check it is not tuned to one example. *verify_with: cli-output*
- `DEMO.md`: the exact commands, the expected output with timings, the prerequisites (Node 22 or newer, Claude Code logged in on the viewer's own plan, no `ANTHROPIC_API_KEY` set), a rehearsal checklist, and what to do when a call fails or the plan limit is reached (use the offline fallback). *verify_with: cli-output* (every command in it is run by the test)
- The program and its toy project are plain files: the demo does not write outside its own folder. *verify_with: vitest*

### T39 — ultron runs on Linux and macOS (owner, 2026-11-27: the owner's father uses a Mac; everything so far was tested on Windows 11 only)
Many reports said "not measured on POSIX or macOS". Known risks: the login on macOS lives in the Keychain, not a file (the Max-plan check, `claude auth status` parsing and the stored-login checks were built and tested against files and Windows); path handling (case-sensitive file systems, `/` separators, the `\?\` and 8.3 code paths must not run); `exec` commands and shells; line endings; temporary folder names; symlinks and file ids.
- The offline test groups pass in a Linux container (`docker run` with the `node:22` image (Node 22 minimum, owner 2026-11-28), repo mounted, `npm ci`, build, lint, the groups, stress). Windows-only tests return early and are listed; every other failure is fixed or filed. *verify_with: vitest*
- A macOS dry run by a human on a real Mac, with a checklist in `INSTALL.md` (install the package, `ultron --version`, `ultron check` and an offline `run` of a shipped example, then `hello.ult` live on that Mac's own plan login); the result is recorded in the task report. Nobody can run it from the Windows machine. *verify_with: cli-output*
- The Max-plan check and the login detection (T35) are shown to work with a Keychain-stored login (the dry run is the proof), or the gap is stated in `INSTALL.md`. *verify_with: cli-output*

### T40 — Agent sessions carry no personal context (found by the OOP sample run, 2026-11-27)
The agent that ran the eleven OOP sample programs live read all 14 session transcripts it produced (under the CLI's own projects folder, not under `.ultron/runs/`) and found that every one contains the owner's personal context: the owner's auto-memory index and notes, the owner's e-mail address and the working tree's git status, although the options say `settingSources: []` and no `CLAUDE.md` is loaded. So whatever the SDK's `claude_code` system-prompt preset and the CLI add on their own (auto-memory, account details, git state) reaches every agent and the model provider. The runtime's design rule is that agents see only what the program and the class give them.
- The tester finds, with at most 8 tiny live calls (the live smoke rule) and by reading the resulting transcript, exactly which of these three sources adds what: auto-memory, the account e-mail, the git status; and which SDK or CLI switch removes each (for example an `autoMemoryEnabled`-style setting or environment variable, an option to leave out git status, or a custom system prompt instead of the preset). The measured list is pinned in a comment. *verify_with: cli-output*
- Offline tests pin what `buildOptions` sends (the options and the environment of the child) so that each of those sources is switched off. Fresh live sessions then contain none of: the owner's memory text, an e-mail address, a git status block. A transcript scan test (on a recorded fixture from T32) fails if any appears. *verify_with: vitest*
- Nothing else changes: the tool guard, the output schema, the log lines; the agents still know today's date and the model ids (the dated facts block the runtime injects on purpose). *verify_with: vitest*
- Note for the parked Max-plan work: if the child's environment is ever restricted to an allow list again (decision 59 on the T21 branch), the switch's name must be on that list. *verify_with: none (note)*

### T41 — A plain `main` entry point next to `program` (owner, 2026-11-27: "i like main better", then "keep it main() itself")
The entry point of a file is `program Name(params) { ... }` today. The owner prefers `main` written plainly, with no type in front of it, and wants the old form to keep working for now. The cheapest moment is before the package is published (T37). (The owner first asked for a datatype before `main`, then chose plain `main(...)`; the typed spellings `Summary main(...)` and `main(...) -> Summary` are NOT part of this task.) New form:
```text
main(file: uri) {
  let s = new Summarizer(tone: plain)
  return s.summarize(path: file)
}
```
A file has exactly one entry point, either `main` or `program`; both in one file is an error naming both lines. The parameters are typed and filled from `--arg`, as today. There is no declared result type: the result is the value the body returns, as for `program` today.
- Grammar, checker, compiler (the compiled program's name, used in messages and the run record, is `main`), interpreter and CLI accept the new form and the old one; `ultron run`, `check`, `build` and `resume` work with either. *verify_with: cli-output*
- `main` is a reserved word: a `fn`, agent, type or variable named `main` elsewhere in the file is an error with a one-line hint, so the entry point is never ambiguous. *verify_with: vitest*
- The old `program Name(...)` form behaves exactly as before: every existing example, fixture and test passes unchanged; a copy of each shipped example in the new form (`examples/main/`) checks `ok`, and `hello` and one OOP sample run live once on the plan login (the live smoke rule). *verify_with: cli-output*
- No user-visible text says Vision: `src/cli/help.ts` line 20 ("Runs programs written in Vision") and the wrong-extension message in `src/cli/project.ts` line 76 ("ultron runs Vision programs") still do (found 2026-11-27 after wave 14); a test scans every string the CLI can print for the old name. *verify_with: vitest*
- README and spec show the new form first and the old one as supported; a spec decision records the choice and the exclusion of both in one file. The backlog item `program-entry-name.md` is marked decided. *verify_with: none (documents)*

### T37a — Publish preparation (added 2026-11-28 from the T37 gate; merged in wave 17)
Package `ultron-lang` with the MIT license, `prepublishOnly`, the tarball name in the guides, and the Jira site out of the shipped files (`ULTRON_JIRA_SITE`). Tests in `tests/acceptance/T37a/`. T37 stays the owner gate: remove `private: true`, read `npm publish --dry-run`, publish with scripts ON.
