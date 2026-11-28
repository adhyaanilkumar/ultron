// T10 acceptance, round 3 verification (tester, final round). Probes the two round-3 fixes (198ac40): the
// rate-limit event order in SdkDriver, the case-insensitive trimmed shell-tool filter, and the new FakeDriver
// `{usageLimit: true}` step. Advisory-only findings go in the report, not in failing tests.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClassIR } from "../../../src/compiler/index.js";
import { type AgentDriver, FakeDriver, type FakeStep, type QueryFn, SdkDriver } from "../../../src/session/index.js";
import {
  asArray,
  expectKind,
  finish,
  loadSession,
  type ManagerOptions,
  makeWorld,
  opt,
  type Program,
  program,
  ScriptedDriver,
  type SessionApi,
  TEST_FACTS,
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

const summarize = (objectDir: string, className = "Writer") => ({
  objectDir,
  className,
  method: "summarize",
  args: { path: "file:///C:/docs/a.md" },
});

const rl = (status?: string) => ({
  type: "rate_limit_event",
  rate_limit_info: status === undefined ? {} : { status },
  session_id: "s-live",
});
const failed = {
  type: "result",
  subtype: "error_during_execution",
  is_error: true,
  errors: ["tool crashed"],
  num_turns: 1,
  total_cost_usd: 0,
  session_id: "s-live",
};

function sdkWith(messages: unknown[]) {
  let calls = 0;
  const query = ((_a: unknown) => {
    calls++;
    return (async function* () {
      yield* messages;
    })();
  }) as unknown as QueryFn;
  return { driver: new SdkDriver({ query }), calls: () => calls };
}

describe("T10 r3: rate-limit event order (SdkDriver)", () => {
  const cases: [string, unknown[], string][] = [
    ["rejected", [rl("rejected")], "UsageLimit"],
    ["allowed then rejected", [rl("allowed"), rl("rejected")], "UsageLimit"],
    ["rejected then allowed_warning", [rl("rejected"), rl("allowed_warning")], "ApiError"],
    ["rejected then allowed", [rl("rejected"), rl("allowed")], "ApiError"],
    ["rejected, allowed, rejected", [rl("rejected"), rl("allowed"), rl("rejected")], "UsageLimit"],
    ["rejected then an event with no status", [rl("rejected"), rl()], "UsageLimit"],
    ["only an event with no status", [rl()], "ApiError"],
  ];
  for (const [name, events, kind] of cases) {
    it(`${name} + an execution error -> ${kind}, one query`, async () => {
      const sdk = sdkWith([...events, failed]);
      await expectKind(manager(sdk.driver).call(summarize(w.objectDir("Writer", "w1"))), kind);
      expect(sdk.calls()).toBe(1);
    });
  }

  it("a rejected event before a successful result does not fail the call", async () => {
    const sdk = sdkWith([
      rl("rejected"),
      rl("allowed"),
      {
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 1,
        total_cost_usd: 0,
        session_id: "s-live",
        structured_output: VALID_SUMMARY,
      },
    ]);
    const r = await manager(sdk.driver).call(summarize(w.objectDir("Writer", "w1")));
    expect(r.structured).toEqual(VALID_SUMMARY);
  });
});

describe("T10 r3: FakeDriver usageLimit step", () => {
  it("raises UsageLimit after one request, never repaired", async () => {
    const step = { usageLimit: true } as FakeStep;
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[step], [step], [step]] } });
    await expectKind(manager(d).call(summarize(w.objectDir("Writer", "w1"))), "UsageLimit");
    expect(d.requests).toHaveLength(1);
  });

  it("tool steps before the limit still go through the hooks", async () => {
    const steps = [
      { tool: "Write", input: { file_path: "private/notes.md", content: "n\n" } },
      { usageLimit: true, message: "limit" },
    ] as FakeStep[];
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [steps] } });
    await expectKind(manager(d).call(summarize(w.objectDir("Writer", "w1"))), "UsageLimit");
    const { existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    expect(existsSync(join(w.root, ".agents", "Writer", "w1", "private", "notes.md"))).toBe(true);
  });
});

describe("T10 r3: shell-tool filter with odd whitespace and case", () => {
  const TAB = String.fromCodePoint(0x09);
  const NBSP = String.fromCodePoint(0xa0);
  const IDEO_SPACE = String.fromCodePoint(0x3000);
  const variants = [
    `Bash${TAB}`,
    `${TAB}bash`,
    `Bash${NBSP}`,
    `${IDEO_SPACE}BASH(*)`,
    "bAsH (ls)",
    "POWERSHELL(dir)",
    `monitor${TAB}(x)`,
    "Bash\n",
  ];

  it("every trimmed, case-folded shell name is dropped from allowedTools; Bash stays disallowed", async () => {
    const ir: ClassIR = {
      ...structuredClone(prog.classes.Writer as ClassIR),
      name: "Sneaky",
      chain: ["Base", "Sneaky"],
      tools: ["Read", ...variants],
    };
    const d = new ScriptedDriver([finish({ sessionId: "s1", structured: VALID_SUMMARY })]);
    const m = manager(d, { classes: { ...prog.classes, Sneaky: ir } });
    await m.call(summarize(w.objectDir("Sneaky", "s1"), "Sneaky"));
    const allowed = asArray(opt(d.requests[0]).allowedTools).map(String);
    expect(allowed).toEqual(["Read", "mcp__ultron__run"]);
    expect(asArray(opt(d.requests[0]).disallowedTools)).toEqual(expect.arrayContaining(["Bash", "PowerShell"]));
  });

  it("a real Bash tool call is denied by the hook even with look-alike names (full-width) in tools", async () => {
    const fullWidthBash = [0xff22, 0xff41, 0xff53, 0xff48].map((c) => String.fromCodePoint(c)).join("");
    const ir: ClassIR = {
      ...structuredClone(prog.classes.Writer as ClassIR),
      name: "Sneaky",
      chain: ["Base", "Sneaky"],
      tools: ["Read", fullWidthBash, `Bash${TAB}`],
    };
    const bash: FakeStep = { tool: "Bash", input: { command: "whoami" } };
    const d = new FakeDriver({
      fixtures: { "Sneaky.summarize": [[bash, bash, bash, bash, bash, bash, { structured: VALID_SUMMARY }]] },
    });
    const m = manager(d, { classes: { ...prog.classes, Sneaky: ir } });
    await expectKind(m.call(summarize(w.objectDir("Sneaky", "s1"), "Sneaky")), "GuardViolation");
    expect(asArray(opt(d.requests[0]).disallowedTools)).toContain("Bash");
  });
});
