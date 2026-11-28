# T32 tester report (rounds 1-3)

Written by the orchestrator from the tester agents' hand-back text (subagents may not write report files).

**Live calls (tester, round 1): 4 of 8**, haiku, plan login, no API key, isolated folder without spaces, recorded through ultron's SessionManager and SdkDriver:
1. Summarizer.summarize: success, valid Summary (`hello-summary.jsonl`).
2. Lister.names: success, list wrapped as `{"value": [...]}` (`wrapped-list.jsonl`).
3. Prober.flag: ToolSearch denied by the hook, `permission_denials` non-empty (`hook-denied.jsonl`).
4. Short.summarize with maxTurns 1: `error_max_turns`, then the SDK threw (`error-max-turns.jsonl`; only the final `thrown` line was added).

**Third live boundary bug found:** SDK 0.3.331 yields an error result and then throws; `SdkDriver.run` never mapped that result, so every error run became `ApiError: driver failed`.

**Rounds:** 1 Opus 5.5 developer (verifier FAIL: 11 attacks), 2 Fable 5.2 (FAIL: 7 attacks, short user names corrupted fixtures, keep rule too loose), 3 Fable 5.2 (PASS, 109 tests). Fixtures read in full by two testers: no e-mail, key, home path, user name or real session id.

**Known limits:** a user name glued to letters or digits, or used as an identifier key, is not scrubbed; every new recording must be read in full before commit.
