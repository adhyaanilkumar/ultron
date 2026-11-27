// T31 developer unit tests: the guard allows the CLI's structured-output tool only when the request has an output
// schema, and only that exact name; every denied tool call is logged with the call key, tool and reason. Offline.
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGuard, type JournalEntry, STRUCTURED_OUTPUT_TOOL, WriteClaims } from "../../src/guard/index.js";
import {
  type AgentDriver,
  type DriverEvent,
  runPreToolUse,
  SessionManager,
  type SessionRequest,
} from "../../src/session/index.js";
import { buildOptions } from "../../src/session/options.js";
import {
  asObj,
  call,
  ctxFor,
  type World as GuardWorld,
  makeWorld as makeGuardWorld,
} from "../acceptance/T07/helpers.js";
import {
  makeWorld,
  type Program,
  program,
  resultEvent,
  TEST_FACTS,
  VALID_SUMMARY,
  type World,
} from "../acceptance/T10/helpers.js";

const ZWSP = String.fromCodePoint(0x200b);

describe("T31 guard: StructuredOutput allowance", () => {
  let gw: GuardWorld;
  beforeEach(() => {
    gw = makeGuardWorld();
  });

  it("the constant is the exact measured tool name", () => {
    expect(STRUCTURED_OUTPUT_TOOL).toBe("StructuredOutput");
  });

  it("allowed with structuredOutput: true even when tools: []", async () => {
    const r = await asObj(gw, gw.A, "StructuredOutput", { a: 1 }, { tools: [], structuredOutput: true });
    expect(r).toEqual({ denied: false, reasons: [] });
  });

  it("denied without the flag (false or missing), with the old allowlist reason", async () => {
    for (const over of [{ tools: ["Read"] }, { tools: ["Read"], structuredOutput: false }]) {
      const r = await asObj(gw, gw.A, "StructuredOutput", {}, over);
      expect(r.denied).toBe(true);
      expect(r.reasons).toEqual(["StructuredOutput is not in this class's tools: allowlist"]);
    }
  });

  it("only the exact name: look-alikes stay denied with the flag on", async () => {
    const names = [
      "structuredoutput",
      "StructuredOutput ",
      " StructuredOutput",
      `Structured${ZWSP}Output`,
      "StructuredOutput2",
      "StructuredOutput(*)",
      "mcp__ultron__StructuredOutput",
      "StructuredOutput|Bash",
      ".*",
    ];
    for (const t of names) {
      const r = await asObj(gw, gw.A, t, {}, { tools: ["Read"], structuredOutput: true });
      expect(r.denied, JSON.stringify(t)).toBe(true);
    }
  });

  it("shell tools and undeclared tools stay denied with the flag on; declared tools decide as before", async () => {
    const over = { tools: ["Read"], structuredOutput: true };
    expect((await asObj(gw, gw.A, "Bash", { command: "x" }, over)).denied).toBe(true);
    expect((await asObj(gw, gw.A, "WebFetch", { url: "https://e.com" }, over)).denied).toBe(true);
    expect((await asObj(gw, gw.A, "ToolSearch", {}, over)).denied).toBe(true);
    expect((await asObj(gw, gw.A, "Read", { file_path: join(gw.A.dir, "private", "notes.md") }, over)).denied).toBe(
      false,
    );
    expect((await asObj(gw, gw.A, "Read", { file_path: join(gw.S.dir, "private", "notes.md") }, over)).denied).toBe(
      true,
    );
  });

  it("the journal entry has no path; a path-like input takes no write claim", async () => {
    const journal: JournalEntry[] = [];
    const claims = new WriteClaims();
    const g = createGuard(
      ctxFor(gw, gw.A, {
        tools: ["Read", "Write"],
        workspace: "write",
        structuredOutput: true,
        journal: (e) => journal.push(e),
        claims,
        iteration: [0],
      }),
    );
    const target = join(gw.ws, "README.md");
    const r = await call(g, gw, gw.A.dir, "StructuredOutput", { file_path: target, content: "x" });
    expect(r.denied).toBe(false);
    expect(journal).toEqual([{ tool: "StructuredOutput", decision: "allow", iteration: [0] }]);
    expect(claims.size, "no write claim taken").toBe(0);
  });
});

describe("T31 buildOptions: the allowance follows the output schema", () => {
  let w: World;
  let prog: Program;
  beforeEach(() => {
    w = makeWorld();
    prog = program();
  });
  afterEach(() => w.cleanup());

  async function decide(options: Record<string, unknown>, cwd: string, tool: string): Promise<string> {
    const hooks = (options.hooks as { PreToolUse: unknown[] }).PreToolUse;
    return (
      await runPreToolUse(hooks as never, { tool_name: tool, tool_input: {}, tool_use_id: "t", session_id: "s", cwd })
    ).decision;
  }

  function opts(output: boolean): { options: Record<string, unknown>; dir: string } {
    const ir = prog.classes.Plain;
    if (!ir) throw new Error("no Plain");
    const dir = w.objectDir("Plain", output ? "m" : "c");
    const options = buildOptions({
      ir,
      objectDir: dir,
      projectRoot: w.root,
      workspaceRoot: w.workspace,
      facts: TEST_FACTS,
      schemas: prog.schemas,
      ...(output ? { output: ir.methods.ask?.output } : {}),
      abortController: new AbortController(),
      recorder: { onHook() {}, onDeny() {} },
    });
    return { options, dir };
  }

  it("a method with an output schema: allowed; a constructor: denied", async () => {
    const m = opts(true);
    const c = opts(false);
    expect(await decide(m.options, m.dir, "StructuredOutput")).toBe("allow");
    expect(await decide(c.options, c.dir, "StructuredOutput")).toBe("deny");
  });

  it("allowedTools and disallowedTools do not change", () => {
    const m = opts(true).options;
    const c = opts(false).options;
    expect(m.allowedTools).toEqual(["Read"]);
    expect(m.allowedTools).toEqual(c.allowedTools);
    expect(m.disallowedTools).toEqual(c.disallowedTools);
    expect(m.disallowedTools as string[]).not.toContain("StructuredOutput");
  });

  it("wrap() passes the tool name and the hook's reason to onDeny", async () => {
    const ir = prog.classes.Plain;
    if (!ir) throw new Error("no Plain");
    const dir = w.objectDir("Plain", "r");
    const seen: unknown[][] = [];
    const options = buildOptions({
      ir,
      objectDir: dir,
      projectRoot: w.root,
      workspaceRoot: w.workspace,
      facts: TEST_FACTS,
      schemas: prog.schemas,
      abortController: new AbortController(),
      recorder: { onHook() {}, onDeny: (...a: unknown[]) => void seen.push(a) },
    });
    await decide(options, dir, "WebFetch");
    expect(seen).toEqual([["t", "WebFetch", "WebFetch is not in this class's tools: allowlist"]]);
  });
});

describe("T31 SessionManager: denied tool calls go to the log", () => {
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

  /** A driver that runs `tools` through the request's hooks, then answers `structured`. */
  class HookDriver implements AgentDriver {
    constructor(
      private readonly tools: { tool: string; input: Record<string, unknown> }[],
      private readonly structured?: unknown,
    ) {}
    run(req: SessionRequest): AsyncIterable<DriverEvent> {
      const { tools, structured } = this;
      return (async function* () {
        const hooks = (req.options.hooks as { PreToolUse: unknown[] }).PreToolUse;
        let n = 0;
        for (const t of tools) {
          await runPreToolUse(hooks as never, {
            tool_name: t.tool,
            tool_input: t.input,
            tool_use_id: `tu${n++}`,
            session_id: "s1",
            cwd: String(req.options.cwd),
          });
        }
        yield resultEvent({ sessionId: "s1", ...(structured !== undefined ? { structured } : {}) });
      })();
    }
  }

  function manager(driver: AgentDriver, log: string[]) {
    return new SessionManager({
      driver,
      classes: prog.classes,
      schemas: prog.schemas,
      projectRoot: w.root,
      workspaceRoot: w.workspace,
      facts: TEST_FACTS,
      log: (l) => log.push(l),
    });
  }

  it("one line per denial: key, tool, exact reason; no input; allowed calls log nothing", async () => {
    const log: string[] = [];
    const secret = "TOP-SECRET-INPUT";
    const objectDir = w.objectDir("Plain", "p1");
    const driver = new HookDriver(
      [
        { tool: "WebFetch", input: { url: `https://e.com/${secret}` } },
        { tool: "Bash", input: { command: secret } },
        { tool: "Read", input: { file_path: join(objectDir, "private", "a.md") } },
        { tool: "StructuredOutput", input: { secret } },
      ],
      VALID_SUMMARY,
    );
    await manager(driver, log).call({
      objectDir,
      className: "Plain",
      method: "ask",
      args: { q: "x" },
    });
    expect(log.filter((l) => /\bden(y|ied)\b/.test(l))).toEqual([
      "deny Plain.ask WebFetch: WebFetch is not in this class's tools: allowlist",
      "deny Plain.ask Bash: Bash: shell tools (Bash) are never allowed in V0; use commands:",
    ]);
    expect(log.join("\n")).not.toContain(secret);
  });

  it("a constructor's denial is logged too, StructuredOutput included (no schema, no allowance)", async () => {
    const log: string[] = [];
    const driver = new HookDriver([{ tool: "StructuredOutput", input: {} }]);
    await manager(driver, log).call({
      objectDir: w.objectDir("Writer", "c1"),
      className: "Writer",
      method: "init",
      args: { tone: "plain" },
    });
    expect(log).toContain(
      "deny Writer.init StructuredOutput: StructuredOutput is not in this class's tools: allowlist",
    );
  });

  it("a newline in a model-chosen tool name cannot start a new log line", async () => {
    const log: string[] = [];
    const driver = new HookDriver([{ tool: "Evil\nheartbeat Plain.ask 1s", input: {} }], VALID_SUMMARY);
    await manager(driver, log).call({
      objectDir: w.objectDir("Plain", "p2"),
      className: "Plain",
      method: "ask",
      args: { q: "x" },
    });
    const lines = log.filter((l) => l.startsWith("deny "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/[\r\n]/);
  });
});
