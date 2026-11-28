// @ts-check
// The one definition of a bad character (T31 round 3; lessons L14, L15).
//
// Two users, one direction:
//   - the runtime: src/chars.ts (`badChar`, `logLine`, `safeJson`) imports this file, and tsc emits it to
//     dist/char-class.js (tsconfig.json `allowJs`), so the built dist/ needs nothing outside itself;
//   - the lint script: scripts/lint-chars.mjs imports this file from src/, so `npm run lint` needs no build.
// The runtime never imports from scripts/. This is plain JavaScript on purpose: a .ts file would need a TypeScript step,
// and the lint script must run on a fresh checkout.
//
// Every special character is written as a numeric code point, never as escape text: this file is linted too.

/** @typedef {"invisible" | "bidi" | "line-separator" | "paragraph-separator" | "replacement-char" | "control"} CharClass */

const BOM = 0xfeff;
const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;

const INVISIBLE = new Set([0x00ad, 0x180e, 0x200b, 0x200c, 0x200d, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, BOM]);
const BIDI = new Set([0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]);

/**
 * Classify one code point: the class of a bad character, or null. TAB, LF and CR are not bad here (they are fine
 * in a source file); each cleaner in src/chars.ts has its own rule for them.
 * @param {number} cp
 * @returns {CharClass | null}
 */
export function classify(cp) {
  if (INVISIBLE.has(cp)) return "invisible";
  if (BIDI.has(cp)) return "bidi";
  if (cp === 0x2028) return "line-separator";
  if (cp === 0x2029) return "paragraph-separator";
  if (cp === 0xfffd) return "replacement-char";
  if ((cp < 0x20 && cp !== TAB && cp !== LF && cp !== CR) || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) {
    return "control";
  }
  return null;
}
