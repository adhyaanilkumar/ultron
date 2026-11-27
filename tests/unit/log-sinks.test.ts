// T31 round 2 developer unit tests: the sinks. Every line that leaves the runtime (the SessionManager's log
// callback, run.log, the CLI's `error:` line, journal.jsonl) goes through src/chars.ts, whoever built the line.
// Offline: the real SdkDriver on the fake `query()` of the T31 acceptance helpers; nothing is spawned.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classify } from "../../scripts/lint-chars.mjs";
import { MAX_LOG_LINE } from "../../src/chars.js";
import { main } from "../../src/cli/main.js";
import type { Built } from "../../src/cli/project.js";
import { wire } from "../../src/cli/run.js";
import { MAX_DENIALS } from "../../src/guard/index.js";
import { type AgentDriver, SdkDriver } from "../../src/session/index.js";
import { PLAN_AUTH_VARS } from "../../src/session/plan-guard.js";
import { sink } from "../acceptance/T16/helpers.js";
import { buildFile, makeWorld, REPO, type World } from "../acceptance/T30/helpers.js";
import { answers, fakeCli, type ModelStep, rig, STRUCTURED, schemaOf, settle } from "../acceptance/T31/helpers.js";

const cp = (...c: number[]) => String.fromCodePoint(...c);
const unit = (n: number) => String.fromCharCode(n);
const ESC = cp(0x1b);
const ZWSP = cp(0x200b);
const RLO = cp(0x202e);
const LS = cp(0x2028);
const CARD = { title: "t", level: "low" };
const ALLOWLIST = "is not in this class's tools: allowlist";
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /;

const SOURCE = `package t31r
enum Level { low, high }
type Card {
  title: text
  level: Level
}
agent Lister {
  model: "haiku"
  tools: ["Read", "Glob"]
  workspace: "read"
  prompt: """LISTER"""
  constructor(level: Level) """Start at {{level}}."""
  card() -> Card """Make a card."""
}
program Main() {
  let c: Lister = new Lister(level: low)
  let out = c.card()
  return out
}
`;

/** True when `s` holds nothing lint-chars forbids, no CR, LF or TAB and no lone surrogate. */
function clean(s: string, invisibleOk = false): boolean {
  for (let i = 0; i < s.length; i++) {
    const n = s.codePointAt(i) ?? 0;
    if (n > 0xffff) i++;
    if (n === 0x09 || n === 0x0a || n === 0x0d || (n >= 0xd800 && n <= 0xdfff)) return false;
    const c = classify(n);
    if (c !== null && !(invisibleOk && (c === "invisible" || c === "replacement-char"))) return false;
  }
  return true;
}

/** True when the string `s` is a value anywhere inside `v`. */
function holds(v: unknown, s: string): boolean {
  if (typeof v === "string") return v === s;
  if (typeof v !== "object" || v === null) return false;
  return Object.values(v).some((x) => holds(x, s));
}

let w: World;
beforeEach(() => {
  for (const v of PLAN_AUTH_VARS) vi.stubEnv(v, "");
  w = makeWorld();
});
afterEach(() => {
  vi.unstubAllEnvs();
  w.cleanup();
});

async function built(): Promise<Built> {
  const file = join(w.root, "t31r.ult");
  writeFileSync(file, SOURCE, "utf8");
  return buildFile(w.root, file);
}

/** The deny lines the manager hands to its log callback when the model makes `steps`, then answers. */
async function denied(steps: ModelStep[], id: string): Promise<string[]> {
  const r = rig(
    w,
    await built(),
    answers(
      () => CARD,
      () => steps,
    ),
  );
  const out = await settle(
    r.manager.call({ objectDir: w.objectDir("Lister", id), className: "Lister", method: "card", args: {} }),
  );
  expect(out.ok ? out.value.structured : out.error.message).toEqual(CARD);
  return r.log.filter((l) => l.startsWith("deny "));
}

describe("T31 r2 sink: the SessionManager's log callback", () => {
  it("every control character in one Glob pattern: one clean line with each shown as <U+XXXX>", async () => {
    let all = "";
    for (let n = 1; n <= 0x9f; n++) if (classify(n) === "control" && n !== 0x85) all += `${cp(n)}.`;
    const lines = await denied([{ tool: "Glob", input: { pattern: `(x)${all}end` } }], "c1");
    expect(lines).toHaveLength(1);
    const line = lines[0] as string;
    expect(clean(line), JSON.stringify(line)).toBe(true);
    expect(line.startsWith("deny Lister.card Glob: ")).toBe(true);
    for (const shown of ["<U+0008>.", "<U+000B>.", "<U+000C>.", "<U+001B>.", "<U+001C>.", "<U+007F>.", "<U+009B>."]) {
      expect(line, shown).toContain(shown);
    }
    expect(line.endsWith("<U+009F>.end")).toBe(true);
  });

  it("an erase-line sequence is shown where the model put it; the deny prefix stays first", async () => {
    const hide = `(x)FORGED${ESC}[2K${ESC}[1G2026-11-27T00:00:00.000Z heartbeat Lister.card 1s`;
    const lines = await denied([{ tool: "Glob", input: { pattern: hide } }], "c2");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^deny Lister\.card Glob: Glob pattern uses extglob syntax/);
    expect(lines[0]?.endsWith("(x)FORGED<U+001B>[2K<U+001B>[1G2026-11-27T00:00:00.000Z heartbeat Lister.card 1s")).toBe(
      true,
    );
  });

  it("tool names: VT, bidi and a lone surrogate are shown, a TAB is a space, a line break is a space", async () => {
    const lines = await denied(
      [
        { tool: `Fake${cp(0x0b)}name`, input: {} },
        { tool: `Bidi${RLO}eman`, input: {} },
        { tool: `Sur${unit(0xd800)}`, input: {} },
        { tool: "Tab\tname", input: {} },
        { tool: `Two${LS}\r\nlines`, input: {} },
      ],
      "c3",
    );
    expect(lines).toEqual(
      ["Fake<U+000B>name", "Bidi<U+202E>eman", "Sur<U+D800>", "Tab name", "Two lines"].map(
        (t) => `deny Lister.card ${t}: ${t} ${ALLOWLIST}`,
      ),
    );
  });

  it("ordinary names keep reading as they are: non-ASCII letters, an emoji, NBSP, spaces, a backslash", async () => {
    const names = [
      `Outil-${cp(0xe9)}`,
      cp(0x5de5, 0x5177),
      `Emoji${cp(0x1f600)}Tool`,
      `${cp(0xa0)}Nb sp`,
      "Back\\slash",
    ];
    expect(names.length).toBeLessThanOrEqual(MAX_DENIALS);
    const lines = await denied(
      names.map((tool) => ({ tool, input: {} })),
      "c4",
    );
    expect(lines).toEqual(names.map((t) => `deny Lister.card ${t}: ${t} ${ALLOWLIST}`));
  });

  it("the invisible class stays raw at this boundary (acceptance T31 verify pins the exact look-alike name)", async () => {
    const lines = await denied([{ tool: `Structured${ZWSP}Output`, input: {} }], "c5");
    expect(lines).toEqual([`deny Lister.card Structured${ZWSP}Output: Structured${ZWSP}Output ${ALLOWLIST}`]);
  });

  it("a 300 000-character Glob pattern is one line of at most MAX_LOG_LINE characters, cut with a note", async () => {
    const lines = await denied([{ tool: "Glob", input: { pattern: `(x)${"a".repeat(300_000)}` } }], "c6");
    expect(lines).toHaveLength(1);
    const line = lines[0] as string;
    expect(line.length).toBeLessThanOrEqual(MAX_LOG_LINE);
    expect(line.startsWith("deny Lister.card Glob: Glob pattern uses extglob syntax")).toBe(true);
    expect(line).toMatch(/aaa \.\.\.\[cut: the text was \d+ characters\]$/);
  });

  it("manager.ts logs through one cleaned function: no direct opts.log call, no cleaner or list of its own", () => {
    const src = readFileSync(join(REPO, "src", "session", "manager.ts"), "utf8");
    expect(src.match(/opts\.log\?\.\(/g)).toBeNull();
    expect(src).not.toMatch(/oneLine|LINE_BREAKS|0x85|0x2028/);
    expect(src.match(/logLine\(/g) ?? []).toHaveLength(1);
  });
});

describe("T31 r2 sink: run.log (wire)", () => {
  async function wired(): Promise<{ log: (line: string) => void; read: () => string[] }> {
    const runDir = join(w.root, ".ultron", "runs", "r1");
    mkdirSync(runDir, { recursive: true });
    const stdin = new PassThrough();
    stdin.end();
    const x = wire({
      root: w.root,
      runDir,
      built: await built(),
      flags: { args: {}, binds: {}, driver: "fake", allowApiKey: false },
      stdin,
      stdout: sink(),
      env: {},
    });
    return {
      log: x.log,
      read: () => {
        const text = readFileSync(join(runDir, "run.log"), "utf8");
        expect(text.endsWith("\n")).toBe(true);
        return text.slice(0, -1).split("\n");
      },
    };
  }

  it("one call is one physical line for every line splitter; control, bidi and invisible characters are shown", async () => {
    const x = await wired();
    const dirty = [
      `deny A.b Glob: (x)FORGED${ESC}[2K${ESC}[1G`,
      `try round 1/3 failed: ContractViolation: output/x${cp(0x0b)}y\n2026-11-27T00:00:00.000Z deny forged`,
      `escalation E-1 resolved: note${cp(0x0c)}${cp(0x1c)}${cp(0x1d)}${cp(0x1e)}${cp(0x85)}${LS}${cp(0x2029)}end`,
      `deny A.b Structured${ZWSP}Output: ${RLO}x${cp(0xfeff)}${cp(0x9b)}2K${cp(0x08)}${cp(0x00)}${cp(0x7f)}`,
      `exec node${unit(0xdc00)} a\tb`,
    ];
    for (const d of dirty) x.log(d);
    const lines = x.read();
    expect(lines).toHaveLength(dirty.length);
    for (const l of lines) {
      expect(l).toMatch(STAMP);
      expect(clean(l), JSON.stringify(l)).toBe(true);
    }
    expect(lines.map((l) => l.replace(STAMP, ""))).toEqual([
      "deny A.b Glob: (x)FORGED<U+001B>[2K<U+001B>[1G",
      "try round 1/3 failed: ContractViolation: output/x<U+000B>y 2026-11-27T00:00:00.000Z deny forged",
      "escalation E-1 resolved: note<U+000C><U+001C><U+001D><U+001E> end",
      "deny A.b Structured<U+200B>Output: <U+202E>x<U+FEFF><U+009B>2K<U+0008><U+0000><U+007F>",
      "exec node<U+DC00> a b",
    ]);
  });

  it("ordinary lines are written as they are", async () => {
    const x = await wired();
    const plain = [
      "heartbeat Lister.card 30s",
      "repair Lister.card #1: 2 problem(s)",
      `exec node C:\\git\\caf${cp(0xe9)}\\${cp(0x1f600)}.mjs -> exit 0 (12 ms), log C:\\x\\exec\\1.log`,
      `deny Lister.card ${cp(0xa0)}StructuredOutput: ${cp(0x5de5, 0x5177)} ${ALLOWLIST}`,
    ];
    for (const p of plain) x.log(p);
    expect(x.read().map((l) => l.replace(STAMP, ""))).toEqual(plain);
  });

  it("a huge line is cut: one physical line of at most MAX_LOG_LINE characters after the time stamp", async () => {
    const x = await wired();
    x.log(`deny A.b Glob: ${"z".repeat(2_000_000)}`);
    x.log("after");
    const lines = x.read();
    expect(lines).toHaveLength(2);
    expect((lines[0] as string).replace(STAMP, "").length).toBeLessThanOrEqual(MAX_LOG_LINE);
    expect(lines[0]).toMatch(/zzz \.\.\.\[cut: the text was 2000015 characters\]$/);
    expect((lines[1] as string).replace(STAMP, "")).toBe("after");
  });
});

describe("T31 r2 sinks end to end: ultron run", () => {
  const trap = { run: () => Promise.reject(new Error("no session expected")) } as unknown as AgentDriver;

  async function run(argv: string[], deps: Parameters<typeof main>[2]) {
    const out = sink();
    const err = sink();
    const stdin = new PassThrough();
    stdin.end();
    const code = await main(argv, { stdout: out, stderr: err, stdin, cwd: w.root, env: {} }, deps);
    return { code, out: out.text(), err: err.text() };
  }

  it("run.log shows what the model put in a denied call; journal.jsonl and result: stay one clean line each and keep the value", async () => {
    await built();
    const weird = `a${LS}b${cp(0x9b)}c${RLO}d${cp(0x7f)}e${ZWSP}f${cp(0x85)}g`;
    const hide = `(x)FORGED${ESC}[2K${ESC}[1G2026-11-27T00:00:00.000Z heartbeat Lister.card 1s`;
    const cli = fakeCli((ctx) =>
      schemaOf(ctx.options)
        ? [
            { tool: "Glob", input: { pattern: hide } },
            { tool: `Zw${ZWSP}Tool${cp(0x0b)}x`, input: {} },
            { tool: STRUCTURED, input: { title: weird, level: "low" } },
          ]
        : [],
    );
    const r = await run(["run", "t31r.ult"], { sdkDriver: (x) => new SdkDriver({ ...x, query: cli.query }) });
    expect(r.code, `${r.out}\n${r.err}`).toBe(0);
    const runs = join(w.root, ".ultron", "runs");
    const runDir = join(runs, readdirSync(runs)[0] as string);

    const log = readFileSync(join(runDir, "run.log"), "utf8").slice(0, -1).split("\n");
    for (const l of log) expect(clean(l), JSON.stringify(l)).toBe(true);
    const deny = log.filter((l) => l.includes(" deny ")).map((l) => l.replace(STAMP, ""));
    expect(deny).toHaveLength(2);
    expect(deny[0]).toMatch(/^deny Lister\.card Glob: Glob pattern uses extglob syntax/);
    expect(deny[0]?.endsWith(`(x)FORGED<U+001B>[2K<U+001B>[1G2026-11-27T00:00:00.000Z heartbeat Lister.card 1s`)).toBe(
      true,
    );
    expect(deny[1]).toBe(`deny Lister.card Zw<U+200B>Tool<U+000B>x: Zw<U+200B>Tool<U+000B>x ${ALLOWLIST}`);

    const journal = readFileSync(join(runDir, "journal.jsonl"), "utf8").slice(0, -1).split("\n");
    expect(journal.length).toBeGreaterThanOrEqual(2);
    for (const l of journal) expect(clean(l), JSON.stringify(l)).toBe(true);
    // The parsed journal still holds the model's exact text (resume replays it).
    expect(journal.some((l) => holds(JSON.parse(l), weird))).toBe(true);

    const result = r.out.split("\n").find((l) => l.startsWith("result: ")) as string;
    expect(clean(result)).toBe(true);
    expect(JSON.parse(result.slice("result: ".length))).toEqual({ title: weird, level: "low" });
  });

  it("an error message with line breaks, ESC and bidi is one `error:` line on stderr with them shown", async () => {
    writeFileSync(join(w.root, "r.ult"), "program R(m: text) {\n  raise CommandFailed(m)\n}\n", "utf8");
    const m = `first\nresult: "forged"${ESC}[2K\r\nerror: second${RLO}`;
    const r = await run(["run", "r.ult", "--arg", `m=${m}`], { sdkDriver: () => trap });
    expect(r.code, `${r.out}\n${r.err}`).toBe(1);
    const lines = r.err.split("\n");
    expect(lines, JSON.stringify(r.err)).toHaveLength(2);
    expect(lines[1]).toBe("");
    expect(lines[0]).toMatch(/^error: CommandFailed: .*first result: "forged"<U\+001B>\[2K error: second<U\+202E>/);
    expect(clean(lines[0] as string)).toBe(true);
    expect(r.out.split("\n").filter((l) => l.startsWith("result:"))).toEqual([]);
  });
});
