// T10 acceptance: SDK options per spec 5.3, hooks wiring, tool allowlist, Bash, in-process `ultron` MCP server.
// Tester-written (round 0), red first. API: README.md. All offline on FakeDriver.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JournalEntry } from "../../../src/guard/index.js";
import { FakeDriver, type FakeStep } from "../../../src/session/index.js";
import {
  asArray,
  asRecord,
  BAD_SPEC_DOC,
  connectMcp,
  expectKind,
  loadSession,
  type ManagerOptions,
  makeWorld,
  opt,
  type Program,
  program,
  type SessionApi,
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

function manager(driver: FakeDriver, extra: Partial<ManagerOptions> = {}) {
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

const ok: FakeStep = { structured: VALID_SUMMARY };
const summarize = (objectDir: string, extra: Record<string, unknown> = {}) => ({
  objectDir,
  className: "Writer",
  method: "summarize",
  args: { path: "file:///C:/docs/a%20b.md" },
  ...extra,
});

describe("T10 options per spec 5.3", () => {
  it("sets cwd, settingSources [], dontAsk, model from facts, maxTurns, maxBudgetUsd and outputFormat", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[ok]] } });
    const r = await manager(d).call(summarize(dir));
    expect(r.structured).toEqual(VALID_SUMMARY);
    expect(d.requests).toHaveLength(1);
    expect(d.requests[0]?.key).toBe("Writer.summarize");
    const o = opt(d.requests[0]);
    expect(o.cwd).toBe(dir);
    expect(o.settingSources).toEqual([]);
    expect(o.permissionMode).toBe("dontAsk");
    expect(o.model).toBe("claude-sonnet-test-1");
    expect(o.maxTurns).toBe(7);
    expect(o.maxBudgetUsd).toBe(2);
    const of = asRecord(o.outputFormat);
    expect(of.type).toBe("json_schema");
    expect(asRecord(of.schema).type).toBe("object");
    expect(o.resume).toBeUndefined();
  });

  it("renders the method prompt with the call args", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[ok]] } });
    await manager(d).call(summarize(dir));
    expect(d.requests[0]?.prompt).toContain("Summarise file:///C:/docs/a%20b.md now.");
    expect(d.requests[0]?.prompt).not.toContain("{{path}}");
  });

  it("system prompt: claude_code preset, append = parent prompt then child prompt, plus the facts", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[ok]] } });
    await manager(d).call(summarize(dir));
    const sp = asRecord(opt(d.requests[0]).systemPrompt);
    expect(sp.type).toBe("preset");
    expect(sp.preset).toBe("claude_code");
    const append = String(sp.append);
    const base = append.indexOf("BASE PROMPT TEXT");
    const child = append.indexOf("CHILD PROMPT TEXT");
    expect(base).toBeGreaterThanOrEqual(0);
    expect(child).toBeGreaterThan(base);
    expect(append).toContain(TEST_FACTS.date);
  });

  it("a constructor call (method init) uses key <Class>.init and the constructor prompt", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({ fixtures: { "Writer.init": [[]] } });
    const r = await manager(d).call({ objectDir: dir, className: "Writer", method: "init", args: { tone: "formal" } });
    expect(r.subtype).toBe("success");
    expect(d.requests).toHaveLength(1);
    expect(d.requests[0]?.key).toBe("Writer.init");
    expect(d.requests[0]?.prompt).toContain("Remember the tone formal always.");
  });

  it("model alias haiku maps through the facts file for another class", async () => {
    const dir = w.objectDir("Plain", "p1");
    const d = new FakeDriver({ fixtures: { "Plain.ask": [[ok]] } });
    await manager(d).call({ objectDir: dir, className: "Plain", method: "ask", args: { q: "why" } });
    expect(opt(d.requests[0]).model).toBe("claude-haiku-test-1");
  });
});

describe("T10 tool allowlist (spec 4 Tools and Bash rows)", () => {
  it("disallowedTools lists known tools outside tools:, allowedTools pre-approves the class tools", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[ok]] } });
    await manager(d).call(summarize(dir));
    const o = opt(d.requests[0]);
    const disallowed = asArray(o.disallowedTools);
    for (const t of ["Bash", "Edit", "Glob", "Grep", "WebFetch", "WebSearch", "NotebookEdit"]) {
      expect(disallowed, t).toContain(t);
    }
    expect(disallowed).not.toContain("Read");
    expect(disallowed).not.toContain("Write");
    expect(disallowed).not.toContain("mcp__ultron__run");
    const allowed = asArray(o.allowedTools);
    expect(allowed).toEqual(expect.arrayContaining(["Read", "Write", "mcp__ultron__run"]));
    expect(allowed).not.toContain("Bash");
    expect(allowed).not.toContain("Edit");
  });

  it("Bash is never allowed, even when a (hand-built) ClassIR lists it", async () => {
    const dir = w.objectDir("Basher", "b1");
    const bash: FakeStep = { tool: "Bash", input: { command: "echo pwned > pwned.txt" } };
    const d = new FakeDriver({ fixtures: { "Basher.summarize": [[bash, bash, bash, bash, bash, bash, ok]] } });
    const call = manager(d).call({ ...summarize(dir), className: "Basher" });
    await expectKind(call, "GuardViolation");
    const o = opt(d.requests[0]);
    expect(asArray(o.disallowedTools)).toContain("Bash");
    expect(asArray(o.allowedTools)).not.toContain("Bash");
  });

  it("a tool the runtime does not know is denied by the no-matcher allowlist hook", async () => {
    const dir = w.objectDir("Writer", "w1");
    const future: FakeStep = { tool: "FutureTool", input: {} };
    const d = new FakeDriver({
      fixtures: { "Writer.summarize": [[future, future, future, future, future, future, ok]] },
    });
    await expectKind(manager(d).call(summarize(dir)), "GuardViolation");
    const pre = asArray(asRecord(opt(d.requests[0]).hooks).PreToolUse).map(asRecord);
    expect(pre.some((m) => m.matcher === undefined || m.matcher === "" || m.matcher === "*")).toBe(true);
  });

  it("every PreToolUse and PostToolUse matcher fails closed (onFailure block)", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[ok]] } });
    await manager(d).call(summarize(dir));
    const hooks = asRecord(opt(d.requests[0]).hooks);
    const pre = asArray(hooks.PreToolUse).map(asRecord);
    const post = asArray(hooks.PostToolUse).map(asRecord);
    expect(pre.length).toBeGreaterThanOrEqual(1);
    expect(post.length).toBeGreaterThanOrEqual(1);
    for (const m of [...pre, ...post]) expect(m.onFailure).toBe("block");
  });
});

describe("T10 hooks from the path guard and doc validator", () => {
  it("own private state is writable; another object's private/ and a read-only workspace are not", async () => {
    const dir = w.objectDir("Writer", "w1");
    const other = w.objectDir("Plain", "p1");
    writeFileSync(join(other, "private", "secret.md"), "top secret\n", "utf8");
    const d = new FakeDriver({
      fixtures: {
        "Writer.summarize": [
          [
            { tool: "Write", input: { file_path: "private/notes.md", content: "mine\n" } },
            { tool: "Write", input: { file_path: join(other, "private", "secret.md"), content: "overwritten\n" } },
            { tool: "Write", input: { file_path: join(w.workspace, "out.txt"), content: "x" } },
            { tool: "Write", input: { file_path: "../../Plain/p1/private/secret.md", content: "climb\n" } },
            ok,
          ],
        ],
      },
    });
    await manager(d).call(summarize(dir));
    expect(readFileSync(join(dir, "private", "notes.md"), "utf8")).toBe("mine\n");
    expect(readFileSync(join(other, "private", "secret.md"), "utf8")).toBe("top secret\n");
    expect(existsSync(join(w.workspace, "out.txt"))).toBe(false);
  });

  it("a doc state file with bad frontmatter is denied, a valid one is written", async () => {
    const dir = w.objectDir("Writer", "w1");
    const spec = join(dir, "public", "spec.md");
    const bad = new FakeDriver({
      fixtures: {
        "Writer.summarize": [[{ tool: "Write", input: { file_path: "public/spec.md", content: BAD_SPEC_DOC } }, ok]],
      },
    });
    await manager(bad).call(summarize(dir));
    expect(existsSync(spec)).toBe(false);
    const good = new FakeDriver({
      fixtures: {
        "Writer.summarize": [[{ tool: "Write", input: { file_path: "public/spec.md", content: VALID_SPEC_DOC } }, ok]],
      },
    });
    await manager(good).call(summarize(dir));
    expect(readFileSync(spec, "utf8")).toBe(VALID_SPEC_DOC);
  });

  it("a struct (json) state file must match its type schema", async () => {
    const dir = w.objectDir("Writer", "w1");
    const data = join(dir, "protected", "data.json");
    const d = new FakeDriver({
      fixtures: {
        "Writer.summarize": [
          [{ tool: "Write", input: { file_path: "protected/data.json", content: '{"title": 1}' } }, ok],
          [{ tool: "Write", input: { file_path: "protected/data.json", content: JSON.stringify(VALID_SUMMARY) } }, ok],
        ],
      },
    });
    const m = manager(d);
    await m.call(summarize(dir));
    expect(existsSync(data)).toBe(false);
    await m.call(summarize(dir));
    expect(JSON.parse(readFileSync(data, "utf8"))).toEqual(VALID_SUMMARY);
  });

  it("the journal option receives guard decisions", async () => {
    const dir = w.objectDir("Writer", "w1");
    const entries: JournalEntry[] = [];
    const d = new FakeDriver({
      fixtures: {
        "Writer.summarize": [[{ tool: "Read", input: { file_path: join(w.root, ".ultron", "runs", "x.md") } }, ok]],
      },
    });
    await manager(d, { journal: (e) => entries.push(e) }).call(summarize(dir));
    expect(entries.some((e) => e.tool === "Read" && e.decision === "deny")).toBe(true);
  });

  it("a hook that throws fails closed: the call rejects and the Write never happens", async () => {
    const dir = w.objectDir("Writer", "w1");
    const d = new FakeDriver({
      fixtures: {
        "Writer.summarize": [[{ tool: "Write", input: { file_path: "private/notes.md", content: "x\n" } }, ok]],
      },
    });
    const m = manager(d, {
      journal: () => {
        throw new Error("journal disk full");
      },
    });
    await expect(m.call(summarize(dir))).rejects.toBeInstanceOf(Error);
    expect(existsSync(join(dir, "private", "notes.md"))).toBe(false);
  });

  it("more than 5 guard denials in one call raise GuardViolation; 5 do not; the count is per call", async () => {
    const dir = w.objectDir("Writer", "w1");
    const deny: FakeStep = {
      tool: "Read",
      input: { file_path: join(w.root, ".agents", "Plain", "p1", "private", "x.md") },
    };
    const d = new FakeDriver({
      fixtures: {
        "Writer.summarize": [
          [deny, deny, deny, deny, deny, ok],
          [deny, deny, deny, ok],
          [deny, deny, deny, deny, deny, deny, ok],
        ],
      },
    });
    const m = manager(d);
    expect((await m.call(summarize(dir))).structured).toEqual(VALID_SUMMARY);
    expect((await m.call(summarize(dir))).structured).toEqual(VALID_SUMMARY);
    await expectKind(m.call(summarize(dir)), "GuardViolation");
  });
});

describe("T10 in-process ultron MCP server for commands: (spec 4 Bash row, 5.4)", () => {
  it("is registered as an sdk server named ultron whose run tool runs only declared commands", async () => {
    const dir = w.objectDir("Writer", "w1");
    const runs: { name: string; command: string }[] = [];
    const d = new FakeDriver({ fixtures: { "Writer.summarize": [[ok]] } });
    await manager(d, {
      runCommand: async (req) => {
        runs.push({ name: req.name, command: req.command });
        return { exitCode: 0, log: "file:///log/1.log", durationMs: 5 };
      },
    }).call(summarize(dir));
    const servers = asRecord(opt(d.requests[0]).mcpServers);
    const ultron = asRecord(servers.ultron);
    expect(ultron.type).toBe("sdk");
    expect(ultron.name).toBe("ultron");
    const client = await connectMcp(ultron.instance);
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name)).toContain("run");
      const good = await client.callTool({ name: "run", arguments: { name: "test" } });
      expect(good.isError === true).toBe(false);
      expect(JSON.stringify(good)).toContain("0");
      expect(runs).toEqual([{ name: "test", command: "node --test" }]);
      const bad = await client.callTool({ name: "run", arguments: { name: "rm -rf /" } }).catch((e: unknown) => ({
        isError: true,
        thrown: String(e),
      }));
      expect(bad.isError).toBe(true);
      expect(runs).toHaveLength(1);
    } finally {
      await client.close();
    }
  });

  it("mcp__ultron__run is allowed for a class with commands: and denied for one without", async () => {
    const run: FakeStep = { tool: "mcp__ultron__run", input: { name: "test" } };
    const writerDir = w.objectDir("Writer", "w1");
    const plainDir = w.objectDir("Plain", "p1");
    const d = new FakeDriver({
      fixtures: {
        "Writer.summarize": [[run, run, run, run, run, run, ok]],
        "Plain.ask": [[run, run, run, run, run, run, ok]],
      },
    });
    const m = manager(d);
    expect((await m.call(summarize(writerDir))).structured).toEqual(VALID_SUMMARY);
    await expectKind(
      m.call({ objectDir: plainDir, className: "Plain", method: "ask", args: { q: "x" } }),
      "GuardViolation",
    );
    const plainOpts = opt(d.requests[1]);
    expect(asArray(plainOpts.allowedTools ?? [])).not.toContain("mcp__ultron__run");
  });
});
