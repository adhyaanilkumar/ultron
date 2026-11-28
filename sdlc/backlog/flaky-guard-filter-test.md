# Flaky unit test: `guard-filter.test.ts` fails when the temp folder name contains "bad"

**Status:** parked
**Added:** 2026-11-27, owner (wave 10 review)

## Problem
`tests/unit/guard-filter.test.ts` (7 tests) fails when the random temporary folder name it creates happens to contain the substring `bad`. Line 29 does a substring check for `"bad"` over the whole path, so the test confuses the random folder name with the fixture name. It passed 19/19 in five runs by the T28 round 2 tester and failed once for the T28 developer.

## Idea
Make the check look only at the fixture's own path segment, not the temp folder. A one-line change. It is a unit test, so the developer may fix it; per CLAUDE.md a bug gets a failing test first (a test that forces a temp folder name containing "bad").

## Open questions
None. Small enough to bundle with the next wave.
