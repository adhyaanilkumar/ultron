# T36 tester report

Written by the orchestrator from the tester agent's hand-back text (subagents may not write report files).

**Live calls (tester): 2** hello runs on the plan login (about 2 to 4 SDK calls), no API key; both exit 0.
**Rounds:** 1 (Opus 5.5 developer): PASS after the tester fixed its own defects (shared temp folder race, `describe.runIf` forbidden by T26) and made the smallest reviewed exceptions for `INSTALL.md` in T34 `helpers.ts`, `package.test.ts`, `verify2.test.ts` and `tests/unit/t34-package.test.ts` (each commented "T36: INSTALL.md ships, owner-approved wave 15 merge").
**Checked:** six INSTALL.md error blocks match real source strings; offline blocks (version, check, fake hello run, objects, gate answered on stdin, quit with exit 75, resume hint) run and match; `npm run test:install` never uses a bare `ultron` from PATH.
**After merge (orchestrator):** `ULTRON_LIVE=1 npm run test:install`: pack, install, version, check, run-fake, live-hello all PASS.
**Gaps:** two inline commands in INSTALL.md (the SDLC command, `ultron resume`) are prose and never run by the guide test; `BILLING_VARS` is copied into the script (a test guards drift).
