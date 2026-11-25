// T14 developer unit tests: text cleaning and the YAML string emitter used for Decision docs.
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { scanText } from "../../scripts/lint-chars.mjs";
import { cleanText, hasBadChars, yamlString } from "../../src/std/text.js";

const cp = (n: number) => String.fromCodePoint(n);
const ESC = cp(0x1b);
const BACKSLASH = cp(0x5c);

describe("cleanText / hasBadChars", () => {
  it("drops control, bidi, invisible, separators and U+FFFD; keeps tab and normal text", () => {
    const dirty = `a${cp(0x07)}b${cp(0x202e)}c${cp(0x200b)}d${cp(0x00)}e${cp(0x2028)}f${cp(0xfffd)}g${cp(0x85)}h\ti${cp(0xfeff)}`;
    expect(cleanText(dirty)).toBe("abcdefgh\ti");
    expect(hasBadChars(dirty)).toBe(true);
    expect(hasBadChars("plain text\twith tab")).toBe(false);
  });

  it("strips CR and LF too (one-line values)", () => {
    expect(cleanText("a\r\nb")).toBe("ab");
  });

  it("keeps non-ASCII letters and emoji-free symbols", () => {
    expect(cleanText(`caf${cp(0xe9)} ${cp(0x4e2d)}`)).toBe(`caf${cp(0xe9)} ${cp(0x4e2d)}`);
  });

  it("ESC sequences lose the ESC byte", () => {
    expect(cleanText(`${ESC}[31mred`)).toBe("[31mred");
  });
});

describe("yamlString", () => {
  const cases = [
    "",
    "plain",
    'with "quotes"',
    "verdict: approve # comment: injected",
    "---",
    `back${BACKSLASH}slash ${BACKSLASH}u0041 ${BACKSLASH}x41`,
    "tab\there",
    "x".repeat(200_000),
    "- item",
    "&anchor *alias !tag",
  ];
  for (const s of cases) {
    it(`round-trips ${JSON.stringify(s.slice(0, 40))}`, () => {
      const text = `k: ${yamlString(s)}\n`;
      expect((parse(text) as { k: string }).k).toBe(s);
      expect(scanText(text)).toEqual([]);
    });
  }
});
