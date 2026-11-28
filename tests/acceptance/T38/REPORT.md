# T38 tester report (rounds 1-4)

Written by the orchestrator from the tester agent's hand-back text (subagents may not write report files).

**Rounds:** 1 Opus 5.5 (FAIL: a live Tester could not read the spec, the Planner wrote outside `public/`, `tailText` split a surrogate pair, DEMO.md copy nested), 2 Fable 5.2 (PASS offline; then the orchestrator's FIRST FULL LIVE RUN failed: the haiku Tester wrote no test file), 3 Fable 5.2 (full paths in prompts, `ensures exists("<glob>")`; FAIL on two low holes: a junction in the glob prefix, an 8.3 name of `.agents`; Jira ESC-14), 4 Fable 5.2, owner-approved extra round (PASS, 97 T38 tests).
**Live calls (tester):** 5 across rounds 1 and 3 (haiku probes of Planner, Tester, Developer roles), all on the plan login, no API key.
**Orchestrator full live runs (owner cap 6, 3 used):** run 1 failed (Tester wrote nothing, found the model flaw); run 2 slugify exit 0, 36 s, 4 tests passed, no deny; run 3 titleCase exit 0, 31 s, no deny.
**Pins edited by this task:** T34 `verify2.test.ts` sparse-checkout pin made independent of which example sorts first ("T38: examples/demo exists"); T41's required `examples/main/demo/mini-build.ult` copy added instead of editing T41.
**Known limits (backlog `demo-advisories.md`):** generated code runs with the viewer's environment; generated code can overwrite assertion methods; the result's `files` list is what the agents report; secrets printed escaped or encoded are not masked in the failure text.
