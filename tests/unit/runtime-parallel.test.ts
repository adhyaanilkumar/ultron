// T13 developer unit tests: the parallel-for helpers (spec 4.1). No sleeps: work is held on promises.
import { describe, expect, it } from "vitest";
import { checkMax, currentFrame, DEFAULT_MAX, runInFrame, runParallel, TurnLock } from "../../src/runtime/parallel.js";

const turn = () => new Promise<void>((r) => setImmediate(r));
async function flush(n = 50) {
  for (let i = 0; i < n; i++) await turn();
}

describe("checkMax", () => {
  it("defaults to 3 and accepts safe whole numbers >= 1", () => {
    expect(DEFAULT_MAX).toBe(3);
    expect(checkMax(undefined)).toBe(3);
    expect(checkMax(1)).toBe(1);
    expect(checkMax(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1e20, "3", null])("refuses %s naming max", (v) => {
    let err: unknown;
    try {
      checkMax(v);
    } catch (e) {
      err = e;
    }
    expect((err as { kind?: string }).kind).toBe("ProgramError");
    expect((err as Error).message).toMatch(/max/);
  });
});

describe("runParallel", () => {
  it("runs at most max at once, in index order, and reports every outcome", async () => {
    const gates = new Map<number, () => void>();
    const started: number[] = [];
    let inFlight = 0;
    let high = 0;
    const p = runParallel(5, 2, async (i) => {
      started.push(i);
      inFlight++;
      high = Math.max(high, inFlight);
      await new Promise<void>((r) => gates.set(i, r));
      inFlight--;
      if (i === 3) throw new Error("three");
      return i * 10;
    });
    await flush();
    expect(started).toEqual([0, 1]);
    gates.get(1)?.();
    await flush();
    expect(started).toEqual([0, 1, 2]);
    for (const i of [0, 2, 3, 4]) {
      await flush();
      gates.get(i)?.();
    }
    const out = await p;
    expect(high).toBe(2);
    expect(out.map((o) => (o?.ok ? o.value : ((o as { error: Error }).error as Error).message))).toEqual([
      0,
      10,
      20,
      "three",
      40,
    ]);
  });

  it("an empty list runs nothing; a huge max makes only n workers", async () => {
    expect(await runParallel(0, 3, async () => 1)).toEqual([]);
    const out = await runParallel(2, Number.MAX_SAFE_INTEGER, async (i) => i);
    expect(out).toEqual([
      { ok: true, value: 0 },
      { ok: true, value: 1 },
    ]);
  });
});

describe("frames", () => {
  it("each frame keeps its own iteration path across awaits", async () => {
    const seen: unknown[] = [];
    await Promise.all(
      [0, 1].map((i) =>
        runInFrame({ iteration: [i], depth: 0 }, async () => {
          await flush(3);
          seen.push(currentFrame().iteration);
        }),
      ),
    );
    expect(seen.sort()).toEqual([[0], [1]]);
  });
});

describe("TurnLock", () => {
  it("one holder per key at a time, FIFO; other keys are free", async () => {
    const lock = new TurnLock();
    const order: string[] = [];
    const r1 = await lock.acquire("a");
    const p2 = lock.acquire("a").then((r) => {
      order.push("a2");
      return r;
    });
    const p3 = lock.acquire("a").then((r) => {
      order.push("a3");
      return r;
    });
    const rb = await lock.acquire("b");
    rb();
    await flush();
    expect(order).toEqual([]);
    r1();
    const r2 = await p2;
    await flush();
    expect(order).toEqual(["a2"]);
    r2();
    (await p3)();
    expect(order).toEqual(["a2", "a3"]);
  });
});

describe("runParallel stop", () => {
  it("after an error that stops the loop, no more items start; running ones finish", async () => {
    const started: number[] = [];
    const out = await runParallel(
      5,
      2,
      async (i) => {
        started.push(i);
        await turn();
        if (i === 0) throw Object.assign(new Error("limit"), { kind: "UsageLimit" });
        return i;
      },
      (e) => (e as { kind?: string }).kind === "UsageLimit",
    );
    expect(started).toEqual([0, 1]);
    expect(out[1]).toEqual({ ok: true, value: 1 });
    expect(out[0]?.ok).toBe(false);
    expect(out.length).toBe(5);
  });
});

describe("runParallel run-wide halt", () => {
  it("checks halted() before every start; running items finish", async () => {
    let halt = false;
    const started: number[] = [];
    const out = await runParallel(
      4,
      1,
      async (i) => {
        started.push(i);
        if (i === 1) halt = true;
        return i;
      },
      undefined,
      () => halt,
    );
    expect(started).toEqual([0, 1]);
    expect(out[1]).toEqual({ ok: true, value: 1 });
    expect(out[2]).toBeUndefined();
  });
});
