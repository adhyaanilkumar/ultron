// T26 acceptance helpers (not a test file). Written by the independent tester before any T26 code exists.
// Developers never edit this file. The contract is in README.md next to this file.
//
// Three tools:
//  1. an assertion guard: test titles and expect/assert statements of every acceptance file, at BASE_COMMIT
//     and now, compared with a short, explicit allowlist of normalisations;
//  2. a forbidden-token counter: `.skip`, `.todo`, `.only`, `skipIf`, `runIf`, `.fails`, `xit`, `xdescribe`,
//     `retry:` and `--retry` may not grow in any file of tests/, the Vitest config or package.json;
//  3. a stress runner: child `vitest run` processes (JSON reporter) next to a CPU-load generator.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/**
 * The guard base: v0-lang at the T17 merge (2e4f95d). T26 started from c6e59d4; the owner merged T17 into the
 * T26 branch in round 2, and T17 changed earlier tests under its own review (round2-verify pins exactly those).
 */
export const BASE_COMMIT = "2e4f95d";

/** Where T26 started (v0-lang after the wave 7 review). */
export const START_COMMIT = "c6e59d4";

/** This task's own folder: excluded from the guard, the token counter and child runs. */
export const SELF_DIR = "tests/acceptance/T26/";

// ------------------------------------------------------------------ reading files at BASE_COMMIT and now

const toPosix = (p: string) => p.split(sep).join("/");

/** Every file under `rel` (posix paths relative to `root`), recursively. */
export function listTree(root: string, rel: string): string[] {
  const out: string[] = [];
  const walk = (r: string) => {
    const abs = join(root, r);
    if (!existsSync(abs)) return;
    for (const name of readdirSync(abs)) {
      const child = r ? `${r}/${name}` : name;
      if (statSync(join(root, child)).isDirectory()) walk(child);
      else out.push(child);
    }
  };
  walk(rel);
  return out.sort();
}

/** Paths under `prefix` in `commit` (posix), via git ls-tree. */
export function filesAt(commit: string, prefix: string, root: string = REPO): string[] {
  const r = spawnSync("git", ["ls-tree", "-r", "--name-only", commit, "--", prefix], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`git ls-tree ${commit} ${prefix} failed: ${r.stderr}`);
  return r.stdout.split("\n").filter((l) => l.length > 0);
}

/** Texts of many files at `commit`, read with one `git cat-file --batch`. Missing files are left out. */
export function textsAt(commit: string, paths: string[], root: string = REPO): Map<string, string> {
  const out = new Map<string, string>();
  if (paths.length === 0) return out;
  const r = spawnSync("git", ["cat-file", "--batch"], {
    cwd: root,
    input: `${paths.map((p) => `${commit}:${p}`).join("\n")}\n`,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`git cat-file failed: ${r.stderr?.toString()}`);
  const buf = r.stdout as Buffer;
  let pos = 0;
  for (const p of paths) {
    const nl = buf.indexOf(0x0a, pos);
    const header = buf.subarray(pos, nl).toString("utf8");
    pos = nl + 1;
    if (header.endsWith(" missing")) continue;
    const size = Number(header.split(" ")[2]);
    out.set(p, buf.subarray(pos, pos + size).toString("utf8"));
    pos += size + 1;
  }
  return out;
}

// ------------------------------------------------------------------ (a) titles and assertions

/** Skip a quoted string or template literal starting at text[i]; returns the index after it. */
function skipString(text: string, i: number): number {
  const q = text[i];
  let j = i + 1;
  while (j < text.length) {
    const c = text[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (q === "`" && c === "$" && text[j + 1] === "{") {
      j = skipBalanced(text, j + 1);
      continue;
    }
    if (c === q) return j + 1;
    j++;
  }
  return j;
}

/** A `/` at text[j] starts a regex literal (not a division) when the previous token cannot end a value. */
export function isRegexStart(text: string, j: number): boolean {
  if (text[j + 1] === "/" || text[j + 1] === "*") return false;
  let k = j - 1;
  while (k >= 0 && /\s/.test(text[k] ?? "")) k--;
  if (k < 0) return true;
  const p = text[k] ?? "";
  if ("(,=:[!&|?{};+-*%<>~^".includes(p)) return true;
  const word = /([A-Za-z_$]+)$/.exec(text.slice(Math.max(0, k - 10), k + 1));
  return word !== null && ["return", "typeof", "in", "of", "case", "void", "await", "yield"].includes(word[1] ?? "");
}

/** Skip a regex literal starting at text[j] (with its flags); returns the index after it. */
export function skipRegex(text: string, j: number): number {
  let k = j + 1;
  let inClass = false;
  while (k < text.length && text[k] !== "\n") {
    const c = text[k];
    if (c === "\\") k += 2;
    else {
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) {
        k++;
        while (/[a-z]/.test(text[k] ?? "")) k++;
        return k;
      }
      k++;
    }
  }
  return k;
}

/** text[i] is an opening bracket; returns the index after its matching close (strings and comments skipped). */
export function skipBalanced(text: string, i: number): number {
  let depth = 0;
  let j = i;
  while (j < text.length) {
    const c = text[j] ?? "";
    if (c === '"' || c === "'" || c === "`") {
      j = skipString(text, j);
      continue;
    }
    if (c === "/" && text[j + 1] === "/") {
      const nl = text.indexOf("\n", j);
      j = nl < 0 ? text.length : nl;
      continue;
    }
    if (c === "/" && text[j + 1] === "*") {
      const end = text.indexOf("*/", j + 2);
      j = end < 0 ? text.length : end + 2;
      continue;
    }
    if (c === "/" && isRegexStart(text, j)) {
      j = skipRegex(text, j);
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) return j + 1;
    }
    j++;
  }
  return j;
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * ALLOWLIST, normalisation 1: in a test's modifier chain, `.concurrent` and `.sequential` are grouping
 * choices and may be added or removed. Every other modifier (and the text of its argument, such as a
 * `skipIf` condition or an `each` table) is part of the test's identity.
 */
const GROUPING_MODIFIERS = new Set(["concurrent", "sequential"]);

/**
 * Every `it`/`test`/`describe` call in `text`, as "<kind><modifiers> <title>". The title is the literal
 * text of the first argument (a string or template literal), or `<expr>` followed by the expression for a
 * computed title. Calls in comments are ignored.
 */
export function testTitles(text: string): string[] {
  const out: string[] = [];
  const head = /\b(it|test|describe|xit|xdescribe|fit)\b((?:\s*\.\s*[A-Za-z]+)*)\s*\(/g;
  const blanked = blankComments(text);
  for (let m = head.exec(blanked); m; m = head.exec(blanked)) {
    // Ignore property accesses like `foo.it(` or `x.test(`.
    const before = blanked.slice(0, m.index).trimEnd();
    if (before.endsWith(".")) continue;
    const kind = m[1] ?? "";
    const mods = (m[2] ?? "")
      .split(".")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    let i = m.index + m[0].length - 1; // at "("
    const chain: string[] = [];
    // Modifiers that take their own argument list before the title: each, skipIf, runIf, for.
    for (const mod of mods) {
      if (GROUPING_MODIFIERS.has(mod)) continue;
      if (["each", "skipIf", "runIf", "for"].includes(mod)) {
        const end = skipBalanced(blanked, i);
        chain.push(`.${mod}${squash(text.slice(i, end))}`);
        i = end;
        while (/\s/.test(blanked[i] ?? "")) i++;
      } else chain.push(`.${mod}`);
    }
    if (blanked[i] !== "(") continue;
    let j = i + 1;
    while (/\s/.test(blanked[j] ?? "")) j++;
    const c = blanked[j];
    let title: string;
    if (c === '"' || c === "'" || c === "`") title = text.slice(j + 1, skipString(blanked, j) - 1);
    else {
      // computed title: up to the first top-level comma
      let k = j;
      while (k < blanked.length && blanked[k] !== "," && blanked[k] !== ")") {
        if ("([{".includes(blanked[k] ?? "")) k = skipBalanced(blanked, k);
        else if (`"'\``.includes(blanked[k] ?? "")) k = skipString(blanked, k);
        else k++;
      }
      title = `<expr> ${squash(text.slice(j, k))}`;
    }
    out.push(`${kind}${chain.join("")} ${title}`);
  }
  return out;
}

/** Same text with comments replaced by spaces (strings kept), so offsets still line up. */
export function blankComments(text: string): string {
  let out = "";
  let j = 0;
  while (j < text.length) {
    const c = text[j] ?? "";
    if (c === '"' || c === "'" || c === "`") {
      const end = skipString(text, j);
      out += text.slice(j, end);
      j = end;
    } else if (c === "/" && text[j + 1] === "/") {
      const nl = text.indexOf("\n", j);
      const end = nl < 0 ? text.length : nl;
      out += " ".repeat(end - j);
      j = end;
    } else if (c === "/" && text[j + 1] === "*") {
      const e = text.indexOf("*/", j + 2);
      const end = e < 0 ? text.length : e + 2;
      out += text.slice(j, end).replace(/[^\n]/g, " ");
      j = end;
    } else if (c === "/" && isRegexStart(text, j)) {
      const end = skipRegex(text, j);
      out += text.slice(j, end);
      j = end;
    } else {
      out += c;
      j++;
    }
  }
  return out;
}

/**
 * ALLOWLIST, normalisation 2: inside an assertion, the value of a `timeout:` option (for example
 * `expect.poll(fn, { timeout: 5_000 })` or `await expect(p, { timeout })`) is a wait bound, not a
 * claim, and may change. Whitespace and line breaks are squashed. Nothing else is normalised: a changed
 * number, matcher, message or expected value counts as a removed assertion.
 */
export function normaliseAssertion(s: string): string {
  return squash(s)
    .replace(/([([{])\s+/g, "$1")
    .replace(/\s+([)\]}])/g, "$1")
    .replace(/,([)\]}])/g, "$1")
    .replace(/\btimeout\s*:\s*[0-9_.]+(\s*\*\s*[0-9_.]+)*/g, "timeout: N");
}

/**
 * Every assertion statement in `text`: from `expect(`, `expect.<x>(` or `assert(`/`assert.<x>(` to the end
 * of its call chain (all `.matcher(...)` links), squashed and normalised. Comments are ignored.
 */
export function assertions(text: string): string[] {
  const blanked = blankComments(text);
  const out: string[] = [];
  const head = /\b(expect|assert)\b(\s*\.\s*[A-Za-z]+)*\s*\(/g;
  for (let m = head.exec(blanked); m; m = head.exec(blanked)) {
    const before = blanked.slice(0, m.index).trimEnd();
    if (before.endsWith(".")) continue; // foo.expect(
    let i = m.index + m[0].length - 1;
    i = skipBalanced(blanked, i);
    // follow the chain: .not.toBe(x), .resolves.toThrow(...), etc.
    for (;;) {
      const rest = blanked.slice(i);
      const link = /^\s*\.\s*[A-Za-z_$][\w$]*/.exec(rest);
      if (!link) break;
      i += link[0].length;
      let k = i;
      while (/\s/.test(blanked[k] ?? "")) k++;
      if (blanked[k] === "(") i = skipBalanced(blanked, k);
    }
    out.push(normaliseAssertion(text.slice(m.index, i)));
    head.lastIndex = Math.max(head.lastIndex, i);
  }
  return out;
}

/** Items of `base` with no match left in `now` (multiset difference). */
export function missing(base: string[], now: string[]): string[] {
  const left = new Map<string, number>();
  for (const s of now) left.set(s, (left.get(s) ?? 0) + 1);
  const out: string[] = [];
  for (const s of base) {
    const n = left.get(s) ?? 0;
    if (n > 0) left.set(s, n - 1);
    else out.push(s);
  }
  return out;
}

export interface GuardReport {
  /** Acceptance files at BASE_COMMIT that are gone or moved now. */
  removedFiles: string[];
  /** "file: title" for every test whose title or (non-grouping) modifiers changed, or that was removed. */
  removedTests: string[];
  /** "file: assertion" for every assertion that changed or was removed. */
  removedAssertions: string[];
  /** Files compared (sanity: must be many). */
  files: number;
  titles: number;
  asserts: number;
}

const SOURCE = /\.(ts|mts|js|mjs)$/;

/** (a) Compare titles and assertions of `prefix` (minus SELF_DIR) between `base` texts and `now` texts. */
export function guardCompare(base: Map<string, string>, now: Map<string, string>): GuardReport {
  const rep: GuardReport = {
    removedFiles: [],
    removedTests: [],
    removedAssertions: [],
    files: 0,
    titles: 0,
    asserts: 0,
  };
  for (const [file, before] of base) {
    if (!SOURCE.test(file) || file.startsWith(SELF_DIR)) continue;
    rep.files++;
    const after = now.get(file);
    if (after === undefined) {
      rep.removedFiles.push(file);
      continue;
    }
    const t0 = testTitles(before);
    const a0 = assertions(before);
    rep.titles += t0.length;
    rep.asserts += a0.length;
    for (const t of missing(t0, testTitles(after))) rep.removedTests.push(`${file}: ${t}`);
    for (const a of missing(a0, assertions(after))) rep.removedAssertions.push(`${file}: ${a}`);
  }
  return rep;
}

/** (a) on the real repo: tests/acceptance at BASE_COMMIT against the working tree. */
export function guardRepo(root: string = REPO, commit: string = BASE_COMMIT): GuardReport {
  const paths = filesAt(commit, "tests/acceptance", root).filter((p) => SOURCE.test(p) && !p.startsWith(SELF_DIR));
  const base = textsAt(commit, paths, root);
  const now = new Map<string, string>();
  for (const p of paths) {
    const abs = join(root, p);
    if (existsSync(abs)) now.set(p, readFileSync(abs, "utf8"));
  }
  return guardCompare(base, now);
}

// ------------------------------------------------------------------ (c) forbidden tokens

/** Tokens that hide or soften a test. Each counts per file; no file may have more now than at BASE_COMMIT. */
export const FORBIDDEN: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: ".skip", re: /\.\s*skip\b/g },
  { name: ".todo", re: /\.\s*todo\b/g },
  { name: ".only", re: /\.\s*only\b/g },
  { name: "skipIf", re: /\bskipIf\b/g },
  { name: "runIf", re: /\brunIf\b/g },
  { name: ".fails", re: /\.\s*fails\b/g },
  { name: "xit/xdescribe/xtest", re: /\bx(it|describe|test)\s*\(/g },
  { name: "retry:", re: /\bretry\s*:/g },
  { name: "retry=", re: /\bretry\s*=/g },
  { name: "--retry", re: /--retry\b/g },
];

/**
 * ALLOWLIST of reviewed token growth since BASE_COMMIT: exact "file: token base -> now" lines, each with the
 * reason a tester accepted it. Any other growth, or a higher count in a listed file, still fails.
 * T19 (tester, round 4, 2026-11-25): the T19 round 1-4 acceptance files use `runIf` only on Windows
 * (`process.platform === "win32"`), for the case-insensitive Windows env-name checks, which cannot hold on
 * Linux; the same kind the T26 tester accepted for T17. `round2-verify` checks each condition is Windows-only.
 */
export const REVIEWED_GROWTH: ReadonlyMap<string, string> = new Map([
  ["tests/acceptance/T19/round1.test.ts: runIf 0 -> 2", "T19: Windows-only env-name case checks"],
  ["tests/acceptance/T19/round2.test.ts: runIf 0 -> 5", "T19: Windows-only env-name case checks"],
  ["tests/acceptance/T19/round3.test.ts: runIf 0 -> 1", "T19: Windows-only env-name case check"],
  ["tests/acceptance/T19/round4-verify.test.ts: runIf 0 -> 3", "T19 round 4: Windows-only env-name case checks"],
]);

export function countTokens(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const f of FORBIDDEN) {
    const n = [...text.matchAll(f.re)].length;
    if (n > 0) out.set(f.name, n);
  }
  return out;
}

/** "file: token base -> now" for every token that grew. */
export function tokenGrowth(base: Map<string, string>, now: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [file, after] of now) {
    if (file.startsWith(SELF_DIR)) continue;
    const b = countTokens(base.get(file) ?? "");
    for (const [name, n] of countTokens(after)) {
      const was = b.get(name) ?? 0;
      if (n > was) out.push(`${file}: ${name} ${was} -> ${n}`);
    }
  }
  return out.sort();
}

/** Files the token check covers: everything under tests/ plus Vitest config files and package.json at root. */
export function tokenScope(root: string): string[] {
  const top = readdirSync(root).filter((f) => /^(vitest|vite)\.(config|workspace)\.|^vitest\.|^package\.json$/.test(f));
  return [...listTree(root, "tests").filter((f) => SOURCE.test(f) || f.endsWith(".json")), ...top]
    .filter((f) => !f.startsWith(SELF_DIR) && !f.startsWith("tests/fixtures/"))
    .sort();
}

/** (c) on the real repo: forbidden tokens now against BASE_COMMIT. */
export function tokensRepo(root: string = REPO, commit: string = BASE_COMMIT): { growth: string[]; files: number } {
  const scope = tokenScope(root);
  const base = textsAt(commit, scope, root);
  const now = new Map<string, string>();
  for (const f of scope) now.set(f, readFileSync(join(root, f), "utf8"));
  return { growth: tokenGrowth(base, now), files: scope.length };
}

// ------------------------------------------------------------------ (b) stress: CPU load + child Vitest runs

/**
 * The suites seen failing under load in waves 6-7 (lessons T18-dev-1, T23-dev-1, T25-tester-2, W7-orch-1).
 * The default mode runs these. The slower ones (T11 and T23 round1-verify, T25 round1- and round2-verify, T24
 * isolation: 7-35 s each alone) are left to the stress mode's full runs, to keep `npm test` short.
 */
export const PROCESS_HEAVY = [
  "tests/acceptance/T11/exec.test.ts",
  "tests/acceptance/T22/adversarial.test.ts",
  "tests/acceptance/T23/runner.test.ts",
  "tests/acceptance/T25/helpers-proof.test.ts",
  "tests/acceptance/T25/tree-kill.test.ts",
  "tests/acceptance/T25/locks.test.ts",
  "tests/unit/session/manager-r2.test.ts",
] as const;

export interface Load {
  spinners: number;
  /** pid of the load process (0 when no load). */
  pid: number;
  /** Kill the load process and wait for it to exit. */
  stop(): Promise<void>;
}

/**
 * Start a CPU-load generator: one child node process with `spinners` worker threads, each in a busy loop.
 * It stands in for other agents running their own test suites on the same machine.
 */
export function startLoad(spinners: number): Load {
  if (spinners <= 0) return { spinners: 0, pid: 0, stop: async () => {} };
  const code = [
    'const { Worker } = require("node:worker_threads");',
    `for (let i = 0; i < ${spinners}; i++) new Worker("let x = 0; for (;;) { x = (x * 31 + 7) % 1000003; }", { eval: true });`,
    "setInterval(() => {}, 1 << 30);",
  ].join("\n");
  const child = spawn(process.execPath, ["-e", code], { stdio: "ignore", windowsHide: true });
  const exited = new Promise<void>((res) => child.once("exit", () => res()));
  const kill = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  process.once("exit", kill);
  return {
    spinners,
    pid: child.pid ?? 0,
    stop: async () => {
      kill();
      await exited;
      process.removeListener("exit", kill);
    },
  };
}

/** Spinner count for a load fraction of the logical CPUs (T26_LOAD, default 0.5). */
export function spinnersFor(fraction: number): number {
  return Math.max(0, Math.round(availableParallelism() * fraction));
}

export interface RunResult {
  exitCode: number | null;
  ms: number;
  files: number;
  passed: number;
  failed: number;
  skipped: number;
  /** "file > test: first message line", plus file-level and unhandled errors. */
  failures: string[];
  /** Tail of stdout+stderr, for the failure message. */
  tail: string;
}

/** Env for a child Vitest: the outer run's VITEST* variables and T26 stress switches removed. */
export function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^VITEST/i.test(k) || /^T26_/.test(k) || k === "NODE_OPTIONS") continue;
    env[k] = v;
  }
  return { ...env, T26_CHILD: "1" };
}

/** Delete a temp dir; Windows may hold a handle briefly, so use Node's own bounded retry. */
function rmTemp(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // a leftover temp dir is not a test result
  }
}

/** Run `vitest run <args>` in `cwd` (default: the repo) with the JSON reporter and summarise it. */
export function runVitest(args: string[], timeoutMs: number, cwd: string = REPO): Promise<RunResult> {
  const dir = mkdtempSync(join(tmpdir(), "ultron-t26-"));
  const out = join(dir, "report.json");
  const bin = join(cwd, "node_modules", "vitest", "vitest.mjs");
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, "run", ...args, "--reporter=json", `--outputFile=${out}`], {
      cwd,
      env: childEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      // T39: on POSIX the child leads its own process group, so the timeout can kill its whole tree (taskkill /T
      // is Windows-only; without a group a hung run's grandchild outlived the kill in the Linux container).
      detached: process.platform !== "win32",
    });
    let output = "";
    const keep = (b: Buffer) => {
      output = (output + b.toString()).slice(-20_000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      } else if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      child.kill();
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      rmTemp(dir);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const r: RunResult = {
        exitCode: code,
        ms: Date.now() - t0,
        files: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        failures: [],
        tail: output.slice(-3000),
      };
      if (Date.now() - t0 >= timeoutMs) r.failures.push(`child vitest killed after ${timeoutMs} ms`);
      if (existsSync(out)) {
        const json = JSON.parse(readFileSync(out, "utf8")) as {
          testResults?: Array<{
            name: string;
            status: string;
            message?: string;
            assertionResults?: Array<{ fullName: string; status: string; failureMessages?: string[] }>;
          }>;
        };
        for (const f of json.testResults ?? []) {
          r.files++;
          const rel = toPosix(relative(cwd, f.name));
          for (const a of f.assertionResults ?? []) {
            if (a.status === "passed") r.passed++;
            else if (a.status === "failed") {
              r.failed++;
              r.failures.push(`${rel} > ${a.fullName}: ${(a.failureMessages?.[0] ?? "").split("\n")[0]}`);
            } else r.skipped++;
          }
          if (f.status === "failed" && (f.assertionResults ?? []).every((a) => a.status !== "failed"))
            r.failures.push(`${rel} (file): ${(f.message ?? "failed").split("\n")[0]}`);
        }
      } else r.failures.push("no JSON report written");
      if (code !== 0 && r.failures.length === 0) {
        const m = /(Unhandled \w+|Error: [^\n]+|Worker[^\n]+)/.exec(output);
        r.failures.push(`exit ${code} with no failed test: ${m ? m[0] : "see output"}`);
      }
      rmTemp(dir);
      resolve(r);
    });
  });
}

/** A run is clean when it exited 0, ran `minFiles` files and at least one test, and failed nothing. */
export function isCleanRun(r: RunResult, minFiles: number): boolean {
  return r.exitCode === 0 && r.failed === 0 && r.failures.length === 0 && r.files >= minFiles && r.passed > 0;
}

export function describeRun(i: number, r: RunResult): string {
  const head = `run ${i + 1}: exit ${r.exitCode}, ${r.files} files, ${r.passed} passed, ${r.failed} failed, ${(r.ms / 1000).toFixed(1)} s`;
  return [head, ...r.failures.slice(0, 12).map((f) => `  ${f}`)].join("\n");
}
