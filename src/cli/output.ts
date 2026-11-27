// T16 plain-text output (spec 5.5, lessons L1, L14, L15): no colour or ANSI, on a TTY too, whatever NO_COLOR or
// FORCE_COLOR say. Every write is cleaned, so text from errors, agents or gates cannot put control characters on
// the terminal.
import { safeJson } from "../chars.js";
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

/**
 * `result: <json>` with every character that `plain` would drop written as a visible JSON escape instead, so the
 * line is plain text and `JSON.parse` gives back exactly the program's value. Ordinary text stays as it is.
 * The escaping is the shared `safeJson` (T31 round 2), the one the journal uses too.
 */
export function resultLine(value: unknown): string {
  return `result: ${safeJson(value)}`;
}
