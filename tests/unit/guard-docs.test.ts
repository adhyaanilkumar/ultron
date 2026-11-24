// T08 developer unit tests: the validator factory and hook wiring.
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDocValidator, type JournalEntry } from "../../src/guard/index.js";

const schema = {
  type: "object",
  properties: { n: { type: "number" } },
  required: ["n"],
  additionalProperties: false,
};

function setup() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ultron-t08u-")));
  const file = join(dir, "s.json");
  writeFileSync(file, '{"n": 1}');
  const log: JournalEntry[] = [];
  const v = createDocValidator({
    cwd: dir,
    stateFiles: { [file]: { kind: "json", schema } },
    journal: (e) => log.push(e),
  });
  const call = (tool: string, tool_input: unknown) =>
    (v.hooks.PreToolUse[0]?.hooks[0] as (i: unknown, id: string, o: { signal: AbortSignal }) => Promise<unknown>)(
      { hook_event_name: "PreToolUse", tool_name: tool, tool_input, cwd: "/elsewhere" },
      "t",
      { signal: new AbortController().signal },
    );
  return { dir, file, log, v, call };
}

describe("createDocValidator", () => {
  it("has one fail-closed matcher for the writing tools", () => {
    const { v } = setup();
    expect(v.hooks.PreToolUse).toHaveLength(1);
    expect(v.hooks.PreToolUse[0]?.onFailure).toBe("block");
    expect(v.hooks.PreToolUse[0]?.matcher).toBe("Write|Edit|MultiEdit|NotebookEdit");
  });

  it("throws on a schema Ajv cannot compile", () => {
    const { dir, file } = setup();
    expect(() =>
      createDocValidator({ cwd: dir, stateFiles: { [file]: { kind: "json", schema: { type: "x" } } } }),
    ).toThrow();
  });

  it("journals state-file decisions only, with reason and path", async () => {
    const { file, log, call, dir } = setup();
    expect(await call("Write", { file_path: file, content: '{"n": 2}' })).toEqual({});
    const d = (await call("Write", { file_path: file, content: '{"n": "x"}' })) as {
      hookSpecificOutput: { permissionDecisionReason: string };
    };
    expect(d.hookSpecificOutput.permissionDecisionReason).toContain("/n must be number");
    await call("Write", { file_path: join(dir, "other.txt"), content: "x" });
    expect(log.map((e) => e.decision)).toEqual(["allow", "deny"]);
    expect(log[1]?.path).toBe(file);
  });

  it("resolves relative paths against ctx.cwd, not the hook input's cwd", async () => {
    const { call } = setup();
    const d = (await call("Write", { file_path: "s.json", content: "{}" })) as { hookSpecificOutput?: unknown };
    expect(d.hookSpecificOutput).toBeDefined();
  });

  it("additionalProperties errors name the property", async () => {
    const { file, call } = setup();
    const d = (await call("Write", { file_path: file, content: '{"n": 1, "zz": 0}' })) as {
      hookSpecificOutput: { permissionDecisionReason: string };
    };
    expect(d.hookSpecificOutput.permissionDecisionReason).toContain("zz");
  });
});
