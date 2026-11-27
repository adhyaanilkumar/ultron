// T31 tester round 2 VERIFY (independent tester, never the developer). Attacks the round 2 fix at 90cb363: one
// shared cleaner (src/chars.ts: logLine, safeJson, badChar over lint-chars' classify) applied at the sinks
// (run.log, the SessionManager log callback, the CLI error: / paused: / result: lines, journal.jsonl).
// Offline: the real CLI `main` in-process (fake driver or the T31 fake query()), `node dist/cli/bin.js` as a child
// for the journal write + `ultron resume` replay, and SessionManager on the real SdkDriver.
//
// Spec-silent points decided by the consumer's view:
// - journal.jsonl is read back by `ultron resume` (T12): a value must parse back to exactly what was recorded, for
//   journals written before this change too, so the input-hash replay check never trips on a cleaned value;
// - cleaned text is for people and line splitters only: what the model is told (the repair prompt), the errors a
//   program catches and the Escalation doc keep the full, raw text;
// - normal text (letters of any script, emoji, CJK, accents, Windows paths) must read exactly as written.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logLine, MAX_LOG_LINE, safeJson } from "../../../src/chars.js";
import { main } from "../../../src/cli/main.js";
import { FakeDriver, type FakeStep, SdkDriver, SessionManager } from "../../../src/session/index.js";
import { PLAN_AUTH_VARS } from "../../../src/session/plan-guard.js";
import { cleanText, hasBadChars } from "../../../src/std/text.js";
import {
  BIN,
  controlChars,
  makeProject,
  type Project,
  REPO,
  resultOf,
  runIdOf,
  runNode,
  show,
  sink,
  writeDoc,
} from "../T16/helpers.js";
import { escalationFiles, journalOf, ultron } from "../T17/helpers.js";
import { buildFile, FACTS, makeWorld, type World } from "../T30/helpers.js";
import { fakeCli, type ModelStep, STRUCTURED, settle } from "./helpers.js";

const T = 120_000;
const cp = (...c: number[]) => String.fromCodePoint(...c);
const BS = cp(0x5c);
const ESC = cp(0x1b);
const ZWSP = cp(0x200b);

let p: Project | undefined;
let w: World | undefined;
beforeEach(() => {
  for (const v of PLAN_AUTH_VARS) vi.stubEnv(v, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  p?.cleanup();
  p = undefined;
  w?.cleanup();
  w = undefined;
});

// ------------------------------------------------------------------ the tester's own view of "bad"

/**
 * Characters that must never be raw in a log line, an error line or a journal line: every C0 control (TAB, LF and
 * CR included: one line), DEL, C1, the Unicode line and paragraph separators, bidi controls, zero-width and other
 * invisible format characters lint-chars lists, BOM, U+FFFD. Written independently of src/chars.ts.
 */
function rawBad(cpt: number): boolean {
  if (cpt < 0x20 || cpt === 0x7f || (cpt >= 0x80 && cpt <= 0x9f)) return true;
  if (cpt === 0x2028 || cpt === 0x2029 || cpt === 0xfffd || cpt === 0xfeff || cpt === 0x00ad) return true;
  if (cpt === 0x061c || cpt === 0x180e) return true;
  if (cpt >= 0x200b && cpt <= 0x200f) return true;
  if (cpt >= 0x202a && cpt <= 0x202e) return true;
  if (cpt >= 0x2060 && cpt <= 0x2064) return true;
  if (cpt >= 0x2066 && cpt <= 0x2069) return true;
  return cpt >= 0xd800 && cpt <= 0xdfff;
}
const badIn = (s: string) =>
  [...s].filter((ch) => rawBad(ch.codePointAt(0) as number)).map((ch) => (ch.codePointAt(0) as number).toString(16));

/** Normal text from many scripts: must come through every sink exactly as written. */
const NORMAL = [
  `Ünïcödé café naïve résumé`,
  `日本語のファイル名 中文 한국어`,
  `emoji ${cp(0x1f600)} ${cp(0x1f4c4)}report.md ${cp(0x1f680)}`,
  `Windows ${["C:", "Users", "Anil Kumar ML", "proj", "file.md"].join(BS)}`,
  `RTL letters ${cp(0x5e9, 0x5dc, 0x5d5, 0x5dd)} ${cp(0x627, 0x644, 0x639, 0x631, 0x628, 0x64a, 0x629)}`,
  `combining e${cp(0x301)} a${cp(0x308)}`,
  `math ${cp(0x2211)} ${cp(0x221e)} ${cp(0x3c0)} quotes ${cp(0x201c)}x${cp(0x201d)} dash ${cp(0x2014)}`,
  `heart ${cp(0x2764, 0xfe0f)} flag ${cp(0x1f1ee, 0x1f1f3)}`,
];

/** A value that holds every kind of text at once: normal, lint-chars-bad, a lone surrogate, look-alike escapes. */
const WEIRD = [
  ...NORMAL,
  `family ${cp(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)}`,
  `tab\there`,
  `breaks a${cp(0x2028)}b${cp(0x2029)}c${cp(0x85)}d`,
  `term ${ESC}[31mred${ESC}[0m ${cp(0x9b)}2J bs${cp(0x08)} del${cp(0x7f)} bel${cp(0x07)}`,
  `bidi ${cp(0x202e)}txt.exe${cp(0x202c)} ${cp(0x2066)}x${cp(0x2069)}`,
  `invisible a${ZWSP}b${cp(0xfeff)}c${cp(0xad)}d${cp(0x2060)}e`,
  `replacement ${cp(0xfffd)}`,
  `lone ${cp(0xd800)} and ${cp(0xdc00)}`,
  `escape text ${BS}u2028 ${BS}u001b ${BS}n and <U+001B> literal`,
].join(" | ");

// ======================================================================== 1. journal replay (T12 is the oracle)

const JOURNAL_SRC = `type Msg {
  words: text
}
agent Talker {
  model: "haiku"
  tools: []
  prompt: """TALK"""
  say() -> Msg """Say something."""
  echo(m: text) -> Msg """Echo {{m}}."""
}
program J(doc: ref<Doc>) {
  let a = new Talker()
  let s = a.say()
  let t = a.echo(m: s.words)
  let g = new HumanGate()
  let d = await approval(doc, by: g, ask: "go?")
  return t
}
`;
const DOC = "ult://Author/a1/public/draft.md";
const SAY = { words: WEIRD };
const ECHO = { words: `${WEIRD} echoed` };

function journalProject(): { p: Project; fx: string; empty: string; args: string[] } {
  const proj = makeProject();
  writeDoc(proj.root, DOC);
  proj.write("j.ult", JOURNAL_SRC);
  const fx = proj.fixtures("fx", {
    "Talker.say": [[{ structured: SAY }]],
    "Talker.echo": [[{ structured: ECHO }]],
  } as Record<string, FakeStep[][]>);
  // On resume every call must replay from the journal: a live call would find no fixture and fail.
  const empty = proj.fixtures("fx-empty", { "Talker.say": [], "Talker.echo": [] });
  return { p: proj, fx, empty, args: ["run", "j.ult", "--arg", `doc=${DOC}`, "--driver", "fake", "--fixtures", fx] };
}

function journalLines(root: string, runId: string): string[] {
  const text = readFileSync(join(root, ".ultron", "runs", runId, "journal.jsonl"), "utf8");
  expect(text.endsWith("\n")).toBe(true);
  return text.slice(0, -1).split("\n");
}

describe("T31 verify2 [consumer] journal.jsonl through safeJson: `ultron resume` replays it (T12 oracle)", () => {
  it(
    "[consumer] two chained calls whose outputs hold every kind of text: paused, resumed with no live call, same value, every journal line clean",
    async () => {
      const j = journalProject();
      p = j.p;
      const first = await ultron(p, j.args, "quit\n");
      expect(first.code, show(first)).toBe(75);
      const id = runIdOf(first.stdout) as string;
      const lines = journalLines(p.root, id);
      expect(lines.length).toBeGreaterThanOrEqual(3);
      for (const l of lines) expect(badIn(l), l.slice(0, 200)).toEqual([]);
      // The recorded outputs parse back to exactly the values the driver returned (lossless).
      const entries = journalOf(p.root, id);
      const say = entries.filter((e) => e.key === "Talker.say");
      const echo = entries.filter((e) => e.key === "Talker.echo");
      expect(say).toHaveLength(1);
      expect(echo).toHaveLength(1);
      expect(JSON.stringify(say[0]?.output)).toContain(JSON.stringify(WEIRD));
      expect(JSON.stringify(echo[0]?.output)).toContain(JSON.stringify(ECHO.words));

      const second = await ultron(p, ["resume", id, "--driver", "fake", "--fixtures", j.empty], "approve\nok\n");
      expect(second.code, show(second)).toBe(0);
      expect(runIdOf(second.stdout)).toBe(id);
      expect(resultOf(second.stdout)).toEqual(ECHO);
      expect(`${second.stdout}${second.stderr}`).not.toMatch(/corrupt|inputHash|does not match|mismatch/i);
      expect(journalOf(p.root, id).filter((e) => e.key === "Talker.say")).toHaveLength(1);
    },
    T,
  );

  it(
    "[toctou] a journal written before this change (raw DEL, C1, U+2028, bidi, ZWSP bytes) still replays to the same value",
    async () => {
      const j = journalProject();
      p = j.p;
      const first = await ultron(p, j.args, "quit\n");
      expect(first.code, show(first)).toBe(75);
      const id = runIdOf(first.stdout) as string;
      const file = join(p.root, ".ultron", "runs", id, "journal.jsonl");
      const before = readFileSync(file, "utf8");
      // What the pre-round-2 writer produced: plain JSON.stringify of the same entries.
      const old = `${journalLines(p.root, id)
        .map((l) => JSON.stringify(JSON.parse(l)))
        .join("\n")}\n`;
      expect(old).not.toBe(before);
      expect(old).toContain(cp(0x2028));
      expect(old).toContain(cp(0x202e));
      writeFileSync(file, old, "utf8");
      const second = await ultron(p, ["resume", id, "--driver", "fake", "--fixtures", j.empty], "approve\nok\n");
      expect(second.code, show(second)).toBe(0);
      expect(resultOf(second.stdout)).toEqual(ECHO);
    },
    T,
  );

  it(
    "[repeated] paused, resumed and paused again, then resumed: entries from both writers replay; no call runs twice",
    async () => {
      const j = journalProject();
      p = j.p;
      const first = await ultron(p, j.args, "quit\n");
      expect(first.code, show(first)).toBe(75);
      const id = runIdOf(first.stdout) as string;
      const again = await ultron(p, ["resume", id, "--driver", "fake", "--fixtures", j.empty], "quit\n");
      expect(again.code, show(again)).toBe(75);
      const last = await ultron(p, ["resume", id, "--driver", "fake", "--fixtures", j.empty], "approve\nok\n");
      expect(last.code, show(last)).toBe(0);
      expect(resultOf(last.stdout)).toEqual(ECHO);
      const entries = journalOf(p.root, id);
      expect(entries.filter((e) => e.key === "Talker.say")).toHaveLength(1);
      expect(entries.filter((e) => e.key === "Talker.echo")).toHaveLength(1);
      for (const l of journalLines(p.root, id)) expect(badIn(l)).toEqual([]);
    },
    T,
  );
});

describe("T31 verify2 safeJson: lossless and one plain line", () => {
  const VALUES: unknown[] = [
    WEIRD,
    { [`k${cp(0x202e)}ey${ESC}`]: [WEIRD, { deep: [[cp(0x2028)], { [ZWSP]: cp(0xd800) }] }] },
    `${BS}u2028`,
    cp(0x2028),
    "<U+001B>",
    ESC,
    `${BS}u001b`,
    "",
    [null, true, 0, -1.5, 1e21, "x"],
    { a: undefined, b: 1 },
    ...NORMAL,
  ];

  it("[nested] every value (keys and values at any depth) parses back equal and the line has no raw bad character", () => {
    for (const v of VALUES) {
      const line = safeJson(v);
      expect(badIn(line), JSON.stringify(v)).toEqual([]);
      expect(JSON.parse(line)).toEqual(JSON.parse(JSON.stringify(v)));
    }
  });

  it("[repeated] different values never share a line (no two values collapse into one journal entry)", () => {
    const seen = new Map<string, unknown>();
    for (const v of VALUES) {
      const line = safeJson(v);
      if (seen.has(line)) expect(seen.get(line)).toEqual(v);
      seen.set(line, v);
    }
    expect(seen.size).toBe(VALUES.length);
  });

  it("[over-refusal] normal text stays as written in the line (not escaped)", () => {
    for (const s of NORMAL) expect(safeJson(s)).toBe(JSON.stringify(s));
  });

  it("[wrong type] a cyclic value, a BigInt and a throwing toJSON throw (as JSON.stringify did): never written as null", () => {
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(() => safeJson(cyc)).toThrow(TypeError);
    expect(() => safeJson(1n)).toThrow(TypeError);
    expect(() =>
      safeJson({
        toJSON() {
          throw new Error("boom");
        },
      }),
    ).toThrow("boom");
  });
});

// ======================================================================== 2. logLine properties

describe("T31 verify2 logLine: one line, bounded, idempotent", () => {
  const TEXTS = [
    WEIRD,
    "<U+001B>[31m already shown",
    `a${"\r\n".repeat(5)}b\t\tc`,
    `${ESC}`.repeat(20_000),
    ZWSP.repeat(70_000),
    "x".repeat(100_000),
    `${"a".repeat(MAX_LOG_LINE - 1)}${cp(0x1f600)}tail`,
    ...NORMAL,
  ];

  it("[repeated] logLine(logLine(x)) === logLine(x), and keepInvisible first then the full rule equals the full rule", () => {
    for (const t of TEXTS) {
      const once = logLine(t);
      expect(logLine(once)).toBe(once);
      if (t.length < 60_000) expect(logLine(logLine(t, { keepInvisible: true }))).toBe(once);
    }
  });

  it("[consumer] a 100,000-character text: at most MAX_LOG_LINE units, the start kept, a note naming the full length", () => {
    const t = `head ${"x".repeat(100_000)}`;
    const l = logLine(t);
    expect(l.length).toBeLessThanOrEqual(MAX_LOG_LINE);
    expect(l.startsWith("head xxx")).toBe(true);
    expect(l).toContain(String(t.length));
  });

  it("[nested] the cut never splits a surrogate pair (no lone surrogate in the output)", () => {
    for (let k = 0; k < 80; k++) {
      const t = `${"a".repeat(MAX_LOG_LINE - 70 + k)}${cp(0x1f600).repeat(50)}`;
      const l = logLine(t);
      expect(badIn(l)).toEqual([]);
    }
  });

  it("[over-refusal] normal text is unchanged; TAB inside text becomes one space; literal <U+001B> text stays as written", () => {
    for (const s of NORMAL) expect(logLine(s)).toBe(s);
    expect(logLine("a\tb")).toBe("a b");
    expect(logLine("model wrote <U+001B> literally")).toBe("model wrote <U+001B> literally");
  });

  it("[consumer] invisible characters outside lint-chars' list: never a line break or terminal control in the output", () => {
    const outside = [0xe0041, 0xe007f, 0x2065, 0xfe0f, 0xe0100, 0x3164, 0x115f, 0x1160, 0xffa0, 0xfff9, 0xfffb];
    for (const c of [...outside, 0xfffc, 0x034f]) {
      const l = logLine(`a${cp(c)}b`);
      expect(controlChars(l)).toEqual([]);
      const splitters = [0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x85, 0x2028, 0x2029];
      expect([...l].filter((ch) => splitters.includes(ch.codePointAt(0) as number))).toEqual([]);
    }
  });
});

// ======================================================================== 3. std/text.ts kept the same set

describe("T31 verify2 [over-refusal] std/text.ts now uses badChar: gates and Decision docs clean exactly the same set", () => {
  // The pre-round-2 definition (src/std/text.ts at 200e559), restated from its code points.
  const INV = new Set([0x00ad, 0x180e, 0x200b, 0x200c, 0x200d, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0xfeff]);
  const BIDI = new Set([
    0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
  ]);
  const oldBad = (c: number) => {
    if (c === 0x09) return false;
    if (c < 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f)) return true;
    return INV.has(c) || BIDI.has(c) || c === 0x2028 || c === 0x2029 || c === 0xfffd;
  };

  it("[over-refusal] every BMP code point and a spread of astral ones: hasBadChars and cleanText agree with the old rule", () => {
    const diff: string[] = [];
    const check = (c: number) => {
      const s = cp(c);
      if (hasBadChars(s) !== oldBad(c) || (cleanText(s) === "") !== oldBad(c)) diff.push(c.toString(16));
    };
    for (let c = 0; c <= 0xffff; c++) check(c);
    for (let c = 0x10000; c <= 0x10ffff; c += 0x101) check(c);
    for (const c of [0x1f600, 0x1f468, 0xe0041, 0xe0100]) check(c);
    expect(diff).toEqual([]);
  });
});

// ======================================================================== 4. CLI lines

const ERR_SRC = `type Msg {
  words: text
}
agent Talker {
  model: "haiku"
  tools: []
  prompt: """TALK"""
  say() -> Msg """Say something."""
}
program E() {
  let a = new Talker()
  let s = a.say()
  return s
}
`;

async function inProcess(proj: Project, argv: string[], input = "") {
  const out = sink();
  const err = sink();
  const stdin = new PassThrough();
  stdin.end(input);
  const code = await main(argv, { stdout: out, stderr: err, stdin, cwd: proj.root, env: {} });
  return { code, stdout: out.text(), stderr: err.text() };
}

describe("T31 verify2 CLI error:, result:, check output", () => {
  it(
    "[consumer] an uncaught error quoting a multi-line model-chosen key with ESC, CSI, bidi: exactly one error: line, every word kept, no raw control",
    async () => {
      p = makeProject();
      p.write("e.ult", ERR_SRC);
      const msg = `first line\nsecond line\r\nat frame (${["C:", "x", "y.js"].join(BS)}:1:2)${ESC}[2J${cp(0x9b)}31m${cp(0x202e)}end`;
      // A ContractViolation message quotes the model-chosen key (an extra property), as an uncaught error would.
      const step = { structured: { words: "w", [msg]: 1 } } as unknown as FakeStep;
      const fx = p.fixtures("fx", { "Talker.say": [[step], [step], [step], [step], [step], [step]] });
      const r = await inProcess(p, ["run", "e.ult", "--driver", "fake", "--fixtures", fx]);
      expect(r.code, `${r.stdout}\n${r.stderr}`).toBe(1);
      const lines = r.stderr.split("\n").filter((l) => l !== "");
      const errs = lines.filter((l) => l.startsWith("error: "));
      expect(errs, r.stderr).toHaveLength(1);
      const e = errs[0] as string;
      expect(e).toContain("first line second line at frame (");
      expect(e).toContain(`${["C:", "x", "y.js"].join(BS)}:1:2)`);
      expect(e).toContain("<U+001B>[2J<U+009B>31m<U+202E>end");
      expect(lines.filter((l) => l.includes("second line"))).toEqual([e]);
      expect(controlChars(r.stderr)).toEqual([]);
      expect(badIn(e)).toEqual([]);
    },
    T,
  );

  it(
    "[over-refusal] an uncaught error quoting a key in other scripts, emoji, a Windows path: the error: line reads exactly as written",
    async () => {
      p = makeProject();
      p.write("e.ult", ERR_SRC);
      const msg = NORMAL.join(" / ");
      // A ContractViolation message quotes the model-chosen key (an extra property), as an uncaught error would.
      const step = { structured: { words: "w", [msg]: 1 } } as unknown as FakeStep;
      const fx = p.fixtures("fx", { "Talker.say": [[step], [step], [step], [step], [step], [step]] });
      const r = await inProcess(p, ["run", "e.ult", "--driver", "fake", "--fixtures", fx]);
      expect(r.code).toBe(1);
      const e = r.stderr.split("\n").find((l) => l.startsWith("error: ")) as string;
      expect(e, r.stderr).toContain(msg);
    },
    T,
  );

  it(
    "[over-refusal] result: keeps letters, CJK, emoji and backslashes as they are and still parses back exactly",
    async () => {
      p = makeProject();
      p.write("e.ult", ERR_SRC);
      const body = NORMAL.join(" / ");
      const fx = p.fixtures("fx", { "Talker.say": [[{ structured: { words: body } }]] });
      const r = await inProcess(p, ["run", "e.ult", "--driver", "fake", "--fixtures", fx]);
      expect(r.code, r.stderr).toBe(0);
      expect(resultOf(r.stdout)).toEqual({ words: body });
      const line = r.stdout.split("\n").find((l) => l.startsWith("result: ")) as string;
      for (const s of NORMAL) expect(line).toContain(JSON.stringify(s).slice(1, -1));
      expect(line).toContain(cp(0x65e5, 0x672c, 0x8a9e));
    },
    T,
  );

  it("[consumer] `ultron check` diagnostics are not flattened: one line per error, then the count line", async () => {
    p = makeProject();
    p.write(
      "bad.ult",
      `agent A {\n  model: "haiku"\n  tools: ["Nope1"]\n}\nagent A {\n  model: 42\n}\nprogram P() {\n  return x\n}\n`,
    );
    const r = await inProcess(p, ["check", "bad.ult"]);
    expect(r.code).toBe(2);
    const lines = r.stderr.split("\n").filter((l) => l !== "");
    const count = lines.find((l) => /^\d+ error\(s\) in /.test(l)) as string;
    expect(count, r.stderr).toBeDefined();
    const n = Number(count.split(" ")[0]);
    expect(n).toBeGreaterThanOrEqual(2);
    // Each diagnostic is its own `<path>[:line:col]: error: ...` line (T16/T28 format), not one flattened line.
    expect(lines.filter((l) => l.includes(": error: ")).length, r.stderr).toBe(n);
    expect(lines).toHaveLength(n + 1);
  });
});

// ======================================================================== 5. run.log through the real CLI

const LOG_SRC = `type Card {
  title: text
}
agent Keeper {
  model: "haiku"
  tools: ["Read"]
  workspace: "read"
  prompt: """KEEPER"""
  card() -> Card """Make a card."""
}
program L() {
  let k1 = new Keeper()
  let c1 = k1.card()
  let k2 = new Keeper()
  let c2 = k2.card()
  return c2
}
`;

async function runWithModel(proj: Project, batches: string[][]) {
  const cli = fakeCli((ctx) => [
    ...(batches[ctx.n] ?? []).map((t): ModelStep => ({ tool: t, input: {} })),
    { tool: STRUCTURED, input: { title: "t" } },
  ]);
  const out = sink();
  const err = sink();
  const stdin = new PassThrough();
  stdin.end();
  const code = await main(
    ["run", "l.ult"],
    { stdout: out, stderr: err, stdin, cwd: proj.root, env: {} },
    { sdkDriver: (x) => new SdkDriver({ ...x, query: cli.query }) },
  );
  const runs = join(proj.root, ".ultron", "runs");
  const id = readdirSync(runs)[0] as string;
  return { code, out: out.text(), err: err.text(), log: readFileSync(join(runs, id, "run.log"), "utf8") };
}

/** How run.log must show a model-chosen name (the tester's statement of the claimed rule). */
function shownAs(s: string): string {
  let o = "";
  for (const ch of s) {
    const c = ch.codePointAt(0) as number;
    if (c === 0x09) o += " ";
    else if (rawBad(c)) o += `<U+${c.toString(16).toUpperCase().padStart(4, "0")}>`;
    else o += ch;
  }
  return o;
}

describe("T31 verify2 run.log written by wire() after the manager's own cleaning", () => {
  it(
    "[over-refusal] tool names in other scripts, with emoji, a Windows path or a tab: the deny line reads as written",
    async () => {
      p = makeProject();
      p.write("l.ult", LOG_SRC);
      const names = [
        `Outil${cp(0xe9)}_${cp(0x65e5, 0x672c)}`,
        `${cp(0x1f4c4)}report.md`,
        ["C:", "Users", "Anil Kumar ML", "a.md"].join(BS),
        `Tab\tName`,
        `${cp(0x5e9, 0x5dc, 0x5d5, 0x5dd)}Tool`,
      ];
      const r = await runWithModel(p, [names, []]);
      expect(r.code, `${r.out}\n${r.err}\n${r.log}`).toBe(0);
      for (const n of names) {
        const s = shownAs(n);
        const want = `deny Keeper.card ${s}: ${s} is not in this class's tools: allowlist`;
        expect(
          r.log.split("\n").filter((l) => l.endsWith(` ${want}`)),
          `${want}\n${r.log}`,
        ).toHaveLength(1);
      }
      expect(r.log).toContain(["C:", "Users", "Anil Kumar ML", "a.md"].join(BS));
      expect(r.log).toContain(cp(0x1f4c4));
    },
    T,
  );

  it(
    "[nested] manager boundary keeps ZWSP raw, run.log shows it once as <U+200B> (never <U+003C>U+200B> or a raw ZWSP)",
    async () => {
      p = makeProject();
      p.write("l.ult", LOG_SRC);
      const names = [
        `Structured${ZWSP}Output`,
        `E${ESC}[31mX`,
        `R${cp(0x202e)}gpj.exe`,
        `F${cp(0xfffd)}${cp(0xfeff)}`,
        `L${cp(0x2028)}2026-11-27T00:00:00.000Z deny forged`,
      ];
      const r = await runWithModel(p, [names.slice(0, 3), names.slice(3)]);
      expect(r.code, `${r.out}\n${r.err}\n${r.log}`).toBe(0);
      expect(badIn(r.log.replaceAll("\n", ""))).toEqual([]);
      expect(r.log).toContain(`deny Keeper.card Structured<U+200B>Output: Structured<U+200B>Output is not`);
      expect(r.log).toContain("E<U+001B>[31mX");
      expect(r.log).toContain("R<U+202E>gpj.exe");
      expect(r.log).toContain("F<U+FFFD><U+FEFF>");
      expect(r.log).not.toContain("<U+003C>");
      expect(r.log.split("\n").filter((l) => l.includes("deny forged"))).toHaveLength(1);
      for (const l of r.log.split("\n").filter((x) => x !== "")) {
        expect(l).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \S/);
      }
    },
    T,
  );

  it(
    "[consumer] a 100,000-character tool name: the deny line in run.log is bounded and says it was cut",
    async () => {
      p = makeProject();
      p.write("l.ult", LOG_SRC);
      const long = `Big${"x".repeat(100_000)}`;
      const r = await runWithModel(p, [[long], []]);
      expect(r.code, `${r.out}\n${r.err}`).toBe(0);
      const deny = r.log.split("\n").filter((l) => l.includes(" deny Keeper.card Bigxxx"));
      expect(deny).toHaveLength(1);
      expect((deny[0] as string).length).toBeLessThanOrEqual(MAX_LOG_LINE + 30);
      expect(deny[0]).toMatch(/cut/);
    },
    T,
  );
});

// ======================================================================== 6. cleaned text never reaches the model or a program's error

const CARD_SRC = `package t31r
type Card {
  title: text
}
agent Keeper {
  model: "haiku"
  tools: ["Read"]
  workspace: "read"
  prompt: """KEEPER"""
  card() -> Card """Make a card."""
}
`;

describe("T31 verify2 [indirection] the cleaner stays at the log sinks: prompts, errors and docs keep the raw full text", () => {
  const badKey = `k${ESC}[2J${ZWSP}${cp(0x202e)}${"y".repeat(70_000)}`;

  /** SessionManager on the offline FakeDriver: it hands the runtime whatever the fixture says (no CLI validator). */
  async function fakeRig(steps: FakeStep[][]) {
    w = makeWorld();
    const file = join(w.root, "r.ult");
    writeFileSync(file, CARD_SRC, "utf8");
    const built = await buildFile(w.root, file);
    const driver = new FakeDriver({ fixtures: { "Keeper.card": steps } });
    const log: string[] = [];
    const manager = new SessionManager({
      driver,
      classes: built.classes,
      schemas: built.schemas,
      projectRoot: w.root,
      workspaceRoot: w.workspace,
      facts: FACTS,
      log: (l) => log.push(l),
    });
    const out = await settle(
      manager.call({ objectDir: w.objectDir("Keeper", "k1"), className: "Keeper", method: "card", args: {} }),
    );
    return { out, log, prompts: driver.requests.map((q) => q.prompt) };
  }

  it("[indirection] the repair prompt sent to the model names the bad key exactly (raw, 70,000+ characters, not cut)", async () => {
    const r = await fakeRig([[{ structured: { title: "t", [badKey]: 1 } }], [{ structured: { title: "t" } }]]);
    expect(r.out.ok, r.out.ok ? "" : r.out.error.message.slice(0, 300)).toBe(true);
    expect(r.prompts).toHaveLength(2);
    const repair = r.prompts[1] as string;
    expect(repair).toContain(badKey);
    expect(repair).not.toContain("<U+001B>");
    expect(repair).not.toMatch(/\[cut: the text was/);
    expect(r.log.some((l) => l.startsWith("repair Keeper.card #1:"))).toBe(true);
  });

  it("[indirection] a ContractViolation the program gets keeps the raw key in message and errors (never <U+...> or cut)", async () => {
    const bad = [{ structured: { title: "t", [badKey]: 1 } }];
    const r = await fakeRig([bad, bad, bad, bad, bad, bad]);
    expect(r.out.ok).toBe(false);
    if (r.out.ok) return;
    expect(r.out.error.kind).toBe("ContractViolation");
    expect(r.out.error.message).toContain(badKey);
    expect(r.out.error.errors.join("|")).toContain(badKey);
    expect(r.out.error.message).not.toContain("<U+");
    expect(r.out.error.message).not.toMatch(/\[cut: the text was/);
    for (const l of r.log) expect(l).not.toContain("y".repeat(100));
  });

  it(
    "[consumer] try ... escalate: the Escalation doc keeps the full 100,000-character problem; only run.log and stderr are bounded",
    async () => {
      p = makeProject();
      const key = `k${ESC}${"z".repeat(100_000)}`;
      p.write(
        "x.ult",
        `type Card {
  title: text
}
agent Keeper {
  model: "haiku"
  tools: []
  prompt: """KEEPER"""
  card() -> Card """Make a card."""
}
program X() {
  let esc = new FileEscalator()
  try {
    let k = new Keeper()
    let c = k.card()
  } escalate (e) to esc
  return "done"
}
`,
      );
      const step = [{ structured: { title: "t", [key]: 1 } }];
      const fx = p.fixtures("fx", { "Keeper.card": [step, step, step, step, step, step, step, step] });
      const r = await inProcess(p, ["run", "x.ult", "--driver", "fake", "--fixtures", fx]);
      expect(r.code, `${r.stdout}\n${r.stderr}`).toBe(3);
      const id = runIdOf(r.stdout) as string;
      const docs = escalationFiles(p.root, id);
      expect(docs).toHaveLength(1);
      const doc = readFileSync(docs[0] as string, "utf8");
      expect(doc).toContain("z".repeat(100_000));
      expect(doc).not.toMatch(/\[cut: the text was/);
      const log = readFileSync(join(p.root, ".ultron", "runs", id, "run.log"), "utf8");
      for (const l of log.split("\n")) expect(l.length).toBeLessThanOrEqual(MAX_LOG_LINE + 30);
    },
    T,
  );
});

// ======================================================================== 7. dist/chars.js and scripts/ (inverted in round 3)

describe("T31 verify2 [missing] dist/chars.js imported ../scripts/lint-chars.mjs in round 2; since round 3 it must not", () => {
  it(
    "[missing] importing the built cleaner from another folder runs no lint scan, prints nothing and leaves the exit code 0",
    async () => {
      p = makeProject();
      const url = pathToFileURL(join(REPO, "dist", "chars.js")).href;
      const probe = p.write(
        "probe.mjs",
        `const m = await import(${JSON.stringify(url)});\nprocess.stdout.write(m.logLine("ok" + String.fromCodePoint(0x1b)));\n`,
      );
      const r = await runNode(probe, [], { cwd: p.root, env: p.env(), timeoutMs: 60_000 });
      expect(r.code, show(r)).toBe(0);
      expect(r.stdout).toBe("ok<U+001B>");
      expect(r.stderr).toBe("");
    },
    T,
  );

  it(
    "[consumer] `node dist/cli/bin.js check` in a project prints only the ok: line (no lint-chars output)",
    async () => {
      p = makeProject();
      p.write("hello.ult", readFileSync(join(REPO, "examples", "hello.ult"), "utf8"));
      const r = await runNode(BIN, ["check", "hello.ult"], { cwd: p.root, env: p.env(), timeoutMs: 60_000 });
      expect(r.code, show(r)).toBe(0);
      expect(r.stdout.trim().split("\n")).toHaveLength(1);
      expect(r.stdout).toMatch(/^ok: /);
      expect(`${r.stdout}${r.stderr}`).not.toMatch(/lint-chars/);
    },
    T,
  );

  it("[missing] the package does NOT ship scripts/ (T34) and nothing in dist/ imports or reads it; the checkout keeps it for lint", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { files?: string[] };
    // T34 tester round 1 (2026-11-27): this assertion used to require `files` to name scripts/, because in round 2
    // dist/chars.js imported ../scripts/lint-chars.mjs. Since round 3 dist/ is self-contained (src/char-class.ts holds
    // the one definition) and T34 requires that scripts/ does not ship. Measured: a tarball without scripts/,
    // installed into an empty prefix, runs check, build and an offline `run --driver fake`. So the rule is inverted:
    // a `files` list must exist and leave scripts/ out, and no string literal in any built module (an import
    // specifier or a path piece, comments not counted) names scripts/.
    expect(Array.isArray(pkg.files), "without a `files` list scripts/ would ship").toBe(true);
    expect((pkg.files ?? []).filter((f) => /^(\.\/|\/)?scripts(\/|$)/.test(f))).toEqual([]);
    const literalHits: string[] = [];
    const distDir = join(REPO, "dist");
    for (const rel of readdirSync(distDir, { recursive: true }) as string[]) {
      if (!rel.endsWith(".js")) continue;
      const sc = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard);
      sc.setText(readFileSync(join(distDir, rel), "utf8"));
      for (let k = sc.scan(); k !== ts.SyntaxKind.EndOfFileToken; k = sc.scan()) {
        const isStr =
          k === ts.SyntaxKind.StringLiteral ||
          k === ts.SyntaxKind.NoSubstitutionTemplateLiteral ||
          k === ts.SyntaxKind.TemplateHead;
        if (isStr && /(^|[/\\])scripts([/\\]|$)/.test(sc.getTokenValue())) literalHits.push(rel);
      }
    }
    expect(literalHits, "a built module names scripts/ in code").toEqual([]);
    const npmignore = join(REPO, ".npmignore");
    if (existsSync(npmignore)) expect(readFileSync(npmignore, "utf8")).not.toMatch(/^\/?scripts\/?$/m);
    expect(existsSync(join(REPO, "scripts", "lint-chars.mjs"))).toBe(true);
    // Round 3 (tester, 2026-11-27): this line used to pin `toContain("../scripts/lint-chars.mjs")`. That pinned a
    // regression: a copy of the package without scripts/ (the T29 sandbox, 63 red tests on the merged tree) died at
    // startup with ERR_MODULE_NOT_FOUND. The rule now is the opposite: the built dist/ is self-contained, so
    // dist/chars.js imports only files inside dist/ (./char-class.js). verify3.test.ts checks every dist module.
    const built = readFileSync(join(REPO, "dist", "chars.js"), "utf8");
    expect(built).not.toContain("../scripts/");
    const specs = [...built.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*"([^"]+)"/gm)].map((m) => m[1]);
    expect(specs).toEqual(["./char-class.js"]);
  });
});
