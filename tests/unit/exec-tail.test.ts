// Decision 65 (T38): `exec(..., tail: N)` and its cleaned `tail` text. Developer unit tests; the acceptance tests
// for the demo are in tests/acceptance/T38/.
import { describe, expect, it } from "vitest";
import { execRequest, TAIL_MAX_CHARS, TAIL_MAX_LINES, tailText } from "../../src/runtime/program-exec.js";

const ESC = String.fromCodePoint(0x1b);
const RLO = String.fromCodePoint(0x202e);

describe("tailText", () => {
  it("keeps the last N lines, drops trailing blank lines, notes what it left out", () => {
    expect(tailText("a\nb\nc\n\n", 2)).toBe("[... 1 earlier lines not shown ...]\nb\nc");
    expect(tailText("a\r\nb\rc", 5)).toBe("a\nb\nc");
    expect(tailText("", 3)).toBe("");
  });

  it("cleans each line like a log line", () => {
    const t = tailText(`ok${ESC}[31m red\n${RLO}x\ty`, 10);
    expect(t).toBe("ok<U+001B>[31m red\n<U+202E>x y");
  });

  it("caps the text at TAIL_MAX_CHARS, keeping the end", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `${i} ${"x".repeat(100)}`);
    const t = tailText(lines.join("\n"), 200);
    expect(t.length).toBeLessThanOrEqual(TAIL_MAX_CHARS);
    expect(t.endsWith(lines[199] as string)).toBe(true);
    expect(t).toMatch(/^\[\.\.\. \d+ earlier lines not shown \.\.\.\]\n/);
    const one = tailText("y".repeat(20_000), 1);
    expect(one.length).toBeLessThanOrEqual(TAIL_MAX_CHARS);
  });
});

describe("execRequest tail", () => {
  it("is absent unless asked for", () => {
    expect(execRequest({ cmd: "node --test" }, ".").tail).toBeUndefined();
    expect(execRequest({ cmd: "node --test", tail: 40 }, ".").tail).toBe(40);
    expect(execRequest({ cmd: "node --test", tail: TAIL_MAX_LINES }, ".").tail).toBe(TAIL_MAX_LINES);
  });

  it.each([0, -1, 1.5, TAIL_MAX_LINES + 1, "40", true])("refuses tail %s", (bad) => {
    expect(() => execRequest({ cmd: "node --test", tail: bad }, ".")).toThrow(/tail must be a whole number/);
  });
});
