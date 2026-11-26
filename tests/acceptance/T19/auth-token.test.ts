// T19 acceptance (tester): the Max-plan guard also refuses ANTHROPIC_AUTH_TOKEN (spec decision 24).
// A non-blank ANTHROPIC_AUTH_TOKEN in process.env or in the session's options.env must be refused
// with a PlanAuthError naming ANTHROPIC_AUTH_TOKEN and --allow-api-key, before any driver request.
// Blank ("" only since T21 round 8, decision 61 b; whitespace counts as set) is unset; allowApiKey: true opts out. The token value is never printed.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentDriver,
  assertPlanAuth,
  type DriverEvent,
  FakeDriver,
  PlanAuthError,
  SdkDriver,
  type SessionRequest,
  withPlanGuard,
} from "../../../src/session/index.js";
import { isolateSettings } from "../settings-isolation.js";

const TOKEN = "ANTHROPIC_AUTH_TOKEN";
const KEY = "ANTHROPIC_API_KEY";
const SECRET = "tok-T19-secret-value-do-not-print";
const VARS = [TOKEN, KEY] as const;

const saved = new Map<string, { had: boolean; value: string | undefined }>();
const original = new Map<string, { had: boolean; value: string | undefined }>(
  VARS.map((v) => [v, { had: Object.hasOwn(process.env, v), value: process.env[v] }]),
);
const tempDirs: string[] = [];

// Never read the owner's real ~/.claude or the repo's .claude/ (the guard reads settings since T21).
isolateSettings();

beforeEach(() => {
  for (const v of VARS) {
    saved.set(v, { had: Object.hasOwn(process.env, v), value: process.env[v] });
    delete process.env[v];
  }
});

afterEach(() => {
  for (const v of VARS) {
    const s = saved.get(v);
    if (s?.had) process.env[v] = s.value;
    else delete process.env[v];
  }
  vi.restoreAllMocks();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempCwd(): string {
  const d = mkdtempSync(join(tmpdir(), "ultron t19 "));
  tempDirs.push(d);
  return d;
}

function req(options: Record<string, unknown> = {}): SessionRequest {
  return { key: "Hello.greet", prompt: "do the thing", options: { cwd: tempCwd(), ...options } };
}

const fixtures = () => ({ "Hello.greet": [[{ structured: { text: "hi" } }]] });

async function settle(driver: AgentDriver, r: SessionRequest): Promise<{ events: DriverEvent[]; error?: unknown }> {
  const events: DriverEvent[] = [];
  try {
    for await (const e of driver.run(r)) events.push(e);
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

function expectTokenRefusal(error: unknown): void {
  expect(error).toBeInstanceOf(PlanAuthError);
  const msg = (error as Error).message;
  expect(msg).toContain(TOKEN);
  expect(msg).toContain("--allow-api-key");
  expect(msg).not.toContain(SECRET);
  expect(String((error as Error).stack ?? "")).not.toContain(SECRET);
}

function catchSync(fn: () => void): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
}

describe("assertPlanAuth: ANTHROPIC_AUTH_TOKEN", () => {
  it("refuses a non-blank token in process.env, naming the variable and --allow-api-key", () => {
    process.env[TOKEN] = SECRET;
    expectTokenRefusal(catchSync(() => assertPlanAuth()));
  });

  it("refuses a non-blank token in options.env", () => {
    expectTokenRefusal(catchSync(() => assertPlanAuth({ env: { [TOKEN]: SECRET } })));
  });

  it("refuses with allowApiKey: false", () => {
    process.env[TOKEN] = SECRET;
    expectTokenRefusal(catchSync(() => assertPlanAuth({ allowApiKey: false })));
  });

  // T21 round 8 (tester, decision 61 b): only a missing name or "" counts as unset; whitespace-only counts as set.
  it.each([""])("blank token %j proceeds (process.env and options.env)", (blank) => {
    process.env[TOKEN] = blank;
    expect(() => assertPlanAuth()).not.toThrow();
    expect(() => assertPlanAuth({ env: { [TOKEN]: blank } })).not.toThrow();
  });

  it.each(["   ", "\t\n"])(
    "decision 61 (b): whitespace-only token %j is refused (process.env and options.env)",
    (ws) => {
      process.env[TOKEN] = ws;
      expectTokenRefusal(catchSync(() => assertPlanAuth()));
      delete process.env[TOKEN];
      expectTokenRefusal(catchSync(() => assertPlanAuth({ env: { [TOKEN]: ws } })));
    },
  );

  it("allowApiKey: true proceeds with the token in either place", () => {
    process.env[TOKEN] = SECRET;
    expect(() => assertPlanAuth({ allowApiKey: true, env: { [TOKEN]: SECRET } })).not.toThrow();
  });

  it("both ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN set: refused, value not printed", () => {
    process.env[KEY] = "sk-ant-T19-key-not-real";
    process.env[TOKEN] = SECRET;
    const err = catchSync(() => assertPlanAuth());
    expect(err).toBeInstanceOf(PlanAuthError);
    const msg = (err as Error).message;
    expect(msg).toContain("--allow-api-key");
    expect(msg).not.toContain(SECRET);
    expect(msg).not.toContain("sk-ant-T19-key-not-real");
  });

  it("both set, split across process.env and options.env: refused", () => {
    process.env[KEY] = "sk-ant-T19-key-not-real";
    expect(catchSync(() => assertPlanAuth({ env: { [TOKEN]: SECRET } }))).toBeInstanceOf(PlanAuthError);
  });

  it("a non-string token value in options.env does not crash and does not count as set", () => {
    expect(() => assertPlanAuth({ env: { [TOKEN]: undefined } })).not.toThrow();
  });
});

describe("withPlanGuard: ANTHROPIC_AUTH_TOKEN refused with zero driver requests", () => {
  it("token in process.env", async () => {
    process.env[TOKEN] = SECRET;
    const fake = new FakeDriver({ fixtures: fixtures() });
    const { events, error } = await settle(withPlanGuard(fake), req());
    expectTokenRefusal(error);
    expect(events).toHaveLength(0);
    expect(fake.requests).toHaveLength(0);
  });

  it("token in options.env", async () => {
    const fake = new FakeDriver({ fixtures: fixtures() });
    const { events, error } = await settle(withPlanGuard(fake), req({ env: { [TOKEN]: SECRET } }));
    expectTokenRefusal(error);
    expect(events).toHaveLength(0);
    expect(fake.requests).toHaveLength(0);
  });

  it("blank token proceeds", async () => {
    process.env[TOKEN] = ""; // T21 round 8 (decision 61 b): was "  ", which now counts as set
    const fake = new FakeDriver({ fixtures: fixtures() });
    const { error } = await settle(withPlanGuard(fake), req({ env: { [TOKEN]: "" } }));
    expect(error).toBeUndefined();
    expect(fake.requests).toHaveLength(1);
  });

  it("allowApiKey proceeds", async () => {
    process.env[TOKEN] = SECRET;
    const fake = new FakeDriver({ fixtures: fixtures() });
    const { error } = await settle(withPlanGuard(fake, { allowApiKey: true }), req({ env: { [TOKEN]: SECRET } }));
    expect(error).toBeUndefined();
    expect(fake.requests).toHaveLength(1);
  });
});

describe("SdkDriver: ANTHROPIC_AUTH_TOKEN refused before query()", () => {
  it("token in process.env", async () => {
    process.env[TOKEN] = SECRET;
    const query = stubQuery();
    const { error } = await settle(new SdkDriver({ query: query as never }), req());
    expectTokenRefusal(error);
    expect(query).not.toHaveBeenCalled();
  });

  it("token in options.env", async () => {
    const query = stubQuery();
    const { error } = await settle(new SdkDriver({ query: query as never }), req({ env: { [TOKEN]: SECRET } }));
    expectTokenRefusal(error);
    expect(query).not.toHaveBeenCalled();
  });

  it("blank token proceeds and calls query() once", async () => {
    process.env[TOKEN] = "";
    const query = stubQuery();
    const { error } = await settle(new SdkDriver({ query: query as never }), req({ env: { [TOKEN]: "" } })); // T21 r8: was " "
    expect(error).toBeUndefined();
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("allowApiKey proceeds and calls query() once", async () => {
    process.env[TOKEN] = SECRET;
    const query = stubQuery();
    const { error } = await settle(
      new SdkDriver({ query: query as never, allowApiKey: true }),
      req({ env: { [TOKEN]: SECRET } }),
    );
    expect(error).toBeUndefined();
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe("env hygiene", () => {
  it("each test starts with ANTHROPIC_AUTH_TOKEN and ANTHROPIC_API_KEY removed", () => {
    expect(Object.hasOwn(process.env, TOKEN)).toBe(false);
    expect(Object.hasOwn(process.env, KEY)).toBe(false);
  });
});

afterAll(() => {
  // The file leaves process.env exactly as it found it.
  for (const v of VARS) {
    const o = original.get(v);
    expect(Object.hasOwn(process.env, v)).toBe(o?.had ?? false);
    if (o?.had) expect(process.env[v]).toBe(o.value);
  }
});
