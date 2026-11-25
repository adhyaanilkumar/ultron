// One buffered line reader per input stream (lesson T14-tester-1). Gates on one stdin share it, so no line is
// lost between calls. It reads in paused mode (`readable` + `read()`), attaches listeners only while waiting,
// and pauses the stream after every line, so the stream is never left flowing and the CLI can exit.

type Source = NodeJS.ReadableStream & {
  readableEnded?: boolean;
  destroyed?: boolean;
  errored?: unknown;
};

export class InputAborted extends Error {
  constructor() {
    super("input aborted");
    this.name = "InputAborted";
  }
}

const LF = 0x0a;
const CR = 0x0d;

export class LineReader {
  /** Bytes with no LF yet, in arrival order (joined only when a line is complete, so long lines stay linear). */
  private parts: Buffer[] = [];
  /** Complete bytes not yet split into lines (may hold several LFs). */
  private buf: Buffer = Buffer.alloc(0);
  private ended = false;
  private failure: Error | undefined;

  constructor(private readonly stream: Source) {}

  /** The next line without its LF (and one trailing CR); `null` at EOF. Rejects `InputAborted` on abort. */
  async next(signal?: AbortSignal): Promise<string | null> {
    if (signal?.aborted) throw new InputAborted();
    for (;;) {
      const line = this.take();
      if (line !== undefined) return line;
      if (this.failure) throw this.failure;
      if (this.ended || this.stream.readableEnded === true || this.stream.destroyed === true) {
        this.ended = true;
        return this.rest();
      }
      await this.wait(signal);
    }
  }

  /**
   * Drops every byte already buffered here and everything the stream holds unread, synchronously (a TTY
   * question must not take a line typed before it was printed, decision 37). EOF and errors are kept.
   */
  drop(): void {
    this.parts = [];
    this.buf = Buffer.alloc(0);
    const s = this.stream as Source & { readableLength?: number };
    if (s.readableEnded === true || s.destroyed === true) return;
    for (let i = 0; i < 10_000 && (s.readableLength ?? 0) > 0; i++) {
      if (s.read() === null) break;
    }
  }

  private take(): string | undefined {
    const i = this.buf.indexOf(LF);
    if (i < 0) return undefined;
    const line = this.buf.subarray(0, i);
    this.buf = this.buf.subarray(i + 1);
    return decode(line);
  }

  /** What is left after EOF: one last line without an LF, or null. */
  private rest(): string | null {
    if (this.parts.length > 0) this.flushParts();
    if (this.buf.length === 0) return null;
    const line = this.buf;
    this.buf = Buffer.alloc(0);
    return decode(line);
  }

  private flushParts(): void {
    this.buf = Buffer.concat([this.buf, ...this.parts]);
    this.parts = [];
  }

  private push(chunk: Buffer | string): void {
    const b = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (b.length === 0) return;
    this.parts.push(b);
    if (b.includes(LF)) this.flushParts();
  }

  /** Waits until the stream has data, ends, errors, or the signal aborts; pulls what is readable. */
  private wait(signal?: AbortSignal): Promise<void> {
    const s = this.stream;
    return new Promise<void>((resolve, reject) => {
      let done = false;
      const finish = (err?: Error) => {
        if (done) return;
        done = true;
        s.removeListener("readable", onReadable);
        s.removeListener("end", onEnd);
        s.removeListener("error", onError);
        s.removeListener("close", onClose);
        signal?.removeEventListener("abort", onAbort);
        s.pause();
        if (err) reject(err);
        else resolve();
      };
      const onReadable = () => {
        let got = false;
        for (;;) {
          const chunk = s.read() as Buffer | string | null;
          if (chunk === null) break;
          this.push(chunk);
          got = true;
        }
        if (got) finish();
      };
      const onEnd = () => {
        this.ended = true;
        finish();
      };
      const onClose = () => {
        this.ended = true;
        finish();
      };
      const onError = (e: unknown) => {
        this.failure = e instanceof Error ? e : new Error(String(e));
        finish(this.failure);
      };
      const onAbort = () => finish(new InputAborted());
      s.on("readable", onReadable);
      s.on("end", onEnd);
      s.on("error", onError);
      s.on("close", onClose);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }
}

function decode(bytes: Buffer): string {
  const n = bytes.length > 0 && bytes[bytes.length - 1] === CR ? bytes.length - 1 : bytes.length;
  return bytes.subarray(0, n).toString("utf8");
}

const readers = new WeakMap<object, LineReader>();

/** The one shared reader for `stream`. */
export function lineReader(stream: NodeJS.ReadableStream): LineReader {
  let r = readers.get(stream);
  if (!r) {
    r = new LineReader(stream as Source);
    readers.set(stream, r);
  }
  return r;
}
