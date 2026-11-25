// T14 developer unit tests: the shared line reader (lesson T14-tester-1: one buffered reader per stream).
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { lineReader } from "../../src/std/lines.js";

describe("lineReader", () => {
  it("is one reader per stream", () => {
    const s = new PassThrough();
    expect(lineReader(s)).toBe(lineReader(s));
    expect(lineReader(new PassThrough())).not.toBe(lineReader(s));
  });

  it("reads LF and CRLF lines, then a last line without LF, then EOF (null)", async () => {
    const s = new PassThrough();
    s.end("a\r\nb\nlast");
    const r = lineReader(s);
    expect(await r.next()).toBe("a");
    expect(await r.next()).toBe("b");
    expect(await r.next()).toBe("last");
    expect(await r.next()).toBeNull();
    expect(await r.next()).toBeNull();
  });

  it("keeps leftover lines for the next call and never leaves the stream flowing", async () => {
    const s = new PassThrough();
    s.write("one\ntwo\n");
    const r = lineReader(s);
    expect(await r.next()).toBe("one");
    expect(s.readableFlowing).not.toBe(true);
    expect(await r.next()).toBe("two");
    const p = r.next();
    s.end("three\n");
    expect(await p).toBe("three");
  });

  it("joins a line split over many chunks, and multi-byte characters split between chunks", async () => {
    const s = new PassThrough();
    const r = lineReader(s);
    const p = r.next();
    const bytes = Buffer.from(`ab${String.fromCodePoint(0xe9)}cd\n`, "utf8");
    for (const b of bytes) s.write(Buffer.from([b]));
    expect(await p).toBe(`ab${String.fromCodePoint(0xe9)}cd`);
  });

  it("does not hang on a stream that already ended before the reader was made", async () => {
    const s = new PassThrough();
    s.end("x\n");
    s.resume();
    await new Promise((r) => s.once("end", r));
    s.pause();
    expect(await lineReader(s).next()).toBeNull();
  });

  it("an abort signal rejects the waiting read and removes its listeners", async () => {
    const s = new PassThrough();
    const ac = new AbortController();
    const p = lineReader(s).next(ac.signal);
    ac.abort();
    await expect(p).rejects.toThrow(/abort/i);
    expect(s.listenerCount("readable")).toBe(0);
    expect(s.listenerCount("end")).toBe(0);
  });

  it("an already-aborted signal reads nothing", async () => {
    const s = new PassThrough();
    s.write("keep\n");
    const ac = new AbortController();
    ac.abort();
    await expect(lineReader(s).next(ac.signal)).rejects.toThrow(/abort/i);
    expect(s.readableLength).toBeGreaterThan(0);
  });

  it("a stream error rejects the read", async () => {
    const s = new PassThrough();
    const p = lineReader(s).next();
    s.destroy(new Error("boom"));
    await expect(p).rejects.toThrow("boom");
  });
});
