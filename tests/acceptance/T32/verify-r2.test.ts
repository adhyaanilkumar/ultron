// T32 verify, round 2 (separate tester, Opus 5.5): attacks on the developer's round-2 code (c25409a): the word-rule
// scrubber (over- and under-scrubbing), the plugin alarm's precedence in SdkDriver, meterCalls / LiveCapError and
// the recordingProblem keep rule. Offline; no live call. Developers never edit this file.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Built } from "../../../src/cli/project.js";
import { mapResult, SdkDriver } from "../../../src/session/index.js";
import { PLAN_AUTH_VARS } from "../../../src/session/plan-guard.js";
import type { DriverEvent } from "../../../src/session/types.js";
import { buildFile, makeWorld, type World } from "../T30/helpers.js";
import { optionsFor } from "../T31/helpers.js";
import { fixture, LIVE_PROGRAM, loadRecorder, REPO, resultOf } from "./helpers.js";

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
async function listerOptions(): Promise<Record<string, unknown>> {
  liveBuilt ??= await buildFile(REPO, LIVE_PROGRAM);
  const ir = liveBuilt.classes.Lister;
  if (!ir) throw new Error("no Lister");
  return optionsFor(w, liveBuilt, ir, ir.methods.names?.output).options;
}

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

const result = (subtype: string, extra: Record<string, unknown> = {}) => ({
  type: "result",
  subtype,
  is_error: subtype !== "success",
  session_id: "s1",
  num_turns: 1,
  total_cost_usd: 0,
  ...extra,
});

interface Round2Recorder {
  scrub(messages: unknown[], ctx: { home: string; user: string; paths?: string[] }): unknown[];
  meterCalls(
    q: (a: unknown) => unknown,
    cap?: number,
  ): { query: (a: unknown) => unknown; calls: () => number; refused: () => boolean };
  LiveCapError: new (cap: number) => Error;
  recordingProblem(c: { expect: string; name?: string }, messages: unknown[], calls: number): string | undefined;
  CASES: { name: string; expect: string }[];
  LIVE_CALL_CAP: number;
}
const round2 = async () => (await loadRecorder()) as unknown as Round2Recorder;

/** Every key of `v`, at any depth, in order. */
function keysOf(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) for (const x of v) keysOf(x, out);
  else if (v !== null && typeof v === "object")
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      keysOf(x, out);
    }
  return out;
}

// ------------------------------------------------------------------ (1) over-scrubbing

describe("T32 verify r2 (1): the word rule does not corrupt non-personal fixture data", () => {
  // Short real first names that are a piece of an ordinary word in the fixtures: tokens, Tomatoes, max_tokens, input.
  for (const user of ["Ken", "Tom", "Max", "Put"]) {
    it(`user "${user}": the hello fixture's keys, result and Summary are unchanged by scrub()`, async () => {
      const { scrub } = await round2();
      const rec = fixture("hello");
      const out = scrub(rec, { home: `C:\\Users\\${user}`, user }) as Record<string, unknown>[];
      expect(keysOf(out)).toEqual(keysOf(rec));
      const r = out.find((m) => m.type === "result") as Record<string, unknown>;
      expect(r.structured_output).toEqual(resultOf(rec).structured_output);
      expect(mapResult(r)).toEqual(mapResult(resultOf(rec)));
    });
  }

  it('user "Max": error-max-turns still maps to error_max_turns after scrub()', async () => {
    const { scrub } = await round2();
    const out = scrub(fixture("maxTurns"), { home: "C:\\Users\\Max", user: "Max" }) as Record<string, unknown>[];
    expect(mapResult(resultOf(out)).subtype).toBe("error_max_turns");
  });

  it("scrubbing every fixture with a user and home absent from it changes nothing", async () => {
    const { scrub } = await round2();
    for (const name of ["hello", "wrapped", "denied", "maxTurns"] as const) {
      const rec = fixture(name);
      expect(scrub(rec, { home: "C:\\Users\\Zyxwvut Qponml", user: "Zyxwvut Qponml" }), name).toEqual(rec);
    }
  });
});

// ------------------------------------------------------------------ (1) under-scrubbing

const HOME = "C:\\Users\\Jane Q Doe";
const USER = "Jane Q Doe";
const leaks = (out: unknown) => {
  const s = JSON.stringify(out);
  return /jane|doe|example\.org/i.test(s) ? s : "";
};

describe("T32 verify r2 (1): the word rule still removes every written form", () => {
  const cases: [string, unknown][] = [
    ["home with a trailing slash", { u: "C:\\Users\\Jane Q Doe\\" }],
    ["a UNC admin-share path", { u: "\\\\localhost\\c$\\Users\\Jane Q Doe\\x" }],
    ["an 8.3 short name alone, at the end", { u: "cwd JANEQD~1" }],
    ["an 8.3 short name in quotes", { u: 'dir "C:\\Users\\JANEQD~1"' }],
    ["a mixed-case drive letter and folder", { u: "c:\\uSeRs\\jAnE q DoE\\x" }],
    ["the user name run together", { u: "contact janeqdoe at host" }],
    ["JSON-escaped backslashes inside stringified JSON", { u: JSON.stringify(JSON.stringify({ p: HOME })) }],
    ["double percent-encoding", { u: "file:///C%253A/Users/Jane%2520Q%2520Doe" }],
    ["unicode escapes as text", { u: ["C:", "Users", "Jane Q Doe"].join(`${String.fromCodePoint(0x5c)}u005c`) }],
  ];
  for (const [name, value] of cases) {
    it(name, async () => {
      const { scrub } = await round2();
      expect(leaks(scrub([value], { home: HOME, user: USER }))).toBe("");
    });
  }
});

// ------------------------------------------------------------------ (2) alarm precedence

describe("T32 verify r2 (2): the plugin alarm wins", () => {
  const bad = { type: "system", subtype: "init", plugins: "not-a-list", session_id: "s1" };

  it("an alarm after an error result was already seen (then the SDK throws): the alarm", async () => {
    const opts = await listerOptions();
    await expect(
      runSdk(fakeQuery([result("error_max_turns"), bad], { value: new Error("returned an error result") }), opts),
    ).rejects.toThrow(/session plugin did not load/);
  });

  it("an alarm after a success result was already seen: the alarm, not the success", async () => {
    const opts = await listerOptions();
    await expect(runSdk(fakeQuery([result("success"), bad]), opts)).rejects.toThrow(/session plugin did not load/);
  });

  it("two bad init messages: one alarm, and the stream is left at the first", async () => {
    const opts = await listerOptions();
    let read = 0;
    const query = (() =>
      (async function* () {
        read++;
        yield bad;
        read++;
        yield bad;
        read++;
        yield result("success");
      })()) as never;
    await expect(runSdk(query, opts)).rejects.toThrow(/session plugin did not load/);
    expect(read).toBe(1);
  });

  it("a non-Error close failure (a string) after the alarm: the alarm", async () => {
    const opts = await listerOptions();
    let i = 0;
    const query = (() => ({
      [Symbol.asyncIterator]() {
        return this;
      },
      async next() {
        i++;
        return { value: i === 1 ? bad : result("success"), done: false };
      },
      async return() {
        throw "closed";
      },
    })) as never;
    await expect(runSdk(query, opts)).rejects.toThrow(/session plugin did not load/);
  });
});

// ------------------------------------------------------------------ (3) meter and keep rule

describe("T32 verify r2 (3): meterCalls and recordingProblem", () => {
  it("the 8th call is made, the 9th and later are refused with LiveCapError before query()", async () => {
    const { meterCalls, LiveCapError, LIVE_CALL_CAP } = await round2();
    expect(LIVE_CALL_CAP).toBe(8);
    let real = 0;
    const m = meterCalls(() => {
      real++;
      return [];
    });
    for (let i = 1; i <= 8; i++) expect(() => m.query({})).not.toThrow();
    expect(m.refused()).toBe(false);
    expect(() => m.query({})).toThrow(LiveCapError);
    expect(() => m.query({})).toThrow(LiveCapError);
    expect(real).toBe(8);
    expect(m.calls()).toBe(8);
    expect(m.refused()).toBe(true);
  });

  it("concurrent calls (12 at once) still reach query() at most 8 times", async () => {
    const { meterCalls } = await round2();
    let real = 0;
    const m = meterCalls(async () => {
      real++;
      await new Promise((r) => setTimeout(r, 5));
      return [];
    });
    const outs = await Promise.allSettled(Array.from({ length: 12 }, async () => m.query({})));
    expect(real).toBe(8);
    expect(outs.filter((o) => o.status === "rejected")).toHaveLength(4);
  });

  it("a call whose query() throws still counts toward the cap", async () => {
    const { meterCalls } = await round2();
    const m = meterCalls(() => {
      throw new Error("spawn failed");
    }, 2);
    expect(() => m.query({})).toThrow(/spawn failed/);
    expect(() => m.query({})).toThrow(/spawn failed/);
    expect(() => m.query({})).toThrow(/cap/);
  });

  it("the keep rule refuses 0 calls, 2 calls, a wrong subtype, two results, no result, and an API error", async () => {
    const { recordingProblem } = await round2();
    const ok = { expect: "success" };
    const r = result("success");
    expect(recordingProblem(ok, [r], 1)).toBeUndefined();
    expect(recordingProblem(ok, [r], 0)).toBeDefined();
    expect(recordingProblem(ok, [r, r], 2)).toBeDefined();
    expect(recordingProblem(ok, [r], 2)).toBeDefined();
    expect(recordingProblem(ok, [result("error_max_turns")], 1)).toBeDefined();
    expect(recordingProblem(ok, [r, r], 1)).toBeDefined();
    expect(recordingProblem(ok, [], 1)).toBeDefined();
    expect(recordingProblem(ok, [result("success", { is_error: true })], 1)).toBeDefined();
    expect(recordingProblem({ expect: "error_max_turns" }, [result("error_max_turns")], 1)).toBeUndefined();
  });

  it("the keep rule refuses a hook-denied recording in which no tool was denied (it would lose the T31 case)", async () => {
    const { recordingProblem, CASES } = await round2();
    const c = CASES.find((x) => x.name === "hook-denied");
    if (!c) throw new Error("no hook-denied case");
    const noDenial = [
      { type: "assistant", message: { content: [{ type: "text", text: "true" }] } },
      result("success", { structured_output: true, permission_denials: [] }),
    ];
    expect(recordingProblem(c, noDenial, 1)).toBeDefined();
  });
});
