// T23 developer unit tests: per-session cost totals saved in object.json.sessionCostUsd (plan.md Cost).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classHash, SessionManager } from "../../../src/session/index.js";
import {
  finish,
  makeWorld,
  type Program,
  program,
  ScriptedDriver,
  TEST_FACTS,
  VALID_SUMMARY,
  type World,
} from "../../acceptance/T10/helpers.js";

let w: World;
let prog: Program;
beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
  w = makeWorld();
  prog = program();
});
afterEach(() => {
  vi.unstubAllEnvs();
  w.cleanup();
});

function objectDir(id: string, sid: string, extra: Record<string, unknown> = {}): string {
  const dir = w.objectDir("Writer", id);
  const ir = prog.classes.Writer;
  if (!ir) throw new Error("no Writer");
  w.writeObjectJson(dir, {
    class: "Writer",
    id,
    ctor: { index: 0 },
    sessionId: sid,
    classHash: classHash(ir),
    ...extra,
  });
  return dir;
}
const call = (dir: string, sid?: string) => ({
  objectDir: dir,
  className: "Writer",
  method: "summarize",
  args: { path: "file:///C:/docs/a.md" },
  ...(sid !== undefined ? { sessionId: sid } : {}),
});
const manager = (driver: ScriptedDriver, log?: (l: string) => void) =>
  new SessionManager({
    driver,
    classes: prog.classes,
    schemas: prog.schemas,
    projectRoot: w.root,
    workspaceRoot: w.workspace,
    facts: TEST_FACTS,
    ...(log ? { log } : {}),
  });

describe("sessionCostUsd", () => {
  it("a session id named __proto__ is saved as a plain key and seeds the next manager", async () => {
    const dir = objectDir("p", "__proto__");
    await manager(new ScriptedDriver([finish({ sessionId: "__proto__", structured: VALID_SUMMARY, costUsd: 2 })])).call(
      call(dir, "__proto__"),
    );
    const text = readFileSync(join(dir, "object.json"), "utf8");
    expect(text).toContain('"__proto__": 2');
    const m = manager(new ScriptedDriver([finish({ sessionId: "__proto__", structured: VALID_SUMMARY, costUsd: 3 })]));
    await m.call(call(dir, "__proto__"));
    expect(m.costUsd).toBeCloseTo(1, 10);
  });

  it("an inherited key (toString) is not a saved total", async () => {
    const dir = objectDir("q", "toString");
    const m = manager(new ScriptedDriver([finish({ sessionId: "toString", structured: VALID_SUMMARY, costUsd: 0.5 })]));
    await m.call(call(dir, "toString"));
    expect(m.costUsd).toBeCloseTo(0.5, 10);
  });

  it("an object.json that is not an object is left alone and the call still works", async () => {
    const dir = objectDir("r", "s1");
    writeFileSync(join(dir, "object.json"), "[1]", "utf8");
    const logs: string[] = [];
    const m = manager(new ScriptedDriver([finish({ sessionId: "s1", structured: VALID_SUMMARY, costUsd: 0.5 })]), (l) =>
      logs.push(l),
    );
    await m.call(call(dir));
    expect(readFileSync(join(dir, "object.json"), "utf8")).toBe("[1]");
    expect(m.costUsd).toBeCloseTo(0.5, 10);
  });

  it("the file keeps two-space JSON with a final newline", async () => {
    const dir = objectDir("f", "s1");
    await manager(new ScriptedDriver([finish({ sessionId: "s1", structured: VALID_SUMMARY, costUsd: 1 })])).call(
      call(dir, "s1"),
    );
    const text = readFileSync(join(dir, "object.json"), "utf8");
    expect(text.endsWith("}\n")).toBe(true);
    expect(text).toContain('\n  "sessionCostUsd": {\n    "s1": 1\n  }');
  });
});
