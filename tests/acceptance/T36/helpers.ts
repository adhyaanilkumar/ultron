// T36 acceptance helpers (not a test file). Written by the independent tester before any T36 code exists.
// Developers never edit tests/acceptance/T36/.
//
// ================================================================== THE CONTRACT FOR THE DEVELOPER
//
// A. INSTALL.md (repo root, tracked, shipped in the tarball, linked from README.md).
//
//    Headings (`## ...`; the tests find them by these patterns, case-insensitive):
//      PREREQS   /before you (start|install)|prerequisites|what to install first|requirements/
//      INSTALL   /install(ing)? ultron/
//      FIRST     /first program|hello/
//      LOGS      /\blogs?\b/
//      GATE      /\bgates?\b/
//      ERRORS    /(common|frequent) (errors|problems)|troubleshoot/
//    Suggested: "## Before you install", "## Install ultron", "## Your first program", "## Where the logs are",
//    "## Answering a gate", "## Common errors".
//
//    Fenced blocks (``` + an info string `<lang> <tags...> <key=value...>`):
//      - Every shell block (lang sh, bash, zsh, shell, console, powershell, pwsh, ps1, cmd, bat) carries exactly one
//        of the tags `run`, `live`, `install`. An untagged shell block fails: every command in the guide is run.
//          ```sh run       offline; run by `npm test` against the checkout's dist/cli/bin.js
//          ```sh live      calls the real Claude CLI; run only with ULTRON_LIVE=1 (refused when a billing variable
//                          is set: plan-guard BILLING_VARS)
//          ```sh install   the npm install of the package; checked for shape here, proven by `npm run test:install`
//      - A `run` or `live` block holds only `ultron ...` lines (a leading `$ ` or `PS> ` prompt is dropped; blank
//        lines and `#` comments are skipped). Words are split on spaces; "double" and 'single' quotes group.
//        Placeholders in a command word:
//          <project>      the project folder the reader made (native path)
//          <project-uri>  the same folder as a file URL, no trailing slash (file:///C:/x or file:///tmp/x)
//          <package>      the installed package folder (here: the checkout, which has the same examples/ and std/)
//      - Optionally followed by a ```text stdin block: its text is piped to the LAST command of the block.
//      - Then REQUIRED: a ```text expect block, optionally `exit=N` (default 0) for the last command; every other
//        command of the block must exit 0. Its lines are compared with stdout then stderr of all the block's
//        commands (CRLF to LF, trailing spaces and trailing blank lines dropped): line by line, a `<anything>`
//        span matches one or more characters, and a line that is only `...` matches any number of lines.
//      - Any block with `file=REL` (```ult file=hello.ult, ```json file=fixtures/Summarizer.init.json,
//        ```text file=notes.md) is written into the project, in document order, before later commands run.
//        The hello.ult block must equal examples/hello.ult.
//      - ```text error blocks (in ERRORS, at least 5): an error message exactly as ultron prints it. Every line,
//        with `<...>` placeholders, must be produced by a string or template literal in src/ (a template's
//        `${...}` matches anything; a literal needs at least 12 fixed characters; a leading `ultron: ` or
//        `error: [XxxError: ]` may come from the printer). Each block is followed by prose with the fix.
//        Required among them: Node too old, Claude Code not found, not logged in, a billing variable set.
//
//    The whole guide runs top to bottom in ONE empty project folder (no spaces in its path), with a fake HOME
//    and no ANTHROPIC_* / CLAUDE* variables (T34 cliEnv), except `live` blocks, which get the real environment
//    minus ANTHROPIC_*.
//
// B. `npm run test:install` = `node scripts/test-install.mjs` (not part of `npm test`). The module exports
//      testInstall(deps: InstallDeps, argv?: string[]): Promise<InstallOutcome>
//    and runs it when started directly (exit code = outcome.exitCode, report on stdout). Steps, in this order:
//      pack        `npm pack --json` WITH scripts (never --ignore-scripts), into a folder under the temp root;
//                  fails, naming the file, when the pack list lacks INSTALL.md or README.md
//      install     `npm install <tgz> ... --prefix <prefix>` (local or -g), prefix empty and with no space in its
//                  real path (refuse or pick another folder when the temp root has one)
//      version     the installed ultron: `--version` prints `ultron <package.json version>`
//      check       the installed ultron: `check .../hello.ult` (a copy of the shipped example) exits 0
//      run-fake    the installed ultron: `run .../sdlc.ult --driver fake --fixtures .../pass ...` exits 0 (the
//                  shipped SDLC example: it needs std/sdlc.ult, see sdlc/backlog/dist-self-contained.md item 3)
//      live-hello  only with ULTRON_LIVE exactly "1": one `run .../hello.ult --arg file=...` with no --driver
//                  and no --allow-api-key. With ULTRON_LIVE=1 and any BILLING_VARS variable set, NOTHING runs (no
//                  child at all), exit != 0, the report names the variable, never its value.
//    Every ultron call goes to the installed package (a path inside the prefix), never a bare `ultron` from PATH
//    (a stale global install must not be used); on win32 at least one goes through npm's `.cmd` shim, on POSIX
//    through the bin link. Its cwd is a project folder outside the repo. Unknown flag: exit 2, no child.
//    Report: one line per step id starting `PASS`, `FAIL` or `SKIP` (live-hello is SKIP when not opted in; steps
//    after a failed pack or install are SKIP); exit 0 only when no step failed. The report never holds the value of
//    an env variable whose name has KEY, TOKEN or SECRET in it, even when a child prints it.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { REPO } from "../T34/helpers.js";

export { REPO };
export const IS_WIN = process.platform === "win32";
export const INSTALL_MD = join(REPO, "INSTALL.md");
export const SCRIPT = join(REPO, "scripts", "test-install.mjs");
export const BIN = join(REPO, "dist", "cli", "bin.js");

export const SECTION = {
  prereqs: /before you (start|install)|prerequisites|what to install first|requirements/i,
  install: /install(ing)? ultron/i,
  first: /first program|hello/i,
  logs: /\blogs?\b/i,
  gate: /\bgates?\b/i,
  errors: /(common|frequent) (errors|problems)|troubleshoot/i,
} as const;

export const SHELL_LANGS = ["sh", "bash", "zsh", "shell", "console", "powershell", "pwsh", "ps1", "cmd", "bat"];
export const RUN_TAGS = ["run", "live", "install"] as const;

// ------------------------------------------------------------------ markdown

export interface Block {
  lang: string;
  tags: string[];
  attrs: Record<string, string>;
  body: string;
  /** 1-based line of the opening fence. */
  line: number;
  /** The nearest `## ` heading above it ("" before the first). */
  section: string;
  /** Prose between this block's closing fence and the next fence or heading. */
  after: string;
}

export interface Doc {
  text: string;
  headings: { level: number; title: string; line: number }[];
  blocks: Block[];
  /** Section title -> its text (from its heading to the next `## `). */
  sections: Map<string, string>;
}

export function parseDoc(text: string): Doc {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const headings: Doc["headings"] = [];
  const blocks: Block[] = [];
  const sections = new Map<string, string>();
  let section = "";
  let secLines: string[] = [];
  const flushSection = () => {
    if (section !== "") sections.set(section, secLines.join("\n"));
  };
  let i = 0;
  let last: Block | undefined;
  let afterLines: string[] = [];
  const flushAfter = () => {
    if (last !== undefined) last.after = afterLines.join("\n").trim();
    afterLines = [];
  };
  while (i < lines.length) {
    const l = lines[i] ?? "";
    const fence = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(l);
    if (fence) {
      flushAfter();
      const mark = fence[2] ?? "```";
      const info = (fence[3] ?? "").trim().split(/\s+/).filter(Boolean);
      const body: string[] = [];
      const start = i + 1;
      secLines.push(l);
      i++;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith(mark)) {
        body.push(lines[i] ?? "");
        secLines.push(lines[i] ?? "");
        i++;
      }
      secLines.push(lines[i] ?? "");
      i++;
      const attrs: Record<string, string> = {};
      const tags: string[] = [];
      for (const w of info.slice(1)) {
        const eq = w.indexOf("=");
        if (eq > 0) attrs[w.slice(0, eq)] = w.slice(eq + 1);
        else tags.push(w);
      }
      last = {
        lang: (info[0] ?? "").toLowerCase(),
        tags,
        attrs,
        body: body.join("\n"),
        line: start,
        section,
        after: "",
      };
      blocks.push(last);
      continue;
    }
    const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l);
    if (h) {
      flushAfter();
      last = undefined;
      const level = (h[1] ?? "").length;
      headings.push({ level, title: h[2] ?? "", line: i + 1 });
      if (level <= 2) {
        flushSection();
        section = h[2] ?? "";
        secLines = [];
      }
    }
    secLines.push(l);
    if (last !== undefined) afterLines.push(l);
    i++;
  }
  flushAfter();
  flushSection();
  return { text, headings, blocks, sections };
}

export function readDoc(): Doc {
  if (!existsSync(INSTALL_MD)) throw new Error(`T36 not implemented: ${INSTALL_MD} does not exist`);
  return parseDoc(readFileSync(INSTALL_MD, "utf8"));
}

/** The `## ` section whose title matches `re` (first one), or undefined. */
export function sectionOf(doc: Doc, re: RegExp): { title: string; text: string } | undefined {
  for (const [title, text] of doc.sections) if (re.test(title)) return { title, text };
  return undefined;
}

export const isShell = (b: Block) => SHELL_LANGS.includes(b.lang);
export const tagOf = (b: Block) => b.tags.find((t) => (RUN_TAGS as readonly string[]).includes(t));

// ------------------------------------------------------------------ commands

/** The command lines of a run/live block (prompts dropped, blanks and comments skipped). */
export function commandLines(b: Block): string[] {
  return b.body
    .split("\n")
    .map((l) => l.trim().replace(/^(\$|PS>|PS [^>]*>)\s+/, ""))
    .filter((l) => l !== "" && !l.startsWith("#"));
}

/** Splits a command line into words: spaces separate, "double" and 'single' quotes group. */
export function splitWords(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q: string | undefined;
  let has = false;
  for (const ch of line) {
    if (q !== undefined) {
      if (ch === q) q = undefined;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      q = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur !== "") out.push(cur);
      cur = "";
      has = false;
    } else cur += ch;
  }
  if (q !== undefined) throw new Error(`unclosed quote in: ${line}`);
  if (has || cur !== "") out.push(cur);
  return out;
}

export interface Places {
  project: string;
  pkg: string;
}

export function fillPlaceholders(word: string, p: Places): string {
  const uri = pathToFileURL(p.project).href.replace(/\/$/, "");
  return word.replaceAll("<project-uri>", uri).replaceAll("<project>", p.project).replaceAll("<package>", p.pkg);
}

// ------------------------------------------------------------------ expected output

export function normOutput(s: string): string[] {
  const lines = s
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""));
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function lineRegex(expected: string): RegExp {
  const parts = expected.split(/<[^<>\n]+>/);
  return new RegExp(`^${parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+?")}$`);
}

/** True when `actual` fits the expect block (see the contract): `<x>` spans, `...` lines. */
export function outputMatches(expected: string, actual: string): boolean {
  const exp = normOutput(expected);
  const act = normOutput(actual);
  const memo = new Map<string, boolean>();
  const go = (i: number, j: number): boolean => {
    const key = `${i},${j}`;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let r: boolean;
    if (i === exp.length) r = j === act.length;
    else if (exp[i]?.trim() === "...") r = go(i + 1, j) || (j < act.length && go(i, j + 1));
    else r = j < act.length && lineRegex(exp[i] ?? "").test(act[j] ?? "") && go(i + 1, j + 1);
    memo.set(key, r);
    return r;
  };
  return go(0, 0);
}

// ------------------------------------------------------------------ child processes

export interface Proc {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const children = new Set<ChildProcess>();

export function killAll(): void {
  for (const c of children) {
    try {
      c.kill("SIGKILL");
    } catch {
      /* gone */
    }
  }
  children.clear();
}

export function runProc(
  cmd: string,
  args: string[],
  o: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; input?: string },
): Promise<Proc> {
  return new Promise((done, reject) => {
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    children.add(child);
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
      if (IS_WIN && child.pid !== undefined) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
      child.kill("SIGKILL");
    }, o.timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      children.delete(child);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      children.delete(child);
      done({ code, stdout, stderr, timedOut });
    });
    if (o.input !== undefined) child.stdin.write(o.input);
    child.stdin.end();
  });
}

// ------------------------------------------------------------------ running the guide

export interface BlockRun {
  block: Block;
  expect?: Block;
  stdin?: Block;
  /** Why it did not run, or why it failed before running. */
  skipped?: string;
  problem?: string;
  commands: { argv: string[]; code: number | null; output: string }[];
  output: string;
  ok: boolean;
}

/** The env of a live block: the real env minus ANTHROPIC_*; throws when a billing variable is set. */
export function liveEnv(billingVars: readonly string[]): NodeJS.ProcessEnv {
  const set = billingVars.filter((n) => {
    const k = Object.keys(process.env).find((x) => (IS_WIN ? x.toUpperCase() === n : x === n));
    const v = k === undefined ? undefined : process.env[k];
    return v !== undefined && v.trim() !== "" && v.trim() !== "0" && v.trim().toLowerCase() !== "false";
  });
  if (set.length > 0) throw new Error(`T36 live: refused, a billing variable is set: ${set.join(", ")}`);
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^ANTHROPIC/i.test(k)) env[k] = v;
  env.NO_COLOR = "1";
  return env;
}

/**
 * Runs the guide top to bottom in `project`: file blocks are written, run blocks run, live blocks run only when
 * `live` is given. `ultron` is `node <bin>`.
 */
export async function runGuide(
  doc: Doc,
  o: { project: string; pkg: string; bin: string; env: NodeJS.ProcessEnv; live?: NodeJS.ProcessEnv },
): Promise<BlockRun[]> {
  const out: BlockRun[] = [];
  const bs = doc.blocks;
  for (let i = 0; i < bs.length; i++) {
    const b = bs[i] as Block;
    const file = b.attrs.file;
    if (file !== undefined) {
      if (isAbsolute(file) || file.split(/[\\/]/).includes("..")) throw new Error(`file=${file}: not inside`);
      const abs = join(o.project, ...file.split("/"));
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, b.body.endsWith("\n") ? b.body : `${b.body}\n`, "utf8");
      continue;
    }
    if (!isShell(b)) continue;
    const tag = tagOf(b);
    if (tag !== "run" && tag !== "live") continue;
    let j = i + 1;
    const stdin = bs[j]?.lang === "text" && bs[j]?.tags.includes("stdin") ? bs[j] : undefined;
    if (stdin) j++;
    const expect = bs[j]?.lang === "text" && bs[j]?.tags.includes("expect") ? bs[j] : undefined;
    const r: BlockRun = { block: b, expect, stdin, commands: [], output: "", ok: false };
    out.push(r);
    if (expect === undefined) {
      r.problem = `line ${b.line}: no \`\`\`text expect block after it`;
      continue;
    }
    if (tag === "live" && o.live === undefined) {
      r.skipped = "live (ULTRON_LIVE is not 1)";
      continue;
    }
    const env = tag === "live" ? (o.live as NodeJS.ProcessEnv) : o.env;
    const lines = commandLines(b);
    let codesOk = true;
    for (const [n, line] of lines.entries()) {
      const words = splitWords(line).map((w) => fillPlaceholders(w, o));
      if (words[0] !== "ultron") {
        r.problem = `line ${b.line}: not an ultron command: ${line}`;
        codesOk = false;
        break;
      }
      const isLast = n === lines.length - 1;
      const p = await runProc(process.execPath, [o.bin, ...words.slice(1)], {
        cwd: o.project,
        env,
        timeoutMs: tag === "live" ? 600_000 : 120_000,
        ...(isLast && stdin ? { input: stdin.body.endsWith("\n") ? stdin.body : `${stdin.body}\n` } : {}),
      });
      const output = p.stdout + p.stderr;
      r.commands.push({ argv: words, code: p.code, output });
      r.output += output.endsWith("\n") || output === "" ? output : `${output}\n`;
      const want = isLast ? Number(expect.attrs.exit ?? "0") : 0;
      if (p.code !== want) {
        codesOk = false;
        r.problem = `line ${b.line}: \`${line}\` exited ${p.code}, the guide says ${want}`;
      }
    }
    r.ok = codesOk && r.problem === undefined && outputMatches(expect.body, r.output);
    if (r.problem === undefined && !r.ok) r.problem = `line ${b.line}: output differs from the expect block`;
  }
  return out;
}

// ------------------------------------------------------------------ error messages produced by src/

function filesUnder(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "generated") filesUnder(full, out);
    } else if (/\.ts$/.test(e.name) && !e.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

export interface Literal {
  file: string;
  text: string;
  re: RegExp;
  fixed: number;
}

/** Every string and template literal of src/ (static parts escaped, each `${...}` as `.+`). */
export function sourceLiterals(): Literal[] {
  const out: Literal[] = [];
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const f of filesUnder(join(REPO, "src"))) {
    const sf = ts.createSourceFile(f, readFileSync(f, "utf8"), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const rel = relative(REPO, f).split(sep).join("/");
    const visit = (n: ts.Node): void => {
      if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
        out.push({ file: rel, text: n.text, re: new RegExp(`^${esc(n.text)}$`), fixed: n.text.length });
      } else if (ts.isTemplateExpression(n)) {
        const parts = [n.head.text, ...n.templateSpans.map((s) => s.literal.text)];
        out.push({
          file: rel,
          text: parts.join("{}"),
          re: new RegExp(`^${parts.map(esc).join(".+")}$`),
          fixed: parts.join("").length,
        });
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

/** The literal that produces this documented line (placeholders filled), or undefined. */
export function literalFor(line: string, lits: readonly Literal[]): Literal | undefined {
  const filled = line.trim().replace(/<[^<>\n]+>/g, "PLACEHOLDER");
  const forms = [
    filled,
    filled.replace(/^ultron: /, ""),
    filled.replace(/^error: /, ""),
    filled.replace(/^error: (\w+Error: )?/, ""),
  ];
  return lits.find((l) => l.fixed >= 12 && forms.some((f) => l.re.test(f)));
}

// ------------------------------------------------------------------ test-install.mjs: the fake world

export interface ExecOut {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface InstallDeps {
  /** Every child process the script starts (npm, node, the installed shim) goes through this. */
  run(
    file: string,
    args: readonly string[],
    o: { cwd: string; env: Record<string, string | undefined>; timeoutMs: number; input?: string },
  ): Promise<ExecOut>;
  /** An empty folder made for this run; the script makes everything inside it (or refuses, see the contract). */
  tempRoot: string;
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  /** The checkout to pack. */
  repo: string;
}

export interface InstallOutcome {
  exitCode: number;
  report: string;
  steps: { id: string; status: "pass" | "fail" | "skip" }[];
}

export interface InstallModule {
  testInstall(deps: InstallDeps, argv?: string[]): Promise<InstallOutcome>;
}

export async function installModule(): Promise<InstallModule> {
  if (!existsSync(SCRIPT)) throw new Error(`T36 not implemented: ${SCRIPT} does not exist`);
  return (await import(pathToFileURL(SCRIPT).href)) as InstallModule;
}

export const STEP_IDS = ["pack", "install", "version", "check", "run-fake", "live-hello"] as const;

export interface Call {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  input?: string;
  /** file + args, each split again on spaces outside quotes (a cmd.exe line), quotes removed. */
  words: string[];
  line: string;
  kind: "npm-pack" | "npm-install" | "npm-other" | "ultron" | "other";
}

export interface FakeMode {
  packFails?: boolean;
  /** Paths the fake pack list leaves out (e.g. INSTALL.md). */
  packOmits?: string[];
  installFails?: boolean;
  version?: string;
  checkFails?: boolean;
  /** Text a failing check prints on stderr. */
  checkStderr?: string;
  runFails?: boolean;
}

export interface FakeWorld {
  deps: InstallDeps;
  calls: Call[];
  /** The `--prefix` values npm install was given. */
  prefixes: string[];
}

export const PKG_VERSION = (JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { version: string })
  .version;
export const PKG_NAME = (JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { name: string }).name;

const norm = (p: string) => p.split("\\").join("/").replace(/\/+$/, "").toLowerCase();
export const inside = (dir: string, p: string) => {
  const d = norm(dir);
  const x = norm(p);
  return x === d || x.startsWith(`${d}/`);
};

/** Each of file and args with its quotes removed and split on spaces (so a cmd.exe line reads as words too). */
function wordsOf(file: string, args: readonly string[]): string[] {
  return [file, ...args].flatMap((a) => a.replace(/["']/g, " ").split(/\s+/)).filter((w) => w !== "");
}

const isNpmWord = (w: string) => /^npm(\.cmd)?$/i.test(basename(w)) || /npm-cli\.js$/i.test(w);

function flagValue(words: string[], flag: string): string | undefined {
  for (const [i, w] of words.entries()) {
    if (w === flag) return words[i + 1];
    if (w.startsWith(`${flag}=`)) return w.slice(flag.length + 1);
  }
  return undefined;
}

const PACK_FILES = [
  "INSTALL.md",
  "README.md",
  "package.json",
  "dist/cli/bin.js",
  "examples/hello.ult",
  "examples/sdlc/sdlc.ult",
  "std/core.ult",
  "std/sdlc.ult",
];

function writeFile(abs: string, text: string): void {
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text, "utf8");
}

/** Lays out an installed package the way npm does (local or global, win32 or POSIX) with real examples and std. */
function fakeInstall(prefix: string, global: boolean, platform: NodeJS.Platform): void {
  const win = platform === "win32";
  const pkg = global && !win ? join(prefix, "lib", "node_modules", PKG_NAME) : join(prefix, "node_modules", PKG_NAME);
  writeFile(join(pkg, "package.json"), readFileSync(join(REPO, "package.json"), "utf8"));
  writeFile(join(pkg, "dist", "cli", "bin.js"), "#!/usr/bin/env node\n// fake\n");
  writeFile(join(pkg, "INSTALL.md"), "# fake\n");
  writeFile(join(pkg, "README.md"), "# fake\n");
  const skip = (s: string) => !s.split(sep).some((x) => x === "node_modules" || x === ".agents" || x === ".ultron");
  cpSync(join(REPO, "examples"), join(pkg, "examples"), { recursive: true, filter: skip });
  cpSync(join(REPO, "std"), join(pkg, "std"), { recursive: true });
  const binDir = global ? (win ? prefix : join(prefix, "bin")) : join(prefix, "node_modules", ".bin");
  writeFile(join(binDir, "ultron"), "#!/bin/sh\n# fake\n");
  if (win) {
    writeFile(join(binDir, "ultron.cmd"), "@echo off\r\nrem fake\r\n");
    writeFile(join(binDir, "ultron.ps1"), "# fake\r\n");
  }
}

/** A fake npm and a fake installed ultron, shaped like the real ones (outputs measured 2026-11-28). */
export function fakeWorld(o: {
  tempRoot: string;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  mode?: FakeMode;
}): FakeWorld {
  const mode = o.mode ?? {};
  const platform = o.platform ?? process.platform;
  const calls: Call[] = [];
  const prefixes: string[] = [];
  const run: InstallDeps["run"] = async (file, args, ro) => {
    const words = wordsOf(file, args);
    const line = [file, ...args].join(" ");
    const npmAt = words.findIndex(isNpmWord);
    const after = npmAt >= 0 ? words.slice(npmAt + 1) : [];
    const prefixOf = () => prefixes.find((p) => inside(p, line) || words.some((w) => inside(p, w)));
    let kind: Call["kind"] = "other";
    if (npmAt >= 0 && after.includes("pack")) kind = "npm-pack";
    else if (npmAt >= 0 && (after.includes("install") || after.includes("i"))) kind = "npm-install";
    else if (npmAt >= 0) kind = "npm-other";
    else if (prefixOf() !== undefined && /ultron|bin\.js/i.test(line)) kind = "ultron";
    const call: Call = { file, args: [...args], cwd: ro.cwd, env: { ...ro.env }, words, line, kind };
    if (ro.input !== undefined) call.input = ro.input;
    calls.push(call);
    if (kind === "npm-pack") {
      if (mode.packFails) return { code: 1, stdout: "", stderr: "npm error prepack: the build failed (fake)\n" };
      const dest = flagValue(after, "--pack-destination") ?? ro.cwd;
      const filename = `${PKG_NAME}-${PKG_VERSION}.tgz`;
      writeFile(resolve(ro.cwd, dest, filename), "fake tarball\n");
      const files = PACK_FILES.filter((f) => !(mode.packOmits ?? []).includes(f)).map((path) => ({
        path,
        size: 10,
        mode: 420,
      }));
      const info = [{ name: PKG_NAME, version: PKG_VERSION, filename, files, entryCount: files.length }];
      return { code: 0, stdout: `${JSON.stringify(info, null, 2)}\n`, stderr: "prepack: ok: 8 files\n" };
    }
    if (kind === "npm-install") {
      const prefix = flagValue(after, "--prefix");
      if (prefix === undefined) return { code: 1, stdout: "", stderr: "fake npm: this fake needs --prefix\n" };
      const abs = resolve(ro.cwd, prefix);
      prefixes.push(abs);
      if (mode.installFails) return { code: 1, stdout: "", stderr: "npm error 404 (fake)\n" };
      fakeInstall(abs, after.includes("-g") || after.includes("--global"), platform);
      return { code: 0, stdout: "added 42 packages in 3s\n", stderr: "" };
    }
    if (kind === "npm-other") return { code: 0, stdout: "", stderr: "" };
    if (kind === "ultron") {
      if (words.includes("--version"))
        return { code: 0, stdout: `ultron ${mode.version ?? PKG_VERSION}\n`, stderr: "" };
      const ci = words.indexOf("check");
      if (ci >= 0) {
        if (mode.checkFails)
          return { code: 2, stdout: "", stderr: mode.checkStderr ?? "hello.ult:1:1: error (fake)\n" };
        return { code: 0, stdout: `ok: ${resolve(ro.cwd, words[ci + 1] ?? "")}\n`, stderr: "" };
      }
      if (words.includes("run")) {
        if (mode.runFails) return { code: 1, stdout: "run: r-fake-1\n", stderr: "error: ContractViolation (fake)\n" };
        if (words.includes("--driver")) {
          return { code: 0, stdout: 'run: r-fake-1\nresult: "ult://Decomposer/d1/public/tasks.md"\n', stderr: "" };
        }
        return {
          code: 0,
          stdout: 'run: r-live-1\nresult: {"title":"t","bullets":["b"],"tone":"plain"}\n',
          stderr: "",
        };
      }
      return { code: 2, stdout: "", stderr: "usage: ultron <command> [flags]\n" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return {
    deps: { run, tempRoot: o.tempRoot, platform, env: o.env ?? {}, repo: REPO },
    calls,
    prefixes,
  };
}

/** The temp folder of one test file (`group`), under the repo's node_modules; each file removes only its own. */
export const tmpGroup = (group: string) => join(REPO, "node_modules", ".t36-tmp", group);

/** A fresh empty folder in `group`'s temp folder (gitignored; no space when the repo path has none). */
export function freshDir(name: string, group = "misc"): string {
  const d = join(tmpGroup(group), `${name}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(d, { recursive: true });
  return realpathSync.native(d);
}

export function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** The report line(s) of a step: lines starting PASS/FAIL/SKIP that name the id as a word. */
export function stepLines(report: string, id: string): string[] {
  const esc = id.replace(/[-]/g, "\\-");
  return report
    .split(/\r?\n/)
    .filter((l) => /^\s*(PASS|FAIL|SKIP)\b/.test(l) && new RegExp(`(^|[\\s:(\\[])${esc}($|[\\s:)\\],.])`).test(l));
}
