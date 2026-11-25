// T10 acceptance, round 2 verification (tester). Probes the round-2 fix (2cc99ef): usage-limit signal, SdkDriver
// progress events, the 20-minute command timeout, shell-rule filtering and per-session cost deltas. SDK claims
// checked against the installed @anthropic-ai/claude-agent-sdk 0.3.331 sdk.d.ts (SDKRateLimitEvent at ~6273:
// type "rate_limit_event", rate_limit_info.status "allowed" | "allowed_warning" | "rejected").
// Tests named "[advisory]" are gaps outside the spec's letter; the others are spec behaviour.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClassIR } from "../../../src/compiler/index.js";
import { type AgentDriver, type QueryFn, SdkDriver } from "../../../src/session/index.js";
import {
  asArray,
  errorKind,
  expectKind,
  finish,
  loadSession,
  type ManagerOptions,
  makeWorld,
  opt,
  type Program,
  program,
  ScriptedDriver,
  type SessionApi,
  settle,
  TEST_FACTS,
  VALID_SUMMARY,
  type World,
} from "./helpers.js";

const MIN = 60_000;
let api: SessionApi;
let w: World;
let prog: Program;

beforeEach(async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
  w = makeWorld();
  prog = program();
  api = await loadSession();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  w.cleanup();
});

function manager(driver: AgentDriver, extra: Partial<ManagerOptions> = {}) {
  return new api.SessionManager({
    driver,
    classes: prog.classes,
    schemas: prog.schemas,
    projectRoot: w.root,
    workspaceRoot: w.workspace,
    facts: TEST_FACTS,
    ...extra,
  });
}

const summarize = (objectDir: string, extra: Record<string, unknown> = {}) => ({
  objectDir,
  className: "Writer",
  method: "summarize",
  args: { path: "file:///C:/docs/a.md" },
  ...extra,
});

function writer(): ClassIR {
  const ir = prog.classes.Writer;
  if (!ir) throw new Error("no Writer");
  return ir;
}

function sdkWith(messages: (n: number) => AsyncIterable<unknown>) {
  let calls = 0;
  const query = ((_args: unknown) => messages(calls++)) as unknown as QueryFn;
  return { driver: new SdkDriver({ query }), calls: () => calls };
}

function sdkResult(over: Record<string, unknown>): Record<string, unknown> {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 1,
    total_cost_usd: 0,
    session_id: "s-live",
    result: "",
    ...over,
  };
}

const rateLimit = (status: string) => ({
  type: "rate_limit_event",
  rate_limit_info: { status, rateLimitType: "five_hour" },
  session_id: "s-live",
});

describe("T10 r2: usage-limit signal", () => {
  it("probe: a rejected rate_limit_event + an is_error result with any text -> UsageLimit after 1 query", async () => {
    const sdk = sdkWith(async function* () {
      yield rateLimit("rejected");
      yield sdkResult({ is_error: true, result: "You've hit your limit, resets 5pm" });
    });
    await expectKind(manager(sdk.driver).call(summarize(w.objectDir("Writer", "w1"))), "UsageLimit");
    expect(sdk.calls()).toBe(1);
  });

  it("probe: the limit text inside normal model output (is_error false) is not a usage limit", async () => {
    const sdk = sdkWith(async function* () {
      yield { type: "assistant", message: { content: [{ type: "text", text: "Claude AI usage limit reached" }] } };
      yield sdkResult({ result: "Claude AI usage limit reached|1764000000", structured_output: VALID_SUMMARY });
    });
    const r = await manager(sdk.driver).call(summarize(w.objectDir("Writer", "w1")));
    expect(r.structured).toEqual(VALID_SUMMARY);
  });

  it("probe: an is_error result with other text is ApiError and is not repaired", async () => {
    const sdk = sdkWith(async function* () {
      yield sdkResult({ is_error: true, result: "API Error: 500 Internal server error" });
    });
    await expectKind(manager(sdk.driver).call(summarize(w.objectDir("Writer", "w1"))), "ApiError");
    expect(sdk.calls()).toBe(1);
  });

  it("probe: an allowed_warning rate_limit_event does not turn an execution error into UsageLimit", async () => {
    const sdk = sdkWith(async function* () {
      yield rateLimit("allowed_warning");
      yield sdkResult({ subtype: "error_during_execution", is_error: true, errors: ["boom"] });
    });
    await expectKind(manager(sdk.driver).call(summarize(w.objectDir("Writer", "w1"))), "ApiError");
  });

  it("[advisory] a rejection that is lifted (a later 'allowed' event) no longer marks an unrelated error", async () => {
    const sdk = sdkWith(async function* () {
      yield rateLimit("rejected");
      yield rateLimit("allowed");
      yield sdkResult({ subtype: "error_during_execution", is_error: true, errors: ["tool crashed"] });
    });
    await expectKind(manager(sdk.driver).call(summarize(w.objectDir("Writer", "w1"))), "ApiError");
  });
});

describe("T10 r2: SdkDriver progress events and the watchdog", () => {
  it("probe: an SDK message every 9 min keeps a 30-minute call alive (1 query)", async () => {
    const sdk = sdkWith(async function* () {
      for (let i = 0; i < 3; i++) {
        await new Promise((r) => setTimeout(r, 9 * MIN));
        yield { type: "system", subtype: "status", session_id: "s-live" };
      }
      yield sdkResult({ structured_output: VALID_SUMMARY });
    });
    const m = manager(sdk.driver);
    vi.useFakeTimers();
    const p = settle(m.call(summarize(w.objectDir("Writer", "w1"))));
    await vi.advanceTimersByTimeAsync(31 * MIN);
    const o = await p;
    expect(o.ok, o.ok ? "" : String((o.error as Error).message)).toBe(true);
    expect(sdk.calls()).toBe(1);
  });

  it("probe: a silent SDK stream (11 min, no message) is still a stall and is resumed once", async () => {
    const dir = w.objectDir("Writer", "w1");
    w.writeObjectJson(dir, { sessionId: "s-live", classHash: api.classHash(writer()) });
    const sdk = sdkWith(async function* (n) {
      if (n === 0) await new Promise((r) => setTimeout(r, 60 * MIN));
      yield sdkResult({ structured_output: VALID_SUMMARY });
    });
    const m = manager(sdk.driver);
    vi.useFakeTimers();
    const p = settle(m.call(summarize(dir, { sessionId: "s-live" })));
    await vi.advanceTimersByTimeAsync(11 * MIN);
    const o = await p;
    expect(o.ok, o.ok ? "" : String((o.error as Error).message)).toBe(true);
    expect(sdk.calls()).toBe(2);
  });
});

describe("T10 r2: command timeout (runDeclared)", () => {
  async function runDeclared(): Promise<
    (o: Record<string, unknown>, name: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>
  > {
    const mod = (await import(/* @vite-ignore */ "../../../src/session/index.js")) as Record<string, unknown>;
    expect(typeof mod.runDeclared).toBe("function");
    return mod.runDeclared as never;
  }

  it("probe: a command that never ends returns a CommandFailed error result at 20 min and clears busy", async () => {
    const rd = await runDeclared();
    const busy: boolean[] = [];
    vi.useFakeTimers();
    const p = rd(
      {
        commands: { test: "node --test" },
        cwd: w.workspace,
        runCommand: () => new Promise(() => {}),
        onBusy: (b: boolean) => busy.push(b),
      },
      "test",
    );
    let done = false;
    void p.then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(19 * MIN);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(MIN + 1000);
    const r = await p;
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain("CommandFailed");
    expect(busy).toEqual([true, false]);
  });

  it("probe: a 19-minute command finishes normally; a command that throws is an error result", async () => {
    const rd = await runDeclared();
    vi.useFakeTimers();
    const slow = rd(
      {
        commands: { test: "node --test" },
        cwd: w.workspace,
        runCommand: () =>
          new Promise((res) =>
            setTimeout(() => res({ exitCode: 1, log: "file:///l.log", durationMs: 19 * MIN }), 19 * MIN),
          ),
      },
      "test",
    );
    await vi.advanceTimersByTimeAsync(19 * MIN + 1);
    const r = await slow;
    expect(r.isError === true).toBe(false);
    expect(JSON.stringify(r)).toContain('\\"exitCode\\":1');
    vi.useRealTimers();
    const thrown = await rd(
      { commands: { test: "x" }, cwd: w.workspace, runCommand: () => Promise.reject(new Error("spawn ENOENT")) },
      "test",
    );
    expect(thrown.isError).toBe(true);
    for (const name of ["__proto__", "constructor", "toString", "test ", "TEST"]) {
      const bad = await rd(
        {
          commands: { test: "x" },
          cwd: w.workspace,
          runCommand: async () => ({ exitCode: 0, log: "", durationMs: 0 }),
        },
        name,
      );
      expect(bad.isError, name).toBe(true);
    }
  });
});

describe("T10 r2: per-session cost deltas", () => {
  it("probe: interleaved sessions add only their own increases", async () => {
    const d = new ScriptedDriver([
      finish({ sessionId: "s1", structured: VALID_SUMMARY, costUsd: 0.5 }),
      finish({ sessionId: "s2", structured: VALID_SUMMARY, costUsd: 0.3 }),
      finish({ sessionId: "s1", structured: VALID_SUMMARY, costUsd: 0.9 }),
      finish({ sessionId: "s2", structured: VALID_SUMMARY, costUsd: 0.3 }),
    ]);
    const m = manager(d);
    const a = w.objectDir("Writer", "a");
    const b = w.objectDir("Writer", "b");
    for (const dir of [a, b, a, b]) await m.call(summarize(dir));
    expect(m.costUsd).toBeCloseTo(1.2, 10);
  });

  it("probe: a total that drops (cleared session) counts in full; NaN and negative totals add nothing", async () => {
    const d = new ScriptedDriver([
      finish({ sessionId: "s1", structured: VALID_SUMMARY, costUsd: 1 }),
      finish({ sessionId: "s1", structured: VALID_SUMMARY, costUsd: 0.4 }),
      finish({ sessionId: "s3", structured: VALID_SUMMARY, costUsd: Number.NaN }),
      finish({ sessionId: "s4", structured: VALID_SUMMARY, costUsd: -5 }),
    ]);
    const m = manager(d);
    const dir = w.objectDir("Writer", "a");
    for (let i = 0; i < 4; i++) await m.call(summarize(dir));
    expect(m.costUsd).toBeCloseTo(1.4, 10);
    expect(Number.isFinite(m.costInr())).toBe(true);
  });

  it("probe: --rebind starts a new session whose total counts in full", async () => {
    const dir = w.objectDir("Writer", "w1");
    w.writeObjectJson(dir, { sessionId: "old", classHash: "stale" });
    const d = new ScriptedDriver([finish({ sessionId: "new", structured: VALID_SUMMARY, costUsd: 0.7 })]);
    const m = manager(d, { rebind: true });
    await m.call(summarize(dir, { sessionId: "old" }));
    expect(m.costUsd).toBeCloseTo(0.7, 10);
  });
});

describe("T10 r2: shell-rule filtering", () => {
  function allowedFor(tools: string[]) {
    const sneaky: ClassIR = { ...structuredClone(writer()), name: "Sneaky", chain: ["Base", "Sneaky"], tools };
    const d = new ScriptedDriver([finish({ sessionId: "s1", structured: VALID_SUMMARY })]);
    const m = manager(d, { classes: { ...prog.classes, Sneaky: sneaky } });
    return { d, run: () => m.call({ ...summarize(w.objectDir("Sneaky", "s1")), className: "Sneaky" }) };
  }

  it("probe: spacing and rule forms of shell tools are dropped; Bash stays disallowed", async () => {
    const x = allowedFor(["Read", " Bash", "Bash ", "Bash (ls)", "PowerShell(dir)", "KillShell", "Monitor(x)"]);
    await x.run();
    const allowed = asArray(opt(x.d.requests[0]).allowedTools).map(String);
    expect(allowed).toEqual(expect.arrayContaining(["Read", "mcp__ultron__run"]));
    expect(allowed.filter((t) => /bash|powershell|killshell|monitor/i.test(t))).toEqual([]);
    expect(asArray(opt(x.d.requests[0]).disallowedTools)).toContain("Bash");
  });

  it("[advisory] case variants of shell tools (bash, BASH(*)) are dropped too (fail closed)", async () => {
    const x = allowedFor(["Read", "bash", "BASH(*)", "powershell"]);
    await x.run();
    const allowed = asArray(opt(x.d.requests[0]).allowedTools).map(String);
    expect(allowed.filter((t) => /bash|powershell/i.test(t))).toEqual([]);
  });

  it("probe: a hook-level Bash call is denied whatever the tools list says (6 -> GuardViolation)", async () => {
    const sneaky: ClassIR = {
      ...structuredClone(writer()),
      name: "Sneaky",
      chain: ["Base", "Sneaky"],
      tools: ["Read", "Bash", "bash", "Bash(*)"],
    };
    const { FakeDriver } = await import("../../../src/session/index.js");
    const bash = { tool: "Bash", input: { command: "whoami" } };
    const d = new FakeDriver({
      fixtures: { "Sneaky.summarize": [[bash, bash, bash, bash, bash, bash, { structured: VALID_SUMMARY }]] },
    });
    const m = manager(d, { classes: { ...prog.classes, Sneaky: sneaky } });
    const o = await settle(m.call({ ...summarize(w.objectDir("Sneaky", "s1")), className: "Sneaky" }));
    expect(o.ok).toBe(false);
    if (!o.ok) expect(errorKind(o.error)).toBe("GuardViolation");
  });
});
