// T06 acceptance, round 2 (tester): probes of the fail-closed hook fix and options.env check.
// Same assumed API as drivers.test.ts (src/session/index.ts).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DriverEvent, FakeDriver, PlanAuthError, SdkDriver } from "../../../src/session/index.js";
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
  const d = mkdtempSync(join(tmpdir(), "ultron t06 r2 "));
  tempDirs.push(d);
  return d;
}

async function settle(run: () => AsyncIterable<DriverEvent>): Promise<{ events: DriverEvent[]; error?: unknown }> {
  const events: DriverEvent[] = [];
  try {
    for await (const e of run()) events.push(e);
    return { events };
  } catch (error) {
    return { events, error };
  }
}

function stubQuery() {
  return vi.fn((_args: { prompt: unknown; options?: unknown }) =>
    (async function* () {
      yield { type: "result", subtype: "success", session_id: "s", num_turns: 1, total_cost_usd: 0, is_error: false };
    })(),
  );
}

type Matcher = { matcher?: string; hooks: unknown[]; onFailure?: string };
function passedPreToolUse(query: ReturnType<typeof stubQuery>): Matcher[] {
  const opts = query.mock.calls[0]?.[0].options as { hooks?: { PreToolUse?: Matcher[] } };
  return opts.hooks?.PreToolUse ?? [];
}

describe("fail-closed hooks: edge cases", () => {
  it("a frozen matcher without onFailure never reaches query() fail-open", async () => {
    const query = stubQuery();
    const matcher = Object.freeze({ hooks: [async () => ({})] });
    const { error } = await settle(() =>
      new SdkDriver({ query: query as never }).run({
        key: "A.m",
        prompt: "p",
        options: { cwd: tempCwd(), hooks: { PreToolUse: [matcher] } },
      }),
    );
    if (query.mock.calls.length === 0) expect(error).toBeInstanceOf(Error);
    else for (const m of passedPreToolUse(query)) expect(m.onFailure).toBe("block");
  });

  it("onFailure with odd casing ('BLOCK') is refused, not treated as block", async () => {
    const query = stubQuery();
    const { error } = await settle(() =>
      new SdkDriver({ query: query as never }).run({
        key: "A.m",
        prompt: "p",
        options: { cwd: tempCwd(), hooks: { PreToolUse: [{ hooks: [async () => ({})], onFailure: "BLOCK" }] } },
      }),
    );
    expect(query).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(Error);
  });

  it("one shared hooks object reused for two sessions works both times, still fail-closed", async () => {
    const query = stubQuery();
    const sdk = new SdkDriver({ query: query as never });
    const hooks = { PreToolUse: [{ hooks: [async () => ({})] }] };
    for (let i = 0; i < 2; i++) {
      const { error } = await settle(() => sdk.run({ key: "A.m", prompt: "p", options: { cwd: tempCwd(), hooks } }));
      expect(error).toBeUndefined();
    }
    expect(query).toHaveBeenCalledTimes(2);
    for (const call of query.mock.calls) {
      const list = (call[0].options as { hooks: { PreToolUse: Matcher[] } }).hooks.PreToolUse;
      for (const m of list) expect(m.onFailure).toBe("block");
    }
  });

  it("hooks for other events only (PostToolUse) still run", async () => {
    const query = stubQuery();
    const hooks = { PostToolUse: [{ hooks: [async () => ({})] }] };
    const { error } = await settle(() =>
      new SdkDriver({ query: query as never }).run({ key: "A.m", prompt: "p", options: { cwd: tempCwd(), hooks } }),
    );
    expect(error).toBeUndefined();
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("FakeDriver also refuses an explicit onFailure 'continue' PreToolUse matcher (same rule as SdkDriver)", async () => {
    const fake = new FakeDriver({ fixtures: { "A.m": [[{ structured: 1 }]] } });
    const { error, events } = await settle(() =>
      fake.run({
        key: "A.m",
        prompt: "p",
        options: { cwd: tempCwd(), hooks: { PreToolUse: [{ hooks: [async () => ({})], onFailure: "continue" }] } },
      }),
    );
    expect(error).toBeInstanceOf(Error);
    expect(events.some((e) => e.type === "result")).toBe(false);
  });
});

describe("Max-plan guard: options.env edge cases", () => {
  // T21 round 8 (tester, spec decision 61 b, owner 2026-11-26): only "" counts as unset; the whitespace-only case
  // moved to its own test below, which expects a refusal.
  for (const [label, value] of [["empty", ""]] as const) {
    it(`an ${label} ANTHROPIC_API_KEY in options.env is treated as unset`, async () => {
      const query = stubQuery();
      const { error } = await settle(() =>
        new SdkDriver({ query: query as never }).run({
          key: "A.m",
          prompt: "p",
          options: { cwd: tempCwd(), env: { [KEY]: value } },
        }),
      );
      expect(error).toBeUndefined();
      expect(query).toHaveBeenCalledTimes(1);
    });
  }

  it("a whitespace-only ANTHROPIC_API_KEY in options.env counts as set and is refused (decision 61 b)", async () => {
    const query = stubQuery();
    const { error } = await settle(() =>
      new SdkDriver({ query: query as never }).run({
        key: "A.m",
        prompt: "p",
        options: { cwd: tempCwd(), env: { [KEY]: " \t\n" } },
      }),
    );
    expect(error).toBeInstanceOf(PlanAuthError);
    expect(query).not.toHaveBeenCalled();
  });

  it("a real key in process.env is refused even when options.env omits it", async () => {
    process.env[KEY] = "sk-ant-test-not-real";
    const query = stubQuery();
    const { error } = await settle(() =>
      new SdkDriver({ query: query as never }).run({ key: "A.m", prompt: "p", options: { cwd: tempCwd(), env: {} } }),
    );
    expect(error).toBeInstanceOf(PlanAuthError);
    expect(query).not.toHaveBeenCalled();
  });

  it("the plan check runs before the hook check (refusal names the key, not the hooks)", async () => {
    process.env[KEY] = "sk-ant-test-not-real";
    const query = stubQuery();
    const { error } = await settle(() =>
      new SdkDriver({ query: query as never }).run({
        key: "A.m",
        prompt: "p",
        options: { cwd: tempCwd(), hooks: { PreToolUse: [{ hooks: [], onFailure: "continue" }] } },
      }),
    );
    expect(error).toBeInstanceOf(PlanAuthError);
  });
});

describe("env hygiene (round 2)", () => {
  it("ANTHROPIC_API_KEY is removed again after tests that set it", () => {
    expect(process.env[KEY]).toBeUndefined();
  });
});
