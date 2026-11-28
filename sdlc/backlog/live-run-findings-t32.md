# Findings from the T32 live recordings (2026-11-27)

**Status:** parked
**Added:** 2026-11-27, T32 tester (4 live calls on haiku)

## 1. Connector list reaches agent sessions
Ultron sessions load the owner's claude.ai connectors (mail, drive, notes, chat and others) into `mcp_servers` at start-up. Their tools stay blocked by the tool hook, but the list of connector names is still sent with the session. T40 removed memory, e-mail and git status, not this. Idea: pass an explicit empty MCP list or disable claude.ai connectors for ultron sessions, and add it to the T33 personal-context scan. Related: user-plugins-in-agent-sessions.md.

## 2. hello.ult wastes a turn on a `file:///` uri
The guard denies the `file:///` form on the first Read; the model retries with a plain path. Idea: show the path form in the prompt, or have the guard accept the uri it handed out.

## 3. Task text said `resultOf`; the function is `mapResult`
Doc slip only; fixed in tasks.md wording when T32 is merged.

## Added 2026-11-28 (T32/T33 testers)
4. **Read-only live folder (T33):** `ULTRON_LIVE_DIR` on an existing folder the user cannot write to is accepted; the run then fails every check with misleading reasons. Checking would need a write; refused by design so far.
5. **Scrubber limits (T32):** a user name glued to letters or digits, or used as an identifier key or MCP server name, is not scrubbed. Read every new recording in full before committing it.
6. **Very long live folder (T33):** the CLI may shorten (hash) the transcript folder name for a very long path, which would make the personal-context check fail. Unmeasured.

## Added 2026-11-28 (wave 16)
7. **Flaky unit test (Windows):** `tests/unit/cli-setup.test.ts` "a claude that never answers: timeout, within the limit plus a little" failed once with `EBUSY: resource busy or locked, rmdir` on its temp folder while another chunk run loaded the machine; 3 of 3 re-runs alone passed. Cause is probably the killed probe's tree still holding the folder at cleanup; retry the `rmdir` a few times.
8. **Windows orphan (T39):** a `claude` that exits and leaves a child that closed its stdout is not killed by the login probe; a Windows job object is the real fix.
9. **Pass/fail of the demo trusts the Developer's code under `node --test`** with the viewer's full environment (see demo-advisories.md).
