// One question at a time per input stream (T14 round 2). sdlc.ult runs gates inside `parallel for`, so several
// HumanGate calls can be open on one stdin. Each waits its turn in a FIFO queue keyed on the stream; only the
// call holding the turn prints or reads. A pause drains the queue: every waiting call is refused without reading.

export class QueueDrained extends Error {
  constructor() {
    super("an earlier question on this input paused the run");
    this.name = "QueueDrained";
  }
}

export class QueueAborted extends Error {
  constructor() {
    super("aborted while waiting for the input");
    this.name = "QueueAborted";
  }
}

interface Waiter {
  start: () => void;
  fail: (e: Error) => void;
}

export class QuestionQueue {
  private busy = false;
  private readonly waiting: Waiter[] = [];

  /** Resolves when this caller holds the turn. Rejects `QueueAborted` on abort, `QueueDrained` on a pause. */
  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new QueueAborted());
    if (!this.busy) {
      this.busy = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const i = this.waiting.indexOf(w);
        if (i >= 0) this.waiting.splice(i, 1);
        reject(new QueueAborted());
      };
      const w: Waiter = {
        start: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        fail: (e) => {
          signal?.removeEventListener("abort", onAbort);
          reject(e);
        },
      };
      this.waiting.push(w);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Gives up the turn. `paused`: refuse every waiting caller too, then free the queue. */
  release(paused: boolean): void {
    if (paused) {
      for (const w of this.waiting.splice(0)) w.fail(new QueueDrained());
    }
    const next = this.waiting.shift();
    if (next) next.start();
    else this.busy = false;
  }
}

const queues = new WeakMap<object, QuestionQueue>();

/** The one queue for `stream`. */
export function questionQueue(stream: NodeJS.ReadableStream): QuestionQueue {
  let q = queues.get(stream);
  if (!q) {
    q = new QuestionQueue();
    queues.set(stream, q);
  }
  return q;
}
