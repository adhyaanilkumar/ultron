# T41 tester report

Written by the orchestrator from the tester agent's hand-back text (subagents may not write report files).

**Live calls (tester): 0.** After merge the orchestrator ran `examples/main/hello.ult` and `examples/main/oop/01-class.ult` on the plan login: exit 0, `run.json` program `main`.
**Rounds:** 1 Opus 5.5 developer (FAIL: `escalate (main)` accepted), 2 Fable 5.2 (PASS, 218 tests). The tester also fixed its own two URI tests (raw space in a file URL).
**Decisions pinned by the tester:** a method named `main`, `Main`, a state field, an object key `main:` stay allowed; `program main()` and `new main()` are errors; two entry points across imports are exit 2; enum values and every fn/main/program param are reserved.
**Reviewed list addition:** `tests/acceptance/T29/verify.test.ts` `BASELINE_EXIT_2` gets the 7 `examples/main/oop/*-refused.ult` paths (justified: `isRefused` matches `examples/oop/` only and widening it breaks a pinned count).
**Known wart:** `package main` gives the right first error plus two noisy follow-on errors on line 2 (same for every soft keyword).
