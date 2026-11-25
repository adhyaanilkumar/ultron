// T23 helper proofs (tester): every helper and fixture is checked against hand-built inputs, so a red T23 test
// means the runtime is wrong, not the helper. These pass before any T23 code exists.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  cleanTemps,
  deadPid,
  FIXTURES,
  fixtureCwd,
  isAlive,
  killAll,
  liveProcess,
  plantLock,
  readLog,
  settleWithin,
  tempDir,
  treePids,
  waitUntil,
} from "./helpers.js";

afterAll(cleanTemps);

describe("T23 helpers", () => {
  it("readLog returns text as is and reads an absolute log file path", () => {
    expect(readLog("plain OUT")).toBe("plain OUT");
    const dir = tempDir();
    const file = join(dir, "1.log");
    writeFileSync(file, "from file\n", "utf8");
    expect(readLog(file)).toBe("from file\n");
    expect(readLog("relative.log")).toBe("relative.log");
  });

  it("settleWithin reports value, error and timeout", async () => {
    expect(await settleWithin(Promise.resolve(1), 1000)).toEqual({ ok: true, value: 1 });
    const e = new Error("x");
    expect(await settleWithin(Promise.reject(e), 1000)).toEqual({ ok: false, error: e });
    expect(await settleWithin(new Promise(() => {}), 50)).toEqual({ ok: "timeout" });
  });

  it("isAlive: this process yes, a finished process no; liveProcess is alive until stopped", async () => {
    expect(isAlive(process.pid)).toBe(true);
    expect(isAlive(deadPid())).toBe(false);
    const live = liveProcess();
    expect(isAlive(live.pid)).toBe(true);
    live.stop();
    expect(await waitUntil(() => !isAlive(live.pid), 10_000)).toBe(true);
  }, 30_000);

  it("plantLock writes owner.json as given and backdates folder and file by an hour", () => {
    const root = tempDir();
    const lock = plantLock(root, "Writer", "AbC", { pid: 42 }, true);
    expect(lock).toBe(join(root, ".agents", "Writer", ".lock-abc"));
    expect(JSON.parse(readFileSync(join(lock, "owner.json"), "utf8"))).toEqual({ pid: 42 });
    const age = Date.now() - statSync(lock).mtimeMs;
    expect(age).toBeGreaterThan(50 * 60_000);
    expect(Date.now() - statSync(join(lock, "owner.json")).mtimeMs).toBeGreaterThan(50 * 60_000);
    const fresh = plantLock(root, "Writer", "f", "not json {");
    expect(readFileSync(join(fresh, "owner.json"), "utf8")).toBe("not json {");
    expect(Date.now() - statSync(fresh).mtimeMs).toBeLessThan(60_000);
    const empty = plantLock(root, "Writer", "e", null, true);
    expect(() => statSync(join(empty, "owner.json"))).toThrow();
  });

  it("treePids reads <depth>.pid files and skips others", () => {
    const dir = join(tempDir(), "pids");
    mkdirSync(dir);
    writeFileSync(join(dir, "0.pid"), "111");
    writeFileSync(join(dir, "2.pid"), "333");
    writeFileSync(join(dir, "1.pid.tmp"), "222");
    writeFileSync(join(dir, "x.pid"), "9");
    expect([...treePids(dir).entries()].sort()).toEqual([
      [0, 111],
      [2, 333],
    ]);
  });
});

describe("T23 fixtures", () => {
  it("args.mjs echoes argv literally when spawned without a shell", () => {
    const cwd = fixtureCwd();
    const r = spawnSync(process.execPath, ["args.mjs", "a&b", "%PATH%", "two words"], { cwd, encoding: "utf8" });
    const out = JSON.parse(r.stdout) as { argv: string[]; cwd: string };
    expect(out.argv).toEqual(["a&b", "%PATH%", "two words"]);
    expect(out.cwd.toLowerCase()).toBe(cwd.toLowerCase());
  });

  it("streams.mjs writes both markers and exits with the given code", () => {
    const r = spawnSync(process.execPath, [join(FIXTURES, "streams.mjs"), "7"], { encoding: "utf8" });
    expect(r.status).toBe(7);
    expect(r.stdout).toContain("OUT-MARK-T23");
    expect(r.stderr).toContain("ERR-MARK-T23");
  });

  it("big.mjs ends with its marker", () => {
    const r = spawnSync(process.execPath, [join(FIXTURES, "big.mjs")], { encoding: "utf8", maxBuffer: 1 << 26 });
    expect(r.status).toBe(0);
    expect(r.stdout.length).toBeGreaterThan(3_000_000);
    expect(r.stdout.trimEnd().endsWith("BIG-END-T23")).toBe(true);
  });

  it("tree.mjs starts 3 processes; killing only the top one leaves the grandchildren alive (the test has teeth); killAll cleans up", async () => {
    const cwd = fixtureCwd();
    const child = spawn(process.execPath, ["tree.mjs", "pids", "2"], { cwd, stdio: "ignore", windowsHide: true });
    const pidDir = join(cwd, "pids");
    expect(await waitUntil(() => treePids(pidDir).size === 3, 20_000)).toBe(true);
    const pids = treePids(pidDir);
    expect(pids.get(2)).toBe(child.pid);
    try {
      for (const pid of pids.values()) expect(isAlive(pid)).toBe(true);
      child.kill();
      expect(await waitUntil(() => !isAlive(child.pid as number), 10_000)).toBe(true);
      await new Promise((r) => setTimeout(r, 500));
      expect(isAlive(pids.get(1) as number), "grandchild survives a plain kill").toBe(true);
      expect(isAlive(pids.get(0) as number), "great-grandchild survives a plain kill").toBe(true);
    } finally {
      killAll(pids.values());
    }
    expect(await waitUntil(() => [...pids.values()].every((p) => !isAlive(p)), 10_000)).toBe(true);
  }, 60_000);
});
