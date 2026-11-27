// T32 verify (round 1, separate tester, Opus 5.5): attacks on the developer's round-1 code (9c17abb) beyond the
// acceptance tests: SdkDriver's new catch, ReplayDriver/readRecording edges, the scrubber's misses, and the
// recorder's live path (with the SDK mocked: no live call is made here). Developers never edit this file.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Built } from "../../../src/cli/project.js";
import { mapResult, SdkDriver } from "../../../src/session/index.js";
import { PLAN_AUTH_VARS } from "../../../src/session/plan-guard.js";
import type { DriverEvent, SessionResult } from "../../../src/session/types.js";
import { buildFile, makeWorld, type World } from "../T30/helpers.js";
import { optionsFor } from "../T31/helpers.js";
import { FIXTURES, fixture, LIVE_DIR, LIVE_PROGRAM, loadRecorder, loadReplay, RECORDER, REPO } from "./helpers.js";

// The recorder's live path imports the SDK; here it is a counting fake (no live call is ever made in this file).
const sdk = vi.hoisted(() => ({ calls: 0, make: (() => []) as (args: unknown) => unknown[] }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: (args: unknown) => {
    sdk.calls++;
    const msgs = sdk.make(args);
    return (async function* () {
      for (const m of msgs) yield m;
    })();
  },
}));

// The recorder's writes to tests/fixtures/live/*.jsonl are caught here instead of reaching the committed fixtures
// (other T32 test files read them in parallel).
const caught = vi.hoisted(() => ({ writes: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const writeFileSync = ((file: unknown, ...rest: unknown[]) => {
    if (typeof file === "string" && /[\\/]fixtures[\\/]live[\\/][^\\/]+\.jsonl$/.test(file)) {
      caught.writes.push(file);
      return;
    }
    return (fs.writeFileSync as (...a: unknown[]) => void)(file, ...rest);
  }) as typeof fs.writeFileSync;
  return { ...fs, default: { ...fs, writeFileSync }, writeFileSync };
});

let w: World;
beforeEach(() => {
  for (const v of PLAN_AUTH_VARS) vi.stubEnv(v, "");
  w = makeWorld();
});
afterEach(() => {
  vi.unstubAllEnvs();
  w.cleanup();
});

let liveBuilt: Built | undefined;
async function live(): Promise<Built> {
  liveBuilt ??= await buildFile(REPO, LIVE_PROGRAM);
  return liveBuilt;
}

async function listerOptions(): Promise<Record<string, unknown>> {
  const built = await live();
  const ir = built.classes.Lister;
  if (!ir) throw new Error("no Lister");
  return optionsFor(w, built, ir, ir.methods.names?.output).options;
}

/** A fake query() stream: yields `msgs`, then throws `thrown` (when given). */
function fakeQuery(msgs: unknown[], thrown?: { value: unknown }) {
  return (() =>
    (async function* () {
      for (const m of msgs) yield m;
      if (thrown) throw thrown.value;
    })()) as never;
}

async function runSdk(query: never, options: Record<string, unknown>): Promise<DriverEvent[]> {
  const events: DriverEvent[] = [];
  for await (const e of new SdkDriver({ query }).run({ key: "Lister.names", prompt: "p", options })) events.push(e);
  return events;
}

function lastResult(events: DriverEvent[]): SessionResult {
  const last = events[events.length - 1];
  if (last?.type !== "result") throw new Error(`last event is ${JSON.stringify(last)}`);
  return last.result;
}

const result = (subtype: string, extra: Record<string, unknown> = {}) => ({
  type: "result",
  subtype,
  is_error: subtype !== "success",
  session_id: "s1",
  num_turns: 1,
  total_cost_usd: 0,
  ...extra,
});

// ------------------------------------------------------------------ (a) SdkDriver's catch

describe("T32 verify (a): SdkDriver maps an error result the SDK throws after, and nothing else", () => {
  for (const subtype of ["error_max_budget_usd", "error_during_execution", "error_max_turns"]) {
    it(`${subtype} then a throw: the result's subtype, not a driver failure`, async () => {
      const opts = await listerOptions();
      const events = await runSdk(fakeQuery([result(subtype)], { value: new Error("returned an error result") }), opts);
      expect(lastResult(events).subtype).toBe(subtype);
    });
  }

  it("an API-error turn (success + is_error) then a throw maps to error_during_execution", async () => {
    const opts = await listerOptions();
    const r = result("success", { is_error: true, result: "API Error: 500" });
    const events = await runSdk(fakeQuery([r], { value: new Error("boom") }), opts);
    expect(lastResult(events).subtype).toBe("error_during_execution");
  });

  it("a success then a throw stays a driver failure (the same error object)", async () => {
    const opts = await listerOptions();
    const err = new Error("after success");
    await expect(runSdk(fakeQuery([result("success")], { value: err }), opts)).rejects.toBe(err);
  });

  it("a throw before any result stays a driver failure (the same error object)", async () => {
    const opts = await listerOptions();
    const err = new Error("early");
    await expect(
      runSdk(fakeQuery([{ type: "assistant", message: { content: [] } }], { value: err }), opts),
    ).rejects.toBe(err);
  });

  it("a non-Error throw before any result is re-thrown as is", async () => {
    const opts = await listerOptions();
    await expect(runSdk(fakeQuery([], { value: "plain string" }), opts)).rejects.toBe("plain string");
  });

  it("a non-Error throw after an error result maps the result", async () => {
    const opts = await listerOptions();
    const events = await runSdk(fakeQuery([result("error_max_turns")], { value: 42 }), opts);
    expect(lastResult(events).subtype).toBe("error_max_turns");
  });

  it("two results, error then success, then a throw: a driver failure (the last result was a success)", async () => {
    const opts = await listerOptions();
    const err = new Error("late");
    await expect(runSdk(fakeQuery([result("error_max_turns"), result("success")], { value: err }), opts)).rejects.toBe(
      err,
    );
  });

  it("an unknown result subtype then a throw maps to error_during_execution naming the subtype", async () => {
    const opts = await listerOptions();
    const events = await runSdk(fakeQuery([result("error_brand_new")], { value: new Error("x") }), opts);
    const r = lastResult(events);
    expect(r.subtype).toBe("error_during_execution");
    expect(r.errors.join(" ")).toContain("error_brand_new");
  });

  it("T40: a plugin-check failure still surfaces when closing the stream throws", async () => {
    const opts = await listerOptions();
    const init = { type: "system", subtype: "init", plugins: "not-a-list", session_id: "s1" };
    let i = 0;
    const query = (() => ({
      [Symbol.asyncIterator]() {
        return this;
      },
      async next() {
        i++;
        if (i === 1) return { value: init, done: false };
        return { value: result("success"), done: false };
      },
      async return() {
        throw new Error("AbortError: the operation was aborted");
      },
    })) as never;
    await expect(runSdk(query, opts)).rejects.toThrow(/session plugin did not load/);
  });

  it("T40: a plugin-check failure surfaces when the stream ends normally after the stop", async () => {
    const opts = await listerOptions();
    const init = { type: "system", subtype: "init", plugins: "not-a-list", session_id: "s1" };
    await expect(runSdk(fakeQuery([init, result("success")]), opts)).rejects.toThrow(/session plugin did not load/);
  });

  it("T40: a plugin-check failure surfaces even if the stream throws an error result echo after the stop", async () => {
    const opts = await listerOptions();
    const init = { type: "system", subtype: "init", plugins: "not-a-list", session_id: "s1" };
    await expect(
      runSdk(fakeQuery([init], { value: new Error("Claude Code returned an error result: aborted") }), opts),
    ).rejects.toThrow(/session plugin did not load/);
  });
});

// ------------------------------------------------------------------ (b) ReplayDriver / readRecording

describe("T32 verify (b): ReplayDriver and readRecording edges", () => {
  it("readRecording: an array line, a null line and a number line each throw naming their line", async () => {
    const { readRecording } = await loadReplay();
    for (const [body, line] of [
      ['{"type":"a"}\n[1,2]\n', 2],
      ['{"type":"a"}\n\n\nnull\n', 4],
      ["7\n", 1],
    ] as const) {
      const f = join(w.root, `bad${line}.jsonl`);
      writeFileSync(f, body, "utf8");
      expect(() => readRecording(f)).toThrow(new RegExp(`line ${line}\\b`));
    }
  });

  it("readRecording: CRLF line endings read the same as LF", async () => {
    const { readRecording } = await loadReplay();
    const f = join(w.root, "crlf.jsonl");
    writeFileSync(f, '{"type":"a"}\r\n\r\n{"type":"b"}\r\n', "utf8");
    expect(readRecording(f)).toEqual([{ type: "a" }, { type: "b" }]);
  });

  it("placeholders in keys, unknown placeholders and nested arrays replay; the recording is unchanged", async () => {
    const { ReplayDriver } = await loadReplay();
    const opts = await listerOptions();
    const extra = { "<CWD>\\a.md": "<OTHER>\\b", list: [["<CWD>/x"]] };
    const rec = [
      { type: "assistant", message: { content: [] }, extra },
      result("success", { structured_output: { value: ["a"] } }),
    ];
    const d = new ReplayDriver({ fixtures: { "Lister.names": [rec] } });
    const events: DriverEvent[] = [];
    for await (const e of d.run({ key: "Lister.names", prompt: "p", options: opts })) events.push(e);
    expect(lastResult(events).subtype).toBe("success");
    expect(Object.keys(extra)).toContain("<CWD>\\a.md");
    expect(extra.list).toEqual([["<CWD>/x"]]);
  });

  it("a recorded tool_use whose input is not an object still goes through the hooks (no crash)", async () => {
    const { ReplayDriver } = await loadReplay();
    const opts = await listerOptions();
    const rec = [
      {
        type: "assistant",
        session_id: "s1",
        message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: "rm -rf /" }, null, 5] },
      },
      result("success", { structured_output: { value: ["a"] } }),
    ];
    const d = new ReplayDriver({ fixtures: { "Lister.names": [rec] } });
    const events: DriverEvent[] = [];
    for await (const e of d.run({ key: "Lister.names", prompt: "p", options: opts })) events.push(e);
    expect(lastResult(events).subtype).toBe("success");
  });

  it("a recording with no result fails as SdkDriver's 'without a result message'", async () => {
    const { ReplayDriver } = await loadReplay();
    const opts = await listerOptions();
    const d = new ReplayDriver({ fixtures: { "Lister.names": [[{ type: "assistant", message: { content: [] } }]] } });
    const run = async () => {
      for await (const _ of d.run({ key: "Lister.names", prompt: "p", options: opts })) {
        // drain
      }
    };
    await expect(run()).rejects.toThrow(/without a result message/);
  });

  it("a key with an empty recording list, and a 'thrown' line without a message, both fail cleanly", async () => {
    const { ReplayDriver } = await loadReplay();
    const opts = await listerOptions();
    const drain = async (d: InstanceType<Awaited<ReturnType<typeof loadReplay>>["ReplayDriver"]>) => {
      for await (const _ of d.run({ key: "Lister.names", prompt: "p", options: opts })) {
        // drain
      }
    };
    await expect(drain(new ReplayDriver({ fixtures: { "Lister.names": [] } }))).rejects.toThrow(/Lister\.names/);
    await expect(drain(new ReplayDriver({ fixtures: { "Lister.names": [[{ type: "thrown" }]] } }))).rejects.toThrow();
  });

  it("a prototype key (__proto__ / toString) is not taken for a recording", async () => {
    const { ReplayDriver } = await loadReplay();
    const opts = await listerOptions();
    const d = new ReplayDriver({ fixtures: {} });
    for (const key of ["toString", "__proto__", "constructor"]) {
      const run = async () => {
        for await (const _ of d.run({ key, prompt: "p", options: opts })) {
          // drain
        }
      };
      await expect(run(), key).rejects.toThrow(/no recording/);
    }
  });
});

// ------------------------------------------------------------------ (c) the scrubber's misses

const HOME = "C:\\Users\\Jane Q Doe";
const USER = "Jane Q Doe";
const leaks = (out: unknown) => {
  const s = JSON.stringify(out);
  return /jane|doe|example\.org|%40/i.test(s) ? s : "";
};

describe("T32 verify (c): scrub() leaves no user name, home path or e-mail in any written form", () => {
  const cases: [string, unknown][] = [
    ["a file URI with an encoded drive colon", { u: "file:///c%3A/Users/Jane%20Q%20Doe/proj/a.md" }],
    ["a URL-encoded backslash home path", { u: "C:%5CUsers%5CJane%20Q%20Doe%5Cproj" }],
    ["the user name URL-encoded on its own", { u: "owner=Jane%20Q%20Doe" }],
    ["the user name form-encoded", { u: "owner=Jane+Q+Doe" }],
    ["the user name with underscores", { u: "Jane_Q_Doe" }],
    ["an e-mail URL-encoded", { u: "mailto:jane.doe%40example.org" }],
    ["an e-mail in a key, nested in arrays", { a: [[{ "jane.doe@example.org": [["x"]] }]] }],
    ["a home path in other case inside nested arrays", { a: [[["c:/USERS/jane q doe/x"]]] }],
    ["a WSL home path", { u: "/mnt/c/Users/Jane Q Doe/proj" }],
    ["a quadruple-escaped home path (JSON in JSON in a string)", { u: "C:\\\\\\\\Users\\\\\\\\Jane Q Doe" }],
  ];
  for (const [name, value] of cases) {
    it(name, async () => {
      const { scrub } = await loadRecorder();
      expect(leaks(scrub([value], { home: HOME, user: USER }))).toBe("");
    });
  }

  it("cost and timing numbers under their keys are zeroed even inside arrays", async () => {
    const { scrub } = await loadRecorder();
    const out = scrub([{ duration_ms: [1234], total_cost_usd: [0.5] }], { home: HOME, user: USER }) as {
      duration_ms: number[];
      total_cost_usd: number[];
    }[];
    expect(out[0]?.duration_ms).toEqual([0]);
    expect(out[0]?.total_cost_usd).toEqual([0]);
  });

  it("a session id under a camelCase key (sessionId) is scrubbed", async () => {
    const { scrub } = await loadRecorder();
    const id = "0f5c2a4e-1111-4222-8333-944455556666";
    const out = scrub([{ sessionId: id }, { note: `see ${id}` }], { home: HOME, user: USER });
    expect(JSON.stringify(out)).not.toContain(id);
  });
});

// ------------------------------------------------------------------ (c) the recorder's live path, SDK mocked

describe("T32 verify (c): the recorder's live path (SDK mocked; no live call)", () => {
  const files = Object.values(FIXTURES).map((f) => join(LIVE_DIR, f));
  let saved: string[] = [];
  let argv1: string | undefined;
  beforeEach(() => {
    saved = files.map((f) => readFileSync(f, "utf8"));
    argv1 = process.argv[1];
    sdk.calls = 0;
    caught.writes = [];
    process.exitCode = undefined;
  });
  afterEach(() => {
    files.forEach((f, i) => {
      writeFileSync(f, saved[i] as string, "utf8");
    });
    process.argv[1] = argv1 as string;
    process.exitCode = undefined;
  });

  /** Runs the recorder's main() as `node scripts/record-live.mjs`, and returns its exit code. */
  async function runRecorder(): Promise<number> {
    process.argv[1] = RECORDER;
    vi.resetModules();
    await import(`${pathToFileURL(RECORDER).href}?run=${Date.now()}`);
    await vi.waitFor(
      () => {
        if (process.exitCode === undefined) throw new Error("recorder still running");
      },
      { timeout: 60_000, interval: 50 },
    );
    return Number(process.exitCode);
  }

  it("makes at most 8 live calls in all, even when every answer breaks its contract (repairs count)", async () => {
    vi.stubEnv("ULTRON_LIVE", "1");
    sdk.make = () => [result("success", { structured_output: { not: "the schema" } })];
    await runRecorder();
    expect(sdk.calls).toBeGreaterThan(0);
    expect(sdk.calls).toBeLessThanOrEqual(8);
  }, 90_000);

  it("with a billing variable set: no call, a non-zero exit, and the committed fixtures are not overwritten", async () => {
    vi.stubEnv("ULTRON_LIVE", "1");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-fake-for-test");
    sdk.make = () => [result("success")];
    const code = await runRecorder();
    expect(sdk.calls).toBe(0);
    expect.soft(code, "exit code").not.toBe(0);
    expect.soft(caught.writes, "fixture files the recorder (over)wrote").toEqual([]);
    files.forEach((f, i) => {
      expect.soft(readFileSync(f, "utf8"), f).toBe(saved[i]);
    });
  }, 90_000);

  it("round 2: stops at the first failed case; the good case before it is written, no later case is", async () => {
    vi.stubEnv("ULTRON_LIVE", "1");
    const hello = fixture("hello").filter((m) => m.type !== "system" && m.type !== "thrown");
    let n = 0;
    sdk.make = () => {
      n++;
      return n === 1 ? hello : [result("success", { structured_output: { not: "the schema" } })];
    };
    const code = await runRecorder();
    expect(code).toBe(1);
    expect(caught.writes.map((f) => f.replace(/^.*[\\/]/, ""))).toEqual(["hello-summary.jsonl"]);
    expect(sdk.calls).toBeLessThanOrEqual(4); // 1 for hello + at most 3 for the failed Lister case
  }, 90_000);

  for (const dir of [undefined, "Z:\\no\\such\\folder", join(REPO, "package.json")]) {
    it(`round 2: billing refusal exits 2 and writes nothing (ULTRON_LIVE_DIR=${String(dir)})`, async () => {
      vi.stubEnv("ULTRON_LIVE", "1");
      vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-fake-for-test");
      if (dir !== undefined) vi.stubEnv("ULTRON_LIVE_DIR", dir);
      const code = await runRecorder();
      expect(code).toBe(2);
      expect(sdk.calls).toBe(0);
      expect(caught.writes).toEqual([]);
    }, 90_000);
  }

  it("round 2: an unusable ULTRON_LIVE_DIR (no billing variable) fails with no call and no fixture write", async () => {
    vi.stubEnv("ULTRON_LIVE", "1");
    vi.stubEnv("ULTRON_LIVE_DIR", join(REPO, "package.json"));
    const code = await runRecorder();
    expect(code).not.toBe(0);
    expect(sdk.calls).toBe(0);
    expect(caught.writes).toEqual([]);
  }, 90_000);

  it("the fixtures used above are the committed ones (sanity: hello has a result)", () => {
    expect(fixture("hello").some((m) => m.type === "result")).toBe(true);
    expect(mapResult(result("error_max_turns")).subtype).toBe("error_max_turns");
  });
});
