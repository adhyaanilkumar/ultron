// T17 round 2 developer unit tests: write claims wired by the CLI, FakeDriver steps that run only in one
// object's session (`when`), and `exec` narrowed to files under a trusted folder (decision 49, L10).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { loadProject } from "../../src/cli/project.js";
import { wire } from "../../src/cli/run.js";
import { WriteClaims } from "../../src/guard/index.js";
import { execRequest } from "../../src/runtime/program-exec.js";
import { FakeDriver, type FakeStep } from "../../src/session/index.js";

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
function tmp(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "t17 r2 ")));
  dirs.push(d);
  return d;
}

describe("wire: one WriteClaims table for the run", () => {
  it("returns a WriteClaims that the SessionManager shares", async () => {
    const root = tmp();
    writeFileSync(join(root, "p.vis"), "program P() {\n  return 1\n}\n", "utf8");
    const l = await loadProject(root, join(root, "p.vis"));
    if (!l.built) throw new Error(l.errors.join("\n"));
    const w = wire({
      root,
      runDir: join(root, "run"),
      built: l.built,
      flags: { args: {}, binds: {}, driver: "fake", allowApiKey: false },
      fixtures: {},
      stdin: new PassThrough(),
      stdout: { write: () => true },
      env: {},
    });
    expect(w.claims).toBeInstanceOf(WriteClaims);
    expect((w.runner as unknown as { opts: { claims?: unknown } }).opts.claims).toBe(w.claims);
  });
});

describe("FakeDriver `when`: a tool step runs only in a session whose prompts contain the text", () => {
  it("keys on the constructor prompt of the object's session, so any call index fits any object", async () => {
    const root = tmp();
    const a = join(root, ".agents", "Tester", "o-a");
    const b = join(root, ".agents", "Tester", "o-b");
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    const work: FakeStep[] = [
      { tool: "Write", input: { file_path: "one.txt", content: "1" }, when: '"id":"T1"' } as FakeStep,
      { tool: "Write", input: { file_path: "two.txt", content: "2" }, when: '"id":"T2"' } as FakeStep,
      { structured: 1 },
    ];
    const d = new FakeDriver({ fixtures: { "Tester.init": [[], []], "Tester.work": [work, work] } });
    const run = async (cwd: string, key: string, prompt: string, resume?: string) => {
      let sid = "";
      const events: string[] = [];
      for await (const ev of d.run({ key, prompt, options: { cwd, ...(resume ? { resume } : {}) } })) {
        if (ev.type === "tool_use") events.push(String((ev.input as { file_path?: unknown }).file_path));
        if (ev.type === "result") sid = ev.result.sessionId;
      }
      return { sid, events };
    };
    const ia = await run(a, "Tester.init", 'Task {"id":"T2","title":"x"} in repo r.');
    const ib = await run(b, "Tester.init", 'Task {"id":"T1","title":"y"} in repo r.');
    expect((await run(a, "Tester.work", "Write tests.", ia.sid)).events).toEqual(["two.txt"]);
    expect((await run(b, "Tester.work", "Write tests.", ib.sid)).events).toEqual(["one.txt"]);
  });
});

describe("exec files/under: an owner-fixed command narrowed to files inside a trusted folder", () => {
  it("appends each file to argv when it stays inside <cwd>/<under>", () => {
    const base = tmp();
    const r = execRequest(
      { cmd: "node --test", cwd: ".", under: "tests/acceptance", files: ["tests/acceptance/a.test.js"] },
      base,
    );
    expect(r.argv).toEqual(["node", "--test", "tests/acceptance/a.test.js"]);
  });

  it("refuses files outside the folder, absolute, option-like or not text, and `files` without `under`", () => {
    const base = tmp();
    const bad: unknown[] = [
      ["src/strings.js"],
      ["tests/acceptance/../../src/x.js"],
      [join(base, "tests", "acceptance", "a.test.js")],
      ["--eval=1"],
      [3],
      "tests/acceptance/a.test.js",
    ];
    for (const files of bad) {
      expect(() => execRequest({ cmd: "node --test", under: "tests/acceptance", files }, base), String(files)).toThrow(
        /exec/,
      );
    }
    expect(() => execRequest({ cmd: "node --test", files: ["a.js"] }, base)).toThrow(/under/);
    expect(() => execRequest({ cmd: "node --test", under: "../x", files: [] }, base)).toThrow(/under/);
  });
});
