// ReplayDriver (T32, lesson LIVE-1): replays SDK messages recorded from the real CLI (tests/fixtures/live/*.jsonl,
// written by scripts/record-live.mjs) THROUGH SdkDriver, so its result mapping and everything after it see exactly
// what the real CLI sent. Every recorded `tool_use` block goes through the request's PreToolUse hooks, as the CLI
// runs them, so ultron's guard decides (and logs) each recorded call again. A recorded `{"type":"thrown"}` line is
// re-thrown where the real SDK threw it. Offline: nothing is spawned.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { DEFAULT_STD_DIR } from "../checker/index.js";
import { runPreToolUse } from "./hooks.js";
import { type QueryFn, SdkDriver } from "./sdk-driver.js";
import type { AgentDriver, DriverEvent, HookCallbackMatcherLike, SessionRequest } from "./types.js";

/** The ultron package root (where `std/plugins` lives): the fixtures' `<REPO>`. */
export const REPLAY_REPO_ROOT: string = resolve(DEFAULT_STD_DIR, "..");

/**
 * Reads a recorded JSONL file: one JSON object per line, blank lines skipped. A line that is not a JSON object
 * throws an error naming the file and its 1-based line number.
 */
export function readRecording(file: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const lines = readFileSync(file, "utf8").split("\n");
  lines.forEach((line, i) => {
    if (line.trim() === "") return;
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch (e) {
      throw new Error(`${file}: line ${i + 1} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!isRecord(v)) throw new Error(`${file}: line ${i + 1} is not a JSON object`);
    out.push(v);
  });
  return out;
}

export interface ReplayDriverOptions {
  /** key `<Class>.<method>` -> one recorded message list per call index. */
  fixtures: Record<string, unknown[][]>;
  /** The project root `<ROOT>` maps to; default: three folders above the request's cwd (`<root>/.agents/C/id`). */
  root?: string;
  /** The package root `<REPO>` maps to; default: ultron's own. */
  repo?: string;
}

export class ReplayDriver implements AgentDriver {
  readonly requests: SessionRequest[] = [];
  private readonly fixtures: Record<string, unknown[][]>;
  private readonly callCounts = new Map<string, number>();
  private readonly root: string | undefined;
  private readonly repo: string;

  constructor(opts: ReplayDriverOptions) {
    this.fixtures = opts.fixtures;
    this.root = opts.root;
    this.repo = opts.repo ?? REPLAY_REPO_ROOT;
  }

  async *run(req: SessionRequest): AsyncIterable<DriverEvent> {
    this.requests.push(req);
    const index = this.callCounts.get(req.key) ?? 0;
    this.callCounts.set(req.key, index + 1);
    const recording = this.fixtures[req.key]?.[index];
    if (!recording) throw new Error(`ReplayDriver: no recording for key "${req.key}" call ${index}`);
    const cwd = typeof req.options.cwd === "string" ? req.options.cwd : process.cwd();
    const places: Record<string, string> = {
      CWD: cwd,
      ROOT: this.root ?? resolve(cwd, "..", "..", ".."),
      REPO: this.repo,
    };
    // A deep copy with the placeholders mapped back: the caller's recording is never changed.
    const messages = recording.map((m) => fill(m, places));
    yield* new SdkDriver({ query: replayQuery(messages, cwd) }).run(req);
  }
}

/** A stand-in for the SDK's `query()` that yields `messages` and runs their tool calls through the hooks. */
function replayQuery(messages: unknown[], cwd: string): QueryFn {
  return ((args: { prompt: unknown; options?: Record<string, unknown> }) => {
    const options = args.options ?? {};
    const hooks = readPreToolUse(options.hooks);
    return (async function* () {
      for (const m of messages) {
        if (isRecord(m) && m.type === "thrown") {
          throw new Error(typeof m.message === "string" ? m.message : "recorded throw");
        }
        if (isRecord(m) && m.type === "assistant") {
          const sessionId = typeof m.session_id === "string" ? m.session_id : "";
          for (const block of contentOf(m)) {
            if (block.type !== "tool_use" || typeof block.name !== "string") continue;
            // The guard decides (and its recorder logs) the recorded call; what happened next is in the recording.
            await runPreToolUse(hooks, {
              tool_name: block.name,
              tool_input: isRecord(block.input) ? block.input : {},
              tool_use_id: typeof block.id === "string" ? block.id : `toolu_replay_${randomUUID()}`,
              session_id: sessionId,
              cwd,
            });
          }
        }
        yield m;
      }
    })();
  }) as unknown as QueryFn;
}

function contentOf(m: Record<string, unknown>): Record<string, unknown>[] {
  const msg = m.message;
  if (!isRecord(msg) || !Array.isArray(msg.content)) return [];
  return msg.content.filter(isRecord);
}

const PLACEHOLDER = /<(CWD|ROOT|REPO)>((?:[\\/][^\s"'<>\\/]*)*)/g;

/**
 * `<CWD>`, `<ROOT>` and `<REPO>` back to real paths, at any depth (keys too). A tail written with `/` (a URL or a
 * forward-slash path) gets the base in forward slashes; a tail written with `\` gets this system's separator.
 */
function fill(v: unknown, places: Record<string, string>): unknown {
  if (typeof v === "string") {
    return v.replace(PLACEHOLDER, (_all, name: string, tail: string) => {
      const base = places[name] ?? "";
      if (tail === "") return base;
      if (tail.startsWith("/")) return base.replace(/\\/g, "/") + tail;
      return base + tail.replace(/\\/g, sep);
    });
  }
  if (Array.isArray(v)) return v.map((x) => fill(x, places));
  if (isRecord(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [fill(k, places), fill(x, places)]));
  return v;
}

function readPreToolUse(hooks: unknown): HookCallbackMatcherLike[] {
  if (!isRecord(hooks) || !Array.isArray(hooks.PreToolUse)) return [];
  return hooks.PreToolUse as HookCallbackMatcherLike[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
