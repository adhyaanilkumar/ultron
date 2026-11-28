// T35 acceptance helpers (not a test file). Written by the independent tester before any T35 code exists.
// Developers never edit this folder. The contract the tests pin is in the header of cli-usability.test.ts.
//
// A fake `claude` program: a tiny launcher placed first on PATH (a `claude.cmd` on win32, which is also what the
// real npm install puts on PATH there, and an `sh` script named `claude` elsewhere). It runs fake-claude.mjs with
// this Node, which appends its argv to `calls.jsonl` and answers `claude auth status` from `behavior.json`.
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertBuilt, BIN, cleanEnv, controlChars, type ProcResult, REPO } from "../T16/helpers.js";

export type { ProcResult };
export { BIN, controlChars, REPO };

export const WIN = process.platform === "win32";

// ------------------------------------------------------------------ the measured login status (see the test file)

/** Synthetic account values. None of them may ever appear in ultron's output or files. */
export const MARK = {
  email: "zz-t35@example.invalid",
  orgId: "zz-t35-org-id-0f0f",
  orgName: "ZZ T35 Org Marker",
  subscriptionType: "zz-t35-sub",
  planTier: "zz-t35-tier",
  configDirectory: "zz-t35-config-dir",
  projectsDirectory: "zz-t35-projects-dir",
  loginExpiresAt: "2099-01-02T03:04:05.000Z",
  apiKeySource: "zz-t35-key-source",
} as const;

export const ALL_MARKS: string[] = Object.values(MARK);

/** `claude auth status --json` on a claude.ai (plan) login: the measured 14 field names, synthetic values. */
export function statusClaudeAi(): Record<string, unknown> {
  return {
    loggedIn: true,
    authMethod: "claude.ai",
    apiProvider: "firstParty",
    analyticsDisabled: false,
    projectsDirectory: MARK.projectsDirectory,
    configDirectory: MARK.configDirectory,
    loginExpiresAt: MARK.loginExpiresAt,
    consoleProfileSignInOffered: false,
    email: MARK.email,
    orgId: MARK.orgId,
    orgName: MARK.orgName,
    subscriptionType: MARK.subscriptionType,
    storedClaudeAiLogin: true,
    planTier: MARK.planTier,
  };
}

/** Not logged in (measured: authMethod "none", loggedIn false, and the real CLI exits 1). */
export function statusNone(): Record<string, unknown> {
  return {
    loggedIn: false,
    authMethod: "none",
    apiProvider: "firstParty",
    analyticsDisabled: false,
    projectsDirectory: MARK.projectsDirectory,
    configDirectory: MARK.configDirectory,
    loginExpiresAt: null,
    consoleProfileSignInOffered: false,
  };
}

/** An API-key login (measured: authMethod "api_key", plus apiKeySource). */
export function statusApiKey(): Record<string, unknown> {
  return {
    loggedIn: true,
    authMethod: "api_key",
    apiProvider: "firstParty",
    analyticsDisabled: false,
    projectsDirectory: MARK.projectsDirectory,
    configDirectory: MARK.configDirectory,
    loginExpiresAt: null,
    consoleProfileSignInOffered: false,
    apiKeySource: MARK.apiKeySource,
  };
}

/** A cloud login (measured with CLAUDE_CODE_USE_BEDROCK: authMethod "third_party", apiProvider "bedrock"). */
export function statusThirdParty(): Record<string, unknown> {
  return {
    loggedIn: true,
    authMethod: "third_party",
    apiProvider: "bedrock",
    analyticsDisabled: false,
    projectsDirectory: MARK.projectsDirectory,
    configDirectory: MARK.configDirectory,
    loginExpiresAt: null,
  };
}

/** The real CLI prints pretty JSON (2-space indent) and a newline. */
export function pretty(v: unknown): string {
  return `${JSON.stringify(v, null, 2)}\n`;
}

// ------------------------------------------------------------------ the fake claude

export interface Behavior {
  stdout?: string;
  stderr?: string;
  exit?: number;
  /** Wait this long before answering (a hung `claude`). */
  sleepMs?: number;
}

const FAKE_SCRIPT = `// fake claude for the T35 tests
import { appendFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const dir = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
appendFileSync(join(dir, "calls.jsonl"), JSON.stringify({ argv }) + "\\n");
process.chdir(tmpdir());
let b = { stdout: "", stderr: "", exit: 0, sleepMs: 0 };
try {
  b = { ...b, ...JSON.parse(readFileSync(join(dir, "behavior.json"), "utf8")) };
} catch {}
if (argv[0] !== "auth" || argv[1] !== "status") {
  process.stderr.write("fake claude: only 'auth status' is faked\\n", () => process.exit(64));
} else {
  setTimeout(() => {
    process.stdout.write(b.stdout, () => process.stderr.write(b.stderr, () => process.exit(b.exit)));
  }, b.sleepMs);
}
`;

export class FakeClaude {
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "fake-claude.mjs"), FAKE_SCRIPT, "utf8");
    if (WIN) {
      const cmd = ["@echo off", `"${process.execPath}" "%~dp0fake-claude.mjs" %*`, "exit /b %ERRORLEVEL%", ""];
      writeFileSync(join(dir, "claude.cmd"), cmd.join("\r\n"), "utf8");
    } else {
      const sh = join(dir, "claude");
      writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "fake-claude.mjs")}" "$@"\n`, "utf8");
      chmodSync(sh, 0o755);
    }
    this.set({ stdout: pretty(statusClaudeAi()), exit: 0 });
  }

  set(b: Behavior): void {
    writeFileSync(join(this.dir, "behavior.json"), JSON.stringify(b), "utf8");
  }

  /** Every argv the fake was started with, in order. */
  calls(): string[][] {
    const f = join(this.dir, "calls.jsonl");
    if (!existsSync(f)) return [];
    return readFileSync(f, "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => (JSON.parse(l) as { argv: string[] }).argv);
  }

  resetCalls(): void {
    writeFileSync(join(this.dir, "calls.jsonl"), "", "utf8");
  }
}

// ------------------------------------------------------------------ PATH without the real claude

/** System folders only: enough for cmd.exe or sh, never a `claude`. */
export function basePathDirs(): string[] {
  if (WIN) {
    const root = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
    return [join(root, "System32"), root];
  }
  return ["/usr/bin", "/bin"];
}

/** Names of `claude` programs found in `dirs` (should be none for basePathDirs). */
export function claudeIn(dirs: string[]): string[] {
  const found: string[] = [];
  for (const d of dirs) {
    let names: string[] = [];
    try {
      names = readdirSync(d);
    } catch {
      continue;
    }
    for (const n of names) if (/^claude(\.(exe|cmd|bat|ps1|com))?$/i.test(n)) found.push(join(d, n));
  }
  return found;
}

// ------------------------------------------------------------------ projects

export interface T35Project {
  /** `<tmp>/ultron t35 XXXX/my proj` (spaces on purpose); the cwd of every run. */
  root: string;
  home: string;
  claude: FakeClaude;
  /**
   * A child env built from scratch (T16's cleanEnv: no ANTHROPIC_* / CLAUDE* variables, an empty home and
   * Claude config dir). `claude: true` puts the fake first on PATH; `false` leaves no `claude` on PATH at all.
   */
  env(o?: { claude?: boolean; extra?: Record<string, string | undefined> }): NodeJS.ProcessEnv;
  write(rel: string, text: string): string;
  fixtures(rel: string, fx: Record<string, unknown[][]>): string;
  cleanup(): void;
}

export function makeT35Project(): T35Project {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t35 ")));
  const root = join(base, "my proj");
  const home = join(base, "home dir");
  mkdirSync(root, { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });
  const claude = new FakeClaude(join(base, "fake bin"));
  const write = (rel: string, text: string) => {
    const abs = join(root, ...rel.split("/"));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text, "utf8");
    return abs;
  };
  return {
    root,
    home,
    claude,
    env(o = {}) {
      const env = cleanEnv(home, o.extra ?? {});
      const dirs = o.claude === false ? basePathDirs() : [claude.dir, ...basePathDirs()];
      for (const k of Object.keys(env)) if (k.toUpperCase() === "PATH") delete env[k];
      env.PATH = dirs.join(delimiter);
      return env;
    },
    write,
    fixtures(rel, fx) {
      const dir = join(root, ...rel.split("/"));
      mkdirSync(dir, { recursive: true });
      for (const [key, calls] of Object.entries(fx)) {
        writeFileSync(join(dir, `${key}.json`), `${JSON.stringify(calls, null, 2)}\n`, "utf8");
      }
      return dir;
    },
    cleanup() {
      try {
        rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // a fake claude killed on a timeout may still hold a handle for a moment; the OS temp folder keeps it
      }
    },
  };
}

// ------------------------------------------------------------------ running the real binary

export interface RunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** A module loaded with `node --import` before bin.js (used to fake an old Node version). */
  preload?: string;
  timeoutMs?: number;
  /** Written to stdin before it is closed. */
  input?: string;
}

/** Runs `node [--import preload] dist/cli/bin.js ...args` (no shell), stdin then closed, killed after timeoutMs. */
export function runBin(args: string[], o: RunOptions): Promise<ProcResult> {
  assertBuilt();
  const started = Date.now();
  const pre = o.preload ? ["--import", pathToFileURL(o.preload).href] : [];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...pre, BIN, ...args], {
      cwd: o.cwd,
      env: o.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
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
    }, o.timeoutMs ?? 60_000);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut, ms: Date.now() - started });
    });
    if (o.input !== undefined) child.stdin.write(o.input);
    child.stdin.end();
  });
}

/** Writes a preload module that makes this Node report `version` (e.g. "v18.19.0"). */
export function oldNodePreload(dir: string, version: string): string {
  const file = join(dir, `old-node-${version.replace(/[^0-9a-z]/gi, "_")}.mjs`);
  const bare = version.replace(/^v/, "");
  const text = [
    `Object.defineProperty(process, "version", { value: ${JSON.stringify(`v${bare}`)}, configurable: true, enumerable: true });`,
    `Object.defineProperty(process.versions, "node", { value: ${JSON.stringify(bare)}, configurable: true, enumerable: true });`,
    "",
  ].join("\n");
  writeFileSync(file, text, "utf8");
  return file;
}

// ------------------------------------------------------------------ output checks

export function show(r: ProcResult): string {
  return `exit ${r.code}${r.timedOut ? " (timed out)" : ""} in ${r.ms} ms\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`;
}

/** Non-empty lines of `text`, CR stripped. */
export function lines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.replace(/\r$/, ""))
    .filter((l) => l.trim() !== "");
}

/** Words that are internal to this repo and must never reach a user: task ids, decisions, escalations, classes. */
export const INTERNAL: ReadonlyArray<RegExp> = [
  /\bT\d{2}\b/,
  /\bdecision\s*\d+/i,
  /\bESC-\d+/,
  /\bspec(\s+section)?\s+\d/i,
  /\b(PlanAuthError|UsageError|UltronError|SessionError|ProgramError|TypeError|ReferenceError)\b/,
  /\bInternal:/,
  /^\s+at\s/m,
  /\.(ts|js|mjs):\d+/,
  /node:internal/,
  /\[object Object\]/,
  /\bundefined\b/,
];

/** The internal terms found in `text`. */
export function internalTerms(text: string): string[] {
  return INTERNAL.filter((re) => re.test(text)).map(String);
}

/** Every file under `dir` (recursive), for leak scans. */
export function filesUnder(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) filesUnder(p, out);
    else if (e.isFile() && statSync(p).size < 4_000_000) out.push(p);
  }
  return out;
}

/** The markers of `marks` found in any file under `dir`. */
export function marksInFiles(dir: string, marks: readonly string[]): string[] {
  const hits: string[] = [];
  for (const f of filesUnder(dir)) {
    const text = readFileSync(f, "utf8");
    for (const m of marks) if (text.includes(m)) hits.push(`${m} in ${f}`);
  }
  return hits;
}

/** The cli module that exports `name` (found by its text), imported by URL; undefined when none exports it. */
export async function cliExport(name: string): Promise<{ file: string; fn: unknown } | undefined> {
  const dir = join(REPO, "src", "cli");
  const decl = new RegExp(`export\\s+(async\\s+)?(function|const|let)\\s+${name}\\b`);
  for (const f of readdirSync(dir)
    .filter((n) => n.endsWith(".ts"))
    .sort()) {
    const abs = join(dir, f);
    if (!decl.test(readFileSync(abs, "utf8"))) continue;
    const mod = (await import(/* @vite-ignore */ pathToFileURL(abs).href)) as Record<string, unknown>;
    return { file: abs, fn: mod[name] };
  }
  return undefined;
}
