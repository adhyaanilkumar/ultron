// T10 acceptance: resume per call, classHash/--rebind, contract input/output checks, repairs, ensures,
// SDK result subtype -> ErrorKind mapping, Max-plan check, cost in INR. Tester-written (round 0), red first.
// API: README.md. All offline (FakeDriver or the scripted driver in helpers.ts).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClassIR } from "../../../src/compiler/index.js";
import { loadFacts } from "../../../src/facts.js";
import { type AgentDriver, FakeDriver, type FakeStep, PlanAuthError } from "../../../src/session/index.js";
import {
  BAD_SPEC_DOC,
  expectKind,
  expectSomeKind,
  finish,
  loadSession,
  type ManagerOptions,
  makeWorld,
  opt,
  type Program,
  program,
  ScriptedDriver,
  type SessionApi,
  settle,
  TEST_FACTS,
  VALID_SPEC_DOC,
  VALID_SUMMARY,
  type World,
} from "./helpers.js";

let api: SessionApi;
let w: World;
let prog: Program;

beforeEach(async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
  w = makeWorld();
  prog = program();
  api = await loadSession();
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

const ok: FakeStep = { structured: VALID_SUMMARY };
const call = (objectDir: string, method = "summarize", extra: Record<string, unknown> = {}) => ({
  objectDir,
  className: "Writer",
  method,
  args: method === "summarize" ? { path: "file:///C:/docs/a.md" } : {},
  ...extra,
});

/** An object dir whose object.json records the current classHash and a session id. */
function boundObject(sessionId: string, hash?: string): string {
  const dir = w.objectDir("Writer", "w1");
  w.writeObjectJson(dir, {
    class: "Writer",
    id: "w1",
    package: "team",
    sessionId,
    classHash: hash ?? api.classHash(writer()),
  });
  return dir;
}

describe("T10 sessions: resume per call (spec 6.2 Sessions row)", () => {
  it("a first call starts a session; a later call resumes it with the saved id", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[ok], [ok]] } });
    const m = manager(d);
    const first = await m.call(call(dir));
    expect(first.sessionId).toMatch(/\S/);
    expect(opt(d.requests[0]).resume).toBeUndefined();
    w.writeObjectJson(dir, {
      class: "Writer",
      id: "w1",
      sessionId: first.sessionId,
      classHash: api.classHash(writer()),
    });
    const second = await m.call(call(dir, "summarize", { sessionId: first.sessionId }));
    expect(opt(d.requests[1]).resume).toBe(first.sessionId);
    expect(second.sessionId).toBe(first.sessionId);
  });
});

describe("T10 classHash and --rebind (spec 4.2)", () => {
  it("classHash is deterministic and changes when the class changes", () => {
    const ir = writer();
    expect(typeof api.classHash(ir)).toBe("string");
    expect(api.classHash(ir)).toBe(api.classHash(structuredClone(ir)));
    expect(api.classHash({ ...structuredClone(ir), prompt: `${ir.prompt} changed` })).not.toBe(api.classHash(ir));
    expect(api.classHash({ ...structuredClone(ir), tools: ["Read"] })).not.toBe(api.classHash(ir));
    const m = structuredClone(ir);
    const s = m.methods.summarize;
    if (s) s.prompt = "Something else {{path}}";
    expect(api.classHash(m)).not.toBe(api.classHash(ir));
  });

  it("a matching classHash resumes", async () => {
    const dir = boundObject("sess-old");
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[ok]] } });
    await manager(d).call(call(dir, "summarize", { sessionId: "sess-old" }));
    expect(opt(d.requests[0]).resume).toBe("sess-old");
  });

  it("a changed classHash refuses to resume without --rebind, before any driver request", async () => {
    const dir = boundObject("sess-old", "0000-stale-hash");
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[ok]] } });
    const o = await settle(manager(d).call(call(dir, "summarize", { sessionId: "sess-old" })));
    expect(o.ok).toBe(false);
    if (!o.ok) expect(String((o.error as Error).message)).toContain("--rebind");
    expect(d.requests).toHaveLength(0);
  });

  it("with rebind, a changed classHash starts a new session on the same dir", async () => {
    const dir = boundObject("sess-old", "0000-stale-hash");
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[ok]] } });
    const r = await manager(d, { rebind: true }).call(call(dir, "summarize", { sessionId: "sess-old" }));
    expect(opt(d.requests[0]).resume).toBeUndefined();
    expect(opt(d.requests[0]).cwd).toBe(dir);
    expect(r.sessionId).not.toBe("sess-old");
    expect(r.structured).toEqual(VALID_SUMMARY);
  });

  it("resuming with no object.json to check the hash against is refused (fail closed)", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[ok]] } });
    const o = await settle(manager(d).call(call(dir, "summarize", { sessionId: "sess-old" })));
    expect(o.ok).toBe(false);
    expect(d.requests).toHaveLength(0);
  });
});

describe("T10 contract input (spec 4 Contract input row)", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["missing required arg", {}],
    ["extra arg", { path: "file:///C:/a.md", extra: 1 }],
    ["wrong type", { path: 42 }],
  ];
  for (const [name, args] of cases) {
    it(`${name} -> ContractViolation with zero driver requests`, async () => {
      const dir = w.objectDir("Writer", "w1");
      const d = new FakeDriver({ fixtures: { "Writer.summarize": [[ok]] } });
      await expectKind(manager(d).call({ ...call(dir), args }), "ContractViolation");
      expect(d.requests).toHaveLength(0);
    });
  }

  it("a constructor arg outside its enum -> ContractViolation with zero driver requests", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({ fixtures: { "Writer.init": [[]] } });
    await expectKind(
      manager(d).call({ objectDir: dir, className: "Writer", method: "init", args: { tone: "loud" } }),
      "ContractViolation",
    );
    expect(d.requests).toHaveLength(0);
  });

  it("unknown class or method is refused with zero driver requests", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({ fixtures: {} });
    const m = manager(d);
    expect((await settle(m.call({ ...call(dir), method: "nope" }))).ok).toBe(false);
    expect((await settle(m.call({ ...call(dir), className: "Ghost" }))).ok).toBe(false);
    expect(d.requests).toHaveLength(0);
  });
});

describe("T10 contract output and repairs (spec 4 Contract output/repair rows, 6.2 Contracts row)", () => {
  it("invalid output -> repair prompt with the Ajv errors on the same session -> valid output accepted", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({
      fixtures: { "Writer.summarize": [[{ structured: { title: "T", bullets: [] } }], [ok]] },
    });
    const r = await manager(d).call(call(dir));
    expect(r.structured).toEqual(VALID_SUMMARY);
    expect(d.requests).toHaveLength(2);
    const firstSession = opt(d.requests[0]).resume;
    expect(firstSession).toBeUndefined();
    const repair = d.requests[1];
    expect(repair?.key).toBe("Writer.summarize");
    expect(opt(repair).resume).toBe(r.sessionId);
    expect(typeof opt(repair).resume).toBe("string");
    expect(repair?.prompt).toContain("tone");
  });

  it("three bad outputs -> ContractViolation after exactly 2 repairs (3 requests), even with more fixtures", async () => {
    const dir = w.objectDir("Writer", "w1");
    const bad: FakeStep = { structured: { title: "T" } };
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[bad], [bad], [bad], [ok], [ok]] } });
    await expectKind(manager(d).call(call(dir)), "ContractViolation");
    expect(d.requests).toHaveLength(3);
  });

  it("valid output on the second repair is accepted", async () => {
    const dir = w.objectDir("Writer", "w1");
    const bad: FakeStep = { structured: { title: "T" } };
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[bad], [bad], [ok]] } });
    expect((await manager(d).call(call(dir))).structured).toEqual(VALID_SUMMARY);
    expect(d.requests).toHaveLength(3);
  });

  const malformed: [string, FakeStep][] = [
    ["no structured output at all", { tool: "Read", input: { file_path: "private/none.md" } }],
    ["a JSON string instead of an object", { structured: JSON.stringify(VALID_SUMMARY) }],
    ["null", { structured: null }],
    ["an array", { structured: [VALID_SUMMARY] }],
    ["an extra property (closed object)", { structured: { ...VALID_SUMMARY, extra: true } }],
    ["an enum value outside the enum", { structured: { ...VALID_SUMMARY, tone: "loud" } }],
    ["a wrong nested type", { structured: { ...VALID_SUMMARY, bullets: [1, 2] } }],
    [
      "a __proto__ key smuggling fields",
      { structured: JSON.parse('{"__proto__": {"tone": "plain"}, "title": "T", "bullets": []}') },
    ],
  ];
  for (const [name, step] of malformed) {
    it(`malformed output (${name}) is never accepted -> ContractViolation after 3 requests`, async () => {
      const dir = w.objectDir("Writer", "w1");
      const d = new FakeDriver({ fixtures: { "Writer.summarize": [[step], [step], [step]] } });
      await expectKind(manager(d).call(call(dir)), "ContractViolation");
      expect(d.requests).toHaveLength(3);
    });
  }

  it("a driver error during a repair maps to its own kind (error_max_turns on repair -> MaxTurns)", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({
      fixtures: { "Writer.summarize": [[{ structured: { title: "T" } }], [{ error: "error_max_turns" }]] },
    });
    await expectKind(manager(d).call(call(dir)), "MaxTurns");
    expect(d.requests).toHaveLength(2);
  });
});

describe("T10 ensures (spec 4 Contract output row)", () => {
  it("ensures exists(notes) passes when the call wrote the state file", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({
      fixtures: { "Writer.draft": [[{ tool: "Write", input: { file_path: "private/notes.md", content: "n\n" } }, ok]] },
    });
    expect((await manager(d).call(call(dir, "draft"))).structured).toEqual(VALID_SUMMARY);
    expect(d.requests).toHaveLength(1);
  });

  it("ensures exists(notes) failing is repaired like bad output; a repair that writes the file succeeds", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({
      fixtures: {
        "Writer.draft": [[ok], [{ tool: "Write", input: { file_path: "private/notes.md", content: "n\n" } }, ok]],
      },
    });
    expect((await manager(d).call(call(dir, "draft"))).structured).toEqual(VALID_SUMMARY);
    expect(d.requests).toHaveLength(2);
    expect(d.requests[1]?.prompt).toContain("notes");
  });

  it("ensures exists(notes) never met -> ContractViolation", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({ fixtures: { "Writer.draft": [[ok], [ok], [ok]] } });
    await expectKind(manager(d).call(call(dir, "draft")), "ContractViolation");
    expect(d.requests.length).toBeLessThanOrEqual(3);
  });

  it("ensures valid(spec) fails on a bad doc already on disk -> ContractViolation", async () => {
    const dir = w.objectDir("Writer", "w1");
    writeFileSync(join(dir, "public", "spec.md"), BAD_SPEC_DOC, "utf8");
    const d = new FakeDriver({ fixtures: { "Writer.check": [[ok], [ok], [ok]] } });
    await expectKind(manager(d).call(call(dir, "check")), "ContractViolation");
  });

  it("ensures valid(spec) fails when the doc is missing", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({ fixtures: { "Writer.check": [[ok], [ok], [ok]] } });
    await expectKind(manager(d).call(call(dir, "check")), "ContractViolation");
  });

  it("ensures valid(spec) passes on a valid doc", async () => {
    const dir = w.objectDir("Writer", "w1");
    writeFileSync(join(dir, "public", "spec.md"), VALID_SPEC_DOC, "utf8");
    const d = new FakeDriver({ fixtures: { "Writer.check": [[ok]] } });
    expect((await manager(d).call(call(dir, "check"))).structured).toEqual(VALID_SUMMARY);
  });

  it("repairs are shared: bad output, then failed ensures, then bad output -> ContractViolation at 3 requests", async () => {
    const dir = w.objectDir("Writer", "w1");
    const bad: FakeStep = { structured: { title: "T" } };
    const d = new FakeDriver({ fixtures: { "Writer.draft": [[bad], [ok], [bad], [ok]] } });
    await expectKind(manager(d).call(call(dir, "draft")), "ContractViolation");
    expect(d.requests).toHaveLength(3);
  });
});

describe("T10 SDK result subtype -> ErrorKind (spec 4 Errors row)", () => {
  const map: [string, string][] = [
    ["error_max_turns", "MaxTurns"],
    ["error_max_budget_usd", "Budget"],
    ["error_during_execution", "ApiError"],
    ["error_max_structured_output_retries", "ContractViolation"],
  ];
  for (const [subtype, kind] of map) {
    it(`${subtype} -> ${kind}`, async () => {
      const dir = w.objectDir("Writer", "w1");
      const step = { error: subtype, message: `fake ${subtype}` } as FakeStep;
      const d = new FakeDriver({ fixtures: { "Writer.summarize": [[step], [step], [step]] } });
      const e = await expectKind(manager(d).call(call(dir)), kind);
      expect(e).toBeInstanceOf(Error);
    });
  }

  it("a success result with no session id is not a success", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new ScriptedDriver([finish({ sessionId: "", structured: VALID_SUMMARY })]);
    await expectSomeKind(manager(d).call(call(dir)));
  });

  it("a driver stream that ends without a result is an error, not a success", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new ScriptedDriver([
      async function* () {
        yield { type: "tool_use", tool: "Read", input: {}, decision: "allow" } as const;
      },
    ]);
    await expectSomeKind(manager(d).call(call(dir)));
  });
});

describe("T10 Max-plan check (spec 5.3, 6.2 Max plan guard row)", () => {
  it("ANTHROPIC_API_KEY set -> refused before any driver request; allowApiKey proceeds", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test-not-a-real-key");
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[ok]] } });
    const m = manager(d);
    const o = await settle(m.call(call(dir)));
    expect(o.ok).toBe(false);
    if (!o.ok) {
      expect(o.error).toBeInstanceOf(PlanAuthError);
      expect(String((o.error as Error).message)).not.toContain("sk-ant-test-not-a-real-key");
    }
    expect(d.requests).toHaveLength(0);
    const r = await m.call(call(dir, "summarize", { allowApiKey: true }));
    expect(r.structured).toEqual(VALID_SUMMARY);
    expect(d.requests).toHaveLength(1);
  });
});

describe("T10 cost in INR (spec 5.3 Cost)", () => {
  // Round 1 (tester): SDK 0.3.331 total_cost_usd is a running total per session ("a resumed or forked session
  // continues from the total its transcript saved, so the first result already carries the earlier turns"),
  // so a repair (a resume) reports the session total, not a delta. Round 0 summed raw totals; corrected here.
  it("counts every driver result once per session (SDK totals are cumulative on resume) and converts to INR", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new ScriptedDriver([
      finish({ sessionId: "s1", structured: { title: "T" }, costUsd: 0.25 }),
      finish({ sessionId: "s1", structured: VALID_SUMMARY, costUsd: 0.75 }),
      finish({ sessionId: "s2", structured: VALID_SUMMARY, costUsd: 0.125 }),
    ]);
    const m = manager(d);
    await m.call(call(dir));
    await m.call(call(dir, "summarize", { allowApiKey: false }));
    expect(m.costUsd).toBeCloseTo(0.875, 10);
    expect(m.costInr()).toBeCloseTo(87.5, 10);
  });

  it("uses reference/facts.yaml when no facts are given", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new ScriptedDriver([finish({ sessionId: "s1", structured: VALID_SUMMARY, costUsd: 2 })]);
    const m = manager(d, { facts: undefined });
    await m.call(call(dir));
    expect(m.costInr()).toBeCloseTo(2 * loadFacts().inr.usd_rate, 6);
  });
});
