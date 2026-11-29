#!/usr/bin/env node
// Checks that the guidebook tells the truth: every code panel in index.html is tied to something this script
// can run or compare, offline. No model is called (runs use `--driver fake`), and nothing is written in the repo.
//
//   node docs/guidebook/verify.mjs                  check every panel; exit 1 when one does not hold
//   node docs/guidebook/verify.mjs --print <id>     run one scenario and print what each step printed (cleaned)
//   node docs/guidebook/verify.mjs --dump <file>    run every scenario and write the cleaned output as JSON
//   node docs/guidebook/verify.mjs --installed      use the globally installed ultron-lang instead of ./dist
//   ... --work <dir>                                where the throwaway project folders go (default: system temp)
//
// Each <pre> inside a <figure class="code"> carries data-verify:
//   excerpt:<repo file>      every line is in that file, in order (a line that is only `...` or `// ...` skips lines)
//   same:<file in verify/>   the panel is that file (JSON files are compared as data, other files as text)
//   check                    the panel is a whole .ult file and `ultron check` accepts it
//   check-fails:<codes>      `ultron check` refuses it with exit 2 and these rule codes
//   cmd:<scenario>#<step>    the command of a scenario step (verify/scenarios.json)
//   out:<scenario>#<step>    what that step printed; ids, paths and times are replaced the same way on both sides,
//                            and a line that is only `...` stands for any number of lines
//   none:<reason>            not checked here (for example a live run); listed in the summary
//
// verify/ holds the guide's own example programs and fixtures, and scenarios.json says which of them each
// scenario copies into its throwaway project. The programs are stored as <name>.ult.txt and copied as <name>.ult:
// the repository's tests check every tracked .ult file, and some of these examples are wrong on purpose.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const VERIFY = join(HERE, "verify");

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? (argv[i + 1] ?? "") : undefined;
};
const has = (name) => argv.includes(`--${name}`);

function ultronBin() {
  if (!has("installed")) return join(REPO, "dist", "cli", "bin.js");
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const root = spawnSync(npm, ["root", "-g"], { encoding: "utf8", shell: process.platform === "win32" });
  const bin = join(String(root.stdout).trim(), "ultron-lang", "dist", "cli", "bin.js");
  if (!existsSync(bin)) throw new Error(`no globally installed ultron-lang (looked for ${bin})`);
  return bin;
}

/**
 * The work folder under its real name. On Windows the temp folder is often spelt with an 8.3 short name
 * (C:\Users\LONGNA~1\...), while ultron resolves a source file to its long name: a project folder reached
 * through the short spelling then looks as if its files lay outside it (`[package-outside-root]`).
 */
function workFolder() {
  const dir = resolve(flag("work") ?? tmpdir());
  mkdirSync(dir, { recursive: true });
  return realpathSync.native(dir);
}

const BIN = ultronBin();
const WORK = workFolder();

// ------------------------------------------------------------------ cleaning output

/** Replaces what differs from run to run: the project folder, run ids, object ids, session ids, times. */
function clean(text, project) {
  let t = text.replace(/\r\n/g, "\n");
  if (project) {
    t = t.split(pathToFileURL(project).href).join("<project-uri>");
    const forms = [project.split(sep).join("\\\\"), project.split(sep).join("/"), project];
    for (const f of forms) t = t.split(f).join("<project>");
    // Inside a path that starts at <project>, both kinds of backslash become a slash.
    t = t.replace(/<project>[^\s"'`]*/g, (p) => p.replace(/\\\\/g, "/").replace(/\\/g, "/"));
  }
  return t
    .replace(/\br-\d{8}-\d{6}-[0-9a-f]{6}\b/g, "<run id>")
    .replace(/\bo-[0-9a-f]{16}\b/g, "<id>")
    .replace(/\bfake-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<session id>")
    .replace(/\bdecision-\d{8}T\d{9}Z-[0-9a-f]{8}\b/g, "decision-<stamp>")
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\b/g, "<time>")
    .replace(/\(\d+ ms\)/g, "(<n> ms)")
    .replace(/duration_ms: [0-9.]+/g, "duration_ms: <n>")
    .replace(/"durationMs":\d+/g, '"durationMs":<n>')
    .replace(/\bv\d+\.\d+\.\d+\b/g, "<node version>")
    .replace(/\bsha256:[0-9a-f]{64}\b/g, "sha256:<hash>")
    .replace(/"classHash": "[0-9a-f]{64}"/g, '"classHash": "<hash>"')
    .replace(/\bultron \d+\.\d+\.\d+\b/g, "ultron <version>")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .join("\n")
    .replace(/^\n+|\n+$/g, "");
}

/** True when `actual` matches `expected`, where an expected line `...` stands for any number of lines. */
function matches(expected, actual) {
  const e = expected.split("\n");
  const a = actual.split("\n");
  const memo = new Map();
  const go = (i, j) => {
    const key = i * 100000 + j;
    if (memo.has(key)) return memo.get(key);
    let ok;
    if (i === e.length) ok = j === a.length;
    else if (e[i] === "...") ok = go(i + 1, j) || (j < a.length && go(i, j + 1));
    else ok = j < a.length && e[i] === a[j] && go(i + 1, j + 1);
    memo.set(key, ok);
    return ok;
  };
  return go(0, 0);
}

// ------------------------------------------------------------------ scenarios

/** Splits a command line the way a shell would for the simple cases the guide uses: spaces and "double quotes". */
function words(cmd) {
  const out = [];
  const re = /"([^"]*)"|(\S+)/g;
  let cur = "";
  let last = 0;
  for (const m of cmd.matchAll(re)) {
    if (m.index > last && cur !== "") {
      out.push(cur);
      cur = "";
    }
    cur += m[1] ?? m[2];
    last = m.index + m[0].length;
  }
  if (cur !== "") out.push(cur);
  return out;
}

function listFiles(dir, base = dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const full = join(dir, d.name);
    return d.isDirectory() ? listFiles(full, base) : [relative(base, full).split(sep).join("/")];
  });
}

/** The files (sorted) that a pattern with `*` path segments names. */
function glob(root, pattern) {
  let dirs = [root];
  for (const seg of pattern.split("/")) {
    const next = [];
    for (const d of dirs) {
      if (!existsSync(d) || !statSync(d).isDirectory()) continue;
      const re = new RegExp(`^${seg.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
      for (const name of readdirSync(d).sort()) if (re.test(name)) next.push(join(d, name));
    }
    dirs = next;
  }
  return dirs;
}

/**
 * The guide's own example programs are kept in verify/ as `<name>.ult.txt`: the repository's tests run
 * `ultron check` on every tracked `.ult` file, and some of these examples are wrong on purpose (the chapter on
 * common mistakes). In a folder copied into a project they get their `.ult` names back.
 */
function restoreNames(path) {
  if (!statSync(path).isDirectory()) return;
  for (const d of readdirSync(path, { withFileTypes: true })) {
    const full = join(path, d.name);
    if (d.isDirectory()) restoreNames(full);
    else if (d.name.endsWith(".ult.txt")) renameSync(full, full.slice(0, -".txt".length));
  }
}

const scenarios = JSON.parse(readFileSync(join(VERIFY, "scenarios.json"), "utf8"));
const ran = new Map();

/** Runs a scenario once in a fresh folder; returns step id -> { cmd, out, exit }. */
function run(id) {
  if (ran.has(id)) return ran.get(id);
  const sc = scenarios[id];
  if (!sc) throw new Error(`no scenario "${id}" in verify/scenarios.json`);
  mkdirSync(WORK, { recursive: true });
  const project = mkdtempSync(join(WORK, `guide-${id}-`));
  const steps = new Map();
  try {
    for (const [to, from] of Object.entries(sc.files ?? {})) {
      const [kind, path] = from.split(":");
      const src = kind === "repo" ? join(REPO, path) : join(VERIFY, path);
      cpSync(src, join(project, to), { recursive: true });
      if (kind === "verify") restoreNames(join(project, to));
    }
    let lastRun = "";
    for (const step of sc.steps) {
      let out = "";
      let exit = 0;
      if (step.cmd !== undefined) {
        // The project placeholders are filled in after the line is split into words, so that a project folder
        // with spaces in its path stays one argument.
        const fillIn = (word) =>
          word
            .split("<project-uri>")
            .join(pathToFileURL(project).href)
            .split("<project>")
            .join(project.split(sep).join("/"));
        const [exe, ...args] = words(step.cmd.split("<run id>").join(lastRun)).map(fillIn);
        if (exe !== "ultron") throw new Error(`scenario ${id}#${step.id}: only ultron commands are run (${exe})`);
        const env = { ...process.env };
        for (const k of Object.keys(env)) if (/^(ANTHROPIC_|CLAUDE_CODE_USE_|JIRA_|ULTRON_)/.test(k)) delete env[k];
        // A step may set variables of its own (the guide shows what a stray API key does to an offline run).
        Object.assign(env, step.env ?? {});
        const r = spawnSync(process.execPath, [BIN, ...args], {
          cwd: project,
          input: step.stdin ?? "",
          encoding: "utf8",
          env,
          timeout: 180_000,
        });
        out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
        exit = r.status ?? -1;
        const m = /^run: (r-\S+)/m.exec(out);
        if (m) lastRun = m[1];
      } else if (step.show !== undefined) {
        // Run folders sort by time, so `last` picks the file of the latest run.
        const files = glob(project, step.show);
        const file = step.last ? files.at(-1) : files[0];
        out = file ? readFileSync(file, "utf8") : `(no file matches ${step.show})`;
      } else if (step.tree !== undefined) {
        const files = step.tree.flatMap((d) => listFiles(join(project, d), project));
        out = [...new Set(files.map((f) => clean(f, project)))].sort().join("\n");
      }
      // Tasks of a `parallel for` finish in any order. A step that shows their traces can ask for the number of
      // each exec log to be hidden (`blur`), for only some lines to be kept (`only`, a regular expression) and
      // for its lines to be sorted (`sort`), so the panel does not depend on which task was faster.
      let shown = clean(out, project);
      if (step.blur) shown = shown.replace(/exec\/\d+\.log/g, "exec/<n>.log");
      if (step.only)
        shown = shown
          .split("\n")
          .filter((l) => new RegExp(step.only).test(l))
          .join("\n");
      if (step.sort) shown = shown.split("\n").sort().join("\n");
      steps.set(step.id, { cmd: step.cmd, out: shown, exit, want: step.exit ?? 0 });
    }
  } finally {
    discard(project);
  }
  ran.set(id, steps);
  return steps;
}

const leftovers = [];

/**
 * Removes a throwaway folder. On Windows a just-ended child can keep it busy for a moment, so a folder that
 * cannot go now is tried again when the script ends (sweep); that is not an error.
 */
function discard(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch {
    leftovers.push(dir);
  }
}

function sweep() {
  for (const dir of leftovers.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 });
    } catch {
      console.error(`verify: left a temporary folder behind (still in use): ${dir}`);
    }
  }
}

function step(ref) {
  const [id, stepId] = ref.split("#");
  const s = run(id).get(stepId);
  if (!s) throw new Error(`scenario "${id}" has no step "${stepId}"`);
  return s;
}

// ------------------------------------------------------------------ panels

const decode = (s) =>
  s
    // A quoted result line may carry <wbr> hints, so that a long JSON value wraps after a comma.
    .replace(/<wbr>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

function panels() {
  const html = readFileSync(join(HERE, "index.html"), "utf8");
  const out = [];
  for (const fig of html.matchAll(/<figure class="code[^"]*"([^>]*)>([\s\S]*?)<\/figure>/g)) {
    const title = /data-title="([^"]*)"/.exec(fig[1])?.[1] ?? "";
    for (const pre of fig[2].matchAll(/<pre([^>]*)>([\s\S]*?)<\/pre>/g)) {
      const verify = /data-verify="([^"]*)"/.exec(pre[1])?.[1];
      const line = html.slice(0, fig.index + fig[0].indexOf(pre[0])).split("\n").length;
      if (/<[a-z]/i.test(pre[2])) throw new Error(`index.html:${line}: a code panel may hold text only`);
      out.push({ title, verify, line, text: decode(pre[2]).replace(/^\n/, "").replace(/\s+$/, "") });
    }
  }
  return out;
}

const SKIP = (l) => /^\s*(\/\/ )?\.\.\.\s*$/.test(l);

function checkExcerpt(text, file) {
  const source = readFileSync(join(REPO, file), "utf8")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""));
  let from = 0;
  let chunk = [];
  const flush = () => {
    if (chunk.length === 0) return undefined;
    for (let i = from; i + chunk.length <= source.length; i++) {
      if (chunk.every((l, k) => source[i + k] === l)) {
        from = i + chunk.length;
        chunk = [];
        return undefined;
      }
    }
    return `these lines are not in ${file} (in this order): ${chunk[0].trim().slice(0, 70)}`;
  };
  for (const raw of text.split("\n")) {
    const l = raw.replace(/\s+$/, "");
    if (SKIP(l)) {
      const bad = flush();
      if (bad) return bad;
    } else chunk.push(l);
  }
  return flush();
}

function checkSame(text, file) {
  const actual = readFileSync(join(VERIFY, file), "utf8").replace(/\r\n/g, "\n");
  if (file.endsWith(".json")) {
    return JSON.stringify(JSON.parse(text)) === JSON.stringify(JSON.parse(actual))
      ? undefined
      : `is not the same data as verify/${file}`;
  }
  return text.trim() === actual.trim() ? undefined : `is not the same text as verify/${file}`;
}

let checkDir;
function checkUlt(text, codes) {
  if (!checkDir) {
    mkdirSync(WORK, { recursive: true });
    checkDir = mkdtempSync(join(WORK, "guide-check-"));
    cpSync(join(REPO, "std"), join(checkDir, "std"), { recursive: true });
  }
  const file = join(checkDir, `panel-${readdirSync(checkDir).length}.ult`);
  writeFileSync(file, `${text}\n`, "utf8");
  const r = spawnSync(process.execPath, [BIN, "check", file], { cwd: checkDir, encoding: "utf8" });
  const out = `${r.stdout}${r.stderr}`;
  if (codes === undefined) return r.status === 0 ? undefined : `ultron check refuses it: ${out.trim().slice(0, 300)}`;
  if (r.status !== 2) return `ultron check should refuse it with exit 2, but exit was ${r.status}`;
  const missing = codes.filter((c) => !out.includes(`[${c}]`));
  return missing.length > 0
    ? `ultron check did not report ${missing.join(", ")}: ${out.trim().slice(0, 300)}`
    : undefined;
}

function checkPanel(p) {
  if (!p.verify) return "has no data-verify";
  const colon = p.verify.indexOf(":");
  const kind = colon < 0 ? p.verify : p.verify.slice(0, colon);
  const arg = colon < 0 ? "" : p.verify.slice(colon + 1);
  switch (kind) {
    case "none":
      return { skipped: arg };
    case "excerpt":
      return checkExcerpt(p.text, arg);
    case "same":
      return checkSame(p.text, arg);
    case "check":
      return checkUlt(p.text);
    case "check-fails":
      return checkUlt(p.text, arg.split(","));
    case "cmd": {
      const s = step(arg);
      const shown = p.text
        .replace(/\\\n\s*/g, "")
        .replace(/\s+/g, " ")
        .trim();
      return shown === String(s.cmd).replace(/\s+/g, " ").trim() ? undefined : `is not the command of ${arg}: ${s.cmd}`;
    }
    case "out": {
      const s = step(arg);
      if (s.exit !== s.want) return `${arg} exited ${s.exit}, the scenario expects ${s.want}:\n${s.out}`;
      const want = clean(p.text);
      return matches(want, s.out)
        ? undefined
        : `differs from what ${arg} printed:\n--- printed\n${s.out}\n--- panel\n${want}`;
    }
    default:
      return `has an unknown data-verify kind "${kind}"`;
  }
}

function main() {
  const print = flag("print");
  if (print !== undefined) {
    for (const [id, s] of run(print)) {
      console.log(`===== ${print}#${id}${s.cmd ? `  $ ${s.cmd}` : ""}  (exit ${s.exit})`);
      console.log(s.out);
    }
    return 0;
  }
  const dump = flag("dump");
  if (dump !== undefined) {
    // Every scenario's cleaned output as JSON: handy when a panel has to be brought up to date.
    const all = {};
    for (const id of Object.keys(scenarios)) all[id] = Object.fromEntries(run(id));
    writeFileSync(resolve(dump), `${JSON.stringify(all, null, 2)}\n`, "utf8");
    console.log(`verify: wrote the output of ${Object.keys(all).length} scenarios to ${resolve(dump)}`);
    return 0;
  }
  let bad = 0;
  const counts = {};
  const skipped = [];
  for (const p of panels()) {
    let r;
    try {
      r = checkPanel(p);
    } catch (e) {
      r = e instanceof Error ? e.message : String(e);
    }
    const kind = (p.verify ?? "missing").split(":")[0];
    if (r && typeof r === "object") skipped.push(`index.html:${p.line} ${p.title || "(untitled)"}: ${r.skipped}`);
    else if (r) {
      bad++;
      console.error(`FAIL index.html:${p.line} ${p.title || "(untitled)"} [${p.verify ?? "-"}] ${r}\n`);
    }
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  // A line quoted in running text or in a table: <code data-in="file">...</code> must be in that file, and
  // <code data-out="scenario#step">...</code> must be in what that step printed.
  const html = readFileSync(join(HERE, "index.html"), "utf8");
  let quoted = 0;
  for (const m of html.matchAll(/<code[^>]* data-out="([^"]+)"[^>]*>([\s\S]*?)<\/code>/g)) {
    quoted++;
    if (!step(m[1]).out.includes(decode(m[2]))) {
      bad++;
      console.error(`FAIL index.html: quoted output is not what ${m[1]} printed: ${decode(m[2])}\n`);
    }
  }
  for (const m of html.matchAll(/<code data-in="([^"]+)">([\s\S]*?)<\/code>/g)) {
    quoted++;
    const squeeze = (s) => s.replace(/\s+/g, " ").trim();
    if (!squeeze(readFileSync(join(REPO, m[1]), "utf8")).includes(squeeze(decode(m[2])))) {
      bad++;
      console.error(`FAIL index.html: quoted code is not in ${m[1]}: ${decode(m[2])}\n`);
    }
  }
  // Every scenario step must end with the exit code the scenario names, shown in the guide or not.
  for (const id of Object.keys(scenarios)) {
    for (const [stepId, s] of run(id)) {
      if (s.exit !== s.want) {
        bad++;
        console.error(`FAIL scenario ${id}#${stepId}: exit ${s.exit}, expected ${s.want}\n${s.out}\n`);
      }
    }
  }
  if (checkDir) discard(checkDir);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  console.log(
    `verify: ${total} code panels: ${Object.entries(counts)
      .map(([k, n]) => `${n} ${k}`)
      .join(", ")}`,
  );
  console.log(`verify: ${quoted} quoted lines compared with their files`);
  console.log(`verify: ${Object.keys(scenarios).length} scenarios run offline with ${BIN}`);
  for (const s of skipped) console.log(`verify: not checked: ${s}`);
  console.log(bad === 0 ? "verify: every checked panel holds" : `verify: ${bad} problem(s)`);
  return bad === 0 ? 0 : 1;
}

try {
  process.exitCode = main();
} finally {
  sweep();
}
