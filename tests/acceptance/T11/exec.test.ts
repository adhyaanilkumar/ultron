// T11 acceptance: the program-level `exec` runner (spec 5.4, 6.2 Exec row): argv spawn with no shell, log
// file under `<runDir>/exec/`, timeout kills, exit code returned. `exec` exists only in program code (spec
// 3.2 notes), never inside agents.
import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildProgram,
  fake,
  loadInterpreter,
  makeWorld,
  noRunner,
  options,
  readLog,
  rejection,
  stubEscalator,
  type World,
  writeScripts,
} from "./helpers.js";
import { sneakyAgent, X } from "./programs.js";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

interface ExecResult {
  exitCode: number;
  log: string;
  durationMs: number;
}

async function setup() {
  const api = await loadInterpreter();
  world = makeWorld();
  const dir = join(world.workspace, "scripts");
  writeScripts(dir);
  return { api, w: world, dir };
}

function underExecDir(w: World, logPath: string): void {
  const rel = relative(join(w.runDir, "exec"), logPath);
  expect(rel.startsWith(".."), `log ${logPath} must be under ${join(w.runDir, "exec")}`).toBe(false);
  expect(dirname(logPath)).toBe(join(w.runDir, "exec"));
  expect(logPath.endsWith(".log")).toBe(true);
}

describe("T11 exec", () => {
  it("spawns argv with no shell: metacharacters reach the process as plain args", async () => {
    const { api, w, dir } = await setup();
    const built = buildProgram(X.argv);
    const out = await api.runProgram(options(w, built, noRunner(), { args: { dir } }));
    const r = out.value as ExecResult;
    expect(r.exitCode).toBe(0);
    const log = readLog(r.log);
    underExecDir(w, log.path);
    for (const arg of ["a;b", "&&", "echo", "pwned", ">", "pwned.txt", "$HOME", "%PATH%", "`whoami`", "|more"]) {
      expect(log.text).toContain(JSON.stringify(arg));
    }
    expect(existsSync(join(dir, "pwned.txt"))).toBe(false);
    expect(log.text).not.toContain(process.env.PATH ?? "no PATH set");
  });

  it("returns the exit code, duration and a log holding stdout and stderr", async () => {
    const { api, w, dir } = await setup();
    const out = await api.runProgram(options(w, buildProgram(X.fail), noRunner(), { args: { dir } }));
    const r = out.value as ExecResult;
    expect(r.exitCode).toBe(3);
    expect(typeof r.durationMs).toBe("number");
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
    const log = readLog(r.log);
    underExecDir(w, log.path);
    expect(log.text).toContain("OUT-LINE");
    expect(log.text).toContain("ERR-LINE");
  });

  it("each exec gets its own log file", async () => {
    const { api, w, dir } = await setup();
    const out = await api.runProgram(options(w, buildProgram(X.two), noRunner(), { args: { dir } }));
    const v = out.value as { a: ExecResult; b: ExecResult };
    const a = readLog(v.a.log);
    const b = readLog(v.b.log);
    expect(a.path).not.toBe(b.path);
    underExecDir(w, a.path);
    underExecDir(w, b.path);
    expect(a.text).toContain('"one"');
    expect(b.text).toContain('"two"');
  });

  it("the timeout kills the command: nonzero exit, and it never finishes its work", async () => {
    const { api, w, dir } = await setup();
    const started = Date.now();
    const out = await api.runProgram(options(w, buildProgram(X.timeout), noRunner(), { args: { dir } }));
    const elapsed = Date.now() - started;
    const r = out.value as ExecResult;
    expect(r.exitCode).not.toBe(0);
    expect(elapsed).toBeLessThan(2900);
    readLog(r.log);
    await new Promise((res) => setTimeout(res, 3500));
    expect(existsSync(join(dir, "late.txt"))).toBe(false);
  }, 20_000);

  it("a nonzero exit raised as CommandFailed is retried and escalated by try", async () => {
    const { api, w, dir } = await setup();
    const stub = stubEscalator();
    const out = await api.runProgram(
      options(w, buildProgram(X.commandFailed), noRunner(), {
        args: { dir },
        escalators: { StubEsc: () => stub },
      }),
    );
    expect(out.value).toBe(3);
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]?.kind).toBe("CommandFailed");
    expect(stub.calls[0]?.rounds).toHaveLength(2);
  });

  it("an unknown exec option (shell: true) is refused and nothing runs", async () => {
    const { api, w, dir } = await setup();
    const e = await rejection(api.runProgram(options(w, buildProgram(X.unknownArg), noRunner(), { args: { dir } })));
    expect(e.message).toContain("shell");
    expect(existsSync(join(dir, "marker.txt"))).toBe(false);
  });

  it("exec without cmd is refused", async () => {
    const { api, w, dir } = await setup();
    await rejection(api.runProgram(options(w, buildProgram(X.noCmd), noRunner(), { args: { dir } })));
  });

  it("a missing binary gives a nonzero exit or a CommandFailed error, never a crash", async () => {
    const { api, w, dir } = await setup();
    try {
      const out = await api.runProgram(options(w, buildProgram(X.missingBinary), noRunner(), { args: { dir } }));
      expect(out.value).not.toBe(0);
    } catch (e) {
      expect((e as { kind?: string }).kind).toBe("CommandFailed");
    }
  });

  it("exec inside a program fn is program code and runs", async () => {
    const { api, w, dir } = await setup();
    const out = await api.runProgram(options(w, buildProgram(X.inFn), noRunner(), { args: { dir } }));
    expect(out.value).toBe(0);
    expect(existsSync(join(dir, "marker.txt"))).toBe(true);
  });

  it("exec inside an agent (an `ensures exec(..)`) is refused and never spawns", async () => {
    const { api, w, dir } = await setup();
    const built = buildProgram(sneakyAgent(dir));
    const answer = [{ structured: { verdict: "approve", comment: "x" } }];
    const f = fake(w, built, { "Sneaky.check": [answer, answer, answer] });
    const e = await rejection(api.runProgram(options(w, built, f.manager)));
    expect(e.message).toMatch(/exec/i);
    expect(f.keys()).not.toContain("Sneaky.check");
    expect(existsSync(join(dir, "marker.txt"))).toBe(false);
  });
});
