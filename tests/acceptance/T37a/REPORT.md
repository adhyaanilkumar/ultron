# T37a tester report (round 1)

Written by the orchestrator from the tester agent's hand-back text (subagents may not write report files).

**Task:** the build part of the owner's publish gate T37 (owner decisions 2026-11-28: npm name `ultron-lang`, license MIT, keep the language name ultron). Nothing is published; `private: true` stays.
**Round 1 (Opus 5.5 developer): PASS**, 79 T37a tests; the tester first fixed 15 older pins (ULTRON_JIRA_SITE in the env of T15/T16/T25 and two unit files; one reviewed T26 allowlist entry for T15's host check; T34 package name) and afterwards 3 older pins for the tracked LICENSE (T34 verify2 x2, unit t34-package).
**Checked:** the final tarball `ultron-lang-0.0.1.tgz` (360 files) scans clean (0 findings; the scanner reads latin1, UTF-16 and URL-decoded forms); drifted `files`, stale `dist/` and untracked root files are refused by `prepublishOnly`; `npm publish --dry-run` lists the expected files (it exits 0 even with `private: true`, because npm's private check sits after the dry-run return; `private: true` does refuse a real publish); 79 source maps hold only relative paths; JiraEscalator order (credentials first), placeholder and host-name refusals.
**After merge (orchestrator):** `ULTRON_LIVE=1 npm run test:install` passed all 6 steps; I removed one checkout path from `examples/oop/RESULTS.md` (scan advisory).
**Known limits:** `--ignore-scripts` still ships stale dist and untracked root files (the publish command is documented with scripts on); the escalator accepts hosts such as `localhost` or `example.atlassian.net.evil.com` (operator chosen).
