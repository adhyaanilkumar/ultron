// T06 acceptance, round 1 (tester): adversarial cases added after the first build.
// Same assumed API as drivers.test.ts (src/session/index.ts).
//
// Fail-closed guard (coordinator, round 1): a PreToolUse hook that throws or times out
// must never let a tool call through, in either driver. In the Agent SDK 0.3.331,
// HookCallbackMatcher.onFailure defaults to "continue" ("the failure is reported in a
// warning message and the action goes ahead"); only "block" fails closed. SdkDriver must
// pass options through unchanged, so it may satisfy this either by refusing (before
// query()) to start a session whose PreToolUse matchers lack onFailure "block", or by
// passing every PreToolUse matcher with onFailure "block". Either is accepted below.
//
// Options.env (SDK): when given, it REPLACES process.env for the Claude Code subprocess,
// so an ANTHROPIC_API_KEY there bills per call exactly like one in process.env.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertPlanAuth,
  type DriverEvent,
  FakeDriver,
  PlanAuthError,
  SdkDriver,
  type SessionRequest,
} from "../../../src/session/index.js";
import { isolateSettings } from "../settings-isolation.js";

const KEY = "ANTHROPIC_API_KEY";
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
  vi.restoreAllMocks();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempCwd(): string {
  const d = mkdtempSync(join(tmpdir(), "ultron t06 r1 "));
  tempDirs.push(d);
  return d;
}

async function drain(run: AsyncIterable<DriverEvent>): Promise<DriverEvent[]> {
  const events: DriverEvent[] = [];
  for await (const e of run) events.push(e);
  return events;
}

/** Runs to completion; returns events, or the thrown error. Never rethrows. */
async function settle(run: () => AsyncIterable<DriverEvent>): Promise<{ events: DriverEvent[]; error?: unknown }> {
  const events: DriverEvent[] = [];
  try {
    for await (const e of run()) events.push(e);
    return { events };
  } catch (error) {
    return { events, error };
  }
}

const success = {
  type: "result",
  subtype: "success",
  session_id: "sess-1",
  num_turns: 1,
  total_cost_usd: 0,
  result: "ok",
  is_error: false,
};

function stubQuery() {
  return vi.fn((_args: { prompt: unknown; options?: unknown }) =>
    (async function* () {
      yield success;
    })(),
  );
}

// ---------------------------------------------------------------------------
describe("fail-closed guard: FakeDriver", () => {
  const throwing = [
    [
      "throws synchronously",
      () => {
        throw new Error("guard crashed");
      },
    ],
    [
      "rejects asynchronously",
      async () => {
        throw new Error("guard crashed");
      },
    ],
  ] as const;

  for (const [label, cb] of throwing) {
    it(`a PreToolUse hook that ${label} never lets the Write through`, async () => {
      const cwd = tempCwd();
      const target = join(cwd, "private", "secret.md");
      const fake = new FakeDriver({
        fixtures: { "W.w": [[{ tool: "Write", input: { file_path: target, content: "x" } }, { structured: 1 }]] },
      });
      const { events, error } = await settle(() =>
        fake.run({ key: "W.w", prompt: "p", options: { cwd, hooks: { PreToolUse: [{ hooks: [cb] }] } } }),
      );
      expect(existsSync(target)).toBe(false);
      const allowed = events.filter((e) => e.type === "tool_use" && e.decision === "allow");
      expect(allowed).toHaveLength(0);
      // Either the run fails, or the call is reported as denied.
      if (error === undefined) {
        expect(events.some((e) => e.type === "tool_use" && e.decision === "deny")).toBe(true);
      }
    });
  }

  it("a throwing hook stops later tool calls too when another allowing hook exists", async () => {
    const cwd = tempCwd();
    const target = join(cwd, "a.md");
    const fake = new FakeDriver({
      fixtures: { "W.w": [[{ tool: "Write", input: { file_path: target, content: "x" } }, { structured: 1 }]] },
    });
    const allow = async () => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } });
    const crash = async () => {
      throw new Error("guard crashed");
    };
    await settle(() =>
      fake.run({
        key: "W.w",
        prompt: "p",
        options: { cwd, hooks: { PreToolUse: [{ hooks: [allow] }, { hooks: [crash], onFailure: "continue" }] } },
      }),
    );
    expect(existsSync(target)).toBe(false);
  });
});

describe("fail-closed guard: SdkDriver", () => {
  function failClosed(query: ReturnType<typeof stubQuery>, error: unknown): void {
    if (query.mock.calls.length === 0) {
      expect(error).toBeInstanceOf(Error);
      return;
    }
    const opts = query.mock.calls[0]?.[0].options as { hooks?: { PreToolUse?: Array<{ onFailure?: string }> } };
    const list = opts.hooks?.PreToolUse ?? [];
    expect(list.length).toBeGreaterThan(0);
    for (const m of list) expect(m.onFailure).toBe("block");
  }

  it("PreToolUse matcher without onFailure (SDK default 'continue' = fail open) is not run as is", async () => {
    const query = stubQuery();
    const guard = async () => ({});
    const req: SessionRequest = {
      key: "W.w",
      prompt: "p",
      options: { cwd: tempCwd(), hooks: { PreToolUse: [{ hooks: [guard] }] } },
    };
    const { error } = await settle(() => new SdkDriver({ query: query as never }).run(req));
    failClosed(query, error);
  });

  it("PreToolUse matcher with explicit onFailure 'continue' is not run as is", async () => {
    const query = stubQuery();
    const req: SessionRequest = {
      key: "W.w",
      prompt: "p",
      options: { cwd: tempCwd(), hooks: { PreToolUse: [{ hooks: [async () => ({})], onFailure: "continue" }] } },
    };
    const { error } = await settle(() => new SdkDriver({ query: query as never }).run(req));
    failClosed(query, error);
  });

  it("PreToolUse matchers that all have onFailure 'block' run, options unchanged", async () => {
    const query = stubQuery();
    const hooks = { PreToolUse: [{ matcher: "Write|Edit", hooks: [async () => ({})], onFailure: "block" }] };
    const options = { cwd: tempCwd(), hooks };
    await drain(new SdkDriver({ query: query as never }).run({ key: "W.w", prompt: "p", options }));
    expect(query).toHaveBeenCalledTimes(1);
    // Decision 56 (b), owner 2026-11-26: the same keys plus a pinned `env` (a frozen copy of process.env, since
    // the caller passed none); the caller's cwd is already absolute, so it is unchanged.
    const passed = query.mock.calls[0]?.[0].options as Record<string, unknown>;
    // Decision 57 (owner 2026-11-26; T21 tester round 5 verify): plus the runtime's own spawnClaudeCodeProcess.
    expect(passed).toEqual({ ...options, env: { ...process.env }, spawnClaudeCodeProcess: expect.any(Function) });
    expect(Object.keys(passed).sort()).toEqual([...Object.keys(options), "env", "spawnClaudeCodeProcess"].sort());
    expect(Object.isFrozen(passed.env)).toBe(true);
  });

  it("a session with no hooks at all still runs (nothing to fail open)", async () => {
    const query = stubQuery();
    await drain(new SdkDriver({ query: query as never }).run({ key: "W.w", prompt: "p", options: { cwd: tempCwd() } }));
    expect(query).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
describe("Max-plan guard: whitespace and padding", () => {
  // T21 round 8 (tester, spec decision 61 b, owner 2026-11-26): only a missing name or "" counts as unset; a
  // whitespace-only value counts as set (the CLI applies it as text). Was "is treated as unset" for these two.
  for (const [label, value] of [
    ["a single space", " "],
    ["tabs and newlines", "\t\n  \r\n"],
  ] as const) {
    it(`a key that is only ${label} counts as set (decision 61 b)`, () => {
      process.env[KEY] = value;
      expect(() => assertPlanAuth()).toThrow(PlanAuthError);
    });
  }

  it("a key that is the empty string is treated as unset", () => {
    process.env[KEY] = "";
    expect(() => assertPlanAuth()).not.toThrow();
  });

  it("a real key with surrounding whitespace is still refused", () => {
    process.env[KEY] = "  sk-ant-test-not-real\n";
    expect(() => assertPlanAuth()).toThrow(PlanAuthError);
  });
});

describe("Max-plan guard: SdkDriver alone (no withPlanGuard) checks before every request", () => {
  it("key set between two calls on the same driver: second call refused, query() called once", async () => {
    const query = stubQuery();
    const sdk = new SdkDriver({ query: query as never });
    await drain(sdk.run({ key: "A.m", prompt: "p", options: { cwd: tempCwd() } }));
    process.env[KEY] = "sk-ant-test-not-real";
    await expect(drain(sdk.run({ key: "A.m", prompt: "p", options: { cwd: tempCwd() } }))).rejects.toBeInstanceOf(
      PlanAuthError,
    );
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("key set before construction, unset before run: proceeds (checked at run time, not construction)", async () => {
    process.env[KEY] = "sk-ant-test-not-real";
    const query = stubQuery();
    const sdk = new SdkDriver({ query: query as never });
    delete process.env[KEY];
    await drain(sdk.run({ key: "A.m", prompt: "p", options: { cwd: tempCwd() } }));
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("ANTHROPIC_API_KEY passed in options.env (replaces the subprocess env) is refused before query()", async () => {
    const query = stubQuery();
    const sdk = new SdkDriver({ query: query as never });
    const options = { cwd: tempCwd(), env: { PATH: "x", [KEY]: "sk-ant-test-not-real" } };
    await expect(drain(sdk.run({ key: "A.m", prompt: "p", options }))).rejects.toBeInstanceOf(PlanAuthError);
    expect(query).not.toHaveBeenCalled();
  });

  it("options.env key with allowApiKey: true proceeds", async () => {
    const query = stubQuery();
    const sdk = new SdkDriver({ query: query as never, allowApiKey: true });
    const options = { cwd: tempCwd(), env: { [KEY]: "sk-ant-test-not-real" } };
    await drain(sdk.run({ key: "A.m", prompt: "p", options }));
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe("env hygiene (round 1)", () => {
  it("ANTHROPIC_API_KEY is removed again after tests that set it", () => {
    expect(process.env[KEY]).toBeUndefined();
  });
});
