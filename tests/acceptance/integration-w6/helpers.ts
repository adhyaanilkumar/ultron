// Wave 6 integration acceptance helpers (not a test file). Written by the independent tester before the fixes.
// Developers never edit this folder. The contract is in README.md next to this file.
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileSchemas, type JsonSchema } from "../../../src/compiler/schema.js";
import { parseString } from "../../../src/language/parse.js";
import { REPO } from "../T11/helpers.js";

/** The compiled `doc Escalation` schema from the real std/core.vis (T14). */
export function escalationSchema(): JsonSchema {
  const text = readFileSync(join(REPO, "std", "core.vis"), "utf8");
  const { ast, diagnostics } = parseString(text, join(REPO, "std", "core.vis"));
  if (diagnostics.length > 0) throw new Error(`std/core.vis must parse: ${JSON.stringify(diagnostics)}`);
  const schema = compileSchemas(ast).docs.Escalation;
  if (!schema) throw new Error("std/core.vis has no doc Escalation");
  return schema;
}

/** Windows aliases and device names a ref path segment must never be (same rule as T05 state paths). */
export const BAD_SEGMENTS = [
  "note.md.",
  "note.md..",
  "note.md:zone",
  "note.md::$DATA",
  "nul",
  "NUL",
  "nul.md",
  "con",
  "con.txt",
  "aux",
  "prn",
  "com1",
  "COM9.log",
  "lpt1",
  ".hidden.md",
  "..x",
  "a*b.md",
  "a?b.md",
  "a<b.md",
  "a|b.md",
  'a"b.md',
] as const;

/** Object ids that are Windows aliases or device names (T09 idProblem refuses them). */
export const BAD_IDS = ["d1.", "con", "NUL", "com1.x"] as const;

/** Writes `node.bat` (makes bat-ran.txt) and a `node.exe` that is not node (a copy of hostname.exe) into `dir`. */
export function plantFakeNode(dir: string): { exePlanted: boolean } {
  writeFileSync(join(dir, "node.bat"), "@echo off\r\necho bat > bat-ran.txt\r\n", "utf8");
  if (process.platform !== "win32") return { exePlanted: false };
  const src = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "hostname.exe");
  if (!existsSync(src)) return { exePlanted: false };
  copyFileSync(src, join(dir, "node.exe"));
  return { exePlanted: true };
}

/** Starts sleeper.cjs as a child and waits forever (for the tree-kill test). */
export function writeParent(dir: string): void {
  writeFileSync(
    join(dir, "parent.cjs"),
    "require('node:child_process').spawn(process.execPath, ['sleeper.cjs'], { stdio: 'inherit' }); setInterval(() => {}, 1000);\n",
    "utf8",
  );
}

/** exec program that takes the command as a program arg (no Vision string escapes needed). */
export const EXEC_ARG = `program X(dir: text, cmd: text, timeout: text) {
  let r = exec(cmd: cmd, cwd: dir, timeout: timeout)
  return r
}`;
