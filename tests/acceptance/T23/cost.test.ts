// T23 acceptance (tester, round 0, red first): cost across processes (tasks.md T23 criterion 3; T10 plan
// "Deferred: cost across processes"). SDK `total_cost_usd` is a running total per session. SessionManager saves
// each session's last total in object.json (`sessionCostUsd`, README.md) and a fresh manager adds only the
// increase. A bad saved value can only make the count larger (never under).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClassIR } from "../../../src/compiler/index.js";
import type { AgentDriver, SessionRunner } from "../../../src/session/index.js";
import {
  finish,
  type ManagerOptions,
  makeWorld,
  type Program,
  program,
  ScriptedDriver,
  type SessionApi,
  settle,
  TEST_FACTS,
  VALID_SUMMARY,
  type World,
} from "../T10/helpers.js";
import { load, loadObjectsModule } from "./helpers.js";

let api: SessionApi;
let w: World;
let prog: Program;

beforeEach(async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
  w = makeWorld();
  prog = program();
  const mod = await load("src", "session", "index.ts");
  if (typeof mod.SessionManager !== "function") throw new Error("src/session/index.ts has no SessionManager");
  api = mod as unknown as SessionApi;
});
afterEach(() => {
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

function writer(): ClassIR {
  const ir = prog.classes.Writer;
  if (!ir) throw new Error("no Writer");
  return ir;
}

const summarize = (objectDir: string, sessionId?: string) => ({
  objectDir,
  className: "Writer",
  method: "summarize",
  args: { path: "file:///C:/docs/a.md" },
  ...(sessionId !== undefined ? { sessionId } : {}),
});

const readObj = (dir: string) => JSON.parse(readFileSync(join(dir, "object.json"), "utf8")) as Record<string, unknown>;
const saved = (dir: string) => readObj(dir).sessionCostUsd as Record<string, unknown> | undefined;

/** An object dir with an object.json that resumes session `sid` (current classHash) and extra fields. */
function objectWith(id: string, sid: string, extra: Record<string, unknown> = {}): string {
  const dir = w.objectDir("Writer", id);
  w.writeObjectJson(dir, {
    class: "Writer",
    id,
    args: { tone: "plain" },
    ctor: { index: 0 },
    sessionId: sid,
    classHash: api.classHash(writer()),
    createdAt: "2026-11-25T00:00:00.000Z",
    ...extra,
  });
  return dir;
}

describe("T23 cost: a fresh SessionManager adds only the increase", () => {
  it("process A spends 1.00 on session s1; process B resumes s1 at 1.25 and counts 0.25", async () => {
    const dir = objectWith("w1", "s1");
    const a = manager(new ScriptedDriver([finish({ sessionId: "s1", structured: VALID_SUMMARY, costUsd: 1 })]));
    await a.call(summarize(dir, "s1"));
    expect(a.costUsd).toBeCloseTo(1, 10);
    expect(saved(dir)?.s1).toBe(1);

    const b = manager(new ScriptedDriver([finish({ sessionId: "s1", structured: VALID_SUMMARY, costUsd: 1.25 })]));
    await b.call(summarize(dir, "s1"));
    expect(b.costUsd).toBeCloseTo(0.25, 10);
    expect(b.costInr()).toBeCloseTo(25, 10);
    expect(saved(dir)?.s1).toBe(1.25);
  });

  it("a saved total seeds the count; the other object.json fields are kept unchanged", async () => {
    const dir = objectWith("w2", "s1", { sessionCostUsd: { s1: 0.5 }, package: "team", note: "keep me" });
    const before = readObj(dir);
    const m = manager(new ScriptedDriver([finish({ sessionId: "s1", structured: VALID_SUMMARY, costUsd: 0.8 })]));
    await m.call(summarize(dir, "s1"));
    expect(m.costUsd).toBeCloseTo(0.3, 10);
    const after = readObj(dir);
    for (const k of ["class", "id", "args", "ctor", "sessionId", "classHash", "createdAt", "package", "note"]) {
      expect(after[k], k).toEqual(before[k]);
    }
    expect((after.sessionCostUsd as Record<string, unknown>).s1).toBe(0.8);
  });

  it("repairs inside one call: only the last running total is saved, and the call adds total minus seed", async () => {
    const dir = objectWith("w3", "s1", { sessionCostUsd: { s1: 2 } });
    const m = manager(
      new ScriptedDriver([
        finish({ sessionId: "s1", structured: { title: "bad" }, costUsd: 2.5 }),
        finish({ sessionId: "s1", structured: VALID_SUMMARY, costUsd: 3 }),
      ]),
    );
    await m.call(summarize(dir, "s1"));
    expect(m.costUsd).toBeCloseTo(1, 10);
    expect(saved(dir)?.s1).toBe(3);
  });

  it("a call that fails (error_max_turns) still saves its total, so the next process does not count it again", async () => {
    const dir = objectWith("w4", "s1", { sessionCostUsd: { s1: 1 } });
    const a = manager(new ScriptedDriver([finish({ sessionId: "s1", subtype: "error_max_turns", costUsd: 1.5 })]));
    const o = await settle(a.call(summarize(dir, "s1")));
    expect(o.ok).toBe(false);
    expect(a.costUsd).toBeCloseTo(0.5, 10);
    expect(saved(dir)?.s1).toBe(1.5);
    const b = manager(new ScriptedDriver([finish({ sessionId: "s1", structured: VALID_SUMMARY, costUsd: 1.75 })]));
    await b.call(summarize(dir, "s1"));
    expect(b.costUsd).toBeCloseTo(0.25, 10);
  });

  it("other sessions' saved totals do not seed this one", async () => {
    const dir = objectWith("w5", "s1", { sessionCostUsd: { s2: 5 } });
    const m = manager(new ScriptedDriver([finish({ sessionId: "s1", structured: VALID_SUMMARY, costUsd: 0.4 })]));
    await m.call(summarize(dir, "s1"));
    expect(m.costUsd).toBeCloseTo(0.4, 10);
    expect(saved(dir)?.s1).toBe(0.4);
  });

  it("an object dir with no object.json still runs (nothing to seed); the full total counts", async () => {
    const dir = w.objectDir("Writer", "bare");
    const m = manager(new ScriptedDriver([finish({ sessionId: "s9", structured: VALID_SUMMARY, costUsd: 0.6 })]));
    await m.call(summarize(dir));
    expect(m.costUsd).toBeCloseTo(0.6, 10);
  });
});

describe("T23 cost: tampered or bad saved totals never lower the count", () => {
  const bad: [string, string][] = [
    ["a negative total", '{"s1": -3}'],
    ["a string total", '{"s1": "0.9"}'],
    ["null", '{"s1": null}'],
    ["an overflowing number (parses to Infinity)", '{"s1": 1e400}'],
    ["a total above the new one (cleared session)", '{"s1": 99}'],
    ["an array instead of a map", "[1, 2]"],
    ["a string instead of a map", '"s1"'],
    ["a nested object", '{"s1": {"usd": 0.9}}'],
  ];
  for (const [label, raw] of bad) {
    it(`${label}: the full new total counts and a valid total is saved`, async () => {
      const dir = objectWith("t1", "s1");
      const file = join(dir, "object.json");
      const text = readFileSync(file, "utf8").replace(/\n}\n?$/, `,\n  "sessionCostUsd": ${raw}\n}\n`);
      writeFileSync(file, text, "utf8");
      expect(() => JSON.parse(text), "fixture must stay valid JSON").not.toThrow();
      const m = manager(new ScriptedDriver([finish({ sessionId: "s1", structured: VALID_SUMMARY, costUsd: 1.5 })]));
      await m.call(summarize(dir, "s1"));
      expect(m.costUsd).toBeCloseTo(1.5, 10);
      expect(Number.isFinite(m.costInr())).toBe(true);
      expect(saved(dir)?.s1).toBe(1.5);
    });
  }

  it("a NaN or negative result total adds nothing and never saves a bad number", async () => {
    const dir = objectWith("t2", "s1", { sessionCostUsd: { s1: 1 } });
    const m = manager(
      new ScriptedDriver([
        finish({ sessionId: "s1", structured: VALID_SUMMARY, costUsd: Number.NaN }),
        finish({ sessionId: "s1", structured: VALID_SUMMARY, costUsd: -2 }),
      ]),
    );
    await m.call(summarize(dir, "s1"));
    await m.call(summarize(dir, "s1"));
    expect(m.costUsd).toBeCloseTo(0, 10);
    const v = saved(dir)?.s1;
    expect(typeof v === "number" && Number.isFinite(v) && v >= 0, `saved ${String(v)}`).toBe(true);
  });
});

describe("T23 cost: --rebind", () => {
  it("--rebind starts a new session: its total counts in full and is saved under the new session id", async () => {
    const dir = w.objectDir("Writer", "rb");
    w.writeObjectJson(dir, {
      class: "Writer",
      id: "rb",
      ctor: { index: 0 },
      sessionId: "old",
      classHash: "stale",
      sessionCostUsd: { old: 5 },
    });
    const m = manager(new ScriptedDriver([finish({ sessionId: "new", structured: VALID_SUMMARY, costUsd: 0.7 })]), {
      rebind: true,
    });
    await m.call(summarize(dir, "old"));
    expect(m.costUsd).toBeCloseTo(0.7, 10);
    expect(saved(dir)?.new).toBe(0.7);
  });
});

describe("T23 cost: with T09's new (constructor session)", () => {
  interface ObjectsApi {
    newObject(o: {
      root: string;
      classIr: ClassIR;
      args: Record<string, unknown>;
      id?: string;
      runner: SessionRunner;
    }): Promise<{ dir: string; sessionId: string | null }>;
  }

  it("new saves the constructor session's total; a later process resuming it adds only the increase", async () => {
    const objects = (await loadObjectsModule()) as unknown as ObjectsApi;
    const a = manager(new ScriptedDriver([finish({ sessionId: "s-init", costUsd: 0.4 })]));
    const ref = await objects.newObject({
      root: w.root,
      classIr: writer(),
      args: { tone: "plain" },
      id: "made",
      runner: a as unknown as SessionRunner,
    });
    expect(ref.sessionId).toBe("s-init");
    expect(a.costUsd).toBeCloseTo(0.4, 10);
    // T09 rewrites object.json after the constructor; the saved total must survive that rewrite.
    expect(saved(ref.dir)?.["s-init"]).toBe(0.4);

    const b = manager(new ScriptedDriver([finish({ sessionId: "s-init", structured: VALID_SUMMARY, costUsd: 0.65 })]));
    await b.call(summarize(ref.dir, "s-init"));
    expect(b.costUsd).toBeCloseTo(0.25, 10);
    expect(saved(ref.dir)?.["s-init"]).toBe(0.65);
  });
});
