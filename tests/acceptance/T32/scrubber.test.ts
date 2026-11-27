// T32 acceptance, criterion 1: the opt-in recorder's scrubber removes session ids, absolute paths, user names, cost
// and timing (and any e-mail or key) from recorded SDK messages, on a sample. Offline. Written by the independent
// tester; developers never edit this file. The API is pinned in helpers.ts.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  allStrings,
  deepFreeze,
  FIXTURES,
  LIVE_DIR,
  loadRecorder,
  RECORDER,
  REPO,
  type ScrubContext,
  scanText,
  valuesAt,
} from "./helpers.js";

const SID_A = "a0a6ddab-f42c-4ba4-91e4-77401ce58f70";
const SID_B = "5f1c2e3d-0000-4abc-8def-123456789abc";
const WIN: ScrubContext = { home: "C:\\Users\\Jane Q Doe", user: "Jane Q Doe", paths: ["D:\\work\\proj"] };
const POSIX: ScrubContext = { home: "/home/jdoe", user: "jdoe", paths: ["/srv/proj"] };
const KEY = "sk-ant-api03-abc_DEF-123xyz";
const MAIL = "jane.doe@example.com";

/** Real shapes (SDK 0.3.331, CLI 2.1.331) with personal values planted in every place they were seen or could be. */
function windowsSample(): Record<string, unknown>[] {
  return [
    {
      type: "system",
      subtype: "init",
      cwd: "D:\\work\\proj\\.agents\\Summarizer\\o1",
      original_cwd: "D:\\work\\proj\\.agents\\Summarizer\\o1",
      session_id: SID_A,
      tools: ["Read", "StructuredOutput"],
      apiKeySource: "none",
      plugins: [{ name: "ultron-context", path: "C:\\Users\\Jane Q Doe\\ultron\\std\\plugins\\ultron-context" }],
      memory_paths: { auto: "C:\\Users\\JANEQD~1\\.claude\\projects\\D--work-proj\\memory" },
      uuid: "65c6f255-b8ce-4b68-a5b7-d013254dd7e7",
    },
    {
      type: "assistant",
      session_id: SID_A,
      timestamp: "2026-11-27T13:42:46.636Z",
      message: {
        content: [
          { type: "text", text: `Hello Jane Q Doe, your mail is ${MAIL} and the key is ${KEY}.` },
          {
            type: "tool_use",
            id: "toolu_01",
            name: "Read",
            input: { file_path: "c:/users/jane q doe/notes/a.md" },
          },
          {
            type: "tool_use",
            id: "toolu_02",
            name: "Read",
            input: { file_path: "file:///C:/Users/Jane%20Q%20Doe/notes/b.md" },
          },
        ],
      },
    },
    {
      type: "user",
      session_id: SID_A,
      timestamp: "2026-11-27T13:42:47.000Z",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_01",
            // JSON text inside a string: the backslashes are doubled here.
            content: '{"path":"C:\\\\Users\\\\Jane Q Doe\\\\notes\\\\a.md","owner":"Jane Q Doe"}',
          },
        ],
      },
      tool_use_result: {
        file: { filePath: "C:\\Users\\Jane Q Doe\\notes\\a.md", content: "x" },
        // A path as an object KEY, nested twice.
        index: { "C:\\Users\\Jane Q Doe\\notes": { "D:\\work\\proj\\ws": 1 } },
      },
      transcript_path: `C:\\Users\\Jane Q Doe\\.claude\\projects\\C--Users-Jane-Q-Doe-proj\\${SID_A}.jsonl`,
      nested: [[[{ deep: { deeper: [`resume ${SID_A} please`] } }]]],
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: SID_A,
      num_turns: 3,
      total_cost_usd: 0.0123,
      duration_ms: 1480,
      duration_api_ms: 2583,
      usage: { input_tokens: 2, output_tokens: 72 },
      modelUsage: { "claude-haiku-5-5": { inputTokens: 1219, costUSD: 0.00036721 } },
      permission_denials: [
        { tool_name: "Read", tool_use_id: "toolu_01", tool_input: { file_path: "C:\\Users\\Jane Q Doe\\x.md" } },
      ],
      result: '{"title":"Garden"}',
      structured_output: { title: "Garden", bullets: ["Tomatoes need sun."], tone: "plain" },
    },
    // A resumed call in a second session: a different id.
    { type: "result", subtype: "error_max_turns", is_error: true, session_id: SID_B, errors: ["x"], num_turns: 1 },
  ];
}

function posixSample(): Record<string, unknown>[] {
  return [
    {
      type: "system",
      subtype: "init",
      cwd: "/srv/proj/.agents/Summarizer/o1",
      session_id: SID_A,
      plugins: [{ name: "ultron-context", path: "/home/jdoe/ultron/std/plugins/ultron-context" }],
    },
    {
      type: "assistant",
      session_id: SID_A,
      message: {
        content: [
          { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/home/jdoe/notes/a.md" } },
          { type: "text", text: "the user jdoe owns /Users/jdoe/x too" },
        ],
      },
    },
    { type: "result", subtype: "success", session_id: SID_A, total_cost_usd: 0.5, duration_ms: 9 },
  ];
}

function leaks(out: unknown, ctx: ScrubContext, extra: string[] = []): string[] {
  const text = allStrings(out).join("\n");
  const lower = text.toLowerCase();
  const bad = [ctx.home, ctx.user, ctx.user.replace(/\s+/g, "-"), ...(ctx.paths ?? []), KEY, MAIL, ...extra];
  const found = bad.filter((b) => lower.includes(b.toLowerCase()));
  // forward-slash and doubled-backslash forms of every path too
  for (const p of [ctx.home, ...(ctx.paths ?? [])]) {
    for (const f of [p.replace(/\\/g, "/"), p.replace(/\\/g, "\\\\"), p.replace(/\\/g, "/").replace(/ /g, "%20")]) {
      if (lower.includes(f.toLowerCase())) found.push(f);
    }
  }
  return found;
}

describe("T32 scrubber: the recorder removes personal values from a Windows sample", () => {
  it("leaves no session id, home folder (any form or case), extra path, user name, e-mail or key anywhere", async () => {
    const { scrub } = await loadRecorder();
    const out = scrub(windowsSample(), WIN);
    expect(leaks(out, WIN, [SID_A, SID_B, "JANEQD~1", "Jane-Q-Doe"])).toEqual([]);
    expect(scanText("sample", JSON.stringify(out), { home: WIN.home, user: WIN.user })).toEqual([]);
  });

  it("scrubs object keys, not only values (a path used as a key, nested)", async () => {
    const { scrub } = await loadRecorder();
    const out = scrub(windowsSample(), WIN) as Record<string, unknown>[];
    const index = (out[2] as { tool_use_result: { index: Record<string, Record<string, unknown>> } }).tool_use_result
      .index;
    expect(Object.keys(index).join("|").toLowerCase()).not.toContain("jane");
    const inner = Object.values(index);
    expect(
      Object.keys(inner[0] ?? {})
        .join("|")
        .toLowerCase(),
    ).not.toContain("d:\\work\\proj");
  });

  it("maps one session id to one placeholder everywhere (also inside longer strings) and two ids to two", async () => {
    const { scrub } = await loadRecorder();
    const out = scrub(windowsSample(), WIN) as Record<string, unknown>[];
    const ids = valuesAt(out, "session_id") as string[];
    expect(ids).toHaveLength(5);
    const a = ids[0] as string;
    const b = ids[4] as string;
    expect(typeof a).toBe("string");
    expect(a).not.toBe("");
    expect(ids.slice(0, 4)).toEqual([a, a, a, a]);
    expect(b).not.toBe(a);
    expect(b).not.toBe("");
    const transcript = out[2]?.transcript_path as string;
    expect(transcript).toContain(a);
    const deep = JSON.stringify(out[2]?.nested);
    expect(deep).toContain(`resume ${a} please`);
  });

  it("zeroes cost and timing numbers at any depth and changes every timestamp", async () => {
    const { scrub } = await loadRecorder();
    const out = scrub(windowsSample(), WIN) as Record<string, unknown>[];
    for (const k of ["total_cost_usd", "costUSD", "duration_ms", "duration_api_ms"]) {
      const vs = valuesAt(out, k);
      expect(vs.length, k).toBeGreaterThan(0);
      for (const v of vs) expect(v, k).toBe(0);
    }
    for (const t of valuesAt(out, "timestamp")) {
      expect(["2026-11-27T13:42:46.636Z", "2026-11-27T13:42:47.000Z"]).not.toContain(t);
    }
  });

  it("keeps what the replay needs: types, subtypes, tool names, structured_output, denials, token counts", async () => {
    const { scrub } = await loadRecorder();
    const before = windowsSample();
    const out = scrub(before, WIN) as Record<string, unknown>[];
    expect(out).toHaveLength(before.length);
    expect(out.map((m) => [m.type, m.subtype])).toEqual(before.map((m) => [m.type, m.subtype]));
    const r = out[3] as Record<string, unknown>;
    expect(r.structured_output).toEqual({ title: "Garden", bullets: ["Tomatoes need sun."], tone: "plain" });
    expect(r.is_error).toBe(false);
    expect(r.num_turns).toBe(3);
    expect(r.usage).toEqual({ input_tokens: 2, output_tokens: 72 });
    expect(r.result).toBe('{"title":"Garden"}');
    const denials = r.permission_denials as { tool_name: string; tool_use_id: string }[];
    expect(denials.map((d) => [d.tool_name, d.tool_use_id])).toEqual([["Read", "toolu_01"]]);
    const content = (out[1] as { message: { content: { type: string; name?: string }[] } }).message.content;
    expect(content.map((c) => [c.type, c.name])).toEqual([
      ["text", undefined],
      ["tool_use", "Read"],
      ["tool_use", "Read"],
    ]);
    expect((out[0] as { tools: unknown }).tools).toEqual(["Read", "StructuredOutput"]);
    expect((out[4] as { errors: unknown }).errors).toEqual(["x"]);
  });

  it("is pure (a deep-frozen input is not changed) and idempotent", async () => {
    const { scrub } = await loadRecorder();
    const input = deepFreeze(windowsSample());
    const copy = JSON.parse(JSON.stringify(input));
    const once = scrub(input as unknown[], WIN);
    expect(JSON.parse(JSON.stringify(input))).toEqual(copy);
    expect(scrub(once, WIN)).toEqual(once);
  });
});

describe("T32 scrubber: POSIX paths and odd input", () => {
  it("scrubs /home/<user>, /Users/<user>, the extra path and the user name", async () => {
    const { scrub } = await loadRecorder();
    const out = scrub(posixSample(), POSIX);
    expect(leaks(out, POSIX, [SID_A, "/Users/jdoe"])).toEqual([]);
    expect(valuesAt(out, "total_cost_usd")).toEqual([0]);
    expect(valuesAt(out, "duration_ms")).toEqual([0]);
  });

  it("an empty list is an empty list; null, booleans, numbers and non-object lines pass through unchanged", async () => {
    const { scrub } = await loadRecorder();
    expect(scrub([], WIN)).toEqual([]);
    const odd = [null, true, 7, "plain line", [1, [2, null]], { type: "x", n: null, ok: false, num_turns: 4 }];
    expect(scrub(odd, WIN)).toEqual(odd);
  });

  it("does not throw on a session_id that is not a string, and leaves it as it was", async () => {
    const { scrub } = await loadRecorder();
    const odd = [
      { type: "result", session_id: 42 },
      { type: "result", session_id: null },
    ];
    expect(scrub(odd, WIN)).toEqual(odd);
  });
});

describe("T32 recorder: opt-in, capped, never part of npm test", () => {
  it("lists at most 8 cases, including the four committed fixture names", async () => {
    const { CASES } = await loadRecorder();
    expect(Array.isArray(CASES)).toBe(true);
    expect(CASES.length).toBeGreaterThanOrEqual(4);
    expect(CASES.length).toBeLessThanOrEqual(8);
    const names = CASES.map((c) => c.name);
    for (const f of Object.values(FIXTURES)) expect(names).toContain(f.replace(/\.jsonl$/, ""));
  });

  it("refuses to run without ULTRON_LIVE=1: exits non-zero, says so, writes no fixture", async () => {
    await loadRecorder();
    const before = readdirSync(LIVE_DIR).map((f) => `${f}:${readFileSync(`${LIVE_DIR}/${f}`, "utf8").length}`);
    const env = { ...process.env };
    delete env.ULTRON_LIVE;
    const r = spawnSync(process.execPath, [RECORDER], { cwd: REPO, env, encoding: "utf8", timeout: 20_000 });
    expect(r.status).not.toBe(0);
    expect(r.status).not.toBeNull();
    expect(`${r.stdout}${r.stderr}`).toContain("ULTRON_LIVE");
    const after = readdirSync(LIVE_DIR).map((f) => `${f}:${readFileSync(`${LIVE_DIR}/${f}`, "utf8").length}`);
    expect(after).toEqual(before);
  });

  it("is not run by npm test: no test script and no test file runs it", () => {
    const pkg = JSON.parse(readFileSync(`${REPO}/package.json`, "utf8")) as { scripts: Record<string, string> };
    for (const [name, cmd] of Object.entries(pkg.scripts)) {
      if (name === "test" || name.startsWith("pre") || name.startsWith("post"))
        expect(cmd).not.toContain("record-live");
    }
    expect(pkg.scripts.test).not.toContain("record-live");
  });
});
