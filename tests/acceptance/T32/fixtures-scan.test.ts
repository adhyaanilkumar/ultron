// T32 acceptance, criterion 2: at least four recorded cases are committed (structured success, wrapped non-object,
// hook denial, error_max_turns), and a scan fails the build if any fixture holds an `sk-ant-` key, an e-mail
// address, a home-folder path (or this machine's user name, or a real session id). Offline. Written by the
// independent tester; developers never edit this file.
//
// LIVE CALLS (tester, 2026-11-27; live smoke rule cap 8, used 4). Plan login, no API key or billing variable set,
// parent CLAUDE_CODE_* variables removed, SDK 0.3.331 query() and its bundled CLI 2.1.331, haiku
// (claude-haiku-5-5), isolated project folder without spaces, each call through ultron's own SessionManager +
// SdkDriver + buildOptions with query() teed to record every message (program: tests/fixtures/live/t32live.ult).
//   1 Summarizer.summarize (maxTurns 4): success, 5 turns, Summary; first Read of the file:/// uri denied by the
//     guard (':'), then the plain path was read                                               -> hello-summary
//   2 Lister.names (2): success, structured_output {"value":[3 fruits]}, unwrapped              -> wrapped-list
//   3 Prober.flag (3): success {"value":true}, permission_denials [ToolSearch], T31 deny line   -> hook-denied
//   4 Short.summarize (1): result error_max_turns yielded, THEN query() threw "Claude Code returned an error
//     result: Reached maximum number of turns (1)"; ultron reported ApiError (bug, see replay.test.ts)
//                                                                                             -> error-max-turns
// All four are real; only the last `{"type":"thrown"}` line of error-max-turns was added by the tester to record
// the throw. Scrubbed before commit (placeholders <CWD>, <ROOT>, <REPO>, <HOME>, <USER>, <PIPE>, <SIGNATURE>,
// session-1; cost, *_ms, duration*, resetsAt, utilization set to 0; timestamps fixed; the account's claude.ai
// connector names in mcp_servers replaced by connector-N and their "(MCP)" commands dropped). Every file was read in
// full after scrubbing.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isValid } from "../../../src/runtime/ajv.js";
import { CLI_WRAPPER_KEY } from "../../../src/session/cli-schema.js";
import { buildExample } from "../T30/helpers.js";
import { FIXTURES, fixture, LIVE_DIR, LIVE_PROGRAM, readJsonl, resultOf, scanDir, scanText } from "./helpers.js";

describe("T32 fixtures: the four recorded cases are committed with the real shapes", () => {
  it("every fixture file parses as JSONL objects and starts with the CLI's system init message", () => {
    for (const f of Object.values(FIXTURES)) {
      const msgs = readJsonl(join(LIVE_DIR, f));
      expect(msgs.length, f).toBeGreaterThan(2);
      for (const m of msgs) expect(typeof m === "object" && m !== null && !Array.isArray(m), f).toBe(true);
      expect([msgs[0]?.type, msgs[0]?.subtype], f).toEqual(["system", "init"]);
      expect(
        msgs.filter((m) => m.type === "result"),
        f,
      ).toHaveLength(1);
    }
  });

  it("hello-summary: a success whose structured_output is a valid hello Summary", async () => {
    const r = resultOf(fixture("hello"));
    expect(r.subtype).toBe("success");
    expect(r.is_error).toBe(false);
    const built = await buildExample("examples/hello.ult");
    const out = built.classes.Summarizer?.methods.summarize?.output;
    expect(out).toBeDefined();
    expect(isValid(out as never, r.structured_output)).toBe(true);
  });

  it("wrapped-list: a list result arrives wrapped in the one T30 property", () => {
    const r = resultOf(fixture("wrapped"));
    expect(r.subtype).toBe("success");
    const so = r.structured_output as Record<string, unknown>;
    expect(Object.keys(so)).toEqual([CLI_WRAPPER_KEY]);
    expect(Array.isArray(so[CLI_WRAPPER_KEY])).toBe(true);
  });

  it("hook-denied: permission_denials is non-empty and names the tool the hook refused", () => {
    const msgs = fixture("denied");
    const r = resultOf(msgs);
    const denials = r.permission_denials as { tool_name: string }[];
    expect(denials.length).toBeGreaterThan(0);
    expect(denials.map((d) => d.tool_name)).toContain("ToolSearch");
    const used = msgs.flatMap((m) =>
      m.type === "assistant" ? ((m.message as { content: { type: string; name?: string }[] }).content ?? []) : [],
    );
    expect(used.some((c) => c.type === "tool_use" && c.name === "ToolSearch")).toBe(true);
  });

  it("error-max-turns: the result subtype is error_max_turns, then the SDK's throw is recorded", () => {
    const msgs = fixture("maxTurns");
    expect(resultOf(msgs).subtype).toBe("error_max_turns");
    const last = msgs[msgs.length - 1] as Record<string, unknown>;
    expect(last.type).toBe("thrown");
    expect(String(last.message)).toContain("Reached maximum number of turns");
  });

  it("the program the fixtures were recorded with is committed next to them", () => {
    expect(existsSync(LIVE_PROGRAM)).toBe(true);
    expect(scanText(LIVE_PROGRAM, readFileSync(LIVE_PROGRAM, "utf8"))).toEqual([]);
  });
});

describe("T32 scan: no fixture holds a key, an e-mail, a home path, the user name or a real session id", () => {
  it("tests/fixtures/live is clean", () => {
    expect(scanDir(LIVE_DIR)).toEqual([]);
  });

  describe("the scan fails on a planted bad fixture (each kind)", () => {
    let dir = "";
    afterEach(() => {
      if (dir) rmSync(dir, { recursive: true, force: true });
      dir = "";
    });
    const me = { home: "C:\\Users\\Jane Q Doe", user: "Jane Q Doe" };
    const planted: [string, string, string][] = [
      ["api-key", "key", '{"type":"assistant","text":"use sk-ant-api03-AbC_dEf-1"}'],
      ["e-mail", "mail", '{"type":"system","account":{"email":"someone.else+x@mail.example.org"}}'],
      ["home-path", "win", '{"cwd":"C:\\\\Users\\\\Bob\\\\proj"}'],
      ["home-path", "win-fwd", '{"cwd":"c:/users/bob/proj"}'],
      ["home-path", "win-short", '{"cwd":"D:\\\\BOBSMI~1\\\\x"}'],
      ["home-path", "linux", '{"cwd":"/home/bob/proj"}'],
      ["home-path", "mac", '{"cwd":"/Users/bob/proj"}'],
      ["home-path", "projects", '{"dir":"C--Users-Bob-proj"}'],
      ["home-path", "this-home", '{"note":"c:/users/jane q doe/x"}'],
      ["user-name", "this-user", '{"text":"Hi jane-q-doe"}'],
      ["session-id", "sid", '{"session_id":"a0a6ddab-f42c-4ba4-91e4-77401ce58f70"}'],
    ];
    for (const [kind, name, line] of planted) {
      it(`${name}: reported as ${kind}`, () => {
        dir = mkdtempSync(join(tmpdir(), "t32-scan-"));
        writeFileSync(join(dir, "ok.jsonl"), '{"type":"system","cwd":"<CWD>","session_id":"session-1"}\n', "utf8");
        writeFileSync(join(dir, `${name}.jsonl`), `${line}\n`, "utf8");
        const found = scanDir(dir, me);
        expect(found.length).toBeGreaterThan(0);
        expect(found.map((f) => f.kind)).toContain(kind);
        expect(found.every((f) => f.file.endsWith(`${name}.jsonl`))).toBe(true);
      });
    }
  });
});
