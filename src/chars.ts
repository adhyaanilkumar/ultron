// Bad characters, and the cleaners every sink uses (T31 round 2; lessons L14, L15).
//
// Text the model can influence (a tool name, a Glob pattern, a path, an answer, an error built from them) must
// never reach a log line, an error line or a journal line raw: a control character can split the line for a line
// splitter or drive a terminal (ESC, the 8-bit CSI, backspace), a bidi control can reorder what a reader sees.
//
// There is one definition of "bad": `classify` in ./char-class.js, the same function `npm run lint` runs over
// the source (the lint script imports it from src/; the runtime never imports a lint script, so the built dist/
// needs nothing outside itself: round 3). Nothing else in src/ keeps a list of its own; a character added there
// is cleaned everywhere. Sinks call these functions on the whole line, once, whoever built it:
//   logLine  - run.log (cli/run.ts `wire`), the SessionManager's log callback, the CLI's `error:` / `paused:` lines
//   safeJson - journal.jsonl (runtime/journal.ts), the CLI's `result:` line
//   badChar  - std/text.ts `cleanText` (gate prompts, Decision docs, the console writer)
import { type CharClass, classify } from "./char-class.js";

export type BadClass = CharClass | "surrogate";

const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const NEL = 0x85;
const LINE_SEPARATOR = 0x2028;
const PARAGRAPH_SEPARATOR = 0x2029;
const BACKSLASH = String.fromCodePoint(0x5c);

/**
 * The class of a bad code point, or null. The shared set, plus `surrogate`: a lone UTF-16 surrogate never shows
 * up in a decoded file (lint-chars sees U+FFFD there), but a string in memory can hold one, and written to a file
 * it turns into U+FFFD. TAB, LF and CR are not bad here (they are fine in a source file); each cleaner has its own
 * rule for them.
 */
export function badChar(cp: number): BadClass | null {
  if (cp >= 0xd800 && cp <= 0xdfff) return "surrogate";
  return classify(cp);
}

function isLineBreak(cp: number): boolean {
  return cp === LF || cp === CR || cp === NEL || cp === LINE_SEPARATOR || cp === PARAGRAPH_SEPARATOR;
}

/** A bad character as visible text: `<U+001B>`. No backslash, so it is never escape text in a file (L15). */
function shown(cp: number): string {
  return `<U+${cp.toString(16).toUpperCase().padStart(4, "0")}>`;
}

/** The longest line `logLine` returns, in UTF-16 units. A 20 000-character denial reason must stay whole. */
export const MAX_LOG_LINE = 65_536;
/** Room kept for the cut note. */
const CUT_ROOM = 64;

export interface LogLineOptions {
  /**
   * Leave the classes `invisible` and `replacement-char` as they are. Only for a boundary that is not the last
   * one before a file or a terminal and must hand over a name exactly (the SessionManager's log callback); these
   * characters cannot break a line, move a cursor or reorder text. Everything else is cleaned as usual.
   */
  keepInvisible?: boolean;
}

/**
 * `text` as one line of plain text for a log or an error line:
 * - a run of line breaks (CR, LF, NEL, U+2028, U+2029) becomes one space;
 * - a TAB becomes one space;
 * - every other bad character (control, bidi, invisible, U+FFFD, a lone surrogate) becomes `<U+XXXX>`;
 * - a result longer than MAX_LOG_LINE is cut at a character boundary and ends with a note.
 * Ordinary text comes back unchanged, and `logLine(logLine(s)) === logLine(s)`.
 */
export function logLine(text: string, o: LogLineOptions = {}): string {
  const s = typeof text === "string" ? text : String(text);
  const keepInvisible = o.keepInvisible === true;
  let out = "";
  /** `out.length` at the last character boundary that still leaves room for the cut note. */
  let cutAt = 0;
  let inBreak = false;
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i) ?? 0;
    const width = cp > 0xffff ? 2 : 1;
    let piece: string;
    if (isLineBreak(cp)) {
      piece = inBreak ? "" : " ";
      inBreak = true;
    } else {
      inBreak = false;
      if (cp === TAB) {
        piece = " ";
      } else {
        const bad = badChar(cp);
        const keep = bad === null || (keepInvisible && (bad === "invisible" || bad === "replacement-char"));
        piece = keep ? s.slice(i, i + width) : shown(cp);
      }
    }
    i += width;
    if (out.length + piece.length > MAX_LOG_LINE) {
      return `${out.slice(0, cutAt)} ...[cut: the text was ${s.length} characters]`;
    }
    out += piece;
    if (out.length <= MAX_LOG_LINE - CUT_ROOM) cutAt = out.length;
  }
  return out;
}

/**
 * `JSON.stringify(value)` (`undefined` as `null`) with every bad character written as a JSON escape built from
 * its UTF-16 units: one physical line of plain text, and `JSON.parse` gives back exactly the value. Ordinary
 * text stays as it is.
 */
export function safeJson(value: unknown): string {
  const json = JSON.stringify(value === undefined ? null : value) ?? "null";
  let out = "";
  let from = 0;
  for (let i = 0; i < json.length; ) {
    const cp = json.codePointAt(i) ?? 0;
    const width = cp > 0xffff ? 2 : 1;
    // JSON.stringify already escapes TAB, LF, CR and lone surrogates; they are listed so the result never
    // depends on that.
    if (cp === TAB || cp === LF || cp === CR || badChar(cp) !== null) {
      out += json.slice(from, i);
      for (let k = 0; k < width; k++) {
        const hex = json
          .charCodeAt(i + k)
          .toString(16)
          .padStart(4, "0");
        out += `${BACKSLASH}u${hex}`;
      }
      from = i + width;
    }
    i += width;
  }
  return from === 0 ? json : out + json.slice(from);
}
