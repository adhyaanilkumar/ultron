import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { scanFiles, scanText } from "../../scripts/lint-chars.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const fixtures = join(root, "tests", "fixtures", "lint-chars");
const script = join(root, "scripts", "lint-chars.mjs");

function runCli(args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8" });
}

describe("lint-chars", () => {
  it("flags a UTF-8 BOM fixture", () => {
    const file = join(fixtures, "bad", "bom.ts");
    const bytes = readFileSync(file);
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const problems = scanFiles([file]);
    expect(problems.map((p) => p.code)).toContain("bom");
    const res = runCli([file]);
    expect(res.status).toBe(1);
    expect(res.stdout + res.stderr).toContain("bom");
  });

  it("flags a U+2028 fixture", () => {
    const file = join(fixtures, "bad", "u2028.ts");
    const problems = scanFiles([file]);
    expect(problems.map((p) => p.code)).toContain("line-separator");
    expect(problems[0]?.line).toBe(1);
    const res = runCli([file]);
    expect(res.status).toBe(1);
  });

  it("passes a clean fixture", () => {
    const file = join(fixtures, "clean.ts");
    expect(scanFiles([file])).toEqual([]);
    const res = runCli([file]);
    expect(res.status).toBe(0);
  });

  it("flags zero-width, bidi, control chars and literal escape text", () => {
    const zw = String.fromCodePoint(0x200b);
    const bidi = String.fromCodePoint(0x202e);
    const ctrl = String.fromCodePoint(0x07);
    const esc = `const s = "${String.fromCodePoint(0x5c)}u00e9";`;
    const codes = (t: string) => scanText(t).map((p) => p.code);
    expect(codes(`a${zw}b`)).toContain("invisible");
    expect(codes(`a${bidi}b`)).toContain("bidi");
    expect(codes(`a${ctrl}b`)).toContain("control");
    expect(codes(esc)).toContain("unicode-escape");
    expect(codes("plain\ttext\nok\r\n")).toEqual([]);
  });

  it("passes the repo's own sources (bad fixtures excluded)", () => {
    const res = runCli([]);
    expect(res.stdout + res.stderr).toContain("files clean");
    expect(res.status).toBe(0);
  });
});
