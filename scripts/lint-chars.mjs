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
// The one definition of a bad character lives in the runtime source (T31 round 3): this script depends on
// src/, and the runtime never depends on scripts/. It is a plain .js file, so no build is needed to lint.
import { classify } from "../src/char-class.js";

export { classify };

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
const LF = 0x0a;

function isHex(cp) {
  return (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x46) || (cp >= 0x61 && cp <= 0x66);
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
