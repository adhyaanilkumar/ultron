// T39 round 3 (tester, 2026-11-28): the login probe's group kill on the normal ANSWER path (developer round 3,
// e3f96bd: `killGroup` on `close`), and that a settled probe never signals its old group again (pid reuse).
// POSIX only: process groups, setsid and an sh `claude`. Developers never edit this folder.
//
// Pid reuse cannot be forced from a test, so the property is checked at its source: every process.kill the
// probe sends is recorded, and none may name the probe's group after the probe has settled.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probeClaudeLogin } from "../../../src/cli/setup.js";

const WIN = process.platform === "win32";
const T = 30_000;
const temps: string[] = [];
const started: number[] = [];

afterEach(() => {
  vi.restoreAllMocks();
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

const ANSWER = `echo '{"loggedIn":true,"authMethod":"claude.ai"}'`;

/** A fake `claude` whose body is `lines`; `$PIDS` in a line is the pid file. */
function claude(lines: string[]): { env: Record<string, string>; cwd: string; pids: () => number[] } {
  const root = mkdtempSync(join(tmpdir(), "ultron-t39-ans-"));
  temps.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const pidFile = join(root, "pids");
  const body = lines.map((l) => l.split("$PIDS").join(`'${pidFile}'`));
  writeFileSync(join(bin, "claude"), ["#!/bin/sh", ...body, ""].join("\n"), "utf8");
  chmodSync(join(bin, "claude"), 0o755);
  const pids = () => {
    if (!existsSync(pidFile)) return [];
    const list = readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number).filter(Number.isSafeInteger);
    for (const p of list) if (!started.includes(p)) started.push(p);
    return list;
  };
  return { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root }, cwd: root, pids };
}

/** Records every process.kill call (the real kill still happens). */
function recordKills(): { calls: { pid: number; sig: unknown; at: number }[] } {
  const real = process.kill.bind(process);
  const rec = { calls: [] as { pid: number; sig: unknown; at: number }[] };
  vi.spyOn(process, "kill").mockImplementation(((pid: number, sig?: string | number) => {
    rec.calls.push({ pid, sig, at: Date.now() });
    return real(pid, sig);
  }) as typeof process.kill);
  return rec;
}

describe("T39 r3: the answer path kills what the probe started, and nothing else (POSIX)", () => {
  it(
    "a claude that answers and exits, leaving a child in its group that closed its stdout: that child is dead after the answer",
    async () => {
      if (WIN) return;
      const c = claude([
        "( exec >/dev/null 2>&1 </dev/null; exec sleep 300 ) &",
        'echo "$!" > $PIDS',
        ANSWER,
        "exit 0",
      ]);
      const r = await probeClaudeLogin({ env: c.env, cwd: c.cwd, timeoutMs: 10_000 });
      expect(r.kind).toBe("exited");
      if (r.kind === "exited") expect(r.stdout).toContain('"loggedIn":true');
      const [kid] = c.pids();
      expect(kid, "the fake wrote its child's pid").toBeTypeOf("number");
      expect(await deadWithin([kid as number], 3_000), "the stray child outlived the answer").toEqual([]);
    },
    T,
  );

  it(
    "a process in a DIFFERENT group (the claude's own setsid child, and one the test started) stays alive",
    async () => {
      if (WIN) return;
      // The pause lets the background setsid really leave the group before claude answers; without it the child
      // can still be in the group at `close` and is (rightly) killed with it.
      const c = claude([
        "setsid sleep 300 >/dev/null 2>&1 </dev/null &",
        'echo "$!" > $PIDS',
        "sleep 0.5",
        ANSWER,
        "exit 0",
      ]);
      const other = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
      if (typeof other.pid === "number") started.push(other.pid);
      const r = await probeClaudeLogin({ env: c.env, cwd: c.cwd, timeoutMs: 10_000 });
      expect(r.kind).toBe("exited");
      await new Promise((res) => setTimeout(res, 500));
      const [sid] = c.pids();
      expect(sid, "the fake wrote its setsid child's pid").toBeTypeOf("number");
      expect(alive(sid as number), "a child in its own session is outside the probe's group").toBe(true);
      expect(alive(other.pid as number), "an unrelated process group").toBe(true);
    },
    T,
  );

  it(
    "[pid reuse] after an answer, nothing is ever sent to the probe's old group, and no probe listener is left to do it",
    async () => {
      if (WIN) return;
      const rec = recordKills();
      const names = ["exit", "SIGINT", "SIGTERM", "SIGHUP"] as const;
      const before = names.map((n) => process.listenerCount(n));
      const c = claude([ANSWER, "exit 0"]);
      const r = await probeClaudeLogin({ env: c.env, cwd: c.cwd, timeoutMs: 10_000 });
      expect(r.kind).toBe("exited");
      // calls are counted by position: the settle-time kill and the answer can share one millisecond
      const settled = rec.calls.length;
      const groups = new Set(rec.calls.filter((k) => k.pid < 0).map((k) => k.pid));
      expect(groups.size, "the answer path killed one group").toBe(1);
      // a later Ctrl+C or exit of ultron could only reach the old group through a probe listener: none is left
      // (emitting the real events here would also run Vitest's own exit handlers)
      expect(names.map((n) => process.listenerCount(n))).toEqual(before);
      await new Promise((res) => setTimeout(res, 500));
      const late = rec.calls.slice(settled).filter((k) => groups.has(k.pid));
      expect(late).toEqual([]);
    },
    T,
  );

  it(
    "[pid reuse] after a timeout, the later close of the killed claude sends nothing to the old group",
    async () => {
      if (WIN) return;
      const rec = recordKills();
      const c = claude(["sleep 300 &", 'echo "$!" > $PIDS', "wait"]);
      const r = await probeClaudeLogin({ env: c.env, cwd: c.cwd, timeoutMs: 1_000 });
      expect(r.kind).toBe("timeout");
      const settled = rec.calls.length; // by position, as above
      const groups = new Set(rec.calls.filter((k) => k.pid < 0).map((k) => k.pid));
      expect(groups.size, "the timeout killed one group").toBe(1);
      await new Promise((res) => setTimeout(res, 1_000));
      expect(rec.calls.slice(settled).filter((k) => groups.has(k.pid))).toEqual([]);
      expect(await deadWithin(c.pids(), 3_000)).toEqual([]);
    },
    T,
  );

  it(
    "[repeated] two probes in sequence each kill only their own group, never the earlier one's",
    async () => {
      if (WIN) return;
      const rec = recordKills();
      const first = claude([ANSWER, "exit 0"]);
      expect((await probeClaudeLogin({ env: first.env, cwd: first.cwd, timeoutMs: 10_000 })).kind).toBe("exited");
      const g1 = new Set(rec.calls.filter((k) => k.pid < 0).map((k) => k.pid));
      const mark = rec.calls.length;
      const second = claude([ANSWER, "exit 0"]);
      expect((await probeClaudeLogin({ env: second.env, cwd: second.cwd, timeoutMs: 10_000 })).kind).toBe("exited");
      const later = rec.calls.slice(mark).filter((k) => k.pid < 0);
      expect(later.length, "the second probe killed its group").toBeGreaterThan(0);
      expect(
        later.filter((k) => g1.has(k.pid)),
        "the first probe's group is never signalled again",
      ).toEqual([]);
    },
    T,
  );
});
