# Gate decisions: V0 self-build

| When | Gate | Item | Who | Decision | Comments |
|---|---|---|---|---|---|
| 2026-11-10 | spec | spec.md | adhyaanilkumar | approve | |
| 2026-11-10 | tasks | tasks.md | adhyaanilkumar | approve | T01 first; Jira only on escalation; gap choices accepted |
| 2026-11-10 | plan | T01 plan.md | auto | approve | owner set the plan gate to auto for the self-build; rung R0 kept |
| 2026-11-10 | result | T01 attempt 1 | adhyaanilkumar | approve | 46 tests pass; AC6 awaits a real CI run; known minor defect: Makefile UV ?= uv breaks under nested uv run (path with spaces) |
| 2026-11-10 | merge | v0/T01 into v0-design | adhyaanilkumar | approve | fast-forward |
| 2026-11-10 | settings | max_parallel | adhyaanilkumar | 7 | owner: run all of wave 2 at once |
| 2026-11-10 | attempt | T06 attempt 1 (R3) | engine | fail | 5 failed, 217 passed: work folder enclosing repo, bare git config write, inherited GIT_DIR/GIT_INDEX_FILE; climb to R4 |
| 2026-11-10 | plan | T06 plan.md (revised in attempt 2) | auto | approve | stricter merge rule, WorkFolderOverlapsRepo, form-checked allowlist, sanitised env, diff on temp index |
