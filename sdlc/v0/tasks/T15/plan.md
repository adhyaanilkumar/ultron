# plan.md — T15 Escalation
Task: T15 (wave 2), round 1. Branch `v0/T15-escalation` (worktree `C:\git\.ultron-work\v0-T15`). Author: Build subagent (developer), 2026-11-25.
Reads: `sdlc/v0/tasks.md` T15; `sdlc/v0/spec.md` §4 rows "try … escalate", "Errors (ErrorKind)", "Escalation"; §6.2 try/escalate row; §6.3; `reference/facts.yaml`; tester's `tests/acceptance/T15/escalation.test.ts` (3e79567), whose stated API this follows.

## Files
| File | Purpose |
|---|---|
| `src/escalation/types.ts` | `ErrorKind` (+ `ERROR_KINDS`), `EscalationRound`, `EscalationInput`, `EscalationResult`, `Escalator` interface |
| `src/escalation/doc.ts` | `writeEscalationDoc(input)`: `<runDir>/escalations/E<n>.md`, YAML frontmatter `{id, class, object, method, kind, rounds, lastErrors, links}` + markdown body. Next number = max existing `E<n>` + 1, created with flag `wx` and retried on `EEXIST` (safe under `parallel for`). `setEscalationIssue(path, key)`: rewrites the frontmatter with `issue:` and keeps the body |
| `src/escalation/file.ts` | `FileEscalator`: only writes the doc |
| `src/escalation/jira.ts` | `JiraEscalator({fetch, env, facts, project?, epic?, log?})`. Order: check `JIRA_EMAIL`/`JIRA_API_TOKEN` in the injected `env` only (no `process.env` fallback; error names the variable, before any fetch) → write doc → `GET /rest/api/3/issue/<epic>?fields=status`; if status category `done`: `GET …/transitions`, pick the first non-done target (prefer `indeterminate`), `POST …/transitions` → `POST /rest/api/3/issue` with `project`, `parent`, `issuetype` (`Story` for `Rejected`, else `Bug`), summary, ADF description → `issue:` key into the doc. Basic auth on every request. Non-2xx → `Error` with method, path, status and Jira's `errorMessages`/`errors`; never the header or token |
| `src/escalation/index.ts` | re-exports |
| `src/index.ts` | re-export `escalation` |
| `tests/unit/escalation-doc.test.ts` | numbering (gaps, non-E files ignored), key write-back keeps body, YAML-unsafe strings round-trip |
| `tests/unit/escalation-jira.test.ts` | transition choice (prefers in-progress; no non-done transition → clear error), fetch rejection → error without token, ADF description, log lines |

## Order
1. Commit this plan.
2. Unit tests (red), then `src/escalation/*` until unit + acceptance tests are green.
3. `npm run build`, `npm run lint`, `npm test`; lessons.md; commit.

## Risks
- Jira v3 `description` must be ADF, not a string: send a minimal ADF doc (one code block with the markdown body).
- Issue type by name (`Bug`/`Story`) relies on ESC's names (ESC has Bug, Story; checked read-only in lesson 6). Ids would be site-specific.
- Token leak via error objects: errors are built from status and the response body only; the auth header lives in a local `Headers` object never attached to errors or logs.
- Concurrent writers numbering docs: `wx` create + retry.

## Proof
- `tests/acceptance/T15/escalation.test.ts` (tester's; not edited) and `tests/unit/escalation-*.test.ts` green under `npm test`; build and lint clean. No real network: tests stub `fetch`.
- Live Jira issue: not in this task (§6.3, owner approval needed).

## MCPs used
- None needed: ESC issue types and transitions were already recorded by the tester (lessons.md #6, read-only Atlassian MCP). No Jira writes.

## Changes made during build
- Round 2 (tester 46db51f: Node's invalid-header `TypeError` and a 401 body both echoed `Basic <base64>` into the thrown error). `jira.ts` now: trims `JIRA_EMAIL`/`JIRA_API_TOKEN` and refuses values with inner whitespace or control characters (error names the variable, not the value); builds `secretForms` (raw + trimmed token, `email:token`, their Base64) and `redact`s them from every thrown error (one outer catch rethrows a redacted `Error`, no `cause`), every log line, and the input before the doc is written (so the doc and the Jira description are clean too). New `tests/unit/escalation-redact.test.ts`.
