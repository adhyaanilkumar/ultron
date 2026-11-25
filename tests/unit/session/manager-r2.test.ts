// T10 round 2 developer unit tests: SdkDriver usage-limit and progress mapping, progress as watchdog activity,
// command timeout, shell rule forms in allowedTools, per-session cost deltas. Offline only.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentDriver,
  allowedToolsOf,
  type DriverEvent,
  disallowedToolsOf,
  FakeDriver,
  mapResult,
  type QueryFn,
  runDeclared,
  SdkDriver,
  SessionError,
  SessionManager,
  type SessionRequest,
} from "../../../src/session/index.js";
import {
  makeWorld,
  type Program,
  program,
  resultEvent,
  TEST_FACTS,
  VALID_SUMMARY,
  type World,
} from "../../acceptance/T10/helpers.js";
import { isolateSettings } from "./isolated-settings.js";

isolateSettings();

const MIN = 60_000;
let w: World;
let prog: Program;

// The ultron MCP server loads the SDK lazily; a dynamic import cannot finish under fake timers, so load it first.
beforeAll(async () => {
  await import("@anthropic-ai/claude-agent-sdk");
});
beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
  w = makeWorld();
  prog = program();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  w.cleanup();
});

function manager(driver: AgentDriver) {
  return new SessionManager({
    driver,
    classes: prog.classes,
    schemas: prog.schemas,
    projectRoot: w.root,
    workspaceRoot: w.workspace,
    facts: TEST_FACTS,
  });
}

class Scripted implements AgentDriver {
  readonly requests: SessionRequest[] = [];
  constructor(private readonly scripts: ((req: SessionRequest) => AsyncIterable<DriverEvent>)[]) {}
  run(req: SessionRequest): AsyncIterable<DriverEvent> {
    this.requests.push(req);
    const s = this.scripts[this.requests.length - 1];
    if (!s) throw new Error("no script");
    return s(req);
  }
}

const summarize = (objectDir: string, extra: Record<string, unknown> = {}) => ({
  objectDir,
  className: "Writer",
  method: "summarize",
  args: { path: "file:///C:/docs/a.md" },
  ...extra,
});

async function drain(d: AgentDriver): Promise<DriverEvent[]> {
  const out: DriverEvent[] = [];
  for await (const e of d.run({ key: "A.m", prompt: "p", options: {} })) out.push(e);
  return out;
}
function sdk(messages: unknown[]): SdkDriver {
  const query = (() =>
    (async function* () {
      for (const m of messages) yield m;
    })()) as unknown as QueryFn;
  return new SdkDriver({ query });
}
const success = { type: "result", subtype: "success", session_id: "s", num_turns: 1, total_cost_usd: 0 };

describe("SdkDriver round 2 mapping", () => {
  it("a success result with is_error true maps to error_during_execution with the result text", () => {
    const r = mapResult({ ...success, is_error: true, result: "API Error: 500 overloaded" });
    expect(r.subtype).toBe("error_during_execution");
    expect(r.errors).toContain("API Error: 500 overloaded");
    expect(r.usageLimit).toBeUndefined();
  });

  it("a rejected rate_limit_event marks the result usageLimit", async () => {
    const events = await drain(
      sdk([
        { type: "rate_limit_event", rate_limit_info: { status: "rejected" }, session_id: "s" },
        { ...success, is_error: true, result: "limit" },
      ]),
    );
    const last = events.at(-1);
    if (last?.type !== "result") throw new Error("no result");
    expect(last.result.usageLimit).toBe(true);
  });

  it("an allowed or warning rate_limit_event does not mark usageLimit", async () => {
    const events = await drain(
      sdk([{ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning" }, session_id: "s" }, success]),
    );
    const last = events.at(-1);
    if (last?.type !== "result") throw new Error("no result");
    expect(last.result.usageLimit).toBeUndefined();
    expect(last.result.subtype).toBe("success");
  });

  it("the plan's usage-limit text on an is_error success result marks usageLimit", () => {
    const r = mapResult({ ...success, is_error: true, result: "Claude AI usage limit reached|1764000000" });
    expect(r.usageLimit).toBe(true);
  });

  it("yields a progress event per non-result SDK message, then exactly one result", async () => {
    const events = await drain(
      sdk([{ type: "system", subtype: "init", session_id: "s" }, { type: "assistant", session_id: "s" }, success]),
    );
    expect(events.map((e) => e.type)).toEqual(["progress", "progress", "result"]);
  });
});

describe("progress events are watchdog activity", () => {
  it("progress every 2 min for 14 min is not a stall", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new Scripted([
      async function* () {
        for (let i = 0; i < 7; i++) {
          await new Promise((r) => setTimeout(r, 2 * MIN));
          yield { type: "progress", sdkType: "assistant" } as DriverEvent;
        }
        yield resultEvent({ sessionId: "s1", structured: VALID_SUMMARY });
      },
    ]);
    vi.useFakeTimers();
    const p = manager(d)
      .call(summarize(dir))
      .then(
        () => true,
        () => false,
      );
    await vi.advanceTimersByTimeAsync(15 * MIN);
    expect(await p).toBe(true);
    expect(d.requests).toHaveLength(1);
  });
});

describe("command timeout", () => {
  it("a command that never ends returns a CommandFailed error result after the timeout and releases busy", async () => {
    vi.useFakeTimers();
    const busy: boolean[] = [];
    const p = runDeclared(
      {
        commands: { test: "node --test" },
        cwd: w.workspace,
        runCommand: () => new Promise(() => {}),
        onBusy: (b) => busy.push(b),
        timeoutMs: 5 * MIN,
      },
      "test",
    );
    await vi.advanceTimersByTimeAsync(5 * MIN + 1);
    const r = await p;
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toContain("CommandFailed");
    expect(busy).toEqual([true, false]);
  });
});

describe("shell rule forms never reach allowedTools", () => {
  it("drops Bash(*), PowerShell(...) and spaced forms; disallows the shell tools", () => {
    const ir = { ...structuredClone(prog.classes.Writer), tools: ["Read", "Bash(*)", " Bash (ls:*)", "PowerShell(x)"] };
    const allowed = allowedToolsOf(ir as never);
    expect(allowed).toEqual(["Read", "mcp__ultron__run"]);
    expect(disallowedToolsOf(allowed)).toEqual(expect.arrayContaining(["Bash", "PowerShell"]));
  });
});

describe("cost per session (SDK totals are cumulative)", () => {
  it("adds only the increase per session; a lower total (cleared session) counts in full", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new Scripted([
      async function* () {
        yield resultEvent({ sessionId: "a", structured: { title: "x" }, costUsd: 1 });
      },
      async function* () {
        yield resultEvent({ sessionId: "a", structured: VALID_SUMMARY, costUsd: 1.25 });
      },
      async function* () {
        yield resultEvent({ sessionId: "a", structured: VALID_SUMMARY, costUsd: 0.5 });
      },
      async function* () {
        yield resultEvent({ sessionId: "b", structured: VALID_SUMMARY, costUsd: 0.25 });
      },
    ]);
    const m = manager(d);
    await m.call(summarize(dir));
    await m.call(summarize(dir));
    await m.call(summarize(dir));
    expect(d.requests).toHaveLength(4);
    expect(m.costUsd).toBeCloseTo(1.25 + 0.5 + 0.25, 10);
  });

  it("SessionError still carries kind for a usage-limited SdkDriver run", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = sdk([
      { type: "rate_limit_event", rate_limit_info: { status: "rejected" }, session_id: "s" },
      { ...success, is_error: true, result: "Claude AI usage limit reached" },
    ]);
    const e = await manager(d)
      .call(summarize(dir))
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SessionError);
    expect((e as SessionError).kind).toBe("UsageLimit");
  });
});

describe("round 3", () => {
  it("a later allowed rate_limit_event clears a rejection", async () => {
    const events = await drain(
      sdk([
        { type: "rate_limit_event", rate_limit_info: { status: "rejected" }, session_id: "s" },
        { type: "rate_limit_event", rate_limit_info: { status: "allowed" }, session_id: "s" },
        { ...success, subtype: "error_during_execution", errors: ["boom"] },
      ]),
    );
    const last = events.at(-1);
    if (last?.type !== "result") throw new Error("no result");
    expect(last.result.usageLimit).toBeUndefined();
  });

  it("shell names are filtered case-insensitively", () => {
    const ir = {
      ...structuredClone(prog.classes.Writer),
      tools: ["Read", "bash", "BASH(*)", " powershell ", "KillShell"],
    };
    expect(allowedToolsOf(ir as never)).toEqual(["Read", "mcp__ultron__run"]);
  });

  it("FakeDriver can emit a usage-limit stop", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[{ usageLimit: true }]] } });
    const e = await manager(d)
      .call(summarize(dir))
      .catch((x: unknown) => x);
    expect((e as SessionError).kind).toBe("UsageLimit");
    expect(d.requests).toHaveLength(1);
  });

  it("a timed-out command's signal is aborted", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const p = runDeclared(
      {
        commands: { test: "node --test" },
        cwd: w.workspace,
        runCommand: (req) => {
          signal = req.signal;
          return new Promise(() => {});
        },
        timeoutMs: MIN,
      },
      "test",
    );
    await vi.advanceTimersByTimeAsync(MIN + 1);
    await p;
    expect(signal?.aborted).toBe(true);
  });
});
