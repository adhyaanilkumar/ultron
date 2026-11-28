# T33 tester report (rounds 1-4)

Written by the orchestrator from the tester agent's hand-back text (subagents may not write report files).

**Live calls (tester, round 1): 5 model calls** (haiku, plan login, no key) plus `--version` and `claude plugin validate` on both CLIs (installed 2.1.332, bundled 2.1.331; both pass with warnings). Findings: the denied-tool check needs maxTurns 2; SDK 0.3.331 throws right after an error result; transcripts live at `~/.claude/projects/<cwd slug>/<session>.jsonl`.

**Rounds:** 1 Opus 5.5 (FAIL: failing `--version` wrote "unknown" into versions.json; two defects in the tester's own tests), 2 Fable 5.2 (FAIL: junction into the repo passed the live-folder rule), 3 Fable 5.2 (FAIL: a file accepted as live folder; Jira ESC-13), 4 Fable 5.2, owner-approved extra round (PASS, 160 tests).

**First real run after merge (orchestrator, 2026-11-28):** `ULTRON_LIVE=1 npm run test:live`: 7 of 8 calls, all 6 checks passed.

**Known limit:** an existing but read-only live folder is accepted and fails later (see backlog).
