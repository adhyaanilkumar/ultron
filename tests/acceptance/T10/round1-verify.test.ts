// T10 acceptance, round 1 verification (tester). Adversarial probes past the round-0 tests, aimed at the
// developer's plan.md decisions: usage-limit detection, the stall watchdog's activity signal, Bash through
// rule syntax, cost on resumes, --rebind and tampered object.json. SDK claims checked against the installed
// @anthropic-ai/claude-agent-sdk 0.3.331 sdk.d.ts. All offline; SdkDriver gets an injected fake `query`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClassIR } from "../../../src/compiler/index.js";
import {
  type AgentDriver,
  type DriverEvent,
  type HookCallbackMatcherLike,
  type QueryFn,
  SdkDriver,
  type SessionRequest,
} from "../../../src/session/index.js";
import {
  asArray,
  connectMcp,
  errorKind,
  expectKind,
  finish,
  hangForever,
  hangUntilAborted,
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

/** An SdkDriver over a scripted `query()` stream; counts query() calls. */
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

describe("T10 r1: usage-limit detection (plan decision: error-text heuristic)", () => {
  it("SDK reports an API/usage-limit stop as subtype success with is_error true: never repaired, UsageLimit", async () => {
    // sdk.d.ts SDKResultSuccess: 'subtype "success" carries ... with is_error true, the error text when the turn
    // ended on an API error'; SDKRateLimitInfo.status 'rejected' is the plan limit signal.
    const dir = w.objectDir("Writer", "w1");
    const sdk = sdkWith(async function* () {
      yield { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour" } };
      yield sdkResult({ is_error: true, result: "Claude AI usage limit reached|1764000000" });
    });
    await expectKind(manager(sdk.driver).call(summarize(dir)), "UsageLimit");
    expect(sdk.calls(), "a usage-limited session must not be hammered with repair prompts").toBe(1);
  });

  it("a third-party HTTP 429 'rate limit' inside a tool error is not the plan's usage limit", async () => {
    const dir = w.objectDir("Writer", "w1");
    const step = finish({
      sessionId: "s1",
      subtype: "error_during_execution",
      errors: ["WebFetch failed: 429 Too Many Requests (rate limit exceeded by api.example.com)"],
    });
    const d = new ScriptedDriver([step, step, step]);
    await expectKind(manager(d).call(summarize(dir)), "ApiError");
  });
});

describe("T10 r1: stall watchdog activity signal", () => {
  it("a long model turn with streaming messages but no tool call is not a stall (SdkDriver)", async () => {
    const dir = w.objectDir("Writer", "w1");
    const sdk = sdkWith(async function* () {
      for (let i = 0; i < 7; i++) {
        await new Promise((r) => setTimeout(r, 2 * MIN));
        yield { type: "assistant", message: { content: [{ type: "text", text: `part ${i}` }] }, session_id: "s-live" };
      }
      yield sdkResult({ structured_output: VALID_SUMMARY });
    });
    const m = manager(sdk.driver);
    vi.useFakeTimers();
    const p = settle(m.call(summarize(dir)));
    await vi.advanceTimersByTimeAsync(15 * MIN);
    const o = await p;
    expect(o.ok, o.ok ? "" : String((o.error as Error).message)).toBe(true);
    expect(sdk.calls(), "no stall abort + resume for a 14-minute streaming turn").toBe(1);
  });

  it("a mcp__ultron__run command that never ends cannot hold off the watchdog forever", async () => {
    const dir = w.objectDir("Writer", "w1");
    const hangCommand: (req: SessionRequest) => AsyncIterable<DriverEvent> = async function* (req) {
      const servers = req.options.mcpServers as Record<string, { instance: unknown }>;
      const client = await connectMcp(servers.ultron?.instance);
      void client.callTool({ name: "run", arguments: { name: "test" } }).catch(() => {});
      await new Promise<never>(() => {});
    };
    const d = new ScriptedDriver([hangCommand, hangCommand, hangCommand]);
    // Load the MCP client modules with real timers first: a dynamic import cannot finish under fake timers.
    for (const spec of ["@modelcontextprotocol/sdk/client/index.js", "@modelcontextprotocol/sdk/inMemory.js"]) {
      await import(/* @vite-ignore */ spec);
    }
    let started = 0;
    const m = manager(d, {
      runCommand: () => {
        started++;
        return new Promise(() => {});
      },
    });
    vi.useFakeTimers();
    const p = settle(m.call(summarize(dir)));
    let done = false;
    void p.then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(3 * 60 * MIN);
    expect(started, "the probe must really start the command").toBeGreaterThan(0);
    expect(done, "after 3 hours with a wedged command the call is still pending").toBe(true);
  });

  it("probe: a first call that stalls after a hook saw its session id resumes that session", async () => {
    const dir = w.objectDir("Writer", "w1");
    const touchThenHang: (req: SessionRequest) => AsyncIterable<DriverEvent> = async function* (req) {
      const hooks = (req.options.hooks as { PreToolUse: HookCallbackMatcherLike[] }).PreToolUse;
      for (const mt of hooks)
        for (const h of mt.hooks)
          await h(
            {
              hook_event_name: "PreToolUse",
              tool_name: "Read",
              tool_input: { file_path: "private/x.md" },
              tool_use_id: "t1",
              session_id: "s-new",
              cwd: dir,
              transcript_path: "",
            },
            "t1",
            { signal: new AbortController().signal },
          );
      yield* hangUntilAborted(req);
    };
    const d = new ScriptedDriver([touchThenHang, finish({ sessionId: "s-new", structured: VALID_SUMMARY })]);
    const m = manager(d);
    vi.useFakeTimers();
    const p = settle(m.call(summarize(dir)));
    await vi.advanceTimersByTimeAsync(11 * MIN);
    const o = await p;
    expect(o.ok).toBe(true);
    expect(opt(d.requests[1]).resume).toBe("s-new");
  });

  it("probe: a brand-new session that stalls before any event raises Stalled without a blind retry", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new ScriptedDriver([hangForever, hangForever]);
    const m = manager(d);
    vi.useFakeTimers();
    const p = settle(m.call(summarize(dir)));
    await vi.advanceTimersByTimeAsync(11 * MIN);
    const o = await p;
    expect(o.ok).toBe(false);
    if (!o.ok) expect(errorKind(o.error)).toBe("Stalled");
    expect(d.requests).toHaveLength(1);
  });
});

describe("T10 r1: Bash never reaches the SDK", () => {
  it("permission-rule forms (Bash(*), PowerShell(...)) in a hand-built tools list are never pre-approved", async () => {
    const dir = w.objectDir("Sneaky", "s1");
    const sneaky: ClassIR = {
      ...structuredClone(writer()),
      name: "Sneaky",
      chain: ["Base", "Sneaky"],
      tools: ["Read", "Bash(*)", "Bash(rm -rf:*)", "PowerShell(Get-ChildItem)"],
    };
    const d = new ScriptedDriver([finish({ sessionId: "s1", structured: VALID_SUMMARY })]);
    const m = manager(d, { classes: { ...prog.classes, Sneaky: sneaky } });
    await m.call({ ...summarize(dir), className: "Sneaky" });
    const allowed = asArray(opt(d.requests[0]).allowedTools).map(String);
    expect(allowed.filter((t) => /^(bash|powershell)/i.test(t))).toEqual([]);
    expect(asArray(opt(d.requests[0]).disallowedTools)).toContain("Bash");
  });
});

describe("T10 r1: cost on repairs and stall resumes", () => {
  it("a stall resume continues the session total: the resumed result's total is not added twice", async () => {
    const dir = w.objectDir("Writer", "w1");
    w.writeObjectJson(dir, { class: "Writer", id: "w1", sessionId: "s-c", classHash: api.classHash(writer()) });
    const d = new ScriptedDriver([
      finish({ sessionId: "s-c", structured: { title: "bad" }, costUsd: 1 }),
      finish({ sessionId: "s-c", structured: VALID_SUMMARY, costUsd: 1.5 }),
    ]);
    const m = manager(d);
    await m.call(summarize(dir, { sessionId: "s-c" }));
    expect(m.costUsd).toBeCloseTo(1.5, 10);
  });
});

describe("T10 r1: --rebind and object.json tampering (probes)", () => {
  const tampered: [string, string][] = [
    ["an array", "[]"],
    ["garbage", "{not json"],
    ["a classHash of another class", ""],
    ["a classHash with different case", "UPPER"],
    ["an empty file", " "],
  ];
  for (const [name, body] of tampered) {
    it(`object.json with ${name} refuses the resume with zero driver requests`, async () => {
      const dir = w.objectDir("Writer", "w1");
      const { writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      let text = body;
      if (name.includes("another class")) {
        const plain = prog.classes.Plain;
        if (!plain) throw new Error("no Plain");
        text = JSON.stringify({ sessionId: "s1", classHash: api.classHash(plain) });
      }
      if (body === "UPPER")
        text = JSON.stringify({ sessionId: "s1", classHash: api.classHash(writer()).toUpperCase() });
      writeFileSync(join(dir, "object.json"), text, "utf8");
      const d = new ScriptedDriver([finish({ sessionId: "s1", structured: VALID_SUMMARY })]);
      const o = await settle(manager(d).call(summarize(dir, { sessionId: "s1" })));
      expect(o.ok).toBe(false);
      expect(d.requests).toHaveLength(0);
    });
  }

  it("rebind with no object.json starts a new session; rebind with a matching hash still resumes", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new ScriptedDriver([
      finish({ sessionId: "fresh", structured: VALID_SUMMARY }),
      finish({ sessionId: "s1", structured: VALID_SUMMARY }),
    ]);
    const m = manager(d, { rebind: true });
    await m.call(summarize(dir, { sessionId: "s1" }));
    expect(opt(d.requests[0]).resume).toBeUndefined();
    w.writeObjectJson(dir, { sessionId: "s1", classHash: api.classHash(writer()) });
    await m.call(summarize(dir, { sessionId: "s1" }));
    expect(opt(d.requests[1]).resume).toBe("s1");
  });
});
