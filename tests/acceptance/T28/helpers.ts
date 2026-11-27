// T28 acceptance helpers (not a test file). Written by the independent tester before any T28 code exists.
// Developers never edit tests/acceptance/T28/. The child-process runner and temp projects are T16's
// (tests/acceptance/T16/helpers.ts): the built dist/cli/bin.js runs in a temp project with a clean env.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import type { FakeStep } from "../../../src/session/index.js";
import { type ProcResult, show } from "../T16/helpers.js";

export const BOM = String.fromCodePoint(0xfeff);

/** One `<file>:<line>:<col>: <severity>: <message>` line, as `ultron check` prints parse errors today. */
export interface DiagLine {
  raw: string;
  file: string;
  line: number;
  col: number;
  severity: string;
  message: string;
  /** The rule id at the end of the message, `[rule-id]` (compile diagnostics today) or `(rule-id)`. */
  rule: string | undefined;
}

const DIAG = /^(.+?):(\d+):(\d+): (error|warning): (.*)$/;
const RULE = /[[(]([a-z][a-z0-9]*(?:-[a-z0-9]+)*)[\])]\s*$/;

/** Every positioned diagnostic line of `text`, in order (CR stripped). */
export function diagLines(text: string): DiagLine[] {
  const out: DiagLine[] = [];
  for (const rawLine of text.split("\n")) {
    const raw = rawLine.replace(/\r$/, "");
    const m = DIAG.exec(raw);
    if (!m) continue;
    const [, file = "", line = "0", col = "0", severity = "", message = ""] = m;
    out.push({ raw, file, line: Number(line), col: Number(col), severity, message, rule: RULE.exec(message)?.[1] });
  }
  return out;
}

/** Same path? Windows paths compare case-insensitively. */
export function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * 1-based line and column of the k-th occurrence (default 1; whole word for identifiers) of `token` in `src`,
 * counted the way an editor shows them: a leading BOM is not a column, CRLF ends a line.
 */
export function pos(src: string, token: string, k = 1): { line: number; col: number } {
  const lines = src.replace(new RegExp(`^${BOM}`), "").split(/\r?\n/);
  const word = /^\w+$/.test(token);
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(word ? `\\b${esc}\\b` : esc, "g");
  let seen = 0;
  for (let i = 0; i < lines.length; i++) {
    for (const hit of (lines[i] ?? "").matchAll(re)) {
      seen++;
      if (seen === k) return { line: i + 1, col: (hit.index ?? 0) + 1 };
    }
  }
  throw new Error(`token ${token}#${k} not found in:\n${src}`);
}

export interface Expected {
  file: string;
  line: number;
  col: number;
  rule: string;
}

/** The error diagnostic lines of `r.stderr` (where the CLI prints diagnostics today). */
export function errorsOf(r: ProcResult): DiagLine[] {
  return diagLines(r.stderr).filter((d) => d.severity === "error");
}

/** A line of stderr is exactly `<file>:<line>:<col>: error: <message> [<rule>]` for `e`. */
export function findDiag(r: ProcResult, e: Expected): DiagLine | undefined {
  return errorsOf(r).find(
    (d) => samePath(d.file, e.file) && d.line === e.line && d.col === e.col && d.rule === e.rule && d.message !== "",
  );
}

export function expectDiag(r: ProcResult, e: Expected): DiagLine {
  const d = findDiag(r, e);
  expect(d, `expected on stderr: ${e.file}:${e.line}:${e.col}: error: <message> [${e.rule}]\n${show(r)}`).toBeDefined();
  return d as DiagLine;
}

/** Exactly these error diagnostics on stderr (in this order), and no other positioned error line. */
export function expectOnly(r: ProcResult, es: Expected[]): void {
  const got = errorsOf(r).map((d) => `${d.file}:${d.line}:${d.col} ${d.rule ?? "(no rule id)"}`);
  const want = es.map((e) => `${e.file}:${e.line}:${e.col} ${e.rule}`);
  const norm = (xs: string[]) => (process.platform === "win32" ? xs.map((x) => x.toLowerCase()) : xs);
  expect(norm(got), show(r)).toEqual(norm(want));
}

export function expectExit(r: ProcResult, code: number): void {
  expect(r.timedOut, show(r)).toBe(false);
  expect(r.code, show(r)).toBe(code);
}

/**
 * Nothing started and nothing was written: no `.ultron/` (no build, no run dir, no journal) and no `.agents/`
 * (no object, so no session), and no `ok:`, `built:`, `run:` or `result:` line on stdout.
 */
export function expectNothingStarted(root: string, r: ProcResult): void {
  expect(existsSync(join(root, ".ultron", "runs")), `no .ultron/runs (no run started)\n${show(r)}`).toBe(false);
  expect(existsSync(join(root, ".ultron", "build")), `no .ultron/build (nothing built)\n${show(r)}`).toBe(false);
  expect(existsSync(join(root, ".agents")), `no .agents (no object, no session)\n${show(r)}`).toBe(false);
  expect(r.stdout, show(r)).not.toMatch(/^(ok|built|run|result): /m);
}

export type Fx = Record<string, FakeStep[][]>;

/** Fake-driver answers: an empty constructor call for each class, and one structured answer per method. */
export function fx(inits: string[], answers: Record<string, unknown>): Fx {
  const out: Fx = {};
  for (const c of inits) out[`${c}.init`] = [[]];
  for (const [k, v] of Object.entries(answers)) out[k] = [[{ structured: v } as FakeStep]];
  return out;
}
