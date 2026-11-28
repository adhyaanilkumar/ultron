// T41 acceptance helpers (not a test file). Written by the independent tester before any T41 code exists.
// Developers never edit this folder. What the tests pin is in the header of entry.test.ts.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { expect } from "vitest";
import { main } from "../../../src/cli/main.js";
import { makeProject, type Project, REPO, sink } from "../T16/helpers.js";

export { REPO };

export interface Out {
  code: number;
  out: string;
  err: string;
}

/** The CLI in-process (`src/cli/main.ts`, the real checker), cwd = `root`, stdin = `input` then closed. */
export async function cli(root: string, argv: string[], input?: string): Promise<Out> {
  const out = sink();
  const err = sink();
  const stdin = Readable.from(input === undefined ? [] : [input]);
  const code = await main(argv, { cwd: root, stdout: out, stderr: err, stdin, env: {} });
  return { code, out: out.text(), err: err.text() };
}

export function show(r: Out): string {
  return `exit ${r.code}\n--- stdout\n${r.out}\n--- stderr\n${r.err}`;
}

export function expectExit(r: Out, code: number): void {
  expect(r.code, show(r)).toBe(code);
}

/** `ultron check` said ok for `file`. */
export function expectOk(r: Out, file: string): void {
  expectExit(r, 0);
  expect(r.out, show(r)).toContain(`ok: ${file}`);
}

/** The single `result: <json>` line, parsed. */
export function resultOf(r: Out): unknown {
  const all = [...r.out.matchAll(/^result: (.*?)\r?$/gm)].map((m) => m[1] as string);
  if (all.length !== 1) throw new Error(`expected one result: line\n${show(r)}`);
  return JSON.parse(all[0] as string);
}

export function runIdOf(r: Out): string {
  const m = /^run: (\S+)\r?$/m.exec(r.out);
  if (!m) throw new Error(`no run: line\n${show(r)}`);
  return m[1] as string;
}

/** `<root>/.ultron/runs/<id>/run.json`, parsed. */
export function runJson(root: string, id: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(root, ".ultron", "runs", id, "run.json"), "utf8")) as Record<string, unknown>;
}

/** The rule codes (`[code]` at the end of an error line) on stderr, sorted. */
export function rulesOf(r: Out): string[] {
  return r.err
    .split("\n")
    .filter((l) => /: error: /.test(l))
    .map((l) => /\[([\w-]+)\]\s*$/.exec(l.trimEnd())?.[1] ?? "?")
    .sort();
}

/** Error lines on stderr (`...: error: ...`). */
export function errorLines(r: Out): string[] {
  return r.err.split("\n").filter((l) => /: error: /.test(l));
}

/** True when `text` refers to line `n` of `file`: `<file>:<n>:` or `line <n>`. */
export function mentionsLine(text: string, n: number): boolean {
  return new RegExp(`(\\.ult:${n}:|\\bline ${n}\\b|\\blines\\b[^\\n]*\\b${n}\\b)`).test(text);
}

// ------------------------------------------------------------------ projects

const projects: Project[] = [];

export function project(): Project {
  const p = makeProject();
  projects.push(p);
  return p;
}

export function cleanupProjects(): void {
  for (const p of projects.splice(0)) p.cleanup();
}

/** Fake-driver flags with an empty (or given) fixtures dir. */
export function fake(p: Project, fx: Record<string, unknown[][]> = {}): string[] {
  return ["--driver", "fake", "--fixtures", p.fixtures("fx", fx as never)];
}

// ------------------------------------------------------------------ examples

export const EXAMPLES = join(REPO, "examples");
export const MAIN_EXAMPLES = join(EXAMPLES, "main");

/** Every shipped `.ult` example (relative paths, `/`), outside `examples/main/`. */
export function shippedExamples(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (p === MAIN_EXAMPLES || e.name === "toy-repo" || e.name === "fixtures") continue;
        walk(p);
      } else if (e.name.endsWith(".ult")) out.push(relative(EXAMPLES, p).split(sep).join("/"));
    }
  };
  walk(EXAMPLES);
  return out.sort();
}

export function mainCopyOf(rel: string): string {
  return join(MAIN_EXAMPLES, ...rel.split("/"));
}

export function exists(p: string): boolean {
  return existsSync(p);
}

/** Declared agent / type / enum / doc / interface names in a source, sorted. */
export function declNames(src: string): string[] {
  return [...src.matchAll(/^\s*(?:abstract\s+)?(agent|type|enum|doc|interface)\s+([A-Za-z_]\w*)/gm)]
    .map((m) => `${m[1]} ${m[2]}`)
    .sort();
}
