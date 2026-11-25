// T26 round 1 verification (tester). Checks what the guard and the stability check do not:
// - no test file left out: the Vitest projects split tests/**/*.test.ts with no file dropped or run twice;
// - the groups are what the developer says (process files one at a time and first, the T26 load check last);
// - the new cleanup and wait helpers are bounded (they can slow a test down, never hang it or rerun it);
// - a hung child Vitest run (the 0xC0000142 case) is killed at its bound, with its process tree.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { listTree, PROCESS_HEAVY, REPO, runVitest } from "./helpers.js";

const inChild = process.env.T26_CHILD === "1";

const temps: string[] = [];
const pids: number[] = [];
afterAll(() => {
  for (const p of pids)
    try {
      process.kill(p);
    } catch {
      // already gone
    }
  for (const t of temps) rmSync(t, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface ProjectConfig {
  test: {
    name: string;
    include?: string[];
    exclude?: string[];
    fileParallelism?: boolean;
    maxWorkers?: number;
    sequence?: { groupOrder?: number };
  };
}

async function projects(): Promise<ProjectConfig[]> {
  const mod = (await import("../../../vitest.config.js")) as { default: { test?: { projects?: ProjectConfig[] } } };
  return mod.default.test?.projects ?? [];
}

describe.skipIf(inChild)("T26 round 1: every test file still runs, exactly once", () => {
  it("vitest list puts each tests/**/*.test.ts file in exactly one project", () => {
    const r = spawnSync(
      process.execPath,
      [join(REPO, "node_modules", "vitest", "vitest.mjs"), "list", "--filesOnly", "--json"],
      { cwd: REPO, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, T26_CHILD: "1" } },
    );
    expect(r.status, r.stderr.slice(-2000)).toBe(0);
    const listed = JSON.parse(r.stdout.slice(r.stdout.indexOf("["))) as Array<{ file: string; projectName?: string }>;
    const rel = (f: string) => f.replace(/\\/g, "/").replace(`${REPO.replace(/\\/g, "/")}/`, "");
    const seen = new Map<string, string[]>();
    for (const e of listed) seen.set(rel(e.file), [...(seen.get(rel(e.file)) ?? []), e.projectName ?? ""]);
    const all = listTree(REPO, "tests").filter((f) => f.endsWith(".test.ts"));
    expect(all.length).toBeGreaterThan(160);
    expect(
      all.filter((f) => !seen.has(f)),
      "test files no project runs",
    ).toEqual([]);
    expect(
      [...seen].filter(([, p]) => p.length > 1).map(([f, p]) => `${f}: ${p.join(",")}`),
      "files run twice",
    ).toEqual([]);
    for (const f of PROCESS_HEAVY) expect(seen.get(f), f).toEqual(["process"]);
    expect(seen.get("tests/acceptance/T26/stability.test.ts")).toEqual(["load"]);
  }, 120_000);

  it("process files run at most 2 at a time and first; the T26 load check runs last", async () => {
    const ps = await projects();
    const by = new Map(ps.map((p) => [p.test.name, p.test]));
    expect([...by.keys()].sort()).toEqual(["default", "load", "process"]);
    // Round 2 (owner-approved): at most 2 process files at a time (fileParallelism false, or maxWorkers <= 2).
    const proc = by.get("process");
    expect(proc?.fileParallelism === false || (proc?.maxWorkers ?? Number.POSITIVE_INFINITY) <= 2).toBe(true);
    const order = (n: string) => by.get(n)?.sequence?.groupOrder ?? Number.NaN;
    expect(order("process")).toBeLessThan(order("default"));
    expect(order("default")).toBeLessThan(order("load"));
  });
});

describe.skipIf(inChild)("T26 round 1: the new helpers are bounded", () => {
  it("removeDir returns within a few seconds, without throwing, on a folder a live process holds", async () => {
    const { removeDir } = await import("../../support/processes.js");
    const dir = mkdtempSync(join(tmpdir(), "ultron t26 held "));
    temps.push(dir);
    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: dir, stdio: "ignore" });
    if (holder.pid) pids.push(holder.pid);
    await new Promise<void>((r) => holder.once("spawn", () => r()));
    const t0 = Date.now();
    expect(() => removeDir(dir)).not.toThrow();
    expect(Date.now() - t0).toBeLessThan(5_000);
    holder.kill();
  }, 30_000);

  it("firstDefined gives up at its bound and returns undefined (the caller's assertion then fails)", async () => {
    const { firstDefined } = await import("../../support/processes.js");
    let calls = 0;
    const t0 = Date.now();
    const v = await firstDefined(() => {
      calls++;
      return undefined;
    }, 600);
    expect(v).toBeUndefined();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(600);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(calls).toBeGreaterThan(1);
  });

  it("whenSpawned rejects for a command that cannot start (no hang)", async () => {
    const { whenSpawned } = await import("../../support/processes.js");
    const child = spawn(join(tmpdir(), "ultron-t26-no-such-program.exe"), [], { stdio: "ignore" });
    await expect(whenSpawned(child)).rejects.toThrow();
  });
});

describe.skipIf(inChild)("T26 round 1: a hung child run is bounded", () => {
  it("a child Vitest run that never ends is killed at its bound, with its grandchild, and reported", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ultron-t26-hang-"));
    temps.push(dir);
    const pidFile = join(dir, "grandchild.pid");
    process.env.ULTRON_T26_HANG_PIDFILE = pidFile;
    const t0 = Date.now();
    const r = await runVitest(["--root", "tests/fixtures/t26/hang"], 15_000);
    delete process.env.ULTRON_T26_HANG_PIDFILE;
    expect(Date.now() - t0, "settled near its 15 s bound").toBeLessThan(40_000);
    expect(r.exitCode).not.toBe(0);
    expect(r.failures.join("\n")).toMatch(/killed after 15000 ms/);
    expect(existsSync(pidFile), "the hung test really started its grandchild").toBe(true);
    const g = Number(readFileSync(pidFile, "utf8"));
    pids.push(g);
    const end = Date.now() + 10_000;
    while (alive(g) && Date.now() < end) await new Promise((res) => setTimeout(res, 200));
    expect(alive(g), "grandchild of the hung run").toBe(false);
  }, 90_000);
});
