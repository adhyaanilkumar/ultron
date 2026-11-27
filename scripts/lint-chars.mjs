#!/usr/bin/env node
// lint-chars: fail on BOMs, invisible / zero-width / bidi characters, line and
// paragraph separators, control characters, U+FFFD, and literal unicode-escape
// text in source files (design lessons L14, L15).
//
// This file must itself pass the check, so every special character is written
// as a numeric code point, never as escape text.
//
// Usage: node scripts/lint-chars.mjs [file ...]
//   With no arguments, scans the repo's source trees (bad fixtures excluded).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Directories scanned when no files are given. */
export const SCAN_DIRS = ["src", "std", "examples", "scripts", "tests", "reference"];
/** Root-level files scanned when no files are given. */
export const ROOT_FILES = [
  "package.json",
  "tsconfig.json",
  "tsconfig.check.json",
  "biome.json",
  "vitest.config.ts",
  "langium-config.json",
];
/** Paths (relative, forward slashes) skipped during a tree scan: fixtures meant to be bad. */
export const EXCLUDE_PREFIXES = ["tests/fixtures/lint-chars/bad/"];
const SKIP_DIRS = new Set(["node_modules", "dist", "generated", ".git", ".ultron", ".agents", ".t24-build"]);
const EXTENSIONS = new Set([
  ".ts",
  ".mts",
  ".cts",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".ult",
  ".langium",
  ".md",
  ".yaml",
  ".yml",
]);

const BOM = 0xfeff;
const BACKSLASH = 0x5c;
const LETTER_U = 0x75;
const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;

const INVISIBLE = new Set([0x00ad, 0x180e, 0x200b, 0x200c, 0x200d, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, BOM]);
const BIDI = new Set([0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]);

function isHex(cp) {
  return (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x46) || (cp >= 0x61 && cp <= 0x66);
}

/**
 * Classify one code point; returns a problem code or null. This is the repo's one definition of a bad character:
 * the runtime's log, error and journal cleaners (src/chars.ts) use it too.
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

/**
 * Scan decoded text. A leading BOM is reported as "bom"; a later U+FEFF as "invisible".
 * @param {string} text
 * @returns {{line: number, col: number, code: string, codePoint: number}[]}
 */
export function scanText(text) {
  const problems = [];
  const cps = Array.from(text, (ch) => ch.codePointAt(0) ?? 0);
  let line = 1;
  let col = 1;
  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i];
    let code = i === 0 && cp === BOM ? "bom" : classify(cp);
    if (code === null && cp === BACKSLASH && cps[i + 1] === LETTER_U) {
      const next = cps[i + 2];
      if (next === 0x7b || (isHex(next) && isHex(cps[i + 3]) && isHex(cps[i + 4]) && isHex(cps[i + 5]))) {
        code = "unicode-escape";
      }
    }
    if (code !== null) problems.push({ line, col, code, codePoint: cp });
    if (cp === LF) {
      line++;
      col = 1;
    } else {
      col++;
    }
  }
  return problems;
}

/**
 * Scan files on disk. Invalid UTF-8 shows up as U+FFFD ("replacement-char").
 * @param {string[]} files
 * @returns {{file: string, line: number, col: number, code: string, codePoint: number}[]}
 */
export function scanFiles(files) {
  const out = [];
  for (const file of files) {
    const text = readFileSync(file).toString("utf8");
    for (const p of scanText(text)) out.push({ file, ...p });
  }
  return out;
}

function toPosix(p) {
  return p.split(sep).join("/");
}

function walk(dir, acc) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    const rel = toPosix(relative(ROOT, full));
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      if (EXCLUDE_PREFIXES.some((x) => `${rel}/`.startsWith(x))) continue;
      walk(full, acc);
    } else if (e.isFile() && EXTENSIONS.has(extname(e.name))) {
      if (EXCLUDE_PREFIXES.some((x) => rel.startsWith(x))) continue;
      acc.push(full);
    }
  }
  return acc;
}

/** Files scanned by default: the source trees plus root config files. */
export function defaultFiles() {
  const files = [];
  for (const d of SCAN_DIRS) walk(join(ROOT, d), files);
  for (const f of ROOT_FILES) {
    const full = join(ROOT, f);
    try {
      if (statSync(full).isFile()) files.push(full);
    } catch {
      // optional file
    }
  }
  return files;
}

function main(argv) {
  const files = argv.length > 0 ? argv.map((f) => resolve(f)) : defaultFiles();
  const problems = scanFiles(files);
  for (const p of problems) {
    const hex = p.codePoint.toString(16).toUpperCase().padStart(4, "0");
    console.log(`${toPosix(relative(ROOT, p.file))}:${p.line}:${p.col} ${p.code} U+${hex}`);
  }
  if (problems.length > 0) {
    console.log(`lint-chars: ${problems.length} problem(s) in ${new Set(problems.map((p) => p.file)).size} file(s)`);
    return 1;
  }
  console.log(`lint-chars: ${files.length} files clean`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
