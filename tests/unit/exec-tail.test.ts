// Decision 65 (T38): `exec(..., tail: N)` and its cleaned `tail` text. Developer unit tests; the acceptance tests
// for the demo are in tests/acceptance/T38/.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  execRequest,
  REDACTED,
  redactSecrets,
  spawnExec,
  TAIL_MAX_CHARS,
  TAIL_MAX_LINES,
  tailText,
} from "../../src/runtime/program-exec.js";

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

describe("tailText cut (round 2)", () => {
  it("never leaves half of a surrogate pair at the cut", () => {
    const smile = String.fromCodePoint(0x1f600);
    for (const n of [4_000, 4_001, 4_002, 4_003, 9_000]) {
      const t = tailText(`${smile.repeat(n)}!`, 1);
      expect(t.length).toBeLessThanOrEqual(TAIL_MAX_CHARS);
      expect(t.endsWith(`${smile}!`)).toBe(true);
      const first = t.charCodeAt(0);
      expect(first >= 0xdc00 && first <= 0xdfff, `n=${n}`).toBe(false);
      expect(
        [...t].every((ch) => ch === smile || ch === "!"),
        `n=${n}`,
      ).toBe(true);
    }
  });
});

describe("redactSecrets (round 2)", () => {
  const env = {
    MY_API_KEY: "key-value-123",
    GH_TOKEN: "tok_abcdef",
    db_password: "hunter2hunter2",
    APP_SECRET: "s3cr3t-value",
    ANTHROPIC_BASE_URL: "https://example.invalid/v1",
    CLAUDE_CODE_OAUTH_X: "oauth-zzzzzz",
    SHORT_TOKEN: "abc12",
    PATH: "/usr/bin:/bin-plain",
    EMPTY_KEY: "",
    GONE_KEY: undefined,
  };

  it("masks the values of KEY, TOKEN, SECRET, PASSWORD, ANTHROPIC_ and CLAUDE_CODE_OAUTH variables", () => {
    const text =
      "a key-value-123 b tok_abcdef c hunter2hunter2 d s3cr3t-value e https://example.invalid/v1 f oauth-zzzzzz";
    expect(redactSecrets(text, env)).toBe(
      `a ${REDACTED} b ${REDACTED} c ${REDACTED} d ${REDACTED} e ${REDACTED} f ${REDACTED}`,
    );
  });

  it("leaves short values, other variables and ordinary text alone", () => {
    const text = "abc12 /usr/bin:/bin-plain ok 1 passed";
    expect(redactSecrets(text, env)).toBe(text);
    expect(redactSecrets("", env)).toBe("");
  });

  it("masks every occurrence, and a value that holds another one whole", () => {
    const both = { A_TOKEN: "abcdef", B_TOKEN: "abcdef-longer" };
    expect(redactSecrets("abcdef-longer abcdef abcdef", both)).toBe(`${REDACTED} ${REDACTED} ${REDACTED}`);
  });

  it("the tail and the log's # lines of a real run hold no secret value; the log keeps the output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t38-redact-"));
    const name = "T38_UNIT_TOKEN";
    const value = "t38-unit-secret-value";
    process.env[name] = value;
    try {
      const cmd = `node -e "console.log('v=' + process.env.${name})" ${value}`;
      const r = await spawnExec(execRequest({ cmd, cwd: dir, tail: 5, timeout: "30s" }, dir), dir);
      expect(r.exitCode).toBe(0);
      expect(r.tail).toBe(`v=${REDACTED}`);
      const log = readFileSync(r.log, "utf8");
      const hashLines = log.split("\n").filter((l) => l.startsWith("# "));
      expect(hashLines.length).toBeGreaterThanOrEqual(2);
      expect(hashLines.join("\n")).not.toContain(value);
      expect(hashLines[0]).toContain(REDACTED);
      expect(log).toContain(`v=${value}`);
    } finally {
      delete process.env[name];
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
