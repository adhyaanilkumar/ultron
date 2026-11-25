// T10 developer unit tests: the open-item decisions in sdlc/v0/tasks/T10/plan.md (usage limit, stall
// activity from hooks, stall resume target, overloaded constructors) and small details the acceptance suite
// does not pin down. Offline: FakeDriver or a scripted driver; fake timers for the watchdog.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClassIR } from "../../../src/compiler/index.js";
import { classHash as sharedClassHash } from "../../../src/runtime/classhash.js";
import {
  type AgentDriver,
  classHash,
  type DriverEvent,
  FakeDriver,
  type FakeStep,
  SessionError,
  SessionManager,
  type SessionRequest,
} from "../../../src/session/index.js";
import {
  BAD_SPEC_DOC,
  connectMcp,
  makeWorld,
  type Program,
  program,
  resultEvent,
  TEST_FACTS,
  VALID_SUMMARY,
  type World,
} from "../../acceptance/T10/helpers.js";

const MIN = 60_000;
let w: World;
let prog: Program;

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

function manager(driver: AgentDriver, extra: Record<string, unknown> = {}) {
  return new SessionManager({
    driver,
    classes: prog.classes,
    schemas: prog.schemas,
    projectRoot: w.root,
    workspaceRoot: w.workspace,
    facts: TEST_FACTS,
    ...extra,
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

/** Calls the first PreToolUse hook the way the SDK would, with a given session id. */
async function fireHook(req: SessionRequest, sessionId: string): Promise<void> {
  const hooks = req.options.hooks as { PreToolUse: { hooks: ((...a: unknown[]) => Promise<unknown>)[] }[] };
  const first = hooks.PreToolUse[0]?.hooks[0];
  if (!first) throw new Error("no hook");
  await first(
    {
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: { file_path: "private/x.md" },
      tool_use_id: `t-${Math.random()}`,
      session_id: sessionId,
      cwd: String(req.options.cwd),
      transcript_path: "",
    },
    undefined,
    { signal: new AbortController().signal },
  );
}

async function* untilAborted(req: SessionRequest): AsyncIterable<DriverEvent> {
  const ac = req.options.abortController as AbortController;
  await new Promise<void>((r) => ac.signal.addEventListener("abort", () => r(), { once: true }));
  throw new Error("aborted");
}

const ok: FakeStep = { structured: VALID_SUMMARY };
const summarize = (objectDir: string) => ({
  objectDir,
  className: "Writer",
  method: "summarize",
  args: { path: "file:///C:/docs/a.md" },
});

describe("classHash", () => {
  it("re-exports the shared runtime classHash", () => {
    const ir = prog.classes.Writer as ClassIR;
    expect(classHash(ir)).toBe(sharedClassHash(ir));
    expect(classHash(ir)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("usage limit (plan Decisions, round 2)", () => {
  it("usage-limit text alone in an error result is not the plan signal: ApiError", async () => {
    const dir = w.objectDir("Writer", "w1");
    const step = { error: "error_during_execution", message: "Claude AI usage limit reached|1700000000" } as FakeStep;
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[step]] } });
    const e = await manager(d)
      .call(summarize(dir))
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SessionError);
    expect((e as SessionError).kind).toBe("ApiError");
    expect(d.requests).toHaveLength(1);
  });

  it("a result flagged usageLimit by the driver is UsageLimit after one request, even with subtype success", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new Scripted([
      async function* () {
        yield resultEvent({ sessionId: "s1", subtype: "error_during_execution", usageLimit: true });
      },
    ]);
    const e = await manager(d)
      .call(summarize(dir))
      .catch((x: unknown) => x);
    expect((e as SessionError).kind).toBe("UsageLimit");
    expect(d.requests).toHaveLength(1);
  });
});

describe("overloaded constructors (object.json ctor)", () => {
  it("uses the constructor that object.json.ctor.index names", async () => {
    const writer = prog.classes.Writer as ClassIR;
    const first = writer.constructors[0];
    if (!first) throw new Error("no ctor");
    writer.constructors.push({ ...structuredClone(first), name: "loud", prompt: "Shout in {{tone}} please." });
    const dir = w.objectDir("Writer", "w1");
    w.writeObjectJson(dir, { class: "Writer", id: "w1", sessionId: null, ctor: { index: 1, name: "loud" } });
    const d = new FakeDriver({ fixtures: { "Writer.init": [[]] } });
    await manager(d).call({ objectDir: dir, className: "Writer", method: "init", args: { tone: "plain" } });
    expect(d.requests[0]?.prompt).toContain("Shout in plain please.");
    expect(d.requests[0]?.options.outputFormat).toBeUndefined();
  });
});

describe("guard denials include the doc validator", () => {
  it("six invalid state-file writes raise GuardViolation", async () => {
    const dir = w.objectDir("Writer", "w1");
    const bad: FakeStep = { tool: "Write", input: { file_path: "public/spec.md", content: BAD_SPEC_DOC } };
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[bad, bad, bad, bad, bad, bad, ok]] } });
    const e = await manager(d)
      .call(summarize(dir))
      .catch((x: unknown) => x);
    expect((e as SessionError).kind).toBe("GuardViolation");
  });
});

describe("ultron MCP server", () => {
  it("is absent for a class without commands:", async () => {
    const dir = w.objectDir("Plain", "p1");
    const d = new FakeDriver({ fixtures: { "Plain.ask": [[ok]] } });
    await manager(d).call({ objectDir: dir, className: "Plain", method: "ask", args: { q: "x" } });
    const servers = d.requests[0]?.options.mcpServers as Record<string, unknown> | undefined;
    expect(servers?.ultron).toBeUndefined();
  });

  it("returns an MCP error when no command runner is configured", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[ok]] } });
    await manager(d).call(summarize(dir));
    const servers = d.requests[0]?.options.mcpServers as Record<string, { instance: unknown }>;
    const client = await connectMcp(servers.ultron?.instance);
    try {
      const r = await client.callTool({ name: "run", arguments: { name: "test" } });
      expect(r.isError).toBe(true);
    } finally {
      await client.close();
    }
  });
});

describe("stall watchdog activity and resume target (plan Decisions)", () => {
  it("hook calls count as activity: 40 min of hook calls every 5 min with no driver events is not a stall", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new Scripted([
      async function* (req) {
        for (let i = 0; i < 8; i++) {
          await new Promise((r) => setTimeout(r, 5 * MIN));
          await fireHook(req, "s-live");
        }
        yield resultEvent({ sessionId: "s-live", structured: VALID_SUMMARY });
      },
    ]);
    vi.useFakeTimers();
    const p = manager(d)
      .call(summarize(dir))
      .then(
        (v) => ({ ok: true as const, v }),
        (e: unknown) => ({ ok: false as const, e }),
      );
    await vi.advanceTimersByTimeAsync(41 * MIN);
    const o = await p;
    expect(o.ok).toBe(true);
    expect(d.requests).toHaveLength(1);
  });

  it("a new session that stalls resumes the session id seen in a hook input", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new Scripted([
      async function* (req) {
        await fireHook(req, "s-from-hook");
        yield* untilAborted(req);
      },
      async function* () {
        yield resultEvent({ sessionId: "s-from-hook", structured: VALID_SUMMARY });
      },
    ]);
    vi.useFakeTimers();
    const p = manager(d)
      .call(summarize(dir))
      .then(
        (v) => ({ ok: true as const, v }),
        (e: unknown) => ({ ok: false as const, e }),
      );
    await vi.advanceTimersByTimeAsync(10 * MIN + 5_000);
    const o = await p;
    expect(o.ok).toBe(true);
    expect(d.requests).toHaveLength(2);
    expect(d.requests[1]?.options.resume).toBe("s-from-hook");
    expect(d.requests[1]?.prompt).toContain("resumed after a stall");
    expect(d.requests[1]?.prompt).toContain("Summarise file:///C:/docs/a.md now.");
  });

  it("a new session that stalls with no known session id raises Stalled without a resume", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new Scripted([untilAborted]);
    vi.useFakeTimers();
    const p = manager(d)
      .call(summarize(dir))
      .then(
        (v) => ({ ok: true as const, v }),
        (e: unknown) => ({ ok: false as const, e }),
      );
    await vi.advanceTimersByTimeAsync(10 * MIN + 5_000);
    const o = await p;
    expect(o.ok).toBe(false);
    if (!o.ok) expect((o.e as SessionError).kind).toBe("Stalled");
    expect(d.requests).toHaveLength(1);
  });
});

describe("cost", () => {
  it("counts the cost of an error result too", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new Scripted([
      async function* () {
        yield resultEvent({ sessionId: "s1", subtype: "error_max_turns", costUsd: 0.5 });
      },
    ]);
    const m = manager(d);
    await m.call(summarize(dir)).catch(() => undefined);
    expect(m.costUsd).toBeCloseTo(0.5, 10);
    expect(m.costInr()).toBeCloseTo(50, 10);
  });
});
