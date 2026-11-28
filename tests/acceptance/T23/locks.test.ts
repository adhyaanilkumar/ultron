// T23 acceptance (tester, round 0, red first): stale `.lock-<id>` folders (tasks.md T23 criterion 2; T09 plan
// "a process killed while holding .lock-<id> leaves that id refused"). A lock whose owner process is gone is
// reclaimed by `new`; a lock held by a live process still raises `exists`. Lock format: README.md.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ClassIR } from "../../../src/compiler/index.js";
import type { SessionCall, SessionResult, SessionRunner } from "../../../src/session/index.js";
import { type Program, program } from "../T10/helpers.js";
import {
  cleanTemps,
  codeOf,
  deadPid,
  isAlive,
  liveProcess,
  loadObjectsModule,
  lockNames,
  plantLock,
  tempDir,
} from "./helpers.js";

interface ObjectRef {
  class: string;
  id: string;
  dir: string;
  sessionId: string | null;
}
interface ObjectsApi {
  newObject(o: {
    root: string;
    classIr: ClassIR;
    args: Record<string, unknown>;
    id?: string;
    runner: SessionRunner;
  }): Promise<ObjectRef>;
}

let objects: ObjectsApi;
let prog: Program;
beforeAll(async () => {
  objects = (await loadObjectsModule()) as unknown as ObjectsApi;
  prog = program();
});
const stops: (() => void)[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
});
afterAll(cleanTemps);

class OkRunner implements SessionRunner {
  n = 0;
  async call(_c: SessionCall): Promise<SessionResult> {
    this.n++;
    return { sessionId: `s-${this.n}`, subtype: "success", errors: [], costUsd: 0, turns: 1 };
  }
}

function writer(): ClassIR {
  const ir = prog.classes.Writer;
  if (!ir) throw new Error("no Writer");
  return ir;
}
const mk = (root: string, id: string) =>
  objects.newObject({ root, classIr: writer(), args: { tone: "plain" }, id, runner: new OkRunner() });

async function refusedWithLock(p: Promise<ObjectRef>, lockName: string): Promise<void> {
  const err = await p.then(
    (r) => expect.fail(`expected exists, but new made ${r.dir}`),
    (e: unknown) => e,
  );
  expect(codeOf(err), String((err as Error)?.message)).toBe("exists");
  expect(String((err as Error).message)).toContain(lockName);
}

async function reclaimed(root: string, id: string): Promise<void> {
  const classDir = join(root, ".agents", "Writer");
  const ref = await mk(root, id);
  expect(ref.id).toBe(id);
  expect(existsSync(join(ref.dir, "object.json"))).toBe(true);
  expect(lockNames(classDir), "the stale lock is gone after new").toEqual([]);
}

describe("T23 locks: the owner's process is gone", () => {
  it("a lock whose recorded pid is dead is reclaimed by new, even when just created", async () => {
    const root = tempDir();
    const pid = deadPid();
    plantLock(root, "Writer", "w", { pid, createdAt: new Date().toISOString() });
    await reclaimed(root, "w");
  });

  it("an hour-old lock with a dead pid is reclaimed; the id is matched ignoring case", async () => {
    const root = tempDir();
    plantLock(root, "Writer", "mixed", { pid: deadPid(), createdAt: new Date().toISOString() }, true);
    await reclaimed(root, "MiXeD");
  });

  it("8 concurrent new calls racing on one stale lock make exactly one object and leave no lock", async () => {
    const root = tempDir();
    plantLock(root, "Writer", "race", { pid: deadPid(), createdAt: new Date().toISOString() });
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => mk(root, i % 2 ? "race" : "RACE")));
    const ok = results.filter((r) => r.status === "fulfilled");
    const bad = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(ok.length).toBe(1);
    for (const r of bad) expect(codeOf(r.reason), String(r.reason)).toBe("exists");
    const classDir = join(root, ".agents", "Writer");
    expect(lockNames(classDir)).toEqual([]);
    expect(readdirSync(classDir).filter((n) => n.toLowerCase() === "race").length).toBe(1);
  });
});

describe("T23 locks: the owner is alive", () => {
  it("a lock held by a live unrelated process still raises exists, and stays in place", async () => {
    const root = tempDir();
    const live = liveProcess();
    stops.push(live.stop);
    expect(isAlive(live.pid)).toBe(true);
    const lock = plantLock(root, "Writer", "held", { pid: live.pid, createdAt: new Date().toISOString() }, true);
    await refusedWithLock(mk(root, "held"), ".lock-held");
    expect(existsSync(lock)).toBe(true);
    expect(JSON.parse(readFileSync(join(lock, "owner.json"), "utf8")).pid).toBe(live.pid);
  });

  it("pid reuse (fail closed): a lock naming this test's own live pid raises exists, even when an hour old", async () => {
    // A recorded pid that now belongs to another live process cannot be told apart in V0, so it holds the lock.
    const root = tempDir();
    plantLock(root, "Writer", "mine", { pid: process.pid, createdAt: new Date(0).toISOString() }, true);
    await refusedWithLock(mk(root, "mine"), ".lock-mine");
  });

  it("once the live holder exits, the same lock is reclaimed", async () => {
    const root = tempDir();
    const live = liveProcess();
    plantLock(root, "Writer", "later", { pid: live.pid, createdAt: new Date().toISOString() });
    await refusedWithLock(mk(root, "later"), ".lock-later");
    live.stop();
    await new Promise<void>((r) => live.child.once("exit", () => r()));
    await reclaimed(root, "later");
  });
});

describe("T23 locks: no usable pid (missing, garbage)", () => {
  const cases: [string, unknown][] = [
    ["no owner.json (a T09-era empty lock)", null],
    ["owner.json that is not JSON", "not json {"],
    ["owner.json without a pid", { createdAt: "2026-11-25T00:00:00Z" }],
    ["a string pid", { pid: "123" }],
    ["pid 0", { pid: 0 }],
    ["a negative pid", { pid: -4 }],
    ["a fractional pid", { pid: 12.5 }],
    ["a JSON array", "[1, 2]"],
  ];

  for (const [label, owner] of cases) {
    it(`${label}: a fresh lock raises exists (its owner may still be writing owner.json)`, async () => {
      const root = tempDir();
      plantLock(root, "Writer", "g", owner, false);
      await refusedWithLock(mk(root, "g"), ".lock-g");
    });

    it(`${label}: an hour-old lock is stale and reclaimed`, async () => {
      const root = tempDir();
      plantLock(root, "Writer", "g", owner, true);
      await reclaimed(root, "g");
    });
  }
});

describe("T23 locks: new still cleans up", () => {
  it("reclaiming one id leaves other ids' live locks alone", async () => {
    const root = tempDir();
    const live = liveProcess();
    stops.push(live.stop);
    plantLock(root, "Writer", "stale", { pid: deadPid() });
    plantLock(root, "Writer", "busy", { pid: live.pid });
    const ref = await mk(root, "stale");
    expect(existsSync(join(ref.dir, "object.json"))).toBe(true);
    expect(lockNames(join(root, ".agents", "Writer"))).toEqual([".lock-busy"]);
    await refusedWithLock(mk(root, "busy"), ".lock-busy");
  });
});
