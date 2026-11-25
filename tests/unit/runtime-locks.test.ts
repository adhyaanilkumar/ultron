// T23 developer unit tests: stale `.lock-<id>` reclaim in newObject (plan.md Stale locks).
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type ClassIR, compile } from "../../src/compiler/index.js";
import { parseString } from "../../src/language/parse.js";
import { LOCK_GRACE_MS, lockIsStale, newObject, ObjectError, type ObjectRef } from "../../src/runtime/objects.js";
import type { SessionCall, SessionRunner } from "../../src/session/index.js";

function one(source: string): ClassIR {
  const { ast, diagnostics } = parseString(source, "locks.vis");
  expect(diagnostics).toEqual([]);
  const c = compile(ast, { package: "unit" }).classes[0];
  if (!c) throw new Error("no class");
  return c;
}
const A = one(`agent A {
  model: "haiku"
  tools: ["Read"]
  constructor(name: text) """Hello {{name}}"""
}`);

const temps: string[] = [];
function root(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t23 locks ")));
  temps.push(d);
  return d;
}
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});
const old = (p: string) => {
  const t = new Date(Date.now() - 2 * LOCK_GRACE_MS);
  utimesSync(p, t, t);
};

describe("lock owner.json", () => {
  it("the lock is released before the constructor session runs, and nothing dotted is left", async () => {
    const r = root();
    let seen: unknown;
    const runner: SessionRunner = {
      call: async (c: SessionCall) => {
        const lock = join(c.objectDir, "..", ".lock-own");
        seen = existsSync(lock) ? JSON.parse(readFileSync(join(lock, "owner.json"), "utf8")) : "no lock";
        return { sessionId: "s", subtype: "success", errors: [], costUsd: 0, turns: 1 };
      },
    };
    await newObject({ root: r, classIr: A, args: { name: "x" }, id: "Own", runner });
    // The constructor runs after claim() released the lock, so only the claim step holds it.
    expect(seen).toBe("no lock");
    expect(readdirSync(join(r, ".agents", "A")).filter((n) => n.startsWith("."))).toEqual([]);
  });

  it("the grace period is at most 10 minutes", () => {
    expect(LOCK_GRACE_MS).toBeGreaterThan(0);
    expect(LOCK_GRACE_MS).toBeLessThanOrEqual(10 * 60_000);
  });
});

describe("lockIsStale", () => {
  function lock(owner: string | null, aged: boolean): string {
    const d = join(root(), ".lock-x");
    mkdirSync(d);
    if (owner !== null) writeFileSync(join(d, "owner.json"), owner);
    if (aged) {
      if (owner !== null) old(join(d, "owner.json"));
      old(d);
    }
    return d;
  }

  it("live pid: never stale, even when old", async () => {
    expect(await lockIsStale(lock(JSON.stringify({ pid: process.pid }), true))).toBe(false);
  });

  it("garbage pid: stale only after the grace period", async () => {
    for (const owner of [null, "{", "[]", '{"pid":0}', '{"pid":1.5}', '{"pid":"7"}']) {
      expect(await lockIsStale(lock(owner, false)), String(owner)).toBe(false);
      expect(await lockIsStale(lock(owner, true)), String(owner)).toBe(true);
    }
  });

  it("an old folder with a fresh owner.json is not stale (grace needs both)", async () => {
    const d = lock("{", false);
    old(d);
    expect(await lockIsStale(d)).toBe(false);
  });

  it("a missing lock folder is not stale (nothing to reclaim)", async () => {
    expect(await lockIsStale(join(root(), ".lock-gone"))).toBe(false);
  });
});

describe("reclaim mutex", () => {
  const runner: SessionRunner = {
    call: async () => ({ sessionId: "s", subtype: "success", errors: [], costUsd: 0, turns: 1 }),
  };
  const mk = (r: string, id: string): Promise<ObjectRef> =>
    newObject({ root: r, classIr: A, args: { name: "x" }, id, runner });

  it("a fresh .reclaim-<id> left by another caller gives exists and is left alone", async () => {
    const r = root();
    const cls = join(r, ".agents", "A");
    mkdirSync(join(cls, ".lock-m"), { recursive: true });
    old(join(cls, ".lock-m"));
    mkdirSync(join(cls, ".reclaim-m"));
    const e = await mk(r, "m").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ObjectError);
    expect((e as ObjectError).code).toBe("exists");
    expect(existsSync(join(cls, ".reclaim-m"))).toBe(true);
  });

  it("an old .reclaim-<id> (crashed reclaimer) is cleared; the retry reclaims the stale lock", async () => {
    const r = root();
    const cls = join(r, ".agents", "A");
    mkdirSync(join(cls, ".lock-n"), { recursive: true });
    old(join(cls, ".lock-n"));
    mkdirSync(join(cls, ".reclaim-n"));
    old(join(cls, ".reclaim-n"));
    const first = await mk(r, "n").catch((x: unknown) => x);
    expect((first as ObjectError).code).toBe("exists");
    const ref = await mk(r, "n");
    expect(existsSync(join(ref.dir, "object.json"))).toBe(true);
    expect(readdirSync(cls).filter((n) => n.startsWith("."))).toEqual([]);
  });

  it("an object dir named like the mutex cannot exist (ids never start with a dot)", async () => {
    const r = root();
    const e = await mk(r, ".reclaim-x").catch((x: unknown) => x);
    expect((e as ObjectError).code).toBe("bad-id");
  });
});
