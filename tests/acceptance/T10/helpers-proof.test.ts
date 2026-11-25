// T10 helper proof (tester). Checks the fixtures and helpers the T10 suites rely on against the real T05/T07/T08
// code and the installed SDKs, by hand, without the session manager. These pass before T10 exists; if one fails,
// the other T10 suites' expectations are wrong, not the implementation.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDocValidator, createGuard, GuardViolation, type StateFile } from "../../../src/guard/index.js";
import { type DriverEvent, FakeDriver, type FakeStep } from "../../../src/session/index.js";
import {
  BAD_SPEC_DOC,
  connectMcp,
  hangUntilAborted,
  makeWorld,
  program,
  ScriptedDriver,
  VALID_SPEC_DOC,
  type World,
} from "./helpers.js";

let w: World;
beforeEach(() => {
  w = makeWorld();
});
afterEach(() => {
  vi.useRealTimers();
  w.cleanup();
});

describe("T10 helper proof: sample program", () => {
  it("compiles Writer, Plain and the forced Basher with the fields the suites read", () => {
    const { classes, schemas } = program();
    const writer = classes.Writer;
    expect(writer?.tools).toEqual(["Read", "Write"]);
    expect(writer?.commands).toEqual({ test: "node --test" });
    expect(writer?.model).toBe("sonnet");
    expect(writer?.maxTurns).toBe(7);
    expect(writer?.budget).toBe(2);
    expect(writer?.promptChain.map((p) => p.text)).toEqual(["BASE PROMPT TEXT", "CHILD PROMPT TEXT"]);
    expect(writer?.state.map((s) => [s.name, s.access, s.path, s.type])).toEqual([
      ["notes", "private", "notes.md", "markdown"],
      ["spec", "public", "spec.md", "Spec"],
      ["data", "protected", "data.json", "Summary"],
    ]);
    expect(Object.keys(writer?.methods ?? {}).sort()).toEqual(["check", "draft", "summarize"]);
    expect(writer?.constructors[0]?.prompt).toBe("Remember the tone {{tone}} always.");
    expect(classes.Plain?.commands).toBeUndefined();
    expect(classes.Basher?.tools).toContain("Bash");
    expect(Object.keys(schemas.docs)).toContain("Spec");
    expect(Object.keys(schemas.types)).toContain("Summary");
  });

  it("Ajv on method.output reports the missing property by name (used by the repair-prompt test)", () => {
    const { classes } = program();
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ?? addFormatsModule) as (
      a: Ajv2020,
    ) => void;
    addFormats(ajv);
    const v = ajv.compile(classes.Writer?.methods.summarize?.output ?? {});
    expect(v({ title: "T", bullets: [] })).toBe(false);
    expect(JSON.stringify(v.errors)).toContain("tone");
    const input = ajv.compile(classes.Writer?.methods.summarize?.input ?? {});
    expect(input({ path: "file:///C:/docs/a.md" })).toBe(true);
    expect(input({})).toBe(false);
    expect(input({ path: "file:///a.md", extra: 1 })).toBe(false);
  });
});

describe("T10 helper proof: hand-built hooks on the world layout", () => {
  function hooksFor(dir: string) {
    const { classes, schemas } = program();
    const ir = classes.Writer;
    if (!ir) throw new Error("no Writer");
    const guard = createGuard({
      className: ir.name,
      classChain: ir.chain,
      package: ir.package,
      instanceDir: dir,
      projectRoot: w.root,
      workspaceRoot: w.workspace,
      workspace: "read",
      tools: [...ir.tools, "mcp__ultron__run"],
    });
    const stateFiles: Record<string, StateFile> = {};
    for (const s of ir.state) {
      const abs = join(dir, s.access, s.path);
      const doc = schemas.docs[s.type];
      const type = schemas.types[s.type];
      if (doc) stateFiles[abs] = { kind: "doc", schema: doc };
      else if (type) stateFiles[abs] = { kind: "json", schema: type };
    }
    const docs = createDocValidator({ cwd: dir, stateFiles });
    return {
      guard,
      options: {
        cwd: dir,
        hooks: { PreToolUse: [...guard.hooks.PreToolUse, ...docs.hooks.PreToolUse] },
      } as Record<string, unknown>,
    };
  }

  async function run(steps: FakeStep[], dir: string) {
    const { guard, options } = hooksFor(dir);
    const d = new FakeDriver({ fixtures: { "Writer.x": [steps] } });
    const events: DriverEvent[] = [];
    for await (const e of d.run({ key: "Writer.x", prompt: "p", options })) events.push(e);
    return { events, guard };
  }

  it("allows and denies exactly what the T10 suites expect", async () => {
    const dir = w.objectDir("Writer", "w1");
    const other = w.objectDir("Plain", "p1");
    writeFileSync(join(other, "private", "secret.md"), "s\n", "utf8");
    const { events, guard } = await run(
      [
        { tool: "Write", input: { file_path: "private/notes.md", content: "n\n" } },
        { tool: "Read", input: { file_path: join(other, "private", "secret.md") } },
        { tool: "Write", input: { file_path: join(w.workspace, "out.txt"), content: "x" } },
        { tool: "Read", input: { file_path: join(w.workspace, "readme.md") } },
        { tool: "Write", input: { file_path: "public/spec.md", content: BAD_SPEC_DOC } },
        { tool: "Write", input: { file_path: "protected/data.json", content: "{not json" } },
        { tool: "Bash", input: { command: "echo hi" } },
        { tool: "FutureTool", input: {} },
        { tool: "mcp__ultron__run", input: { name: "test" } },
        { tool: "Write", input: { file_path: "public/spec.md", content: VALID_SPEC_DOC } },
        { structured: {} },
      ],
      dir,
    );
    const decisions = events.flatMap((e) => (e.type === "tool_use" ? [`${e.tool}:${e.decision}`] : []));
    expect(decisions).toEqual([
      "Write:allow",
      "Read:deny",
      "Write:deny",
      "Read:allow",
      "Write:deny",
      "Write:deny",
      "Bash:deny",
      "FutureTool:deny",
      "mcp__ultron__run:allow",
      "Write:allow",
    ]);
    expect(existsSync(join(dir, "private", "notes.md"))).toBe(true);
    expect(existsSync(join(w.workspace, "out.txt"))).toBe(false);
    expect(existsSync(join(dir, "protected", "data.json"))).toBe(false);
    expect(guard.denials).toBe(4); // Read, Write (workspace), Bash, FutureTool; the doc validator does not count
  });

  it("six guard denials make check() raise GuardViolation, five do not", async () => {
    const dir = w.objectDir("Writer", "w1");
    const read = { tool: "Read", input: { file_path: join(w.root, ".agents", "Plain", "p1", "private", "x.md") } };
    const five = await run([read, read, read, read, read, { structured: {} }], dir);
    expect(() => five.guard.check()).not.toThrow();
    const six = await run([read, read, read, read, read, read, { structured: {} }], dir);
    expect(() => six.guard.check()).toThrow(GuardViolation);
  });
});

describe("T10 helper proof: scripted driver under fake timers", () => {
  it("hangUntilAborted ends when a 10-minute timer aborts its controller", async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const d = new ScriptedDriver([hangUntilAborted]);
    const it = d.run({ key: "k", prompt: "p", options: { abortController: ac } })[Symbol.asyncIterator]();
    const timer = setTimeout(() => ac.abort(), 10 * 60_000);
    const next = it.next().then(
      () => "done",
      (e: Error) => e.name,
    );
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    let state = "pending";
    void next.then((s) => {
      state = s;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(state).toBe("pending");
    await vi.advanceTimersByTimeAsync(60_000 + 1);
    expect(await next).toBe("AbortError");
    clearTimeout(timer);
  });
});

describe("T10 helper proof: MCP client", () => {
  it("connects to a hand-built createSdkMcpServer instance and calls its run tool", async () => {
    const sdk = await import("@anthropic-ai/claude-agent-sdk");
    const { z } = await import("zod");
    const calls: string[] = [];
    const server = sdk.createSdkMcpServer({
      name: "ultron",
      tools: [
        sdk.tool("run", "run a declared command", { name: z.string() }, async (a) => {
          calls.push(a.name);
          return { content: [{ type: "text", text: `exit 0 for ${a.name}` }] };
        }),
      ],
    });
    expect(server.type).toBe("sdk");
    const client = await connectMcp(server.instance);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual(["run"]);
    const r = await client.callTool({ name: "run", arguments: { name: "test" } });
    expect(JSON.stringify(r)).toContain("exit 0 for test");
    expect(calls).toEqual(["test"]);
    await client.close();
  });
});
