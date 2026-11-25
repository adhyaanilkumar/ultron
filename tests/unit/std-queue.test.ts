// T14 round 2 developer unit tests: one question at a time per input stream (gates inside `parallel for`).
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { QueueAborted, QueueDrained, questionQueue } from "../../src/std/queue.js";

describe("questionQueue", () => {
  it("is one queue per stream", () => {
    const s = new PassThrough();
    expect(questionQueue(s)).toBe(questionQueue(s));
    expect(questionQueue(new PassThrough())).not.toBe(questionQueue(s));
  });

  it("grants turns in FIFO order, one at a time", async () => {
    const q = questionQueue(new PassThrough());
    const order: string[] = [];
    await q.acquire();
    const b = q.acquire().then(() => order.push("b"));
    const c = q.acquire().then(() => order.push("c"));
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual([]);
    q.release(false);
    await b;
    expect(order).toEqual(["b"]);
    q.release(false);
    await c;
    expect(order).toEqual(["b", "c"]);
    q.release(false);
    await q.acquire(); // free again
    q.release(false);
  });

  it("a pause rejects every queued turn (QueueDrained) and frees the queue for later calls", async () => {
    const q = questionQueue(new PassThrough());
    await q.acquire();
    const b = q.acquire();
    const c = q.acquire();
    q.release(true);
    await expect(b).rejects.toBeInstanceOf(QueueDrained);
    await expect(c).rejects.toBeInstanceOf(QueueDrained);
    await q.acquire();
    q.release(false);
  });

  it("an abort while queued rejects that turn only and skips it", async () => {
    const q = questionQueue(new PassThrough());
    await q.acquire();
    const ac = new AbortController();
    const b = q.acquire(ac.signal);
    const c = q.acquire();
    ac.abort();
    await expect(b).rejects.toBeInstanceOf(QueueAborted);
    q.release(false);
    await c;
    q.release(false);
  });

  it("an already-aborted signal is refused without taking a turn", async () => {
    const q = questionQueue(new PassThrough());
    const ac = new AbortController();
    ac.abort();
    await expect(q.acquire(ac.signal)).rejects.toBeInstanceOf(QueueAborted);
    await q.acquire();
    q.release(false);
  });
});
