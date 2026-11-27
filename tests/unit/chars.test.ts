// T31 round 2 developer unit tests: the one definition of bad characters (scripts/lint-chars.mjs `classify`) and the
// cleaners built on it in src/chars.ts: `logLine` (one plain line for a log or an error line) and `safeJson` (one
// JSON line that parses back to the same value). Offline; no special character is written as escape text.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classify, scanText } from "../../scripts/lint-chars.mjs";
import { badChar, logLine, MAX_LOG_LINE, safeJson } from "../../src/chars.js";
import { cleanText, hasBadChars } from "../../src/std/text.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cp = (...c: number[]) => String.fromCodePoint(...c);
const unit = (n: number) => String.fromCharCode(n);
const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, "0");
const shown = (n: number) => `<U+${hex(n)}>`;

const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const NEL = 0x85;
const LS = 0x2028;
const PS = 0x2029;
const ESC = cp(0x1b);
const BACKSLASH = cp(0x5c);
const BREAKS = [LF, CR, NEL, LS, PS];
const isSurrogate = (n: number) => n >= 0xd800 && n <= 0xdfff;

/** Every code point of one lint-chars class. */
function ofClass(code: string): number[] {
  const out: number[] = [];
  for (let n = 0; n <= 0x10ffff; n++) if (!isSurrogate(n) && classify(n) === code) out.push(n);
  return out;
}
const CONTROL = ofClass("control");
const BIDI = ofClass("bidi");
const INVISIBLE = ofClass("invisible");

/**
 * True when `s` is safe to show as one line: nothing lint-chars forbids, no CR, LF or TAB, no lone surrogate.
 * With `invisibleOk`, the invisible class and U+FFFD may be there (the keepInvisible rule).
 */
function clean(s: string, invisibleOk = false): boolean {
  for (let i = 0; i < s.length; i++) {
    const n = s.codePointAt(i) ?? 0;
    if (n > 0xffff) i++;
    if (n === TAB || n === LF || n === CR || isSurrogate(n)) return false;
    const c = classify(n);
    if (c !== null && !(invisibleOk && (c === "invisible" || c === "replacement-char"))) return false;
  }
  return true;
}

const ORDINARY = [
  "",
  "deny Globber.probe Glob: Glob is not in this class's tools: allowlist",
  `caf${cp(0xe9)} ${cp(0x4e2d, 0x6587)} ${cp(0x92a, 0x930, 0x93f)}`,
  `report ${cp(0x1f600)}.md and ${cp(0x2764, 0xfe0f)}.md`,
  `a${cp(0xa0)}b`,
  `C:${BACKSLASH}git${BACKSLASH}ultron${BACKSLASH}x1b${BACKSLASH}new.md`,
  "already shown: <U+001B>[2K",
  "  two  spaces  and a trailing one ",
  "*.{md,txt} [a-z]? (x)|y ~ ` ' \" $ % & ; # !",
];

describe("T31 r2 one definition of bad characters", () => {
  it("badChar is lint-chars' classify for every code point, plus `surrogate` for a lone surrogate", () => {
    const differ: string[] = [];
    for (let n = 0; n <= 0x10ffff; n++) {
      const want = isSurrogate(n) ? "surrogate" : classify(n);
      if (badChar(n) !== want) differ.push(hex(n));
    }
    expect(differ).toEqual([]);
  });

  it("classify covers the classes lint-chars reports (the exported function is the one scanText uses)", () => {
    for (const n of [0x00, 0x1b, 0x7f, 0x9b, 0x200b, 0xfeff, 0x202e, LS, PS, 0xfffd]) {
      const reported = scanText(`a${cp(n)}`).map((p) => p.code);
      expect(reported, hex(n)).toEqual([classify(n)]);
    }
    for (const n of [TAB, LF, CR, 0x20, 0x41, 0xa0, 0xe9, 0x1f600, 0xfe0f]) expect(classify(n), hex(n)).toBeNull();
  });

  it("cleanText and hasBadChars use the same set (plus CR and LF; TAB and lone surrogates are kept, as before)", () => {
    const differ: string[] = [];
    for (let n = 0; n <= 0x10ffff; n++) {
      const want = !isSurrogate(n) && (n === LF || n === CR || classify(n) !== null);
      const ch = isSurrogate(n) ? unit(n) : cp(n);
      if (hasBadChars(ch) !== want || (cleanText(ch) === "") !== want) differ.push(hex(n));
    }
    expect(differ).toEqual([]);
  });

  it("one file holds the list of bidi and zero-width code points: src/char-class.js; no other in src/ or scripts/", () => {
    // Round 3: the definition lives in the runtime source, and the lint script imports it (never the other way).
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== "generated") walk(full);
        } else if (
          /\.(ts|mts|js|mjs)$/.test(e.name) &&
          /0x(202e|200b|2066|061c|200e|2060)\b/i.test(readFileSync(full, "utf8"))
        ) {
          hits.push(relative(REPO, full).split(sep).join("/"));
        }
      }
    };
    walk(join(REPO, "src"));
    walk(join(REPO, "scripts"));
    expect(hits).toEqual(["src/char-class.js"]);
  });
});

describe("T31 r2 logLine: one plain line", () => {
  it("ordinary text is returned as it is (non-ASCII letters, emoji, NBSP, backslashes, glob syntax)", () => {
    for (const s of ORDINARY) expect(logLine(s), JSON.stringify(s)).toBe(s);
  });

  it("every control character (C0 but TAB, LF, CR; DEL; C1 but NEL) becomes <U+XXXX>", () => {
    expect(CONTROL).toHaveLength(29 + 1 + 32);
    for (const n of CONTROL) {
      if (n === NEL) continue;
      expect(logLine(`a${cp(n)}b`), hex(n)).toBe(`a${shown(n)}b`);
    }
    expect(logLine(`${cp(0x00)}${cp(0x08)}${cp(0x07)}${cp(0x7f)}`)).toBe("<U+0000><U+0008><U+0007><U+007F>");
  });

  it("VT, FF, FS, GS, RS (line breaks for Python splitlines) are shown, never left raw", () => {
    const s = `(x)${cp(0x0b)}one${cp(0x0c)}two${cp(0x1c)}a${cp(0x1d)}b${cp(0x1e)}c`;
    expect(logLine(s)).toBe("(x)<U+000B>one<U+000C>two<U+001C>a<U+001D>b<U+001E>c");
  });

  it("a run of line breaks (CR, LF, CRLF, NEL, U+2028, U+2029) becomes one space, as in round 1", () => {
    for (const n of BREAKS) expect(logLine(`a${cp(n)}b`), hex(n)).toBe("a b");
    expect(logLine("a\r\nb")).toBe("a b");
    expect(logLine(`a\n\n\r${cp(NEL, LS, PS)}b`)).toBe("a b");
    expect(logLine("a\n b")).toBe("a  b");
    expect(logLine("\na\n")).toBe(" a ");
    expect(logLine(`Fake\n2026-11-27T00:00:00.000Z deny Keeper.card Read: forged`)).toBe(
      "Fake 2026-11-27T00:00:00.000Z deny Keeper.card Read: forged",
    );
  });

  it("a TAB becomes one space (one rule)", () => {
    expect(logLine("a\tb")).toBe("a b");
    expect(logLine("a\t\tb")).toBe("a  b");
    expect(logLine("\tindented")).toBe(" indented");
  });

  it("ESC sequences are shown: erase line, cursor home, OSC title, the 8-bit CSI, backspaces", () => {
    expect(logLine(`(x)FORGED${ESC}[2K${ESC}[1G`)).toBe("(x)FORGED<U+001B>[2K<U+001B>[1G");
    expect(logLine(`${ESC}]0;title${cp(0x07)}`)).toBe("<U+001B>]0;title<U+0007>");
    expect(logLine(`${cp(0x9b)}2K${cp(0x08).repeat(3)}ok`)).toBe("<U+009B>2K<U+0008><U+0008><U+0008>ok");
    expect(logLine(`${ESC}[31mred${ESC}[0m`)).toBe("<U+001B>[31mred<U+001B>[0m");
  });

  it("every bidi control is shown", () => {
    expect(BIDI.length).toBeGreaterThanOrEqual(12);
    for (const n of BIDI) expect(logLine(`a${cp(n)}b`), hex(n)).toBe(`a${shown(n)}b`);
    expect(logLine(`deny ${cp(0x202e)}wolla${cp(0x202c)}`)).toBe("deny <U+202E>wolla<U+202C>");
  });

  it("every invisible character (BOM included) and U+FFFD is shown", () => {
    expect(INVISIBLE.length).toBeGreaterThanOrEqual(11);
    for (const n of [...INVISIBLE, 0xfffd]) expect(logLine(`a${cp(n)}b`), hex(n)).toBe(`a${shown(n)}b`);
    expect(logLine(`${cp(0xfeff)}start`)).toBe("<U+FEFF>start");
    expect(logLine(`Structured${cp(0x200b)}Output`)).toBe("Structured<U+200B>Output");
  });

  it("keepInvisible leaves only the invisible class and U+FFFD raw; control, bidi, breaks, TAB, surrogates are still cleaned", () => {
    const keep = (s: string) => logLine(s, { keepInvisible: true });
    for (const n of [...INVISIBLE, 0xfffd]) expect(keep(`a${cp(n)}b`), hex(n)).toBe(`a${cp(n)}b`);
    for (const n of BIDI) expect(keep(`a${cp(n)}b`), hex(n)).toBe(`a${shown(n)}b`);
    for (const n of CONTROL) if (n !== NEL) expect(keep(`a${cp(n)}b`), hex(n)).toBe(`a${shown(n)}b`);
    for (const n of BREAKS) expect(keep(`a${cp(n)}b`), hex(n)).toBe("a b");
    expect(keep("a\tb")).toBe("a b");
    expect(keep(`a${unit(0xd800)}b`)).toBe("a<U+D800>b");
  });

  it("a lone surrogate is shown; a valid pair (an emoji) is kept", () => {
    expect(logLine(`a${unit(0xd800)}b`)).toBe("a<U+D800>b");
    expect(logLine(`a${unit(0xdc00)}b`)).toBe("a<U+DC00>b");
    expect(logLine(`${unit(0xdc00)}${unit(0xd800)}`)).toBe("<U+DC00><U+D800>");
    expect(logLine(unit(0xdbff))).toBe("<U+DBFF>");
    expect(logLine(`${unit(0xd83d)}${unit(0xde00)}`)).toBe(cp(0x1f600));
    expect(Buffer.from(logLine(`x${unit(0xd800)}`), "utf8").includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(false);
  });

  it("the result never holds a bad character, a line break, a TAB or a lone surrogate (random corpus)", () => {
    const pool = [
      ...CONTROL,
      ...BIDI,
      ...INVISIBLE,
      0xfffd,
      TAB,
      LF,
      CR,
      LS,
      PS,
      0x41,
      0x20,
      0xe9,
      0x1f600,
      0x3c,
      0x3e,
    ];
    let seed = 20261127;
    const next = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed % n;
    };
    const dirty: string[] = [];
    for (let k = 0; k < 400; k++) {
      let s = "";
      for (let j = next(40); j >= 0; j--) {
        const r = next(pool.length + 2);
        s += r >= pool.length ? unit(0xd800 + next(0x800)) : cp(pool[r] as number);
      }
      if (!clean(logLine(s)) || !clean(logLine(s, { keepInvisible: true }), true)) dirty.push(JSON.stringify(s));
    }
    expect(dirty).toEqual([]);
  });

  it("idempotent, and the full rule after the keepInvisible rule equals the full rule alone", () => {
    const samples = [
      ...ORDINARY,
      `a${ESC}[2K\r\n${cp(0x202e)}b${cp(0x200b)}\t${unit(0xd800)}${cp(0xfffd)}`,
      `${cp(0x9b)}${cp(0x85)}${cp(LS)}${cp(0xfeff)}`,
      "x".repeat(MAX_LOG_LINE + 500),
      ESC.repeat(MAX_LOG_LINE),
    ];
    for (const s of samples) {
      const once = logLine(s);
      expect(logLine(once), JSON.stringify(s.slice(0, 40))).toBe(once);
      const kept = logLine(s, { keepInvisible: true });
      expect(logLine(kept, { keepInvisible: true })).toBe(kept);
      if (s.length < 1000) expect(logLine(kept)).toBe(once);
    }
  });

  it("a long line is kept whole up to MAX_LOG_LINE (65 536) and cut above it, with a note that names the input length", () => {
    expect(MAX_LOG_LINE).toBe(65_536);
    const twenty = `deny Lister.card Glob: reason (x)${"a".repeat(20_000)}`;
    expect(logLine(twenty)).toBe(twenty);
    const exact = "b".repeat(MAX_LOG_LINE);
    expect(logLine(exact)).toBe(exact);
    const over = `deny X.y Glob: ${"c".repeat(1_000_000)}`;
    const cut = logLine(over);
    expect(cut.length).toBeLessThanOrEqual(MAX_LOG_LINE);
    expect(cut.length).toBeGreaterThan(MAX_LOG_LINE - 200);
    expect(cut.startsWith("deny X.y Glob: ccc")).toBe(true);
    expect(cut).toMatch(/c \.\.\.\[cut: the text was 1000015 characters\]$/);
    expect(clean(cut)).toBe(true);
  });

  it("the cut never splits an emoji or a <U+XXXX>", () => {
    for (let pad = 0; pad < 12; pad++) {
      const emoji = logLine(`${"p".repeat(pad)}${cp(0x1f600).repeat(MAX_LOG_LINE)}`);
      expect(emoji.length).toBeLessThanOrEqual(MAX_LOG_LINE);
      expect(clean(emoji), `pad ${pad}`).toBe(true);
      const esc = logLine(`${"p".repeat(pad)}${ESC.repeat(MAX_LOG_LINE)}`);
      expect(esc.length).toBeLessThanOrEqual(MAX_LOG_LINE);
      expect(esc, `pad ${pad}`).toMatch(/^p*(<U\+001B>)+ \.\.\.\[cut: the text was \d+ characters\]$/);
    }
  });

  it("a non-string value does not throw", () => {
    expect(logLine(undefined as unknown as string)).toBe("undefined");
    expect(logLine(42 as unknown as string)).toBe("42");
  });
});

describe("T31 r2 safeJson: one JSON line that parses back to the same value", () => {
  const NASTY = [...CONTROL, ...BIDI, ...INVISIBLE, 0xfffd, LS, PS, TAB, LF, CR].map((n) => cp(n)).join("x");

  it("ordinary values are exactly JSON.stringify", () => {
    for (const v of [null, 1, "plain", [1, "two"], { a: { b: `caf${cp(0xe9)} ${cp(0x1f600)}` } }, ORDINARY]) {
      expect(safeJson(v)).toBe(JSON.stringify(v));
    }
    expect(safeJson(undefined)).toBe("null");
  });

  it("every bad character is written as a JSON escape, in keys and in values, and the value round-trips", () => {
    const value = { [`k${cp(0x9b)}`]: NASTY, list: [`${ESC}[2K`, `${cp(0x202e)}x`, unit(0xd800)], n: 1 };
    const text = safeJson(value);
    expect(JSON.parse(text)).toEqual(value);
    const raw: number[] = [];
    for (const ch of text) {
      const n = ch.codePointAt(0) ?? 0;
      if (n === TAB || n === LF || n === CR || isSurrogate(n) || classify(n) !== null) raw.push(n);
    }
    expect(raw.map(hex)).toEqual([]);
    expect(text).toContain(`${BACKSLASH}u2028`);
    expect(text).toContain(`${BACKSLASH}u009b`);
    expect(text).toContain(`${BACKSLASH}u202e`);
  });

  it("an astral character stays as it is", () => {
    expect(safeJson(cp(0x1f600))).toBe(`"${cp(0x1f600)}"`);
  });
});
