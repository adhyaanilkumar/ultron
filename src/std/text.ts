// Text safety for gates (spec 5.5: plain output, no ANSI; lessons L14, L15): what a person types or an agent
// writes never puts control, bidi or invisible characters on the terminal or into a Decision doc.
import { badChar } from "../chars.js";

/**
 * True for every code point lint-chars forbids (the one definition, through src/chars.ts), plus CR and LF (gate
 * values are one line). TAB is allowed; a lone surrogate is left alone, as before T31.
 */
function bad(cp: number): boolean {
  if (cp === 0x0a || cp === 0x0d) return true;
  const c = badChar(cp);
  return c !== null && c !== "surrogate";
}

/** True when `s` holds any character `cleanText` would drop. */
export function hasBadChars(s: string): boolean {
  for (const ch of s) if (bad(ch.codePointAt(0) ?? 0)) return true;
  return false;
}

/** `s` without control, bidi, invisible and separator characters (and without CR/LF); TAB is kept. */
export function cleanText(s: string): string {
  let out = "";
  for (const ch of s) if (!bad(ch.codePointAt(0) ?? 0)) out += ch;
  return out;
}

const BACKSLASH = String.fromCodePoint(0x5c);

/**
 * A YAML double-quoted scalar for a clean one-line string. A backslash is written as the escape `\x5C`, so the
 * file never holds a backslash followed by `u` (lint-chars L15); a quote is escaped. The caller cleans first.
 */
export function yamlString(s: string): string {
  let out = '"';
  for (const ch of cleanText(s)) {
    if (ch === BACKSLASH) out += `${BACKSLASH}x5C`;
    else if (ch === '"') out += `${BACKSLASH}"`;
    else out += ch;
  }
  return `${out}"`;
}
