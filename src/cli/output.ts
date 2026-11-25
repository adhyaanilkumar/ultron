// T16 plain-text output (spec 5.5, lessons L1, L14, L15): no colour or ANSI, on a TTY too, whatever NO_COLOR or
// FORCE_COLOR say. Every write is cleaned, so text from errors, agents or gates cannot put control characters on
// the terminal.
import { cleanText } from "../std/text.js";

export interface OutStream {
  write(text: string): unknown;
  isTTY?: boolean;
}

/** `s` without ESC, C0 (except TAB and LF), DEL, C1, bidi or invisible characters. CR is dropped. */
export function plain(s: string): string {
  return s.split("\n").map(cleanText).join("\n");
}

/** A stream whose every write goes through `plain`. */
export function plainWriter(stream: OutStream): OutStream & { line(text: string): void } {
  return {
    write(text: string) {
      return stream.write(plain(String(text)));
    },
    line(text: string) {
      stream.write(`${plain(text)}\n`);
    },
  };
}

const BACKSLASH = String.fromCodePoint(0x5c);

/** A JSON `\uXXXX` escape for one UTF-16 unit, built from code points (no escape text in this source). */
function jsonEscape(unit: number): string {
  return `${BACKSLASH}u${unit.toString(16).padStart(4, "0")}`;
}

/**
 * `result: <json>` with every character that `plain` would drop written as a visible JSON escape instead, so the
 * line is plain text and `JSON.parse` gives back exactly the program's value. Ordinary text stays as it is.
 */
export function resultLine(value: unknown): string {
  const json = JSON.stringify(value === undefined ? null : value) ?? "null";
  let out = "";
  for (const ch of json) {
    if (plain(ch) === ch) out += ch;
    else for (let i = 0; i < ch.length; i++) out += jsonEscape(ch.charCodeAt(i));
  }
  return `result: ${out}`;
}
