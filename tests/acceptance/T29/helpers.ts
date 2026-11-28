// T29 acceptance helpers (not a test file). Written by the independent tester before any T29 code exists.
// Developers never edit tests/acceptance/T29/.
//
// Child-process checks run the real `ultron` binary inside a SANDBOX: a temp project (spaces in its path on
// purpose) holding a copy of the built `dist/`, `std/`, `package.json` and the shipped `.ult` examples, with
// `node_modules/` linked back by a junction. So the sandbox's own `std/core.ult` is the prelude of that binary
// (CORE_PATH is `<dist>/../std/core.ult`), the project root (the cwd) contains it, and `ultron build` writes into
// the sandbox only, never into this checkout (T24's rule).
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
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
export const REPO_CORE = join(REPO, "std", "core.ult");
export const REPO_SDLC = join(REPO, "std", "sdlc.ult");
export const IS_WIN = process.platform === "win32";

/** The shipped examples, relative to the repo root (forward slashes). */
export const EXAMPLES = ["examples/hello.ult", "examples/reviewers.ult", "examples/sdlc/sdlc.ult"] as const;

// ------------------------------------------------------------------ std/core.ult's declarations

export interface Decl {
  /** The compiler's kind word: enum, type, doc, interface, class. */
  kind: string;
  name: string;
}

const KIND: Record<string, string> = { enum: "enum", type: "type", doc: "doc", interface: "interface", agent: "class" };

/** Every top-level declaration of a .ult file, read from its text (one per line start). */
export function declsOf(file: string): Decl[] {
  const out: Decl[] = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^(?:abstract\s+)?(enum|type|doc|interface|agent)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
    if (m) out.push({ kind: KIND[m[1] as string] as string, name: m[2] as string });
  }
  return out;
}

// ------------------------------------------------------------------ output helpers

export const linesOf = (text: string): string[] => text.split(/\r?\n/).filter((l) => l.trim() !== "");

/** Diagnostic lines about a name declared twice (the compiler's `duplicate-<kind>` and the checker's codes). */
export function dupLines(text: string): string[] {
  return linesOf(text).filter((l) => /\[duplicate-[a-z-]+\]/.test(l) || /declared more than once/.test(l));
}

/** Lines carrying the given `[code]`. */
export function codeLines(text: string, code: string): string[] {
  return linesOf(text).filter((l) => l.includes(`[${code}]`));
}

// ------------------------------------------------------------------ build freshness

function listTs(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) listTs(p, out);
    else if (e.name.endsWith(".ts") && !e.name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/** Fails clearly when dist/ is missing or older than src/ (run `npm run build` first). */
export function assertBuilt(): void {
  const bin = join(REPO, "dist", "cli", "bin.js");
  if (!existsSync(bin)) throw new Error(`${bin} does not exist: run npm run build first`);
  const src = join(REPO, "src");
  const stale: string[] = [];
  for (const ts of listTs(src)) {
    if (ts.includes(`${sep}generated${sep}`)) continue;
    const js = join(REPO, "dist", relative(src, ts)).replace(/\.ts$/, ".js");
    if (!existsSync(js) || statSync(js).mtimeMs + 1 < statSync(ts).mtimeMs) stale.push(relative(REPO, ts));
  }
  if (stale.length > 0) throw new Error(`dist/ is older than src/ for ${stale.slice(0, 5).join(", ")}: npm run build`);
}

// ------------------------------------------------------------------ snapshots

export type Snapshot = Map<string, string>;

/** Every regular file under `root` (posix relative path -> size:mtime:sha256); links and node_modules skipped. */
export function snapshot(root: string): Snapshot {
  const snap: Snapshot = new Map();
  const walk = (dir: string) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (d.name === "node_modules" || d.name === ".git") continue;
      const p = join(dir, d.name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(p);
      else {
        const sha = createHash("sha256").update(readFileSync(p)).digest("hex");
        snap.set(relative(root, p).split(sep).join("/"), `${st.size}:${st.mtimeMs}:${sha}`);
      }
    }
  };
  if (existsSync(root)) walk(root);
  return snap;
}

export function diffSnapshots(
  before: Snapshot,
  after: Snapshot,
): { added: string[]; removed: string[]; changed: string[] } {
  const d = { added: [] as string[], removed: [] as string[], changed: [] as string[] };
  for (const [k, v] of before) {
    const w = after.get(k);
    if (w === undefined) d.removed.push(k);
    else if (w !== v) d.changed.push(k);
  }
  for (const k of after.keys()) if (!before.has(k)) d.added.push(k);
  return d;
}

// ------------------------------------------------------------------ the sandbox project

export interface Sandbox {
  /** The project root and the CLI's cwd (real long path, with spaces). */
  root: string;
  /** `<root>/dist/cli/bin.js`. */
  bin: string;
  /** `<root>/std/core.ult`: the prelude of `bin`. */
  core: string;
  /** Writes `rel` (forward slashes) under the root; returns the absolute path. */
  write(rel: string, text: string): string;
  /** Copies the sandbox's std/core.ult to `rel`; returns the absolute path. */
  copyCore(rel: string): string;
  /** Makes `rel` a link to `target` (a junction for a dir); false when the OS refuses. */
  link(rel: string, target: string, type: "junction" | "file"): boolean;
  /** Runs the sandbox's `ultron` with `args` in `cwd` (default: the root). */
  run(args: string[], cwd?: string): Promise<ProcResult>;
  cleanup(): void;
}

export interface ProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** stdout + stderr. */
  all: string;
  timedOut: boolean;
}

const KEEP_ENV = ["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP", "OS"];

function hostEnv(name: string): string | undefined {
  const key = Object.keys(process.env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : process.env[key];
}

/** A child env from scratch: OS basics, a fake empty home, no ANTHROPIC_* / CLAUDE* variables. */
function cleanEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of KEEP_ENV) {
    const v = hostEnv(k);
    if (v !== undefined) env[k] = v;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.APPDATA = join(home, "AppData", "Roaming");
  env.LOCALAPPDATA = join(home, "AppData", "Local");
  env.CLAUDE_CONFIG_DIR = join(home, ".claude");
  env.NO_COLOR = "1";
  return env;
}

const live = new Set<ChildProcess>();

/** Kills every child this file started that is still running. */
export function killAll(): void {
  for (const c of live) c.kill("SIGKILL");
  live.clear();
}

function runNode(script: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<ProcResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    live.add(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.on("data", (d: string) => {
      stderr += d;
    });
    child.stdin.on("error", () => {});
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 45_000);
    child.on("error", (e) => {
      clearTimeout(timer);
      live.delete(child);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      live.delete(child);
      resolve({ code, stdout, stderr, all: stdout + stderr, timedOut });
    });
    child.stdin.end();
  });
}

export function makeSandbox(): Sandbox {
  assertBuilt();
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t29 ")));
  const root = join(base, "my proj");
  const home = join(base, "home dir");
  mkdirSync(join(home, ".claude"), { recursive: true });
  const copyTree = (from: string, to: string) => {
    for (const e of readdirSync(from, { withFileTypes: true })) {
      const a = join(from, e.name);
      const b = join(to, e.name);
      if (e.isDirectory()) copyTree(a, b);
      else if (e.isFile()) {
        mkdirSync(to, { recursive: true });
        copyFileSync(a, b);
      }
    }
  };
  copyTree(join(REPO, "dist"), join(root, "dist"));
  copyTree(join(REPO, "std"), join(root, "std"));
  copyFileSync(join(REPO, "package.json"), join(root, "package.json"));
  for (const ex of EXAMPLES) {
    const to = join(root, ...ex.split("/"));
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(REPO, ...ex.split("/")), to);
  }
  const links: string[] = [];
  symlinkSync(join(REPO, "node_modules"), join(root, "node_modules"), "junction");
  links.push(join(root, "node_modules"));
  const env = cleanEnv(home);
  const bin = join(root, "dist", "cli", "bin.js");
  const write = (rel: string, text: string) => {
    const abs = join(root, ...rel.split("/"));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
    return abs;
  };
  return {
    root,
    bin,
    core: join(root, "std", "core.ult"),
    write,
    copyCore: (rel) => write(rel, readFileSync(join(root, "std", "core.ult"), "utf8")),
    link(rel, target, type) {
      const abs = join(root, ...rel.split("/"));
      mkdirSync(dirname(abs), { recursive: true });
      try {
        symlinkSync(target, abs, type);
      } catch {
        return false;
      }
      links.push(abs);
      return true;
    },
    run: (args, cwd = root) => runNode(bin, args, cwd, env),
    cleanup() {
      killAll();
      // Links first, so a recursive delete can never reach their targets (the real node_modules).
      for (const l of links.reverse()) {
        try {
          if (lstatSync(l).isDirectory() || IS_WIN) rmdirSync(l);
          else unlinkSync(l);
        } catch {
          try {
            unlinkSync(l);
          } catch {
            /* already gone */
          }
        }
      }
      rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

// ------------------------------------------------------------------ Windows path spellings

/** The 8.3 short spelling of an existing path (Windows), or undefined when the volume has none. */
export function shortName(p: string): string | undefined {
  if (!IS_WIN) return undefined;
  const r = spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"for %I in ("${p}") do @echo %~sI"`], {
    encoding: "utf8",
    windowsVerbatimArguments: true,
    windowsHide: true,
    timeout: 15_000,
  });
  const s = (r.stdout ?? "").trim();
  return s !== "" && s.toLowerCase() !== p.toLowerCase() && existsSync(s) ? s : undefined;
}

/** `p` with the case of its drive letter flipped (`C:` and `c:`). */
export function flipDrive(p: string): string {
  const d = p.charAt(0);
  const flipped = d === d.toUpperCase() ? d.toLowerCase() : d.toUpperCase();
  return flipped + p.slice(1);
}

/** True when `p` names an existing regular file as Node sees it. */
export function isFileAt(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}
