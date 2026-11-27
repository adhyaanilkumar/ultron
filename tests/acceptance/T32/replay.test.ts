// T32 acceptance, criterion 3: a ReplayDriver replays recorded real CLI messages so SdkDriver's result mapping
// (`mapResult`, the task's "resultOf") and SessionManager.run() handle exactly what the real CLI sent: the hello
// fixture yields a schema-valid Summary end to end offline, and the denial fixture produces the T31 `deny` line in
// the run log. Offline. Written by the independent tester; developers never edit this file. API: helpers.ts.
//
// LIVE FINDING behind the error-max-turns case (call 4, REPORT.md): the real SDK 0.3.331 query() YIELDS the
// `error_max_turns` result message and THEN THROWS "Claude Code returned an error result: Reached maximum number of
// turns (1)". SdkDriver's for-await loop sees the throw and never maps the result, so the live run ended as
// `ApiError: Short.summarize: driver failed: ...` instead of the MaxTurns kind that kindOfSubtype gives
// error_max_turns. The fake drivers never threw after a result, so no offline test saw it.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Built } from "../../../src/cli/project.js";
import { isValid } from "../../../src/runtime/ajv.js";
import { mapResult, SessionError, SessionManager } from "../../../src/session/index.js";
import { PLAN_AUTH_VARS } from "../../../src/session/plan-guard.js";
import type { DriverEvent, SessionResult } from "../../../src/session/types.js";
import { buildExample, buildFile, FACTS, makeWorld, type World } from "../T30/helpers.js";
import { optionsFor, settle } from "../T31/helpers.js";
import {
  DENY_LINE,
  deepFreeze,
  FIXTURES,
  fixture,
  LIVE_DIR,
  LIVE_PROGRAM,
  loadReplay,
  REPO,
  readJsonl,
  resultOf,
} from "./helpers.js";

let w: World;
beforeEach(() => {
  for (const v of PLAN_AUTH_VARS) vi.stubEnv(v, "");
  w = makeWorld();
});
afterEach(() => {
  vi.unstubAllEnvs();
  w.cleanup();
});

let liveBuilt: Built | undefined;
async function live(): Promise<Built> {
  liveBuilt ??= await buildFile(REPO, LIVE_PROGRAM);
  return liveBuilt;
}

/** Which class and method each fixture was recorded on (t32live.ult). */
const CASE = {
  hello: { cls: "Summarizer", method: "summarize" },
  wrapped: { cls: "Lister", method: "names" },
  denied: { cls: "Prober", method: "flag" },
  maxTurns: { cls: "Short", method: "summarize" },
} as const;

async function drive(name: keyof typeof CASE, recordings?: unknown[][]): Promise<DriverEvent[]> {
  const { ReplayDriver } = await loadReplay();
  const built = await live();
  const { cls, method } = CASE[name];
  const ir = built.classes[cls];
  if (!ir) throw new Error(`no class ${cls}`);
  const b = optionsFor(w, built, ir, ir.methods[method]?.output);
  const key = `${cls}.${method}`;
  const driver = new ReplayDriver({ fixtures: { [key]: recordings ?? [fixture(name)] } });
  const events: DriverEvent[] = [];
  for await (const e of driver.run({ key, prompt: "replayed", options: b.options })) events.push(e);
  return events;
}

function lastResult(events: DriverEvent[]): SessionResult {
  const last = events[events.length - 1];
  if (last?.type !== "result") throw new Error(`last event is ${JSON.stringify(last)}, not a result`);
  return last.result;
}

interface Rig {
  manager: SessionManager;
  log: string[];
}

async function rig(built: Built, fixtures: Record<string, unknown[][]>): Promise<Rig> {
  const { ReplayDriver } = await loadReplay();
  const log: string[] = [];
  const manager = new SessionManager({
    driver: new ReplayDriver({ fixtures }),
    classes: built.classes,
    schemas: built.schemas,
    projectRoot: w.root,
    workspaceRoot: w.workspace,
    facts: FACTS,
    log: (l) => log.push(l),
  });
  return { manager, log };
}

function objectDir(built: Built, cls: string): string {
  const ir = built.classes[cls];
  if (!ir) throw new Error(`no class ${cls}`);
  return optionsFor(w, built, ir, undefined, "o1").objectDir;
}

const docArg = () => ({ path: pathToFileURL(join(w.workspace, "note.md")).href });

// ------------------------------------------------------------------ readRecording

describe("T32 readRecording: reads a recorded JSONL file", () => {
  it("returns exactly the recorded messages of every fixture, in order", async () => {
    const { readRecording } = await loadReplay();
    for (const f of Object.values(FIXTURES)) {
      expect(readRecording(join(LIVE_DIR, f)), f).toEqual(readJsonl(join(LIVE_DIR, f)));
    }
  });

  it("throws on a missing file, and names the line of a bad JSON line", async () => {
    const { readRecording } = await loadReplay();
    expect(() => readRecording(join(w.root, "none.jsonl"))).toThrow();
    const { writeFileSync } = await import("node:fs");
    const bad = join(w.root, "bad.jsonl");
    writeFileSync(bad, '{"type":"system","subtype":"init"}\n\n{"type":"assistant"\n', "utf8");
    expect(() => readRecording(bad)).toThrow(/3/);
  });
});

// ------------------------------------------------------------------ driver level: SdkDriver's mapping sees it all

describe("T32 ReplayDriver: the result is SdkDriver's mapping of the recorded result message", () => {
  for (const name of ["hello", "wrapped", "denied"] as const) {
    it(`${name}: the final event equals mapResult(recorded result), with the recorded session id`, async () => {
      const events = await drive(name);
      const want = mapResult(resultOf(fixture(name)));
      expect(lastResult(events)).toEqual(want);
      expect(lastResult(events).sessionId).toBe("session-1");
      expect(lastResult(events).subtype).toBe("success");
    });
  }

  it("every recorded non-result message reaches the stall watchdog as a progress event (SdkDriver's rule)", async () => {
    const msgs = fixture("wrapped");
    const events = await drive("wrapped");
    const progress = events.filter((e) => e.type === "progress").map((e) => (e as { sdkType: string }).sdkType);
    expect(progress).toEqual(msgs.filter((m) => m.type !== "result").map((m) => m.type));
  });

  it("error-max-turns: the SDK's throw after the result still maps to error_max_turns (not a driver failure)", async () => {
    const events = await drive("maxTurns");
    const r = lastResult(events);
    expect(r.subtype).toBe("error_max_turns");
    expect(r.sessionId).toBe("session-1");
    expect(r.errors.join(" ")).toContain("Reached maximum number of turns");
  });

  it("a throw recorded with NO result before it stays a driver failure", async () => {
    const msgs = fixture("maxTurns").filter((m) => m.type !== "result");
    await expect(drive("maxTurns", [msgs])).rejects.toThrow(/Reached maximum number of turns/);
  });

  it("replays a deep-frozen recording without changing it", async () => {
    const rec = deepFreeze(fixture("hello"));
    const copy = JSON.parse(JSON.stringify(rec));
    const events = await drive("hello", [rec, rec]);
    expect(lastResult(events)).toEqual(mapResult(resultOf(copy)));
    expect(JSON.parse(JSON.stringify(rec))).toEqual(copy);
  });

  it("a key with no recording, or a call past the last recording, fails and names the key", async () => {
    const { ReplayDriver } = await loadReplay();
    const built = await live();
    const ir = built.classes.Lister;
    if (!ir) throw new Error("no Lister");
    const b = optionsFor(w, built, ir, ir.methods.names?.output);
    const d = new ReplayDriver({ fixtures: { "Lister.names": [fixture("wrapped")] } });
    const run = async (key: string) => {
      for await (const _ of d.run({ key, prompt: "p", options: b.options })) {
        // drain
      }
    };
    await expect(run("Nobody.here")).rejects.toThrow(/Nobody\.here/);
    await run("Lister.names");
    await expect(run("Lister.names")).rejects.toThrow(/Lister\.names/);
  });
});

// ------------------------------------------------------------------ end to end through SessionManager

describe("T32 SessionManager on replayed real messages", () => {
  it("hello: examples/hello.ult's Summarizer.summarize returns a schema-valid Summary offline", async () => {
    const built = await buildExample("examples/hello.ult");
    const rec = fixture("hello");
    const { manager, log } = await rig(built, { "Summarizer.summarize": [rec] });
    const r = await manager.call({
      objectDir: objectDir(built, "Summarizer"),
      className: "Summarizer",
      method: "summarize",
      args: docArg(),
    });
    expect(r.subtype).toBe("success");
    expect(r.structured).toEqual(resultOf(rec).structured_output);
    const schema = built.classes.Summarizer?.methods.summarize?.output;
    expect(isValid(schema as never, r.structured)).toBe(true);
    expect(log.filter((l) => l.startsWith("repair"))).toEqual([]);
  });

  it("wrapped-list: the T30 wrapper is removed, the program sees the raw list", async () => {
    const built = await live();
    const rec = fixture("wrapped");
    const { manager } = await rig(built, { "Lister.names": [rec] });
    const r = await manager.call({
      objectDir: objectDir(built, "Lister"),
      className: "Lister",
      method: "names",
      args: {},
    });
    expect(r.structured).toEqual((resultOf(rec).structured_output as { value: unknown }).value);
    expect(Array.isArray(r.structured)).toBe(true);
  });

  it("hook-denied: the run log has the T31 deny line for ToolSearch, once, and the answer still arrives", async () => {
    const built = await live();
    const { manager, log } = await rig(built, { "Prober.flag": [fixture("denied")] });
    const r = await manager.call({
      objectDir: objectDir(built, "Prober"),
      className: "Prober",
      method: "flag",
      args: {},
    });
    expect(r.structured).toBe(true);
    expect(log.filter((l) => l === DENY_LINE)).toEqual([DENY_LINE]);
  });

  it("the deny line comes from the hooks deciding the recorded tool call, not from copying permission_denials", async () => {
    const built = await live();
    // (a) the same recording with permission_denials emptied: the hook still denies ToolSearch.
    const noBook = fixture("denied").map((m) => (m.type === "result" ? { ...m, permission_denials: [] } : m));
    const a = await rig(built, { "Prober.flag": [noBook] });
    await a.manager.call({ objectDir: objectDir(built, "Prober"), className: "Prober", method: "flag", args: {} });
    expect(a.log).toContain(DENY_LINE);
    // (b) a denial booked for a tool the recording never called: no deny line for it.
    const fake = fixture("wrapped").map((m) =>
      m.type === "result"
        ? { ...m, permission_denials: [{ tool_name: "Bash", tool_use_id: "toolu_x", tool_input: { command: "x" } }] }
        : m,
    );
    const b = await rig(built, { "Lister.names": [fake] });
    await b.manager.call({ objectDir: objectDir(built, "Lister"), className: "Lister", method: "names", args: {} });
    expect(b.log.filter((l) => l.startsWith("deny "))).toEqual([]);
  });

  it("error-max-turns: the call fails with kind MaxTurns (live it was a misleading ApiError), with no repair", async () => {
    const built = await live();
    const { manager, log } = await rig(built, { "Short.summarize": [fixture("maxTurns")] });
    const out = await settle(
      manager.call({ objectDir: objectDir(built, "Short"), className: "Short", method: "summarize", args: docArg() }),
    );
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error).toBeInstanceOf(SessionError);
    expect(out.error.kind).toBe("MaxTurns");
    expect(out.error.message).toContain("error_max_turns");
    expect(log.filter((l) => l.startsWith("repair"))).toEqual([]);
  });
});
