// T13 acceptance helpers (not a test file). Written by the independent tester before any T13 code exists.
// Developers never edit this file. The expected API is at the top of README.md next to this file.
// Timing is deterministic: work is held on explicit promises that the test releases, and "wait" means a
// bounded number of event-loop turns (setImmediate), never a sleep or a wall-clock timeout.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect } from "vitest";
import type { JournalEntry } from "../../../src/guard/index.js";
import { NativeRegistry } from "../../../src/runtime/natives.js";
import {
  type AgentDriver,
  type DriverEvent,
  FakeDriver,
  type FakeStep,
  type SessionCall,
  SessionManager,
  type SessionManagerOptions,
  type SessionRequest,
  type SessionResult,
  type SessionRunner,
} from "../../../src/session/index.js";
import {
  type Built,
  build,
  makeWorld,
  options,
  REPO,
  type RunProgramOptions,
  type RunResult,
  TEST_FACTS,
  type World,
} from "../T11/helpers.js";

export { makeWorld, REPO, TEST_FACTS, type World };

// ------------------------------------------------------------------ the API under test (loaded by URL)

/** The write-claim table (README "API contract"). Exported from src/guard/index.ts. */
export interface WriteClaimsLike {
  readonly size: number;
  endLoop(parent: readonly number[]): void;
}

export interface ClaimsApi {
  WriteClaims: new () => WriteClaimsLike;
  WriteConflict: new (...a: never[]) => Error & { kind: string };
}

/** Loads WriteClaims / WriteConflict from src/guard/index.ts by URL, so this suite type-checks before T13. */
export async function loadClaims(): Promise<ClaimsApi> {
  const url = pathToFileURL(join(REPO, "src", "guard", "index.ts")).href;
  const mod = (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
  if (typeof mod.WriteClaims !== "function") {
    throw new Error("src/guard/index.ts does not export WriteClaims (T13 not implemented yet)");
  }
  if (typeof mod.WriteConflict !== "function") {
    throw new Error("src/guard/index.ts does not export WriteConflict (T13 not implemented yet)");
  }
  return mod as unknown as ClaimsApi;
}

export interface InterpreterApi {
  runProgram(o: RunProgramOptions & { claims?: WriteClaimsLike }): Promise<RunResult>;
}

export async function loadInterpreter(): Promise<InterpreterApi> {
  const url = pathToFileURL(join(REPO, "src", "runtime", "interpreter.ts")).href;
  const mod = (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
  if (typeof mod.runProgram !== "function") throw new Error("src/runtime/interpreter.ts has no runProgram");
  return mod as unknown as InterpreterApi;
}

// ------------------------------------------------------------------ ultron sources

export const CORE = readFileSync(join(REPO, "std", "core.ult"), "utf8");

/**
 * `interface Escalator { }` for core.ult versions that lack it. Since T17, std/core.ult declares it (spec 5.1), and
 * declaring it twice is a duplicate-interface compile error (decision 44), so it is added only when core lacks it,
 * as T16's escalatingSource() does.
 */
const ESCALATOR = /^\s*interface\s+Escalator\b/m.test(CORE) ? "" : "interface Escalator { }";

/** std/core.ult (Verdict, Decision, Doc, Gate, HumanGate, AutoGate, Escalator) plus the T13 test classes. */
export const DECLS = `${CORE}
${ESCALATOR}
agent StubEsc implements Escalator { }
agent Hold {
  native note(x: text) -> text
  native mark(x: text) -> text
  native pair(x: text, y: text) -> text
}
agent StubGate implements Gate {
  native approve(subject: ref<Doc>, ask?: text) -> Decision
}
agent Doer {
  model: "haiku"
  tools: ["Read"]
  prompt: """You do small jobs."""
  work(x: text) -> Decision """Work on item {{x}}."""
}
agent Writer {
  model: "haiku"
  tools: ["Read", "Write", "Edit"]
  workspace: "write"
  prompt: """You write files."""
  write(x: text) -> Decision """Write for item {{x}}."""
}
`;

/** DECLS plus one program, compiled with the real T02-T05 code (package "t13"). */
export function buildProgram(program: string, opts: { allowCompileErrors?: boolean } = {}): Built {
  return build(`${DECLS}\n${program}`, { ...opts, pkg: "t13" });
}

export const OK = { verdict: "approve", comment: "ok" };

// ------------------------------------------------------------------ waiting without sleeps

/** One event-loop turn (lets microtasks, I/O callbacks and immediates run). */
export const turn = (): Promise<void> => new Promise<void>((r) => setImmediate(r));

/** `n` event-loop turns. */
export async function flush(n = 200): Promise<void> {
  for (let i = 0; i < n; i++) await turn();
}

/**
 * Backstop for until(): far above what a correct implementation needs even under full-suite load (round 1:
 * five `new` calls alone took about 10,000 turns). A wrong implementation fails at the Vitest timeout.
 * Prefer the explicit `when()` signals of Held, GatedDriver and RecordingRunner for start/end counts.
 */
export const UNTIL_TURNS = 1_000_000;

/** Waits until `cond()` holds, for at most `maxTurns` event-loop turns; then throws naming `what`. */
export async function until(cond: () => boolean, what: string, maxTurns = UNTIL_TURNS): Promise<void> {
  for (let i = 0; i < maxTurns; i++) {
    if (cond()) return;
    await turn();
  }
  throw new Error(`gave up after ${maxTurns} event-loop turns waiting for: ${what}`);
}

export interface Deferred {
  promise: Promise<void>;
  resolve(): void;
  done: boolean;
}

export function deferred(): Deferred {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  const d: Deferred = {
    promise,
    done: false,
    resolve() {
      d.done = true;
      resolve();
    },
  };
  return d;
}

/** A run that is watched: its outcome is recorded, so a test can check "still pending" without awaiting. */
export interface Watched<T> {
  promise: Promise<T>;
  state(): "pending" | "fulfilled" | "rejected";
  value(): T | undefined;
  error(): (Error & { kind?: string }) | undefined;
}

export function watch<T>(p: Promise<T>): Watched<T> {
  let st: "pending" | "fulfilled" | "rejected" = "pending";
  let v: T | undefined;
  let err: (Error & { kind?: string }) | undefined;
  const promise = p.then(
    (x) => {
      st = "fulfilled";
      v = x;
      return x;
    },
    (e: unknown) => {
      st = "rejected";
      err = e as Error & { kind?: string };
      throw e;
    },
  );
  promise.catch(() => {});
  return { promise, state: () => st, value: () => v, error: () => err };
}

// ------------------------------------------------------------------ explicit change signals

/** A helper that tells waiters when its state changes, so tests wait on events instead of counting turns. */
export class Signalled {
  private readonly waiters: { cond: () => boolean; resolve: () => void }[] = [];

  /** Resolves as soon as `cond()` holds (checked now and after every state change of this helper). */
  when(cond: () => boolean): Promise<void> {
    if (cond()) return Promise.resolve();
    return new Promise<void>((resolve) => this.waiters.push({ cond, resolve }));
  }

  protected poke(): void {
    for (const w of [...this.waiters]) {
      if (w.cond()) {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.resolve();
      }
    }
  }
}

// ------------------------------------------------------------------ held natives (Hold.note / mark / pair)

/**
 * Natives for `agent Hold`. `note(x)` records its start, counts calls in flight (high-water mark), and,
 * when `hold(x)` is true, waits until the test calls `release(x)`. `mark(x)` and `pair(x, y)` only record.
 */
export class Held extends Signalled {
  readonly natives = new NativeRegistry();
  readonly started: string[] = [];
  readonly finished: string[] = [];
  readonly marks: string[] = [];
  readonly pairs: [string, string][] = [];
  /** The native call context (3rd arg) each call saw: its `iteration` path (decision 37). */
  readonly contexts: { method: string; x: string; iteration: unknown }[] = [];
  /** StubGate.approve question ids, `<gate object id>@<JSON iteration path>`, in completion order. */
  readonly gateIds: { ask: string; id: string }[] = [];
  inFlight = 0;
  high = 0;
  private readonly gates = new Map<string, Deferred>();
  private freeAll = false;

  constructor(private readonly hold: (x: string) => boolean = () => true) {
    super();
    const ctxOf = (method: string, x: string, ctx?: unknown) => {
      const it = (ctx as { iteration?: unknown } | undefined)?.iteration;
      this.contexts.push({ method, x, iteration: it === undefined ? undefined : structuredClone(it) });
      return it;
    };
    this.natives.register("Hold", "note", async (_self, args, ctx?: unknown) => {
      const x = String(args.x);
      ctxOf("note", x, ctx);
      this.started.push(x);
      this.inFlight++;
      this.high = Math.max(this.high, this.inFlight);
      this.poke();
      try {
        if (!this.freeAll && this.hold(x)) await this.gate(x).promise;
      } finally {
        this.inFlight--;
        this.finished.push(x);
        this.poke();
      }
      return x;
    });
    this.natives.register("Hold", "mark", (_self, args, ctx?: unknown) => {
      ctxOf("mark", String(args.x), ctx);
      this.marks.push(String(args.x));
      this.poke();
      return String(args.x);
    });
    this.natives.register("Hold", "pair", (_self, args) => {
      this.pairs.push([String(args.x), String(args.y)]);
      return String(args.x);
    });
    // A gate stand-in that builds T25's stable question id from the gate object and the iteration path,
    // and is held like note(ask) so the test picks the completion order.
    this.natives.register("StubGate", "approve", async (self, args, ctx?: unknown) => {
      const ask = String(args.ask ?? "");
      const it = ctxOf("approve", ask, ctx);
      this.poke();
      const id = `${self.id}@${JSON.stringify(it ?? null)}`;
      if (!this.freeAll && this.hold(ask)) await this.gate(ask).promise;
      this.gateIds.push({ ask, id });
      this.poke();
      return { verdict: "approve", comment: id };
    });
  }

  private gate(x: string): Deferred {
    let d = this.gates.get(x);
    if (!d) {
      d = deferred();
      this.gates.set(x, d);
    }
    return d;
  }

  /** Lets every held (and future) `note(x)` with this x finish. */
  release(x: string): void {
    this.gate(x).resolve();
  }

  /** Lets everything finish, now and later (used in afterEach so no run stays pending). */
  releaseAll(): void {
    this.freeAll = true;
    for (const d of this.gates.values()) d.resolve();
  }
}

// ------------------------------------------------------------------ a driver that holds sessions

/**
 * Wraps a driver. Each `run(req)` counts as a session in flight from its first `next()` until it ends, and
 * waits (before the inner driver sees the request) until the test releases it. The inner FakeDriver picks
 * its fixture by call index when it sees the request, so fixtures follow the release order.
 */
export class GatedDriver extends Signalled implements AgentDriver {
  readonly started: SessionRequest[] = [];
  readonly ended: SessionRequest[] = [];
  inFlight = 0;
  high = 0;
  private readonly gates: Deferred[] = [];
  private freeAll = false;

  constructor(
    readonly inner: AgentDriver,
    private readonly holdAll = true,
  ) {
    super();
  }

  async *run(req: SessionRequest): AsyncIterable<DriverEvent> {
    const d = deferred();
    this.started.push(req);
    this.gates.push(d);
    this.inFlight++;
    this.high = Math.max(this.high, this.inFlight);
    this.poke();
    try {
      if (this.holdAll && !this.freeAll) await d.promise;
      yield* this.inner.run(req);
    } finally {
      this.inFlight--;
      this.ended.push(req);
      this.poke();
    }
  }

  /** Index (in start order) of the first started request whose prompt contains `text`. */
  indexOf(text: string): number {
    return this.started.findIndex((r) => r.prompt.includes(text));
  }

  release(i: number): void {
    const d = this.gates[i];
    if (!d) throw new Error(`GatedDriver: no request #${i} has started`);
    d.resolve();
  }

  /** Releases the started request whose prompt contains `text`. */
  releaseWhere(text: string): void {
    const i = this.indexOf(text);
    if (i < 0) throw new Error(`GatedDriver: no started request mentions ${JSON.stringify(text)}`);
    this.release(i);
  }

  releaseAll(): void {
    this.freeAll = true;
    for (const d of this.gates) d.resolve();
  }
}

export interface Session {
  fake: FakeDriver;
  gated: GatedDriver;
  manager: SessionManager;
  journal: (JournalEntry & { iteration?: unknown })[];
}

/** FakeDriver -> GatedDriver -> the real T10 SessionManager, sharing `claims` (if given) with the guard. */
export function session(
  world: World,
  built: Built,
  fixtures: Record<string, FakeStep[][]>,
  opts: { hold?: boolean; claims?: WriteClaimsLike } = {},
): Session {
  const fake = new FakeDriver({ fixtures });
  const gated = new GatedDriver(fake, opts.hold ?? true);
  const journal: (JournalEntry & { iteration?: unknown })[] = [];
  const base = {
    driver: gated,
    classes: built.classes,
    schemas: built.schemas,
    projectRoot: world.root,
    workspaceRoot: world.workspace,
    facts: TEST_FACTS,
    journal: (e: JournalEntry) => journal.push(structuredClone(e)),
    ...(opts.claims ? { claims: opts.claims } : {}),
  };
  const manager = new SessionManager(base as SessionManagerOptions);
  return { fake, gated, manager, journal };
}

// ------------------------------------------------------------------ a runner that records SessionCalls

/** A SessionRunner that records every call (with `iteration`) and answers OK, optionally holding calls. */
export class RecordingRunner extends Signalled implements SessionRunner {
  readonly calls: (SessionCall & { iteration?: unknown })[] = [];
  /** Indexes (into `calls`) of the calls that have returned, in return order. */
  readonly ended: number[] = [];
  inFlight = 0;
  high = 0;
  private readonly gates: Deferred[] = [];
  private freeAll = false;

  constructor(private readonly holdAll = false) {
    super();
  }

  async call(c: SessionCall): Promise<SessionResult> {
    const index = this.calls.length;
    this.calls.push(structuredClone(c) as SessionCall & { iteration?: unknown });
    const d = deferred();
    this.gates.push(d);
    this.inFlight++;
    this.high = Math.max(this.high, this.inFlight);
    this.poke();
    try {
      if (this.holdAll && !this.freeAll) await d.promise;
    } finally {
      this.inFlight--;
      this.ended.push(index);
      this.poke();
    }
    return {
      sessionId: `rec-${index + 1}`,
      subtype: "success",
      structured: { ...OK },
      errors: [],
      costUsd: 0,
      turns: 1,
    };
  }

  release(i: number): void {
    this.gates[i]?.resolve();
  }

  releaseAll(): void {
    this.freeAll = true;
    for (const d of this.gates) d.resolve();
  }
}

// ------------------------------------------------------------------ run options, results, files

export function runOptions(
  world: World,
  built: Built,
  runner: SessionRunner,
  extra: Partial<RunProgramOptions> & { claims?: WriteClaimsLike } = {},
): RunProgramOptions & { claims?: WriteClaimsLike } {
  return { ...options(world, built, runner), ...extra };
}

/** An Escalator stand-in by class StubEsc that records each input. */
export function stubEscalators(): {
  calls: { kind: string; className: string; objectId?: string; lastErrors: string[]; rounds: unknown[] }[];
  escalators: RunProgramOptions["escalators"];
} {
  const calls: { kind: string; className: string; objectId?: string; lastErrors: string[]; rounds: unknown[] }[] = [];
  return {
    calls,
    escalators: {
      StubEsc: () => ({
        async escalate(input) {
          calls.push(structuredClone(input) as (typeof calls)[number]);
          return { id: `E${calls.length}`, path: join(input.runDir, "escalations", `E${calls.length}.md`) };
        },
      }),
    },
  };
}

/** Writes a doc with an empty frontmatter under an object dir and returns its vis:// ref. */
export function writeDoc(root: string, cls: string, id: string, access: string, path: string): string {
  const abs = join(root, ".agents", cls, id, access, ...path.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, "---\n---\nbody\n", "utf8");
  return `vis://${cls}/${id}/${access}/${path}`;
}

/** Forward-slash form of a path (FakeDriver and the guard accept both). */
export const fwd = (p: string): string => p.split("\\").join("/");

/** A fixture: one Write of `content` to `file`, then an OK answer. */
export function writeStep(file: string, content: string): FakeStep[] {
  return [{ tool: "Write", input: { file_path: fwd(file), content } }, { structured: { ...OK } }];
}

/** Asserts that a rejection carries an ErrorKind. */
export function expectKind(e: unknown, kind: string): void {
  expect(e, "the run must fail with an Error").toBeInstanceOf(Error);
  expect((e as { kind?: unknown }).kind, `error: ${(e as Error).message}`).toBe(kind);
}

// ------------------------------------------------------------------ per-test harness

/** Tracks a test's world, held things and runs, so afterEach can release everything and clean up. */
export class Harness {
  world: World | undefined;
  private readonly releasers: (() => void)[] = [];
  private readonly runs: Watched<unknown>[] = [];

  newWorld(): World {
    this.world = makeWorld();
    return this.world;
  }

  /** Registers something with releaseAll() to be released at cleanup. */
  hold<T extends { releaseAll(): void }>(x: T): T {
    this.releasers.push(() => x.releaseAll());
    return x;
  }

  run<T>(p: Promise<T>): Watched<T> {
    const w = watch(p);
    this.runs.push(w as Watched<unknown>);
    return w;
  }

  async cleanup(): Promise<void> {
    for (const r of this.releasers.splice(0)) r();
    for (const w of this.runs.splice(0)) {
      await until(() => w.state() !== "pending", "a run to settle at cleanup").catch(() => {});
    }
    this.world?.cleanup();
    this.world = undefined;
  }
}

/** A runner for programs that make no session calls. */
export const noRunner: SessionRunner = {
  call: async () => Promise.reject(new Error("no session call was expected in this test")),
};
