// T39 (tester, 2026-11-28): PRODUCT bug found in the Linux container (node:22, Docker Desktop). The login check
// (T35, src/cli/setup.ts probeClaudeLogin) kills a hung `claude` with killTree(child.pid, []), but on POSIX the
// child is spawned without `detached`, so it is not a process-group leader: the group kill fails, the empty
// snapshot names no other pid, and only `claude` itself dies. A child it started (here `sleep`) outlives ultron.
// T35 verify "[nested] a hung claude that started a child" fails on Linux for the same reason; this file pins it
// with an sh `claude` so it runs on Linux and macOS. Windows uses taskkill /T (T35 covers it).
// Developers never edit this folder.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeClaudeLogin } from "../../../src/cli/setup.js";

const WIN = process.platform === "win32";
const temps: string[] = [];
const started: number[] = [];

afterEach(() => {
  for (const pid of started.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // gone
    }
  }
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function deadWithin(pids: number[], ms: number): Promise<number[]> {
  const end = Date.now() + ms;
  for (;;) {
    const live = pids.filter(alive);
    if (live.length === 0 || Date.now() > end) return live;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** A `claude` (sh) that starts `sleep` in the background, writes both pids, and never answers. */
function hungClaude(): { env: Record<string, string>; cwd: string; pids: () => number[] } {
  const root = mkdtempSync(join(tmpdir(), "ultron-t39-"));
  temps.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const pidFile = join(root, "pids");
  const script = ["#!/bin/sh", "sleep 300 &", `echo "$$ $!" > '${pidFile}'`, "wait", ""].join("\n");
  writeFileSync(join(bin, "claude"), script, "utf8");
  chmodSync(join(bin, "claude"), 0o755);
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: root };
  const pids = () => {
    if (!existsSync(pidFile)) return [];
    const list = readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number).filter(Number.isSafeInteger);
    for (const p of list) if (!started.includes(p)) started.push(p);
    return list;
  };
  return { env, cwd: root, pids };
}

describe("T39: the login check kills a hung claude's whole tree on POSIX", () => {
  it("a hung claude that started a child: timeout, then the claude and its child are both dead", async () => {
    if (WIN) return;
    const c = hungClaude();
    const r = await probeClaudeLogin({ env: c.env, cwd: c.cwd, timeoutMs: 1_500 });
    expect(r.kind).toBe("timeout");
    const pids = c.pids();
    expect(pids.length, "the fake claude wrote its pid and its child's").toBe(2);
    expect(await deadWithin(pids, 3_000), "nothing the login check started is alive").toEqual([]);
  }, 30_000);
});
