// T24 acceptance helpers (not a test file). Written by the independent tester before any T24 code exists.
// Developers never edit this file. The contract is in README.md next to this file.
//
// Every child run happens in a throwaway copy of the repo (a "sandbox"), never in the repo itself, so these
// tests cannot cause the very race they measure: other suites of the outer run keep importing the real
// src/language/generated/ and dist/ while the sandbox rebuilds its own.
import { type SpawnSyncReturns, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** The suites that run `npm run build` / `npm run lint` today (T01, T02). */
export const BUILD_SUITES = ["tests/acceptance/T01/scaffold.test.ts", "tests/acceptance/T02/build.test.ts"] as const;

/** The build and lint checks that must keep running and passing (file, test title). */
export const BUILD_CHECKS: ReadonlyArray<{ file: string; title: string }> = [
  { file: BUILD_SUITES[0], title: "npm run build exits 0 and emits dist/index.js and dist/facts.js" },
  { file: BUILD_SUITES[0], title: "npm run lint exits 0 and prints the lint-chars clean line" },
  { file: BUILD_SUITES[1], title: "npm run build exits 0 and produces the generated files and dist/language/parse.js" },
];

/** The commit T24 started from; T01/T02 assertions are compared against it. */
export const BASE_COMMIT = "560b45f";

/** Directories never snapshotted or copied: dependencies, git's own store, and .t24-build/ (the in-repo temp folder
 * for build copies the owner allowed on 2026-11-25; round2-verify checks it is left empty). */
const SKIP = new Set(["node_modules", ".git", ".t24-build"]);

// ------------------------------------------------------------------ snapshots

export interface Entry {
  size: number;
  mtimeMs: number;
  sha256: string;
}
export type Snapshot = Map<string, Entry>;

/** Every file under `root` (posix relative paths), skipping node_modules/ and .git/; links are not followed. */
export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(d.name)) continue;
      const p = join(dir, d.name);
      if (d.isDirectory()) walk(p);
      else out.push(relative(root, p).split(sep).join("/"));
    }
  };
  walk(root);
  return out.sort();
}

export function snapshot(root: string): Snapshot {
  const snap: Snapshot = new Map();
  for (const rel of listFiles(root)) {
    const p = join(root, rel);
    const st = lstatSync(p);
    const sha256 = st.isFile() ? createHash("sha256").update(readFileSync(p)).digest("hex") : `link:${st.mode}`;
    snap.set(rel, { size: st.size, mtimeMs: st.mtimeMs, sha256 });
  }
  return snap;
}

export interface SnapshotDiff {
  added: string[];
  removed: string[];
  /** Content (hash or size) changed. */
  changed: string[];
  /** Same bytes, rewritten (mtime moved): a reader could still have seen it mid-write. */
  touched: string[];
}

export function diffSnapshots(before: Snapshot, after: Snapshot): SnapshotDiff {
  const d: SnapshotDiff = { added: [], removed: [], changed: [], touched: [] };
  for (const [k, a] of before) {
    const b = after.get(k);
    if (!b) d.removed.push(k);
    else if (a.sha256 !== b.sha256 || a.size !== b.size) d.changed.push(k);
    else if (a.mtimeMs !== b.mtimeMs) d.touched.push(k);
  }
  for (const k of after.keys()) if (!before.has(k)) d.added.push(k);
  return d;
}

export const isClean = (d: SnapshotDiff) =>
  d.added.length + d.removed.length + d.changed.length + d.touched.length === 0;

/** A short human-readable summary for assertion messages. */
export function describeDiff(d: SnapshotDiff, max = 15): string {
  const part = (name: string, xs: string[]) =>
    xs.length ? `${name} (${xs.length}): ${xs.slice(0, max).join(", ")}${xs.length > max ? ", ..." : ""}` : "";
  return [part("added", d.added), part("removed", d.removed), part("changed", d.changed), part("touched", d.touched)]
    .filter(Boolean)
    .join("\n");
}

// ------------------------------------------------------------------ sandboxes (throwaway repo copies)

const git = (cwd: string, ...args: string[]): SpawnSyncReturns<string> =>
  spawnSync("git", ["-c", "core.autocrlf=false", "-c", "core.safecrlf=false", ...args], { cwd, encoding: "utf8" });

export interface Sandbox {
  dir: string;
  cleanup(): void;
}

/**
 * Links `to` (the sandbox's node_modules) back to the real `nm`. Windows: one junction (Git for Windows reads it as
 * a folder). POSIX (T39): a real folder holding one symlink per entry of `nm`, because git refuses every path below
 * a symlink ("pathspec 'node_modules/x' is beyond a symbolic link"), which broke T01's `git check-ignore`.
 */
export function linkNodeModules(nm: string, to: string): void {
  if (process.platform === "win32") {
    symlinkSync(nm, to, "junction");
    return;
  }
  mkdirSync(to);
  for (const e of readdirSync(nm)) symlinkSync(join(nm, e), join(to, e));
}

/**
 * Copy the repo's working tree (tracked, untracked and ignored files alike, including the built
 * src/language/generated/ and dist/, but not .git/ or node_modules/) into a fresh temp dir, link
 * node_modules/ back with a junction, and make it a git repo with one commit, so the T01/T02 git checks work.
 * Working-tree edits made afterwards stay uncommitted.
 */
export function makeSandbox(src: string = REPO): Sandbox {
  // Long, real path: Vitest reports files by real path, and tmpdir() may be an 8.3 short name.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron-t24-")));
  for (const rel of listFiles(src)) {
    const to = join(dir, rel);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(src, rel), to);
  }
  const nm = join(src, "node_modules");
  if (existsSync(nm)) linkNodeModules(nm, join(dir, "node_modules"));
  const steps: string[][] = [
    ["init", "-q"],
    ["add", "-A"],
    ["-c", "user.name=t24-tester", "-c", "user.email=t24@example.invalid", "commit", "-q", "--no-verify", "-m", "base"],
  ];
  mkdirSync(join(dir, ".git", "info"), { recursive: true });
  for (const s of steps) {
    const r = git(dir, ...s);
    if (r.status !== 0) throw new Error(`git ${s.join(" ")} failed in sandbox: ${r.stderr}`);
    if (s[0] === "init") writeFileSync(join(dir, ".git", "info", "exclude"), "node_modules\n");
  }
  return {
    dir,
    cleanup() {
      // Remove the junction itself first so a recursive delete can never reach the real node_modules.
      const link = join(dir, "node_modules");
      try {
        if (process.platform !== "win32" && !lstatSync(link).isSymbolicLink()) {
          // POSIX: a real folder of links (linkNodeModules); unlink each link, never what it points to.
          for (const e of readdirSync(link)) unlinkSync(join(link, e));
          rmdirSync(link);
        } else if (lstatSync(link).isSymbolicLink() || existsSync(link)) rmdirSync(link);
      } catch {
        /* no junction */
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

// ------------------------------------------------------------------ child Vitest runs

export interface AssertionResult {
  title: string;
  fullName: string;
  status: string;
  failureMessages?: string[];
}
export interface ChildRun {
  exitCode: number | null;
  output: string;
  /** file (posix, relative to the sandbox) -> its test results */
  results: Map<string, AssertionResult[]>;
  /** Files Vitest reported as failed to load or run as a whole. */
  fileErrors: Map<string, string>;
}

/** Env for a child Vitest: the outer run's VITEST* variables removed, recursion guard set. */
function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^VITEST/i.test(k) || k === "T24_STRESS" || k === "T24_STRESS_RUNS") continue;
    env[k] = v;
  }
  return { ...env, T24_CHILD: "1", ...extra };
}

/**
 * Run `vitest run <args>` inside `dir` with the JSON reporter. Asynchronous so the caller can poll files while
 * it runs.
 */
export function runVitest(dir: string, args: string[], timeoutMs = 600_000): Promise<ChildRun> {
  const out = join(mkdtempSync(join(tmpdir(), "ultron-t24-json-")), "report.json");
  const bin = join(dir, "node_modules", "vitest", "vitest.mjs");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, "run", ...args, "--reporter=json", `--outputFile=${out}`], {
      cwd: dir,
      env: childEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (b: Buffer) => {
      output += b.toString();
    });
    child.stderr.on("data", (b: Buffer) => {
      output += b.toString();
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`child vitest timed out after ${timeoutMs} ms\n${output.slice(-4000)}`));
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const results = new Map<string, AssertionResult[]>();
      const fileErrors = new Map<string, string>();
      if (existsSync(out)) {
        const json = JSON.parse(readFileSync(out, "utf8")) as {
          testResults?: Array<{ name: string; status: string; message?: string; assertionResults?: AssertionResult[] }>;
        };
        for (const f of json.testResults ?? []) {
          const rel = relative(dir, f.name).split(sep).join("/");
          results.set(rel, f.assertionResults ?? []);
          if (f.status === "failed" && f.message) fileErrors.set(rel, f.message);
        }
        rmSync(dirname(out), { recursive: true, force: true });
      }
      resolve({ exitCode: code, output, results, fileErrors });
    });
  });
}

/** Status of one named test in a child run, or "missing". */
export function statusOf(run: ChildRun, file: string, title: string): string {
  const hit = (run.results.get(file) ?? []).find((a) => a.title === title);
  return hit ? hit.status : "missing";
}

/** Failed tests of a child run, as "file > full name" lines with the first line of their message. */
export function failures(run: ChildRun): string[] {
  const out: string[] = [];
  for (const [f, rs] of run.results)
    for (const r of rs)
      if (r.status === "failed") out.push(`${f} > ${r.fullName}: ${(r.failureMessages?.[0] ?? "").split("\n")[0]}`);
  for (const [f, m] of run.fileErrors) out.push(`${f} (file): ${m.split("\n")[0]}`);
  return out;
}

// ------------------------------------------------------------------ readers of the generated files

/** Files other suites import; a reader must always find each one present and whole. */
export const SHARED_OUTPUTS = [
  "src/language/generated/ast.ts",
  "src/language/generated/grammar.ts",
  "src/language/generated/module.ts",
  "dist/index.js",
  "dist/facts.js",
  "dist/language/parse.js",
];

/**
 * Poll SHARED_OUTPUTS under `dir` every few ms until stopped. Records every moment a file was missing,
 * different in content from its first read, or rewritten (mtime moved).
 */
export function startReaders(dir: string, everyMs = 5) {
  const first = new Map<string, { sha: string; mtimeMs: number }>();
  for (const rel of SHARED_OUTPUTS) {
    const p = join(dir, rel);
    first.set(rel, { sha: createHash("sha256").update(readFileSync(p)).digest("hex"), mtimeMs: statSync(p).mtimeMs });
  }
  const events = new Set<string>();
  let reads = 0;
  const timer = setInterval(() => {
    for (const rel of SHARED_OUTPUTS) {
      const p = join(dir, rel);
      try {
        const st = statSync(p);
        const sha = createHash("sha256").update(readFileSync(p)).digest("hex");
        const f = first.get(rel);
        if (f && sha !== f.sha) events.add(`${rel}: content differed from the first read`);
        else if (f && st.mtimeMs !== f.mtimeMs) events.add(`${rel}: rewritten while readers were reading`);
      } catch (e) {
        events.add(`${rel}: ${(e as NodeJS.ErrnoException).code ?? "read failed"}`);
      }
      reads++;
    }
  }, everyMs);
  return {
    stop() {
      clearInterval(timer);
      return { reads, events: [...events].sort() };
    },
  };
}

// ------------------------------------------------------------------ the T01/T02 assertions must not weaken

/** `it(` titles and `expect(` lines (trimmed) of a test file's text. */
export function assertionLines(text: string): { titles: string[]; expects: string[] } {
  const titles = [...text.matchAll(/\bit\(\s*"([^"]+)"/g)].map((m) => m[1] ?? "");
  const expects = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /\bexpect\(/.test(l));
  return { titles, expects };
}

/** A file's text at BASE_COMMIT (from the real repo's git). */
export function baseText(rel: string): string {
  const r = git(REPO, "show", `${BASE_COMMIT}:${rel}`);
  if (r.status !== 0) throw new Error(`git show ${BASE_COMMIT}:${rel} failed: ${r.stderr}`);
  return r.stdout;
}
