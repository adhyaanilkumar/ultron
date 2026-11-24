import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type DriverEvent, FakeDriver, type SessionRequest } from "../../../src/session/index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function cwd(): string {
  const d = mkdtempSync(join(tmpdir(), "ultron fake "));
  dirs.push(d);
  return d;
}
async function drain(f: FakeDriver, r: SessionRequest): Promise<DriverEvent[]> {
  const out: DriverEvent[] = [];
  for await (const e of f.run(r)) out.push(e);
  return out;
}

describe("FakeDriver details", () => {
  it("throws a clear error when no fixture exists for the key or call index", async () => {
    const f = new FakeDriver({ fixtures: { "A.m": [[{ structured: 1 }]] } });
    await expect(drain(f, { key: "B.m", prompt: "p", options: {} })).rejects.toThrow(/no fixture.*B\.m.*call 0/);
    await drain(f, { key: "A.m", prompt: "p", options: {} });
    await expect(drain(f, { key: "A.m", prompt: "p", options: {} })).rejects.toThrow(/call 1/);
    expect(f.requests).toHaveLength(3);
  });

  it("resolves a relative Write path against cwd", async () => {
    const d = cwd();
    const f = new FakeDriver({
      fixtures: {
        "W.w": [[{ tool: "Write", input: { file_path: "public/r.md", content: "rel" } }, { structured: 1 }]],
      },
    });
    await drain(f, { key: "W.w", prompt: "p", options: { cwd: d } });
    expect(readFileSync(join(d, "public", "r.md"), "utf8")).toBe("rel");
  });

  it("executes an allowed Edit", async () => {
    const d = cwd();
    mkdirSync(join(d, "x"));
    writeFileSync(join(d, "x", "a.md"), "hello world");
    const f = new FakeDriver({
      fixtures: {
        "W.w": [
          [
            { tool: "Edit", input: { file_path: join(d, "x", "a.md"), old_string: "world", new_string: "there" } },
            { structured: 1 },
          ],
        ],
      },
    });
    await drain(f, { key: "W.w", prompt: "p", options: { cwd: d } });
    expect(readFileSync(join(d, "x", "a.md"), "utf8")).toBe("hello there");
  });

  it("writes the updatedInput a hook returns, not the original input", async () => {
    const d = cwd();
    const f = new FakeDriver({
      fixtures: {
        "W.w": [[{ tool: "Write", input: { file_path: join(d, "a.md"), content: "a" } }, { structured: 1 }]],
      },
    });
    const hook = async () => ({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        updatedInput: { file_path: join(d, "b.md"), content: "b" },
      },
    });
    await drain(f, { key: "W.w", prompt: "p", options: { cwd: d, hooks: { PreToolUse: [{ hooks: [hook] }] } } });
    expect(existsSync(join(d, "a.md"))).toBe(false);
    expect(readFileSync(join(d, "b.md"), "utf8")).toBe("b");
  });

  it("error step carries its message and stops the step list", async () => {
    const d = cwd();
    const f = new FakeDriver({
      fixtures: {
        "W.w": [
          [
            { error: "error_max_turns", message: "too many" },
            { tool: "Write", input: { file_path: join(d, "late.md"), content: "x" } },
          ],
        ],
      },
    });
    const events = await drain(f, { key: "W.w", prompt: "p", options: { cwd: d } });
    expect(events).toHaveLength(1);
    const last = events[0];
    expect(last?.type === "result" && last.result.errors).toEqual(["too many"]);
    expect(existsSync(join(d, "late.md"))).toBe(false);
  });

  it("counts turns and gives distinct session ids to fresh sessions", async () => {
    const f = new FakeDriver({
      fixtures: { "A.m": [[{ tool: "Glob", input: {} }, { structured: 1 }], [{ structured: 2 }]] },
    });
    const a = (await drain(f, { key: "A.m", prompt: "p", options: {} })).at(-1);
    const b = (await drain(f, { key: "A.m", prompt: "p", options: {} })).at(-1);
    if (a?.type !== "result" || b?.type !== "result") throw new Error("no result");
    expect(a.result.turns).toBe(2);
    expect(b.result.turns).toBe(1);
    expect(a.result.sessionId).not.toBe(b.result.sessionId);
    expect(a.result.costUsd).toBe(0);
  });
});
