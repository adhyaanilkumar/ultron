// Text safety for gates (spec 5.5: plain output, no ANSI; lessons L14, L15): what a person types or an agent
// writes never puts control, bidi or invisible characters on the terminal or into a Decision doc.

const INVISIBLE = new Set([0x00ad, 0x180e, 0x200b, 0x200c, 0x200d, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0xfeff]);
const BIDI = new Set([0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]);

/** True for every code point lint-chars forbids, plus CR and LF (gate values are one line). TAB is allowed. */
function bad(cp: number): boolean {
  if (cp === 0x09) return false;
  if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) return true;
  return INVISIBLE.has(cp) || BIDI.has(cp) || cp === 0x2028 || cp === 0x2029 || cp === 0xfffd;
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
