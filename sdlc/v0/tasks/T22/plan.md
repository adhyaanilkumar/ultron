# plan.md — T22 Consistent filtered search for write grants
Task: T22 (wave 4, round 1). Branch `v0/T22-search-consistency` + tester commit 5356058. Author: Build subagent (developer), 2026-11-25.
Reads: `sdlc/v0/tasks.md` T22, `sdlc/v0/spec.md` §4.2, decisions 22, 25, 26, 28; `sdlc/v0/tasks/T07/plan.md`, `T20/plan.md`; `src/guard/`; acceptance tests `tests/acceptance/T22/` and the updated T07 test (never edited by the developer).

## Orchestrator ruling (2026-11-25)
Decision 28 also covers a search root that is the project root holding `.agents/` and `.ultron/`: the search is allowed and the PostToolUse filter removes every file name and content line under `.agents/` (except what this object may read) and `.ultron/`. Fail closed when output cannot be filtered.

## Design (PreToolUse `decide(..., "search")` only; the T20 filter is unchanged)
- Workspace: drop T07's "granted dir with a deny glob below it is denied". A search is allowed when the root is not itself matched by a deny glob and a read/write glob matches it or could match below it; the T20 filter drops every hit a Read could not see. A root matched by a deny glob (e.g. `tests/acceptance` under `tests/acceptance/**`) or a denied file stays denied.
- `.agents/`/`.ultron/` ancestor: a root that is a strict ancestor of `.agents/` or `.ultron/` is allowed only when it lies in the workspace and the workspace rule above allows it; otherwise denied as before. `.agents/` and `.ultron/` themselves, and anything inside them, keep their current rules.
- Unchanged: climb, absolute-path, brace-expansion, extglob, `~`, drive and UNC checks in `index.ts`; every Glob expansion is still checked as its own root.
- Fail closed: the PostToolUse filter (T20) already withholds unknown shapes, raw strings, unknown fields and thrown errors; it is registered for `Glob|Grep` with `onFailure: "block"`, so the relaxed rule only applies where the filter runs.

## Files
| File | Purpose |
|---|---|
| `src/guard/policy.ts` | search rule for decision 28 |
| `tests/unit/guard-policy.test.ts` | developer unit tests (TDD, written first) |
| `sdlc/v0/tasks/T22/plan.md` | this plan |

## Order
1. Commit this plan.
2. Unit tests (failing), commit.
3. Change `policy.ts` until unit + T07 + T20 + T22 acceptance tests pass.
4. build, lint, test; commit.

## Risks
- Searching the project root makes the filter do realpath work for every hit under `.agents/`; correctness relies on `decide(..., "read")`, already tested by T07/T20.
- A deny glob that matches only files (e.g. `**/*.secret`) never denies the root; the filter hides those hits.

## Proof
`npm run build`, `npm run lint`, `npm test` green incl. `tests/acceptance/T07/`, `T20/`, `T22/`.

## MCPs used
None.

## Changes made during build
- `policy.ts`: the workspace search rule moved into `workspaceSearch()` (deny if a deny glob matches the root itself; allow if any read/write glob could match at or below it). The `.agents/`/`.ultron/` ancestor check now calls it when the root lies in the workspace. `index.ts` and `filter.ts` unchanged.
- Result: build, lint and test green; 705 tests pass, 1 known T07 skip (Windows file symlink, EPERM). All T07, T20 and T22 acceptance tests pass.
