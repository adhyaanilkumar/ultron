// T25 item 5 (spec decision 41): lock `owner.json` records the owner's process start time and host. A reused
// pid (same pid, different start time) no longer holds a lock. A lock from another host fails closed: it is
// never reclaimed by pid alone. Tester-written (round 0), red first. Developers never edit this folder.
import { existsSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ClassIR } from "../../../src/compiler/index.js";
import type { SessionCall, SessionResult, SessionRunner } from "../../../src/session/index.js";
import { firstDefined, whenSpawned } from "../../support/processes.js";
import { type Program, program } from "../T10/helpers.js";
import { cleanTemps, codeOf, deadPid, liveProcess, loadObjectsModule, plantLock, tempDir } from "../T23/helpers.js";
import { exported, osStartTime } from "./helpers.js";

interface ObjectRef {
  class: string;
  id: string;
  dir: string;
}
interface LockOwner {
  pid: number;
  createdAt: string;
  startedAt: string;
  host: string;
}
type StartTime = (pid: number) => Promise<number | undefined>;

let newObject: (o: {
  root: string;
  classIr: ClassIR;
  args: Record<string, unknown>;
  id?: string;
  runner: SessionRunner;
}) => Promise<ObjectRef>;
let prog: Program;
beforeAll(async () => {
  newObject = (await loadObjectsModule()).newObject as typeof newObject;
  prog = program();
});
const stops: (() => void)[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
});
afterAll(cleanTemps);

const HOUR = 60 * 60_000;
const OTHER_HOST = "t25-some-other-host";

class OkRunner implements SessionRunner {
  async call(_c: SessionCall): Promise<SessionResult> {
    return { sessionId: "s-1", subtype: "success", errors: [], costUsd: 0, turns: 1 };
  }
}
const mk = (root: string, id: string) =>
  newObject({ root, classIr: prog.classes.Writer as ClassIR, args: { tone: "plain" }, id, runner: new OkRunner() });

async function refused(root: string, id: string): Promise<void> {
  const err = await mk(root, id).then(
    (r) => expect.fail(`expected exists, but new made ${r.dir} (the lock was reclaimed)`),
    (e: unknown) => e,
  );
  expect(codeOf(err), String((err as Error)?.message)).toBe("exists");
  expect(existsSync(join(root, ".agents", "Writer", `.lock-${id}`)), "the lock stays in place").toBe(true);
}

async function reclaimed(root: string, id: string): Promise<void> {
  const ref = await mk(root, id);
  expect(ref.id).toBe(id);
  const classDir = join(root, ".agents", "Writer");
  expect(readdirSync(classDir).filter((n) => n.startsWith(".lock-"))).toEqual([]);
}

const iso = (ms: number) => new Date(ms).toISOString();

describe("T25 process start time and the lock owner record (decision 41)", () => {
  it("processStartTime(pid) matches the OS start time; a dead pid gives undefined", async () => {
    const startTime = await exported<StartTime>("processStartTime", "src", "runtime", "objects.ts");
    const own = await startTime(process.pid);
    expect(typeof own).toBe("number");
    expect(Math.abs((own ?? 0) - (osStartTime(process.pid) ?? 0))).toBeLessThan(2000);
    const live = liveProcess();
    stops.push(live.stop);
    await new Promise((r) => setTimeout(r, 300));
    const t = await startTime(live.pid);
    expect(Math.abs((t ?? 0) - (osStartTime(live.pid) ?? 0))).toBeLessThan(2000);
    expect(await startTime(deadPid())).toBeUndefined();
  }, 30_000);

  it("lockOwner() is what new writes to owner.json: pid, createdAt, startedAt (ISO), host", async () => {
    const lockOwner = await exported<() => Promise<LockOwner>>("lockOwner", "src", "runtime", "objects.ts");
    const o = await lockOwner();
    expect(o.pid).toBe(process.pid);
    expect(o.host).toBe(hostname());
    expect(Number.isFinite(Date.parse(o.createdAt))).toBe(true);
    const started = Date.parse(o.startedAt);
    expect(Number.isFinite(started)).toBe(true);
    expect(Math.abs(started - (osStartTime(process.pid) ?? 0))).toBeLessThan(2000);
  }, 30_000);
});

describe("T25 locks: a reused pid does not hold a lock (decision 41)", () => {
  it("this process's pid with its real start time and host still holds the lock (exists)", async () => {
    const root = tempDir();
    const lockOwner = await exported<() => Promise<LockOwner>>("lockOwner", "src", "runtime", "objects.ts");
    plantLock(root, "Writer", "mine", await lockOwner());
    await refused(root, "mine");
  }, 30_000);

  it("same pid (this process), start time an hour off: a reused pid, so the lock is reclaimed at once", async () => {
    const root = tempDir();
    const real = osStartTime(process.pid) ?? Date.now();
    plantLock(root, "Writer", "reused", {
      pid: process.pid,
      createdAt: iso(Date.now()),
      startedAt: iso(real - HOUR),
      host: hostname(),
    });
    await reclaimed(root, "reused");
  }, 30_000);

  it("a live unrelated process: right start time holds the lock; a different start time is reclaimed", async () => {
    const live = liveProcess();
    stops.push(live.stop);
    // T26: wait for the OS to confirm the spawn (a signal, not a fixed 300 ms sleep), then read the start time;
    // a CIM query on a busy machine can come back empty, so it is read again until it answers (bounded, 15 s).
    await whenSpawned(live.child);
    const real = await firstDefined(() => osStartTime(live.pid), 15_000);
    expect(real).toBeDefined();
    const rootA = tempDir();
    plantLock(rootA, "Writer", "held", {
      pid: live.pid,
      createdAt: iso(Date.now()),
      startedAt: iso(real ?? 0),
      host: hostname(),
    });
    await refused(rootA, "held");
    const rootB = tempDir();
    plantLock(rootB, "Writer", "stolen", {
      pid: live.pid,
      createdAt: iso(Date.now()),
      startedAt: iso((real ?? 0) - HOUR),
      host: hostname(),
    });
    await reclaimed(rootB, "stolen");
  }, 30_000);

  it("a dead pid with the new fields is still reclaimed (T23 rule kept)", async () => {
    const root = tempDir();
    plantLock(root, "Writer", "gone", {
      pid: deadPid(),
      createdAt: iso(Date.now()),
      startedAt: iso(Date.now() - 1000),
      host: hostname(),
    });
    await reclaimed(root, "gone");
  });

  it("fail closed: a live pid with an unreadable startedAt holds the lock", async () => {
    const root = tempDir();
    plantLock(root, "Writer", "garbled", {
      pid: process.pid,
      createdAt: iso(Date.now()),
      startedAt: "not a time",
      host: hostname(),
    });
    await refused(root, "garbled");
  });
});

describe("T25 locks: another host's lock fails closed (decision 41)", () => {
  it("a dead pid on another host is not reclaimed: that pid means nothing here", async () => {
    const root = tempDir();
    plantLock(root, "Writer", "remote", {
      pid: deadPid(),
      createdAt: iso(Date.now()),
      startedAt: iso(Date.now() - 1000),
      host: OTHER_HOST,
    });
    await refused(root, "remote");
  });

  it("a live local pid with a different start time on another host is not reclaimed either", async () => {
    const root = tempDir();
    plantLock(root, "Writer", "remote2", {
      pid: process.pid,
      createdAt: iso(Date.now()),
      startedAt: iso(Date.now() - 5 * HOUR),
      host: OTHER_HOST,
    });
    await refused(root, "remote2");
  });
});
