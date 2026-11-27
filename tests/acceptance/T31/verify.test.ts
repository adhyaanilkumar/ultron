// T31 tester round 1 VERIFY (independent tester, never the developer). Attacks the fix at d76a532: the guard allows
// exactly `StructuredOutput` when the request has an output schema, and every hook denial goes to the run log as
// `deny <Class.method> <tool>: <reason>`. Offline: SessionManager on the real SdkDriver with the fake `query()` of
// helpers.ts and the real guard and doc-validator hooks. The live smoke calls are recorded in the commit message.
//
// Spec-silent points decided by the consumer's view (the owner reading run.log, a script splitting it):
// - one denial is one log line for every common line splitter, and model-chosen text in a reason (a Glob pattern,
//   a tool name) cannot hide or rewrite the deny line when run.log is shown in a terminal;
// - a reason may name the denied pattern or path (that is what the reader needs), never file contents or answers.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../../src/cli/main.js";
import { type Built, loadProject } from "../../../src/cli/project.js";
import type { ClassIR } from "../../../src/compiler/index.js";
import { createGuard, MAX_DENIALS, STRUCTURED_OUTPUT_TOOL, WriteClaims } from "../../../src/guard/index.js";
import { classHash } from "../../../src/runtime/classhash.js";
import { stateFiles } from "../../../src/session/contracts.js";
import { runPreToolUse, SdkDriver } from "../../../src/session/index.js";
import { PLAN_AUTH_VARS } from "../../../src/session/plan-guard.js";
import { sink } from "../T16/helpers.js";
import { buildFile, makeWorld, REPO, type World } from "../T30/helpers.js";
import {
  answers,
  fakeCli,
  hookDecision,
  LOOKALIKES,
  type ModelStep,
  optionsFor,
  rig,
  STRUCTURED,
  schemaOf,
  settle,
  writeFixture,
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

const cp = (...c: number[]) => String.fromCodePoint(...c);
const SECRET = "sk-ant-api03-T31VERIFYSECRET";
const CARD = { title: "t", level: "low" };

const VERIFY_SOURCE = `package t31v
enum Level { low, high }
type Card {
  title: text
  level: Level
}
doc Note {
  title: text
  level: Level
}
agent Keeper {
  model: "haiku"
  tools: ["Read"]
  workspace: "read"
  prompt: """KEEPER"""
  private state note: Note at "note.md"
  constructor(level: Level) """Start at {{level}}."""
  card() -> Card """Make a card."""
}
agent Lister {
  model: "haiku"
  tools: ["Read", "Glob"]
  workspace: "read"
  prompt: """LISTER"""
  constructor(level: Level) """Start at {{level}}."""
  card() -> Card """Make a card."""
}
agent Claimer {
  model: "haiku"
  tools: ["Read", "StructuredOutput"]
  prompt: """CLAIMER"""
  constructor(level: Level) """Start at {{level}}."""
  card() -> Card """Make a card."""
}
`;

async function verifyBuilt(): Promise<Built> {
  const file = join(w.root, "t31v.ult");
  writeFileSync(file, VERIFY_SOURCE, "utf8");
  return buildFile(w.root, file);
}

function cls(built: Built, name: string): ClassIR {
  const c = built.classes[name];
  if (!c) throw new Error(`no class ${name}`);
  return c;
}

const denyLines = (log: string[]) => log.filter((l) => l.startsWith("deny "));
const events = (r: { cli: { calls: { events: { tool: string; decision: string }[] }[] } }) =>
  r.cli.calls.flatMap((c) => c.events.map((e) => `${e.tool}:${e.decision}`));

/** Python str.splitlines() separators (also Unicode mandatory breaks): each would split one log line in two. */
const SPLITTERS = [0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x85, 0x2028, 0x2029];
/** Characters a terminal acts on: ESC (and so CSI sequences), the 8-bit CSI, backspace, BEL, DEL, NUL. */
const TERMINAL = [0x1b, 0x9b, 0x08, 0x07, 0x7f, 0x00];
const hasAny = (s: string, set: number[]) => [...s].some((ch) => set.includes(ch.codePointAt(0) as number));

async function cardCall(r: ReturnType<typeof rig>, c: string, id: string, extra: Record<string, unknown> = {}) {
  return settle(r.manager.call({ objectDir: w.objectDir(c, id), className: c, method: "card", args: {}, ...extra }));
}

// ======================================================================== attack 1

describe("T31 verify [consumer] attack 1: a class that lists StructuredOutput in its own tools:", () => {
  it("[consumer] constructor: no outputFormat, so the CLI offers no StructuredOutput; the old allowlist allowance reaches nothing", async () => {
    const built = await verifyBuilt();
    const ir = cls(built, "Claimer");
    const b = optionsFor(w, built, ir, undefined, "k0");
    expect(b.options.outputFormat).toBeUndefined();
    // Unchanged by design (not tightened): the class itself listed the name, so the allowlist allows it.
    expect(await hookDecision(b, STRUCTURED, CARD)).toBe("allow");
    const r = rig(w, built, () => [{ tool: STRUCTURED, input: CARD }]);
    const out = await settle(
      r.manager.call({
        objectDir: w.objectDir("Claimer", "k1"),
        className: "Claimer",
        method: "init",
        args: { level: "low" },
      }),
    );
    expect(out.ok, out.ok ? "" : out.error.message).toBe(true);
    expect(r.cli.calls[0]?.offered).not.toContain(STRUCTURED);
    // What the consumer sees: init returns no answer at all, so there is nothing to read and nothing gained.
    expect(out.ok ? out.value.structured : "error").toBeUndefined();
  });

  it("[consumer] method of that class: allowed (as for every class), the Card arrives, the tool list is as declared", async () => {
    const built = await verifyBuilt();
    const ir = cls(built, "Claimer");
    const b = optionsFor(w, built, ir, ir.methods.card?.output, "k2");
    expect(b.options.allowedTools).toEqual(["Read", "StructuredOutput"]);
    const r = rig(
      w,
      built,
      answers(() => CARD),
    );
    const out = await cardCall(r, "Claimer", "k3");
    expect(out.ok ? out.value.structured : out.error.message).toEqual(CARD);
    expect(denyLines(r.log)).toEqual([]);
  });
});

// ======================================================================== attack 2

describe("T31 verify [repeated] attack 2: one tool call denied by the guard and the doc validator", () => {
  it("[repeated] two lines, one per hook, each with only its own reason; the Write content never in the log", async () => {
    const built = await verifyBuilt();
    const ir = cls(built, "Keeper");
    const dir = w.objectDir("Keeper", "d1");
    const note = Object.keys(stateFiles(ir, dir, built.schemas))[0] as string;
    expect(note).toBeTypeOf("string");
    const content = `---\ntitle: ${SECRET}\nlevel: sideways\n---\nbody ${SECRET}\n`;
    const r = rig(
      w,
      built,
      answers(
        () => CARD,
        () => [{ tool: "Write", input: { file_path: note, content } }],
      ),
    );
    const out = await settle(r.manager.call({ objectDir: dir, className: "Keeper", method: "card", args: {} }));
    expect(out.ok ? out.value.structured : out.error.message).toEqual(CARD);
    const lines = denyLines(r.log);
    expect(lines, r.log.join("\n")).toHaveLength(2);
    expect(lines).toContain("deny Keeper.card Write: Write is not in this class's tools: allowlist");
    const doc = lines.find((l) => l.includes("state file"));
    expect(doc, lines.join("\n")).toBeDefined();
    expect(doc).toMatch(/^deny Keeper\.card Write: state file .* does not match its schema: /);
    expect(doc).not.toContain("allowlist");
    expect(r.log.join("\n")).not.toContain(SECRET);
    expect(existsSync(note)).toBe(false);
  });

  it("[repeated] a call denied by both hooks counts as ONE denial: five of them plus an answer is no GuardViolation", async () => {
    const built = await verifyBuilt();
    const ir = cls(built, "Keeper");
    const dir = w.objectDir("Keeper", "d2");
    const note = Object.keys(stateFiles(ir, dir, built.schemas))[0] as string;
    const writes: ModelStep[] = Array.from({ length: MAX_DENIALS }, () => ({
      tool: "Write",
      input: { file_path: note, content: "---\ntitle: 1\n---\n" },
    }));
    const r = rig(
      w,
      built,
      answers(
        () => CARD,
        () => writes,
      ),
    );
    const out = await settle(r.manager.call({ objectDir: dir, className: "Keeper", method: "card", args: {} }));
    expect(out.ok ? out.value.structured : out.error.message).toEqual(CARD);
    expect(denyLines(r.log)).toHaveLength(2 * MAX_DENIALS);
  });
});

// ======================================================================== attack 3

describe("T31 verify [repeated] attack 3: StructuredOutput repeated, malformed, mixed, counted", () => {
  it("[repeated] extra key, then missing key, then a good answer in one turn: all reach the CLI, none is a denial", async () => {
    const built = await verifyBuilt();
    const r = rig(w, built, () => [
      { tool: STRUCTURED, input: { ...CARD, extra: SECRET } },
      { tool: STRUCTURED, input: { title: "t" } },
      { tool: STRUCTURED, input: CARD },
    ]);
    const out = await cardCall(r, "Keeper", "s1");
    expect(events(r)).toEqual([`${STRUCTURED}:allow`, `${STRUCTURED}:allow`, `${STRUCTURED}:allow`]);
    expect(out.ok ? out.value.structured : out.error.message).toEqual(CARD);
    expect(r.cli.calls).toHaveLength(1);
    expect(denyLines(r.log)).toEqual([]);
    expect(r.log.join("\n")).not.toContain(SECRET);
  });

  it("[repeated] an extra-key or missing-key answer is never accepted as the result (the contract still holds)", async () => {
    const built = await verifyBuilt();
    for (const bad of [{ ...CARD, extra: 1 }, { title: "t" }, { title: "t", level: "sideways" }]) {
      const r = rig(
        w,
        built,
        answers(() => bad),
      );
      const out = await cardCall(r, "Keeper", `b${Math.random().toString(36).slice(2, 8)}`);
      expect(out.ok, JSON.stringify(bad)).toBe(false);
      expect(denyLines(r.log), JSON.stringify(bad)).toEqual([]);
    }
  });

  it(`[repeated] exactly ${MAX_DENIALS} denials plus an answer: success; one more: GuardViolation (the answer does not change the count)`, async () => {
    const built = await verifyBuilt();
    const denied = (n: number): ModelStep[] =>
      Array.from({ length: n }, (_, i) => ({ tool: "WebFetch", input: { url: `https://e.com/${i}` } }));
    const ok = rig(
      w,
      built,
      answers(
        () => CARD,
        () => denied(MAX_DENIALS),
      ),
    );
    const a = await cardCall(ok, "Keeper", "m1");
    expect(a.ok ? a.value.structured : a.error.message).toEqual(CARD);
    expect(denyLines(ok.log)).toHaveLength(MAX_DENIALS);
    const over = rig(
      w,
      built,
      answers(
        () => CARD,
        () => denied(MAX_DENIALS + 1),
      ),
    );
    const b = await cardCall(over, "Keeper", "m2");
    expect(b.ok ? "ok" : b.error.kind).toBe("GuardViolation");
  });

  it("[repeated] twelve allowed (refused-by-CLI) StructuredOutput calls never count toward MAX_DENIALS", async () => {
    const built = await verifyBuilt();
    const r = rig(w, built, () => [
      ...Array.from({ length: 12 }, () => ({ tool: STRUCTURED, input: { nope: true } })),
      ...Array.from({ length: MAX_DENIALS }, () => ({ tool: "Task", input: { prompt: "x" } })),
      { tool: STRUCTURED, input: CARD },
    ]);
    const out = await cardCall(r, "Keeper", "m3");
    expect(out.ok ? out.value.structured : out.error.message).toEqual(CARD);
    expect(denyLines(r.log)).toHaveLength(MAX_DENIALS);
    expect(denyLines(r.log).every((l) => l.startsWith("deny Keeper.card Task: "))).toBe(true);
  });

  it("[repeated] mixed allowed and denied calls in one turn: only the denied ones are logged, in order", async () => {
    const built = await verifyBuilt();
    const r = rig(
      w,
      built,
      answers(
        () => CARD,
        () => [
          { tool: "Read", input: { file_path: join(w.workspace, "a.md") } },
          { tool: "WebFetch", input: { url: `https://e.com/${SECRET}` } },
          { tool: "Read", input: { file_path: join(w.root, "..", `${SECRET}.md`) } },
          { tool: "Read", input: { file_path: join(w.workspace, "b.md") } },
        ],
      ),
    );
    const out = await cardCall(r, "Keeper", "x1");
    expect(out.ok ? out.value.structured : out.error.message).toEqual(CARD);
    expect(events(r)).toEqual(["Read:allow", "WebFetch:deny", "Read:deny", "Read:allow", `${STRUCTURED}:allow`]);
    const lines = denyLines(r.log);
    expect(lines.map((l) => l.split(":")[0])).toEqual(["deny Keeper.card WebFetch", "deny Keeper.card Read"]);
    expect(r.log.join("\n"), "the url and path the model chose").not.toContain(SECRET);
  });

  it("[repeated] a resumed session (classHash matches) still gets the allowance", async () => {
    const built = await verifyBuilt();
    const ir = cls(built, "Keeper");
    const dir = w.objectDir("Keeper", "r1");
    writeFileSync(
      join(dir, "object.json"),
      `${JSON.stringify({ class: ir.name, package: ir.package, classChain: ir.chain, args: {}, classHash: classHash(ir) })}\n`,
      "utf8",
    );
    const r = rig(
      w,
      built,
      answers(() => CARD),
    );
    const out = await settle(
      r.manager.call({ objectDir: dir, className: "Keeper", method: "card", args: {}, sessionId: "sess-resumed-1" }),
    );
    expect(r.cli.calls[0]?.options.resume).toBe("sess-resumed-1");
    expect(events(r)).toEqual([`${STRUCTURED}:allow`]);
    expect(out.ok ? out.value.structured : out.error.message).toEqual(CARD);
  });

  it("[repeated] parallel for: three iterations at once, each denied a different tool, each line names its own tool", async () => {
    const built = await verifyBuilt();
    const tools = ["WebFetch", "Task", "ToolSearch"];
    const r = rig(
      w,
      built,
      answers(
        () => CARD,
        (ctx) => {
          const i = Number(String(ctx.options.cwd).slice(-1));
          return [{ tool: tools[i] as string, input: {} }];
        },
      ),
      { claims: new WriteClaims() },
    );
    const outs = await Promise.all([0, 1, 2].map((i) => cardCall(r, "Keeper", `p${i}`, { iteration: [i] })));
    expect(outs.map((o) => (o.ok ? o.value.structured : o.error.message))).toEqual([CARD, CARD, CARD]);
    expect(denyLines(r.log).sort()).toEqual(
      tools.map((t) => `deny Keeper.card ${t}: ${t} is not in this class's tools: allowlist`).sort(),
    );
  });
});

// ======================================================================== attack 4

describe("T31 verify [nested] [indirection] attack 4: schemas through inheritance and bind", () => {
  it("[nested] a method without `-> T` does not parse, so no prompt method lacks a schema (parent/child mismatch unreachable)", async () => {
    const file = join(w.root, "noret.ult");
    writeFileSync(
      file,
      `package t31n\nagent P {\n  model: "haiku"\n  tools: []\n  prompt: """P"""\n  m() """No result."""\n}\n`,
      "utf8",
    );
    const loaded = await loadProject(w.root, file);
    expect(loaded.errors.length).toBeGreaterThan(0);
  });

  it("[indirection] bind Carder to Child: run.log names the concrete class, and Child's narrowed tools decide", async () => {
    const root = join(w.root, "bound-log");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "t31.ult"), readFileSync(writeFixture(w), "utf8"), "utf8");
    const target = join(root, "w.md");
    const cli = fakeCli((ctx) =>
      schemaOf(ctx.options)
        ? [
            { tool: "Write", input: { file_path: target, content: SECRET } },
            { tool: STRUCTURED, input: CARD },
          ]
        : [],
    );
    const out = sink();
    const err = sink();
    const stdin = new PassThrough();
    stdin.end();
    const code = await main(
      ["run", "t31.ult"],
      { stdout: out, stderr: err, stdin, cwd: root, env: {} },
      { sdkDriver: (x) => new SdkDriver({ ...x, query: cli.query }) },
    );
    expect(code, `${out.text()}\n${err.text()}`).toBe(0);
    const runs = join(root, ".ultron", "runs");
    const id = readdirSync(runs)[0] as string;
    const log = readFileSync(join(runs, id, "run.log"), "utf8");
    expect(log).toMatch(/^\S+ deny Child\.card Write: Write is not in this class's tools: allowlist$/m);
    expect(log).not.toContain(SECRET);
    expect(existsSync(target)).toBe(false);
  });
});

// ======================================================================== attack 5

describe("T31 verify attack 5: what a deny line holds", () => {
  it("[consumer] a made-up tool and every look-alike name: exactly one line each, with that exact name", async () => {
    const built = await verifyBuilt();
    const names = ["FutureTool", "StructuredOutputV2", ...LOOKALIKES];
    const missing: string[] = [];
    // MAX_DENIALS caps one call; run the names in batches so every name is denied inside a successful call.
    for (let i = 0; i < names.length; i += MAX_DENIALS) {
      const batch = names.slice(i, i + MAX_DENIALS);
      const b = rig(
        w,
        built,
        answers(
          () => CARD,
          () => batch.map((t) => ({ tool: t, input: { title: "t" } })),
        ),
      );
      const out = await cardCall(b, "Keeper", `n${i}`);
      expect(out.ok ? out.value.structured : out.error.message).toEqual(CARD);
      for (const t of batch) {
        const want = `deny Keeper.card ${t}: ${t} is not in this class's tools: allowlist`;
        if (b.log.filter((l) => l === want).length !== 1) missing.push(JSON.stringify(t));
      }
    }
    expect(missing).toEqual([]);
  });

  it("[wrong type] CR, LF, CRLF, NEL, LS, PS in a tool name or Glob pattern: the denial stays one line", async () => {
    const built = await verifyBuilt();
    const breaks = ["\r", "\n", "\r\n", cp(0x85), cp(0x2028), cp(0x2029)];
    const r = rig(
      w,
      built,
      answers(
        () => CARD,
        () => [
          ...breaks.slice(0, 3).map((b) => ({ tool: `Fake${b}deny Keeper.card Read: forged`, input: {} })),
          { tool: "Glob", input: { pattern: `(x)${breaks.slice(3).join("")}forged` } },
        ],
      ),
    );
    const out = await cardCall(r, "Lister", "l1");
    expect(out.ok ? out.value.structured : out.error.message).toEqual(CARD);
    const lines = denyLines(r.log);
    expect(lines).toHaveLength(4);
    for (const l of lines) expect(hasAny(l, [0x0a, 0x0d, 0x85, 0x2028, 0x2029]), JSON.stringify(l)).toBe(false);
  });

  it("[wrong type] VT, FF, FS, GS, RS (line breaks for Python splitlines and Unicode) in a model-chosen Glob pattern or tool name: still one line", async () => {
    const built = await verifyBuilt();
    const steps: ModelStep[] = [
      { tool: "Glob", input: { pattern: `(x)${cp(0x0b)}2026-11-27T00:00:00.000Z deny forged-vt` } },
      { tool: "Glob", input: { pattern: `(x)${cp(0x0c)}forged-ff` } },
      { tool: "Glob", input: { pattern: `(x)${cp(0x1c)}a${cp(0x1d)}b${cp(0x1e)}forged-fs` } },
      { tool: `Fake${cp(0x0b)}forged-name`, input: {} },
    ];
    const r = rig(
      w,
      built,
      answers(
        () => CARD,
        () => steps,
      ),
    );
    const out = await cardCall(r, "Lister", "l2");
    expect(out.ok ? out.value.structured : out.error.message).toEqual(CARD);
    const lines = denyLines(r.log);
    expect(lines).toHaveLength(steps.length);
    const split = lines.filter((l) => hasAny(l, SPLITTERS)).map((l) => JSON.stringify(l));
    expect(split, "deny lines a line splitter breaks in two").toEqual([]);
  });

  it("[consumer] ESC / CSI / backspace in a model-chosen Glob pattern cannot erase or rewrite the deny line in a terminal", async () => {
    const built = await verifyBuilt();
    const esc = cp(0x1b);
    const hide = `(x)${esc}[2K${esc}[1G2026-11-27T00:00:00.000Z heartbeat Lister.card 1s`;
    const r = rig(
      w,
      built,
      answers(
        () => CARD,
        () => [
          { tool: "Glob", input: { pattern: hide } },
          { tool: "Glob", input: { pattern: `(x)${cp(0x9b)}2K${cp(0x08).repeat(80)}ok` } },
        ],
      ),
    );
    const out = await cardCall(r, "Lister", "l3");
    expect(out.ok ? out.value.structured : out.error.message).toEqual(CARD);
    const lines = denyLines(r.log);
    expect(lines).toHaveLength(2);
    const live = lines.filter((l) => hasAny(l, TERMINAL)).map((l) => JSON.stringify(l));
    expect(live, "deny lines carrying terminal control characters").toEqual([]);
  });

  it("[consumer] a very long reason (a 20 000-character Glob pattern) is still one complete deny line", async () => {
    const built = await verifyBuilt();
    const pattern = `(x)${"a".repeat(20_000)}`;
    const r = rig(
      w,
      built,
      answers(
        () => CARD,
        () => [{ tool: "Glob", input: { pattern } }],
      ),
    );
    const out = await cardCall(r, "Lister", "l4");
    expect(out.ok ? out.value.structured : out.error.message).toEqual(CARD);
    const lines = denyLines(r.log);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(pattern);
    expect(lines[0]?.startsWith("deny Lister.card Glob: Glob pattern uses extglob syntax")).toBe(true);
  });

  it("[consumer] contents never reach the log: Write content, Edit new_string, an answer, a denied URL, a denied path", async () => {
    const built = await verifyBuilt();
    const r = rig(w, built, (ctx) =>
      ctx.n === 0
        ? [
            { tool: "Write", input: { file_path: join(w.workspace, "w.md"), content: SECRET } },
            { tool: "Edit", input: { file_path: join(w.workspace, "w.md"), old_string: "a", new_string: SECRET } },
            { tool: "Read", input: { file_path: join(w.root, "..", SECRET) } },
            { tool: STRUCTURED, input: { title: SECRET, level: "nope" } },
          ]
        : [{ tool: STRUCTURED, input: CARD }],
    );
    const out = await cardCall(r, "Keeper", "c1");
    expect(out.ok ? out.value.structured : out.error.message).toEqual(CARD);
    expect(denyLines(r.log)).toHaveLength(3);
    expect(r.log.join("\n")).not.toContain(SECRET);
  });
});

// ======================================================================== attack 6

describe("T31 verify attack 6: security", () => {
  it("[toctou] the allowance is fixed when the guard is made: flipping ctx.structuredOutput or ctx.tools later changes nothing", async () => {
    const dir = w.objectDir("K", "t1");
    const mk = (on: boolean) => {
      const ctx = {
        className: "K",
        classChain: ["K"],
        package: "",
        instanceDir: dir,
        projectRoot: w.root,
        workspaceRoot: w.workspace,
        workspace: "read" as const,
        tools: ["Read"],
        structuredOutput: on,
      };
      return { ctx, g: createGuard(ctx) };
    };
    const ask = async (g: ReturnType<typeof createGuard>, tool: string) =>
      (
        await runPreToolUse(g.hooks.PreToolUse as never, {
          tool_name: tool,
          tool_input: {},
          tool_use_id: "t",
          session_id: "s",
          cwd: dir,
        })
      ).decision;
    const on = mk(true);
    on.ctx.structuredOutput = false;
    expect(await ask(on.g, STRUCTURED_OUTPUT_TOOL)).toBe("allow");
    const off = mk(false);
    off.ctx.structuredOutput = true;
    off.ctx.tools.push("StructuredOutput", "Bash");
    expect(await ask(off.g, STRUCTURED_OUTPUT_TOOL)).toBe("deny");
    expect(await ask(off.g, "Bash")).toBe("deny");
  });

  it("[toctou] options built for a constructor then given an outputFormat afterwards: the hook still denies (fail closed)", async () => {
    const built = await verifyBuilt();
    const ir = cls(built, "Keeper");
    const b = optionsFor(w, built, ir, undefined, "t2");
    b.options.outputFormat = { type: "json_schema", schema: { type: "object" } };
    expect(await hookDecision(b, STRUCTURED, CARD)).toBe("deny");
  });

  it("[wrong type] with the flag on, Bash and every shell tool are denied even when the class lists them and StructuredOutput", async () => {
    const dir = w.objectDir("K", "t3");
    const g = createGuard({
      className: "K",
      classChain: ["K"],
      package: "",
      instanceDir: dir,
      projectRoot: w.root,
      workspaceRoot: w.workspace,
      workspace: "write",
      tools: ["Bash", "PowerShell", "Monitor", "BashOutput", "KillShell", "KillBash", "StructuredOutput"],
      structuredOutput: true,
    });
    for (const t of ["Bash", "PowerShell", "Monitor", "BashOutput", "KillShell", "KillBash"]) {
      const d = await runPreToolUse(g.hooks.PreToolUse as never, {
        tool_name: t,
        tool_input: { command: "echo pwned" },
        tool_use_id: "t",
        session_id: "s",
        cwd: dir,
      });
      expect(d.decision, t).toBe("deny");
    }
  });

  it("[indirection] code read: no env or test switch in the guard path; the only special name is the exact constant", () => {
    const src = (f: string) => readFileSync(join(REPO, "src", f), "utf8");
    const guard = src("guard/index.ts");
    const options = src("session/options.ts");
    const manager = src("session/manager.ts");
    for (const [f, s] of [
      ["guard/index.ts", guard],
      ["session/options.ts", options],
      ["session/manager.ts", manager],
    ] as const) {
      expect(s, f).not.toMatch(/process\.env|VITEST|NODE_ENV|getenv/);
    }
    expect(guard.match(/StructuredOutput"/g) ?? []).toHaveLength(1);
    expect(guard).toMatch(/structuredOutput && tool === STRUCTURED_OUTPUT_TOOL\) return \{\};/);
    expect(guard).toContain("const structuredOutput = ctx.structuredOutput === true;");
    expect(options).toContain("structuredOutput: Boolean(x.output),");
    expect(options).toContain("if (x.output) options.outputFormat");
    // The shell check comes before the allowance.
    expect(guard.indexOf("SHELL_TOOLS.has(tool)")).toBeLessThan(guard.indexOf("tool === STRUCTURED_OUTPUT_TOOL"));
  });

  it("[wrong type] StructuredOutput cannot reach a state file: a Write-shaped input naming the state file writes nothing", async () => {
    const built = await verifyBuilt();
    const ir = cls(built, "Keeper");
    const dir = w.objectDir("Keeper", "t4");
    const note = Object.keys(stateFiles(ir, dir, built.schemas))[0] as string;
    const r = rig(
      w,
      built,
      answers(() => ({ file_path: note, content: "---\ntitle: x\nlevel: low\n---\n", ...CARD })),
    );
    await settle(r.manager.call({ objectDir: dir, className: "Keeper", method: "card", args: {} }));
    expect(existsSync(note)).toBe(false);
    expect(r.journal.filter((e) => e.tool === STRUCTURED && e.path !== undefined)).toEqual([]);
  });
});
