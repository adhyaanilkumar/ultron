// Wave 6 integration 1: program `exec` (T11) runs through T23's runner (`splitCommand` + `runCommand`, or the
// same executable resolution and .cmd quoting), keeping T11's exec contract: a log file under
// `<runDir>/exec/`, `{exitCode, log, durationMs}`, the timeout format, and a nonzero exit on timeout.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildProgram,
  loadInterpreter,
  makeWorld,
  noRunner,
  options,
  readLog,
  type World,
  writeScripts,
} from "../T11/helpers.js";
import { EXEC_ARG, plantFakeNode, writeParent } from "./helpers.js";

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

async function runExec(cmd: string, timeout = "60s") {
  const api = await loadInterpreter();
  world ??= makeWorld();
  const dir = join(world.workspace, "scripts");
  writeScripts(dir);
  const w = world;
  const promise = api.runProgram(options(w, buildProgram(EXEC_ARG), noRunner(), { args: { dir, cmd, timeout } }));
  return { promise, dir, w };
}

describe("wave 6: program exec uses T23's command runner", () => {
  it('quoted args stay grouped: node args.cjs "a b" c gives ["a b","c"]', async () => {
    const { promise, w } = await runExec('node args.cjs "a b" c');
    const r = (await promise).value as ExecResult;
    expect(r.exitCode).toBe(0);
    const log = readLog(r.log);
    expect(dirname(log.path)).toBe(join(w.runDir, "exec"));
    expect(log.text).toContain('["a b","c"]');
  });

  it("npm --version (a .cmd shim on Windows) runs and prints a version", async () => {
    const { promise } = await runExec("npm --version");
    const r = (await promise).value as ExecResult;
    expect(r.exitCode).toBe(0);
    expect(readLog(r.log).text).toMatch(/\d+\.\d+\.\d+/);
  }, 60_000);

  it("npm test & node marker.cjs is refused before spawning: nothing after & runs", async () => {
    const { promise, dir } = await runExec("npm test & node marker.cjs");
    try {
      const r = (await promise).value as ExecResult;
      expect(r.exitCode).not.toBe(0);
      expect(readLog(r.log).text).toContain("&");
    } catch (e) {
      expect((e as { kind?: string }).kind).toBe("CommandFailed");
    }
    expect(existsSync(join(dir, "marker.txt"))).toBe(false);
  }, 60_000);

  it("a node.bat or node.exe planted in the cwd never runs for bare `node`: PATH node does", async () => {
    world = makeWorld();
    const dir = join(world.workspace, "scripts");
    writeScripts(dir);
    plantFakeNode(dir);
    const api = await loadInterpreter();
    const out = await api.runProgram(
      options(world, buildProgram(EXEC_ARG), noRunner(), { args: { dir, cmd: "node args.cjs x", timeout: "60s" } }),
    );
    const r = out.value as ExecResult;
    expect(r.exitCode).toBe(0);
    expect(readLog(r.log).text).toContain('["x"]');
    expect(existsSync(join(dir, "bat-ran.txt"))).toBe(false);
  });

  it("the timeout kills the whole process tree (no orphan grandchild) and gives a nonzero exit", async () => {
    world = makeWorld();
    const dir = join(world.workspace, "scripts");
    writeScripts(dir);
    writeParent(dir);
    const api = await loadInterpreter();
    const started = Date.now();
    const out = await api.runProgram(
      options(world, buildProgram(EXEC_ARG), noRunner(), { args: { dir, cmd: "node parent.cjs", timeout: "1s" } }),
    );
    expect(Date.now() - started).toBeLessThan(8000);
    const r = out.value as ExecResult;
    expect(r.exitCode).not.toBe(0);
    readLog(r.log);
    await new Promise((res) => setTimeout(res, 4000));
    expect(existsSync(join(dir, "late.txt"))).toBe(false);
  }, 30_000);

  it("T11 contract kept: exit code and stdout+stderr in the log file", async () => {
    const { promise, w } = await runExec("node fail.cjs");
    const r = (await promise).value as ExecResult;
    expect(r.exitCode).toBe(3);
    const log = readLog(r.log);
    expect(dirname(log.path)).toBe(join(w.runDir, "exec"));
    expect(log.text).toContain("OUT-LINE");
    expect(log.text).toContain("ERR-LINE");
  });

  it("T11 contract kept: a bad timeout format is refused before spawning", async () => {
    const { promise, dir } = await runExec("node marker.cjs", "1 minute");
    await expect(promise).rejects.toThrow(/timeout/);
    expect(existsSync(join(dir, "marker.txt"))).toBe(false);
  });
});
