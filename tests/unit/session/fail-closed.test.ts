import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertPlanAuth,
  type DriverEvent,
  FakeDriver,
  GuardConfigError,
  PlanAuthError,
  prepareFailClosedHooks,
  SdkDriver,
  type SessionRequest,
  withPlanGuard,
} from "../../../src/session/index.js";
import { isolateSettings } from "./isolated-settings.js";

isolateSettings();

const KEY = "ANTHROPIC_API_KEY";
let saved: string | undefined;
beforeEach(() => {
  saved = process.env[KEY];
  delete process.env[KEY];
});
afterEach(() => {
  if (saved === undefined) delete process.env[KEY];
  else process.env[KEY] = saved;
});

async function drain(run: AsyncIterable<DriverEvent>): Promise<DriverEvent[]> {
  const out: DriverEvent[] = [];
  for await (const e of run) out.push(e);
  return out;
}
function stub() {
  return vi.fn(() =>
    (async function* () {
      yield { type: "result", subtype: "success", session_id: "s", num_turns: 1, total_cost_usd: 0 };
    })(),
  );
}

describe("prepareFailClosedHooks", () => {
  it("sets onFailure block in place on PreToolUse matchers that lack it, keeping identity", () => {
    const m = { hooks: [async () => ({})] };
    const hooks = { PreToolUse: [m] };
    prepareFailClosedHooks({ hooks });
    expect(hooks.PreToolUse[0]).toBe(m);
    expect((m as { onFailure?: string }).onFailure).toBe("block");
  });

  it("refuses an explicit onFailure continue on a PreToolUse matcher", () => {
    expect(() => prepareFailClosedHooks({ hooks: { PreToolUse: [{ hooks: [], onFailure: "continue" }] } })).toThrow(
      GuardConfigError,
    );
  });

  it("leaves other hook events and missing hooks alone", () => {
    const post = { hooks: [async () => ({})] };
    prepareFailClosedHooks({ hooks: { PostToolUse: [post] } });
    expect((post as { onFailure?: string }).onFailure).toBeUndefined();
    expect(() => prepareFailClosedHooks({})).not.toThrow();
  });
});

describe("SdkDriver fail-closed hooks", () => {
  it("passes matchers to query() with onFailure block", async () => {
    const query = stub();
    const options = { hooks: { PreToolUse: [{ matcher: "Write", hooks: [async () => ({})] }] } };
    await drain(new SdkDriver({ query: query as never }).run({ key: "A.m", prompt: "p", options }));
    const arg = (query.mock.calls[0] as unknown as [{ options: typeof options }])[0];
    // Decision 55 (e): query() gets a snapshot of the options; the hooks object keeps its identity.
    expect(arg.options.hooks).toBe(options.hooks);
    expect((arg.options.hooks.PreToolUse[0] as { onFailure?: string }).onFailure).toBe("block");
  });

  it("refuses explicit continue before query()", async () => {
    const query = stub();
    const options = { hooks: { PreToolUse: [{ hooks: [async () => ({})], onFailure: "continue" }] } };
    await expect(
      drain(new SdkDriver({ query: query as never }).run({ key: "A.m", prompt: "p", options })),
    ).rejects.toBeInstanceOf(GuardConfigError);
    expect(query).not.toHaveBeenCalled();
  });
});

describe("FakeDriver fail-closed hooks", () => {
  it("refuses explicit continue too, for parity with SdkDriver", async () => {
    const fake = new FakeDriver({ fixtures: { "A.m": [[{ structured: 1 }]] } });
    const options = { hooks: { PreToolUse: [{ hooks: [async () => ({})], onFailure: "continue" }] } };
    await expect(drain(fake.run({ key: "A.m", prompt: "p", options }))).rejects.toBeInstanceOf(GuardConfigError);
  });
});

describe("Max-plan guard reads options.env", () => {
  it("assertPlanAuth refuses a key in the given env, unless allowApiKey", () => {
    expect(() => assertPlanAuth({ env: { [KEY]: "k" } })).toThrow(PlanAuthError);
    // T21 round 8 (decision 61 b): only "" is unset; a key of white space counts as set (was "not refused").
    expect(() => assertPlanAuth({ env: { [KEY]: "" } })).not.toThrow();
    expect(() => assertPlanAuth({ env: { [KEY]: " " } })).toThrow(PlanAuthError);
    expect(() => assertPlanAuth({ env: { [KEY]: "k" }, allowApiKey: true })).not.toThrow();
  });

  it("withPlanGuard refuses a key in options.env with zero driver requests", async () => {
    const fake = new FakeDriver({ fixtures: { "A.m": [[{ structured: 1 }]] } });
    const req: SessionRequest = { key: "A.m", prompt: "p", options: { env: { [KEY]: "k" } } };
    await expect(drain(withPlanGuard(fake).run(req))).rejects.toBeInstanceOf(PlanAuthError);
    expect(fake.requests).toHaveLength(0);
  });
});
