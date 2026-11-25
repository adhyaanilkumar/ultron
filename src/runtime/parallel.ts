// T13 `parallel for` helpers (spec 4.1): the per-iteration frame, the `max` check, the worker pool and the
// per-object turn lock. Kept apart from interpreter.ts so the loop logic stays small there. No git or I/O.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ObjectRef } from "./objects.js";
import { programError } from "./values.js";

/** Default `parallel for` cap (spec 4.1; small because of Max-plan usage limits). */
export const DEFAULT_MAX = 3;

/**
 * Where the interpreter is running: the iteration path ([] outside any parallel for), the object whose method
 * ran last in the current try round (a `raise` is blamed on it) and the fn call depth. Every iteration runs in
 * its own frame; T12 reads `currentFrame().iteration` for its journal entries.
 */
export interface Frame {
  iteration: number[];
  lastObject?: ObjectRef | undefined;
  depth: number;
}

const frames = new AsyncLocalStorage<Frame>();
/** Used only when code runs outside runInFrame (it never should in a run). */
const detached: Frame = { iteration: [], depth: 0 };

export function currentFrame(): Frame {
  return frames.getStore() ?? detached;
}

export function runInFrame<T>(frame: Frame, fn: () => Promise<T>): Promise<T> {
  return frames.run(frame, fn);
}

/** The iteration path of the current frame, or undefined outside any parallel for. */
export function currentIteration(): number[] | undefined {
  const it = currentFrame().iteration;
  return it.length > 0 ? [...it] : undefined;
}

/** `(max: n)`: absent = DEFAULT_MAX; else a safe whole number >= 1 (the IR is not trusted). */
export function checkMax(v: unknown): number {
  if (v === undefined) return DEFAULT_MAX;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) {
    const shown = typeof v === "number" ? String(v) : (JSON.stringify(v) ?? String(v));
    throw programError(
      `parallel for (max: ${shown}): max must be a whole number from 1 to ${Number.MAX_SAFE_INTEGER}.`,
    );
  }
  return v;
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Runs `run(0..n-1)` with at most `max` in flight, starting them in index order; the next starts when one
 * ends. Never cancels a running item: resolves with every outcome, by index, once all started ones have ended.
 * When an error matches `stop` (a UsageLimit: the run pauses), or `halted()` (a run-wide flag, so every loop at
 * any depth sees a pause raised anywhere) is true before a start, no further item starts; those stay undefined.
 */
export async function runParallel<T>(
  n: number,
  max: number,
  run: (i: number) => Promise<T>,
  stop?: (error: unknown) => boolean,
  halted?: () => boolean,
): Promise<(Outcome<T> | undefined)[]> {
  const out: (Outcome<T> | undefined)[] = new Array(n).fill(undefined);
  let next = 0;
  let stopped = false;
  const worker = async (): Promise<void> => {
    while (next < n && !stopped && !halted?.()) {
      const i = next++;
      try {
        out[i] = { ok: true, value: await run(i) };
      } catch (error) {
        out[i] = { ok: false, error };
        if (stop?.(error)) stopped = true;
      }
    }
  };
  const workers: Promise<void>[] = [];
  for (let w = 0; w < Math.min(n, max); w++) workers.push(worker());
  await Promise.all(workers);
  return out;
}

/**
 * One holder per key at a time, FIFO. Calls on one object take turns: one Agent SDK session per object, and
 * two turns on one session at once would fork it (spec 4 Object row).
 */
export class TurnLock {
  private readonly tails = new Map<string, Promise<void>>();

  async acquire(key: string): Promise<() => void> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release: () => void = () => {};
    const mine = new Promise<void>((r) => {
      release = r;
    });
    const tail = prev.then(() => mine);
    this.tails.set(key, tail);
    await prev;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    };
  }
}
