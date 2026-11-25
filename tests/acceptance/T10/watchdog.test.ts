// T10 acceptance: heartbeat (30 s) and stall watchdog (10 min -> one resume, second stall -> Stalled), spec 5.3.
// Tester-written (round 0), red first. Uses Vitest fake timers and the scripted driver from helpers.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriverEvent, SessionRequest } from "../../../src/session/index.js";
import {
  deferred,
  errorKind,
  finish,
  hangForever,
  hangUntilAborted,
  loadSession,
  makeWorld,
  type Outcome,
  type Program,
  program,
  resultEvent,
  ScriptedDriver,
  type SessionApi,
  settle,
  TEST_FACTS,
  VALID_SUMMARY,
  type World,
  waitFor,
} from "./helpers.js";

const MIN = 60_000;
let api: SessionApi;
let w: World;
let prog: Program;
let lines: string[];

beforeEach(async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
  w = makeWorld();
  prog = program();
  api = await loadSession();
  lines = [];
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  w.cleanup();
});

const heartbeats = () => lines.filter((l) => /heartbeat/i.test(l)).length;

function setup(driver: ScriptedDriver) {
  const dir = w.objectDir("Writer", "w1");
  const ir = prog.classes.Writer;
  if (!ir) throw new Error("no Writer");
  w.writeObjectJson(dir, { class: "Writer", id: "w1", sessionId: "s-stall", classHash: api.classHash(ir) });
  const m = new api.SessionManager({
    driver,
    classes: prog.classes,
    schemas: prog.schemas,
    projectRoot: w.root,
    workspaceRoot: w.workspace,
    facts: TEST_FACTS,
    log: (l) => lines.push(l),
  });
  vi.useFakeTimers();
  const p = m.call({
    objectDir: dir,
    className: "Writer",
    method: "summarize",
    args: { path: "file:///C:/docs/a.md" },
    sessionId: "s-stall",
  });
  let outcome: Outcome | undefined;
  const settled = settle(p).then((o) => {
    outcome = o;
    return o;
  });
  return { settled, now: () => outcome };
}

describe("T10 heartbeat (spec 5.3)", () => {
  it("logs a heartbeat line every 30 s while a call runs and stops when it ends", async () => {
    const gate = deferred();
    const d = new ScriptedDriver([waitFor(gate.promise, { sessionId: "s-stall", structured: VALID_SUMMARY })]);
    const { settled, now } = setup(d);
    await vi.advanceTimersByTimeAsync(25_000);
    const early = heartbeats();
    await vi.advanceTimersByTimeAsync(70_000); // t = 95 s
    expect(heartbeats() - early).toBeGreaterThanOrEqual(2);
    expect(heartbeats()).toBeGreaterThanOrEqual(3);
    expect(heartbeats()).toBeLessThanOrEqual(4);
    expect(now()).toBeUndefined();
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    const o = await settled;
    expect(o.ok).toBe(true);
    const after = heartbeats();
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(heartbeats()).toBe(after);
  });
});

describe("T10 stall watchdog (spec 5.3, L12, L16)", () => {
  it("no driver event for 10 min -> abort, then resume the same session once with the stall prompt", async () => {
    const d = new ScriptedDriver([hangUntilAborted, finish({ sessionId: "s-stall", structured: VALID_SUMMARY })]);
    const { settled, now } = setup(d);
    await vi.advanceTimersByTimeAsync(9 * MIN);
    expect(d.requests).toHaveLength(1);
    expect(now()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(MIN + 5_000);
    const o = await settled;
    expect(o.ok, o.ok ? "" : String((o.error as Error).message)).toBe(true);
    if (o.ok) expect(o.value.structured).toEqual(VALID_SUMMARY);
    expect(d.requests).toHaveLength(2);
    const first = d.requests[0] as SessionRequest;
    const ac = first.options.abortController as AbortController | undefined;
    expect(ac?.signal.aborted).toBe(true);
    const again = d.requests[1] as SessionRequest;
    expect(again.options.resume).toBe("s-stall");
    expect(again.prompt).toContain("resumed after a stall");
  });

  it("a second stall raises Stalled (exactly one resume)", async () => {
    const d = new ScriptedDriver([hangUntilAborted, hangUntilAborted, hangUntilAborted]);
    const { settled } = setup(d);
    await vi.advanceTimersByTimeAsync(10 * MIN + 5_000);
    expect(d.requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10 * MIN + 5_000);
    const o = await settled;
    expect(o.ok).toBe(false);
    if (!o.ok) {
      expect(o.error).toBeInstanceOf(Error);
      expect(errorKind(o.error)).toBe("Stalled");
    }
    expect(d.requests).toHaveLength(2);
    const hb = heartbeats();
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(heartbeats(), "heartbeat must stop after Stalled").toBe(hb);
  });

  it("a driver that ignores the abort is still left behind: stall, resume, Stalled", async () => {
    const d = new ScriptedDriver([hangForever, hangForever, hangForever]);
    const { settled } = setup(d);
    await vi.advanceTimersByTimeAsync(10 * MIN + 5_000);
    expect(d.requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10 * MIN + 5_000);
    const o = await settled;
    expect(o.ok).toBe(false);
    if (!o.ok) expect(errorKind(o.error)).toBe("Stalled");
  });

  it("driver events reset the watchdog: 40 min of activity every 5 min is not a stall", async () => {
    const active = async function* (): AsyncIterable<DriverEvent> {
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 5 * MIN));
        yield { type: "tool_use", tool: "Read", input: { file_path: "private/x.md" }, decision: "allow" };
      }
      yield resultEvent({ sessionId: "s-stall", structured: VALID_SUMMARY });
    };
    const d = new ScriptedDriver([active]);
    const { settled } = setup(d);
    await vi.advanceTimersByTimeAsync(41 * MIN);
    const o = await settled;
    expect(o.ok, o.ok ? "" : String((o.error as Error).message)).toBe(true);
    expect(d.requests).toHaveLength(1);
  });
});
