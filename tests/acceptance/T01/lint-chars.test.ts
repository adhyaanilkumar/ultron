// T01 acceptance: lint-chars fails on BOM / U+2028 fixtures and passes clean files,
// plus adversarial cases. Special characters are built with String.fromCodePoint
// so this file itself stays clean (L14, L15).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { scanFiles, scanText } from "../../../scripts/lint-chars.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const script = join(root, "scripts", "lint-chars.mjs");
const fixtures = join(root, "tests", "fixtures", "lint-chars");
const ch = (cp: number) => String.fromCodePoint(cp);
const BS = ch(0x5c);

function cli(args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8" });
}

/** A temp dir whose path contains spaces. */
function spacedDir(): string {
  const base = mkdtempSync(join(tmpdir(), "ultron t01 "));
  const dir = join(base, "dir with spaces");
  mkdirSync(dir);
  return dir;
}

function writeTmp(name: string, content: string | Buffer): string {
  const file = join(spacedDir(), name);
  writeFileSync(file, content);
  return file;
}

describe("T01 criterion 2: lint-chars on the committed fixtures", () => {
  it("fails (exit 1) on the BOM fixture", () => {
    const res = cli([join(fixtures, "bad", "bom.ts")]);
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/bom/);
  });

  it("fails (exit 1) on the U+2028 fixture", () => {
    const res = cli([join(fixtures, "bad", "u2028.ts")]);
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/2028/);
  });

  it("passes (exit 0) on the clean fixture", () => {
    const res = cli([join(fixtures, "clean.ts")]);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/clean/);
  });

  it("fails when one bad file is among clean ones", () => {
    const res = cli([join(fixtures, "clean.ts"), join(fixtures, "bad", "bom.ts")]);
    expect(res.status).toBe(1);
  });
});

describe("T01 lint-chars adversarial: files written fresh, in a path with spaces", () => {
  const bad: [string, string | Buffer][] = [
    ["BOM bytes", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("export const a = 1;\n")])],
    ["U+2028", `export const a = "x${ch(0x2028)}y";\n`],
    ["U+2029", `export const a = "x${ch(0x2029)}y";\n`],
    ["zero-width space U+200B", `export const a${ch(0x200b)}b = 1;\n`],
    ["ZWJ U+200D", `export const a = "x${ch(0x200d)}y";\n`],
    ["word joiner U+2060", `export const a = "x${ch(0x2060)}y";\n`],
    ["mid-file U+FEFF", `export const a = 1;\nconst b = "${ch(0xfeff)}";\n`],
    ["bidi override U+202E", `// ${ch(0x202e)} reversed\nexport const a = 1;\n`],
    ["bidi isolate U+2066", `// ${ch(0x2066)}x${ch(0x2069)}\n`],
    ["LRM U+200E", `export const a = "x${ch(0x200e)}";\n`],
    ["NUL control", `export const a = "x${ch(0x00)}";\n`],
    ["ESC control", `export const a = "${ch(0x1b)}[31m";\n`],
    ["C1 control U+0085", `export const a = "x${ch(0x85)}";\n`],
    ["U+FFFD", `export const a = "${ch(0xfffd)}";\n`],
    ["invalid UTF-8 byte", Buffer.from([0x61, 0xff, 0x62, 0x0a])],
    ["literal 4-hex unicode escape", `export const a = "${BS}u2028";\n`],
    ["literal braced unicode escape", `export const a = "${BS}u{1F600}";\n`],
    ["literal surrogate escape", `export const a = "${BS}uD83D${BS}uDE00";\n`],
    ["literal escape in a regex", `export const r = /[${BS}u200B-${BS}u200D]/;\n`],
  ];

  for (const [label, content] of bad) {
    it(`exits 1 on ${label}`, () => {
      const file = writeTmp("bad file.ts", content);
      expect(scanFiles([file]).length, label).toBeGreaterThan(0);
      const res = cli([file]);
      expect(res.status, res.stdout + res.stderr).toBe(1);
    });
  }

  it("exits 0 on a clean file in a path with spaces", () => {
    const file = writeTmp("clean file.ts", "export const a = 1;\n");
    const res = cli([file]);
    expect(res.status, res.stdout + res.stderr).toBe(0);
  });

  it("does not flag ordinary non-ASCII text (accented letters, em dash, arrows, rupee sign)", () => {
    const text = `// caf${ch(0xe9)} ${ch(0x2014)} ${ch(0x2192)} ${ch(0x20b9)}4,300\n`;
    expect(scanText(text)).toEqual([]);
  });

  it("does not flag a Windows path like C:\\Users (backslash-u not followed by hex)", () => {
    expect(scanText(`// C:${BS}Users${BS}Anil Kumar ML\n`)).toEqual([]);
  });

  it("does not flag tabs, LF or CRLF line endings", () => {
    const file = writeTmp("crlf.ts", "export const a = 1;\r\n\tconst b = 2;\r\n");
    expect(scanFiles([file])).toEqual([]);
    expect(cli([file]).status).toBe(0);
  });

  it("reports correct line and column in a CRLF file", () => {
    const text = `line one\r\nline two\r\nab${ch(0x200b)}\r\n`;
    const problems = scanText(text);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.line).toBe(3);
    expect(problems[0]?.col).toBe(3);
    expect(problems[0]?.codePoint).toBe(0x200b);
  });

  it("reports a BOM at line 1 col 1 with code bom", () => {
    const problems = scanText(`${ch(0xfeff)}x`);
    expect(problems[0]).toMatchObject({ line: 1, col: 1, code: "bom" });
  });

  it("counts astral characters as one column (emoji before a bad char)", () => {
    const problems = scanText(`${ch(0x1f600)}${ch(0x200b)}`);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.col).toBe(2);
  });

  it("prints path:line:col for each problem", () => {
    const file = writeTmp("loc.ts", `ok\nx${ch(0x202e)}\n`);
    const res = cli([file]);
    expect(res.stdout).toMatch(/:2:2 /);
  });
});

describe("T01 lint-chars: repo scan", () => {
  it("the default scan (no args) passes on the repo and includes tests/acceptance", () => {
    const res = cli([]);
    expect(res.status, res.stdout).toBe(0);
    expect(res.stdout).toMatch(/lint-chars: \d+ files clean/);
  });
});
