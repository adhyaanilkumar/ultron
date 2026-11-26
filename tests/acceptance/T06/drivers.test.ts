// T06 acceptance: Drivers + Max-plan guard. Written by the independent tester from
// tasks.md T06 and spec.md §2 (SDK row), §5.1, §5.3, §6.1, §6.2 (Max plan guard row),
// before any implementation exists. Developers never edit this file.
//
// ASSUMED PUBLIC API (all exported from src/session/index.ts):
//
//   type SessionRequest = {
//     key: string;                 // fixture key "<Class>.<method>" (§6.1)
//     prompt: string;
//     options: Record<string, unknown>; // Claude Agent SDK `Options`, passed through as is:
//                                       // cwd, resume, outputFormat, hooks, disallowedTools,
//                                       // permissionMode, maxTurns, maxBudgetUsd, settingSources, ...
//   };
//   type ResultSubtype = "success" | "error_max_turns" | "error_during_execution"
//                      | "error_max_budget_usd" | "error_max_structured_output_retries";
//   type SessionResult = { sessionId: string; subtype: ResultSubtype; structured?: unknown;
//                          errors: string[]; costUsd: number; turns: number };
//   type DriverEvent =
//     | { type: "tool_use"; tool: string; input: unknown; decision: "allow" | "deny"; reason?: string }
//     | { type: "result"; result: SessionResult };   // always the LAST event
//   interface AgentDriver { run(req: SessionRequest): AsyncIterable<DriverEvent> }
//   interface SessionRunner { ... }                // type only, used by T09 (exported)
//
//   class FakeDriver implements AgentDriver {
//     constructor(opts: { fixtures: Record<string, FakeStep[][]> }); // key -> one step list per call index
//     readonly requests: SessionRequest[];          // every request received, in order
//   }
//   type FakeStep = { tool: string; input: Record<string, unknown> }
//                 | { structured: unknown }
//                 | { error: Exclude<ResultSubtype, "success">; message?: string };
//   FakeDriver passes every tool call through req.options.hooks.PreToolUse (SDK shape:
//   HookCallbackMatcher[] = {matcher?, hooks: HookCallback[]}; matcher is a tool-name
//   regex, absent = all tools), calling cb(input, toolUseID, {signal}) with input
//   {hook_event_name:"PreToolUse", tool_name, tool_input, tool_use_id, session_id, cwd}.
//   Any callback returning {hookSpecificOutput:{permissionDecision:"deny"}} denies (deny wins).
//   Allowed Write calls are executed for real (file_path, content); denied ones are not.
//
//   class SdkDriver implements AgentDriver {
//     constructor(opts?: { query?: typeof import("@anthropic-ai/claude-agent-sdk").query;
//                          allowApiKey?: boolean });
//   }  // calls query({prompt: req.prompt, options: req.options}) with options unchanged,
//      // maps the SDK result message (subtype, session_id, structured_output, errors,
//      // total_cost_usd, num_turns) to SessionResult; runs assertPlanAuth first.
//
//   function assertPlanAuth(opts?: { allowApiKey?: boolean }): void;
//     // throws PlanAuthError (an Error) when process.env.ANTHROPIC_API_KEY is set and
//     // allowApiKey is not true; message names "ANTHROPIC_API_KEY" and "--allow-api-key".
//     // An EMPTY-STRING key is treated as unset (tester decision: spec says "if it is set";
//     // an empty key cannot bill, so refusing would only block the plan login).
//   class PlanAuthError extends Error {}
//   function withPlanGuard(inner: AgentDriver, opts?: { allowApiKey?: boolean }): AgentDriver;
//     // runs assertPlanAuth before delegating; on refusal the inner driver gets ZERO requests.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentDriver,
  assertPlanAuth,
  type DriverEvent,
  FakeDriver,
  PlanAuthError,
  SdkDriver,
  type SessionRequest,
  type SessionResult,
  type SessionRunner,
  withPlanGuard,
} from "../../../src/session/index.js";
import { isolateSettings } from "../settings-isolation.js";

// Compile-time only: SessionRunner must be exported for T09.
const sessionRunnerTypeCheck: SessionRunner | undefined = undefined;
void sessionRunnerTypeCheck;

const KEY = "ANTHROPIC_API_KEY";
const ERROR_SUBTYPES = [
  "error_max_turns",
  "error_during_execution",
  "error_max_budget_usd",
  "error_max_structured_output_retries",
] as const;

let savedKey: string | undefined;
let hadKey = false;
const tempDirs: string[] = [];

// Never read the owner's real ~/.claude or the repo's .claude/ (the guard reads settings since T21).
isolateSettings();

beforeEach(() => {
  hadKey = Object.hasOwn(process.env, KEY);
  savedKey = process.env[KEY];
  delete process.env[KEY];
});

afterEach(() => {
  if (hadKey) process.env[KEY] = savedKey;
  else delete process.env[KEY];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// Temp dir with a space in its name (owner's user folder has spaces).
function tempCwd(): string {
  const d = mkdtempSync(join(tmpdir(), "ultron t06 "));
  tempDirs.push(d);
  return d;
}

async function drain(driver: AgentDriver, req: SessionRequest): Promise<DriverEvent[]> {
  const events: DriverEvent[] = [];
  for await (const e of driver.run(req)) events.push(e);
  return events;
}

function resultOf(events: DriverEvent[]): SessionResult {
  const last = events.at(-1);
  expect(last?.type).toBe("result");
  return (last as { type: "result"; result: SessionResult }).result;
}

function toolEvents(events: DriverEvent[]) {
  return events.filter((e) => e.type === "tool_use") as Array<Extract<DriverEvent, { type: "tool_use" }>>;
}

const deny = (reason: string) => ({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
});

function req(key: string, options: Record<string, unknown> = {}): SessionRequest {
  return { key, prompt: "do the thing", options: { cwd: tempCwd(), ...options } };
}

// ---------------------------------------------------------------------------
describe("Max-plan guard: assertPlanAuth", () => {
  it("refuses when ANTHROPIC_API_KEY is set, naming the variable and --allow-api-key", () => {
    process.env[KEY] = "sk-ant-test-not-real";
    let caught: unknown;
    try {
      assertPlanAuth();
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(PlanAuthError);
    expect(caught).toBeInstanceOf(Error);
    const msg = (caught as Error).message;
    expect(msg).toContain("ANTHROPIC_API_KEY");
    expect(msg).toContain("--allow-api-key");
    expect(msg.toLowerCase()).toContain("unset");
  });

  it("refuses with allowApiKey: false and with an empty options object", () => {
    process.env[KEY] = "sk-ant-test-not-real";
    expect(() => assertPlanAuth({ allowApiKey: false })).toThrow(PlanAuthError);
    expect(() => assertPlanAuth({})).toThrow(PlanAuthError);
  });

  it("does not leak the key value in the error message", () => {
    process.env[KEY] = "sk-ant-secret-value-123";
    expect(() => assertPlanAuth()).toThrow(/ANTHROPIC_API_KEY/);
    try {
      assertPlanAuth();
    } catch (e) {
      expect((e as Error).message).not.toContain("sk-ant-secret-value-123");
    }
  });

  it("proceeds when the key is set and allowApiKey is true", () => {
    process.env[KEY] = "sk-ant-test-not-real";
    expect(() => assertPlanAuth({ allowApiKey: true })).not.toThrow();
  });

  it("proceeds when the key is unset", () => {
    expect(() => assertPlanAuth()).not.toThrow();
  });

  it("treats an empty-string key as unset (tester decision, see header)", () => {
    process.env[KEY] = "";
    expect(() => assertPlanAuth()).not.toThrow();
  });
});

describe("Max-plan guard row of §6.2: refusal before any driver call", () => {
  const fixtures = { "Hello.greet": [[{ structured: { text: "hi" } }]] };

  it("key set: run fails with the refusal and the driver records zero requests", async () => {
    process.env[KEY] = "sk-ant-test-not-real";
    const fake = new FakeDriver({ fixtures });
    const guarded = withPlanGuard(fake);
    await expect(drain(guarded, req("Hello.greet"))).rejects.toThrow(/ANTHROPIC_API_KEY/);
    await expect(drain(guarded, req("Hello.greet"))).rejects.toBeInstanceOf(PlanAuthError);
    expect(fake.requests).toHaveLength(0);
  });

  it("key set + allowApiKey: proceeds and the driver gets the request", async () => {
    process.env[KEY] = "sk-ant-test-not-real";
    const fake = new FakeDriver({ fixtures });
    const result = resultOf(await drain(withPlanGuard(fake, { allowApiKey: true }), req("Hello.greet")));
    expect(result.subtype).toBe("success");
    expect(result.structured).toEqual({ text: "hi" });
    expect(fake.requests).toHaveLength(1);
  });

  it("key unset: proceeds", async () => {
    const fake = new FakeDriver({ fixtures });
    const result = resultOf(await drain(withPlanGuard(fake), req("Hello.greet")));
    expect(result.subtype).toBe("success");
    expect(fake.requests).toHaveLength(1);
  });

  it("the check runs on every call, not once: setting the key between calls refuses the second", async () => {
    const fake = new FakeDriver({
      fixtures: { "Hello.greet": [[{ structured: { text: "a" } }], [{ structured: { text: "b" } }]] },
    });
    const guarded = withPlanGuard(fake);
    await drain(guarded, req("Hello.greet"));
    process.env[KEY] = "sk-ant-test-not-real";
    await expect(drain(guarded, req("Hello.greet"))).rejects.toBeInstanceOf(PlanAuthError);
    expect(fake.requests).toHaveLength(1);
  });

  it("SdkDriver itself refuses before query() when the key is set", async () => {
    process.env[KEY] = "sk-ant-test-not-real";
    const query = vi.fn();
    const sdk = new SdkDriver({ query: query as never });
    await expect(drain(sdk, req("Hello.greet"))).rejects.toBeInstanceOf(PlanAuthError);
    expect(query).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
describe("FakeDriver (§6.1)", () => {
  it("replays structured output as a success result", async () => {
    const fake = new FakeDriver({ fixtures: { "Critic.review": [[{ structured: { verdict: "approve", n: 2 } }]] } });
    const result = resultOf(await drain(fake, req("Critic.review")));
    expect(result.subtype).toBe("success");
    expect(result.structured).toEqual({ verdict: "approve", n: 2 });
    expect(result.errors).toEqual([]);
    expect(typeof result.sessionId).toBe("string");
    expect(result.sessionId.length).toBeGreaterThan(0);
    expect(typeof result.costUsd).toBe("number");
    expect(typeof result.turns).toBe("number");
  });

  it("records every request in order", async () => {
    const fake = new FakeDriver({
      fixtures: { "A.m": [[{ structured: 1 }]], "B.m": [[{ structured: 2 }]] },
    });
    const r1 = req("A.m");
    const r2 = req("B.m");
    await drain(fake, r1);
    await drain(fake, r2);
    expect(fake.requests.map((r) => r.key)).toEqual(["A.m", "B.m"]);
    expect(fake.requests[0]?.options).toEqual(r1.options);
  });

  it("uses the call index per key: second call replays the second step list", async () => {
    const fake = new FakeDriver({
      fixtures: { "Critic.review": [[{ structured: { round: 1 } }], [{ structured: { round: 2 } }]] },
    });
    const a = resultOf(await drain(fake, req("Critic.review")));
    const b = resultOf(await drain(fake, req("Critic.review")));
    expect(a.structured).toEqual({ round: 1 });
    expect(b.structured).toEqual({ round: 2 });
  });

  it("keeps the session id when the request resumes one", async () => {
    const fake = new FakeDriver({
      fixtures: { "Critic.review": [[{ structured: 1 }], [{ structured: 2 }]] },
    });
    const first = resultOf(await drain(fake, req("Critic.review")));
    const second = resultOf(await drain(fake, req("Critic.review", { resume: first.sessionId })));
    expect(second.sessionId).toBe(first.sessionId);
  });

  for (const subtype of ERROR_SUBTYPES) {
    it(`replays error subtype ${subtype} as a result (not a thrown error)`, async () => {
      const fake = new FakeDriver({
        fixtures: { "Critic.review": [[{ tool: "Glob", input: { pattern: "*" } }, { error: subtype }]] },
      });
      const result = resultOf(await drain(fake, req("Critic.review")));
      expect(result.subtype).toBe(subtype);
      expect(result.structured).toBeUndefined();
      expect(Array.isArray(result.errors)).toBe(true);
    });
  }

  it("replays tool calls as tool_use events, in order, and executes allowed Writes for real", async () => {
    const cwd = tempCwd();
    const f1 = join(cwd, "public", "a.md");
    const f2 = join(cwd, "b.md");
    const fake = new FakeDriver({
      fixtures: {
        "Writer.write": [
          [
            { tool: "Write", input: { file_path: f1, content: "one" } },
            { tool: "Write", input: { file_path: f2, content: "two" } },
            { structured: { ok: true } },
          ],
        ],
      },
    });
    const events = await drain(fake, { key: "Writer.write", prompt: "p", options: { cwd } });
    const tools = toolEvents(events);
    expect(tools.map((t) => t.tool)).toEqual(["Write", "Write"]);
    expect(tools.every((t) => t.decision === "allow")).toBe(true);
    expect(readFileSync(f1, "utf8")).toBe("one");
    expect(readFileSync(f2, "utf8")).toBe("two");
    expect(resultOf(events).structured).toEqual({ ok: true });
  });

  it("calls the supplied PreToolUse hook on every tool use with SDK-shaped input", async () => {
    const cwd = tempCwd();
    const seen: Array<{ input: Record<string, unknown>; id: unknown; signal: unknown }> = [];
    const hook = vi.fn(async (input: Record<string, unknown>, id: unknown, opts: { signal: unknown }) => {
      seen.push({ input, id, signal: opts?.signal });
      return {};
    });
    const fake = new FakeDriver({
      fixtures: {
        "Writer.write": [
          [
            { tool: "Write", input: { file_path: join(cwd, "x.md"), content: "x" } },
            { tool: "Glob", input: { pattern: "**/*.md" } },
            { tool: "mcp__ultron__run", input: { command: "test" } },
            { structured: { ok: true } },
          ],
        ],
      },
    });
    await drain(fake, {
      key: "Writer.write",
      prompt: "p",
      options: { cwd, hooks: { PreToolUse: [{ hooks: [hook] }] } },
    });
    expect(hook).toHaveBeenCalledTimes(3);
    expect(seen.map((s) => s.input.tool_name)).toEqual(["Write", "Glob", "mcp__ultron__run"]);
    for (const s of seen) {
      expect(s.input.hook_event_name).toBe("PreToolUse");
      expect(s.input.tool_input).toBeDefined();
      expect(typeof s.input.tool_use_id).toBe("string");
      expect(s.id).toBe(s.input.tool_use_id);
      expect(s.signal).toBeInstanceOf(AbortSignal);
    }
    expect(seen[1]?.input.tool_input).toEqual({ pattern: "**/*.md" });
    expect(new Set(seen.map((s) => s.input.tool_use_id)).size).toBe(3);
  });

  it("honours a matcher: a hook matched to Edit is not called for Write", async () => {
    const cwd = tempCwd();
    const editHook = vi.fn(async () => ({}));
    const writeHook = vi.fn(async () => ({}));
    const fake = new FakeDriver({
      fixtures: {
        "Writer.write": [[{ tool: "Write", input: { file_path: join(cwd, "x.md"), content: "x" } }, { structured: 1 }]],
      },
    });
    await drain(fake, {
      key: "Writer.write",
      prompt: "p",
      options: {
        cwd,
        hooks: {
          PreToolUse: [
            { matcher: "Edit|MultiEdit", hooks: [editHook] },
            { matcher: "Write", hooks: [writeHook] },
          ],
        },
      },
    });
    expect(editHook).not.toHaveBeenCalled();
    expect(writeHook).toHaveBeenCalledTimes(1);
  });

  it("honours a deny: the denied Write is not executed and its event says deny", async () => {
    const cwd = tempCwd();
    const ok = join(cwd, "public", "ok.md");
    const secret = join(cwd, "private", "secret.md");
    const guard = vi.fn(async (input: { tool_input: { file_path: string } }) =>
      input.tool_input.file_path.includes("private") ? deny("private/ is off limits") : {},
    );
    const fake = new FakeDriver({
      fixtures: {
        "Writer.write": [
          [
            { tool: "Write", input: { file_path: secret, content: "nope" } },
            { tool: "Write", input: { file_path: ok, content: "yes" } },
            { structured: { ok: true } },
          ],
        ],
      },
    });
    const events = await drain(fake, {
      key: "Writer.write",
      prompt: "p",
      options: { cwd, hooks: { PreToolUse: [{ hooks: [guard] }] } },
    });
    const tools = toolEvents(events);
    expect(tools.map((t) => t.decision)).toEqual(["deny", "allow"]);
    expect(tools[0]?.reason ?? "").toContain("private/ is off limits");
    expect(existsSync(secret)).toBe(false);
    expect(readFileSync(ok, "utf8")).toBe("yes");
    expect(guard).toHaveBeenCalledTimes(2);
  });

  it("a deny from any hook wins over an allow from another", async () => {
    const cwd = tempCwd();
    const target = join(cwd, "x.md");
    const allow = vi.fn(async () => ({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
    }));
    const denier = vi.fn(async () => deny("no"));
    const fake = new FakeDriver({
      fixtures: {
        "Writer.write": [[{ tool: "Write", input: { file_path: target, content: "x" } }, { structured: 1 }]],
      },
    });
    const events = await drain(fake, {
      key: "Writer.write",
      prompt: "p",
      options: { cwd, hooks: { PreToolUse: [{ hooks: [allow] }, { hooks: [denier] }] } },
    });
    expect(toolEvents(events)[0]?.decision).toBe("deny");
    expect(existsSync(target)).toBe(false);
  });

  it("never touches the network", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("network call in FakeDriver");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const fake = new FakeDriver({
      fixtures: { "A.m": [[{ tool: "Glob", input: { pattern: "*" } }, { structured: 1 }]] },
    });
    await drain(fake, req("A.m"));
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
describe("SdkDriver with an injected stub query()", () => {
  function stubQuery(messages: unknown[]) {
    return vi.fn((_args: { prompt: unknown; options?: unknown }) =>
      (async function* () {
        for (const m of messages) yield m;
      })(),
    );
  }

  const success = {
    type: "result",
    subtype: "success",
    session_id: "sess-123",
    num_turns: 4,
    result: "done",
    total_cost_usd: 0.25,
    structured_output: { verdict: "approve" },
    is_error: false,
  };

  it("passes prompt and options through unchanged (same hooks object, same callbacks)", async () => {
    const hook = async () => ({});
    // onFailure "block": a fail-closed guard config (round 1, see round1.test.ts) must pass through unchanged.
    const hooks = { PreToolUse: [{ hooks: [hook], onFailure: "block" }] };
    const options = {
      cwd: tempCwd(),
      resume: "sess-prev",
      outputFormat: { type: "json_schema", schema: { type: "object", properties: { verdict: { type: "string" } } } },
      disallowedTools: ["Bash"],
      permissionMode: "dontAsk",
      settingSources: [],
      maxTurns: 7,
      maxBudgetUsd: 1.5,
      systemPrompt: { type: "preset", preset: "claude_code", append: "You are Critic." },
      hooks,
    };
    const snapshot = structuredClone({ ...options, hooks: undefined });
    const query = stubQuery([success]);
    await drain(new SdkDriver({ query: query as never }), { key: "Critic.review", prompt: "review it", options });
    expect(query).toHaveBeenCalledTimes(1);
    const arg = query.mock.calls[0]?.[0] as { prompt: unknown; options: Record<string, unknown> };
    expect(arg.prompt).toBe("review it");
    // Decision 56 (b), owner 2026-11-26: the same keys plus a pinned `env` (a frozen copy of process.env, since
    // the caller passed none) and an absolute `cwd` (the caller's cwd here is already absolute, so unchanged).
    // Decision 57 (owner 2026-11-26; T21 tester round 5 verify): plus the runtime's own spawnClaudeCodeProcess.
    expect(arg.options).toEqual({ ...options, env: { ...process.env }, spawnClaudeCodeProcess: expect.any(Function) });
    expect(Object.keys(arg.options).sort()).toEqual([...Object.keys(options), "env", "spawnClaudeCodeProcess"].sort());
    expect(arg.options.cwd).toBe(options.cwd);
    expect(Object.isFrozen(arg.options.env)).toBe(true);
    expect(arg.options.env).not.toBe(process.env);
    expect(arg.options.hooks).toBe(hooks);
    expect((arg.options.hooks as typeof hooks).PreToolUse[0]?.hooks[0]).toBe(hook);
    // The caller's object is not mutated.
    expect({ ...options, hooks: undefined }).toEqual(snapshot);
  });

  it("maps a success result message to SessionResult", async () => {
    const query = stubQuery([
      { type: "system", subtype: "init", session_id: "sess-123" },
      { type: "assistant", session_id: "sess-123", message: { content: [{ type: "text", text: "hi" }] } },
      success,
    ]);
    const result = resultOf(await drain(new SdkDriver({ query: query as never }), req("Critic.review")));
    expect(result).toMatchObject({
      sessionId: "sess-123",
      subtype: "success",
      structured: { verdict: "approve" },
      costUsd: 0.25,
      turns: 4,
    });
    expect(result.errors).toEqual([]);
  });

  for (const subtype of ERROR_SUBTYPES) {
    it(`maps result subtype ${subtype} with its errors`, async () => {
      const query = stubQuery([
        {
          type: "result",
          subtype,
          session_id: "sess-err",
          num_turns: 9,
          total_cost_usd: 0.5,
          is_error: true,
          errors: ["boom"],
        },
      ]);
      const result = resultOf(await drain(new SdkDriver({ query: query as never }), req("Critic.review")));
      expect(result.subtype).toBe(subtype);
      expect(result.sessionId).toBe("sess-err");
      expect(result.errors).toEqual(["boom"]);
      expect(result.structured).toBeUndefined();
      expect(result.turns).toBe(9);
      expect(result.costUsd).toBe(0.5);
    });
  }

  it("makes no network call", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("network call in SdkDriver test");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const query = stubQuery([success]);
    await drain(new SdkDriver({ query: query as never }), req("Critic.review"));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("with the key set and allowApiKey: true, calls query()", async () => {
    process.env[KEY] = "sk-ant-test-not-real";
    const query = stubQuery([success]);
    const result = resultOf(await drain(new SdkDriver({ query: query as never, allowApiKey: true }), req("C.m")));
    expect(query).toHaveBeenCalledTimes(1);
    expect(result.subtype).toBe("success");
  });
});

describe("env hygiene", () => {
  it("tests start with ANTHROPIC_API_KEY removed (restored after each test)", () => {
    expect(process.env[KEY]).toBeUndefined();
  });
});
