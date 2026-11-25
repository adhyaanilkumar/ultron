import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DriverEvent, SdkDriver, type SessionRequest } from "../../../src/session/index.js";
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

const req: SessionRequest = { key: "A.m", prompt: "p", options: {} };
function stub(messages: unknown[]) {
  return vi.fn(() =>
    (async function* () {
      for (const m of messages) yield m;
    })(),
  );
}
async function drain(d: SdkDriver): Promise<DriverEvent[]> {
  const out: DriverEvent[] = [];
  for await (const e of d.run(req)) out.push(e);
  return out;
}

describe("SdkDriver details", () => {
  it("throws when the stream ends without a result message", async () => {
    const d = new SdkDriver({ query: stub([{ type: "system", subtype: "init", session_id: "s" }]) as never });
    await expect(drain(d)).rejects.toThrow(/without a result/);
  });

  it("keeps the last result message and emits exactly one result event", async () => {
    const r = (n: number) => ({ type: "result", subtype: "success", session_id: "s", num_turns: n, total_cost_usd: n });
    const events = await drain(new SdkDriver({ query: stub([r(1), r(2)]) as never }));
    expect(events).toHaveLength(1);
    const e = events[0];
    expect(e?.type === "result" && e.result.turns).toBe(2);
  });

  it("an unknown result subtype maps to error_during_execution, keeping the original in errors", async () => {
    const events = await drain(
      new SdkDriver({ query: stub([{ type: "result", subtype: "error_weird", session_id: "s" }]) as never }),
    );
    const e = events[0];
    if (e?.type !== "result") throw new Error("no result");
    expect(e.result.subtype).toBe("error_during_execution");
    expect(e.result.errors.join(" ")).toContain("error_weird");
    expect(e.result.costUsd).toBe(0);
    expect(e.result.turns).toBe(0);
  });
});
