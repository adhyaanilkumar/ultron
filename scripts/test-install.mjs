#!/usr/bin/env node
// T36 `npm run test:install`: the clean-machine proof. Not part of `npm test` (it needs the public npm registry for
// the third-party dependencies and takes minutes).
//
//   npm run test:install                 pack, install, then the offline steps of the installed ultron
//   ULTRON_LIVE=1 npm run test:install   ... and one small live run of hello.ult on the plan login
//   flags: --keep (keep the temp folder and print it), --help
//
// Steps, in order (one report line each, PASS, FAIL or SKIP; exit 0 only when none failed):
//   pack        `npm pack --json` WITH scripts (prepack builds a fresh dist/ and checks the file list), into a
//               folder under the temp root; FAIL naming INSTALL.md or README.md when the pack list lacks one
//   install     `npm install -g <tgz> --prefix <prefix>`: an empty prefix inside the temp root (no space in it)
//   version     the installed ultron: `--version` prints `ultron <package.json version>`
//   check       the installed ultron: `check hello.ult` (a copy of the shipped example) exits 0
//   run-fake    the installed ultron: the shipped SDLC example on the fake driver with the `pass` fixtures exits 0
//               (it imports std/sdlc.ult, which is copied into the project with it, as INSTALL.md says)
//   live-hello  only with ULTRON_LIVE exactly "1": one `run hello.ult --arg file=<file URL>` on the real driver,
//               without --allow-api-key; with any billing variable set, nothing runs at all
//
// Every ultron call goes to the installed package (npm's .cmd shim on Windows, the bin link elsewhere), never to a
// bare `ultron` from PATH, and runs in a project folder inside the temp root. The report never holds the value of
// an environment variable whose name has KEY, TOKEN or SECRET in it. Design: sdlc/v0/tasks/T36/plan.md.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const STEPS = ["pack", "install", "version", "check", "run-fake", "live-hello"];
/** src/session/plan-guard.ts BILLING_VARS (the T36 tests compare this run's refusals with that list). */
export const BILLING_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
];
const SWITCHES = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"];
const SWITCH_OFF = ["0", "false", "no", "off", ""];
/** The files the tarball must hold for an installed user (the guide and the README). */
export const REQUIRED_IN_PACK = ["INSTALL.md", "README.md"];

const MIN = 60_000;
const TIMEOUT = { pack: 15 * MIN, install: 15 * MIN, ultron: 3 * MIN, live: 10 * MIN };
const SDLC_ARGS = [
  "--arg",
  "idea=Add a slugify() helper",
  "--arg",
  "repo=examples/sdlc/toy-repo",
  "--driver",
  "fake",
  "--fixtures",
  "examples/sdlc/fixtures/pass",
  "--bind",
  "Gate=AutoGate",
  "--bind",
  "Escalator=FileEscalator",
];
const NOTES = "# Notes\n\nultron is a programming language for agents. Each answer is checked against a type.\n";
const USAGE = "usage: node scripts/test-install.mjs [--keep]   (ULTRON_LIVE=1 adds one live run of hello.ult)\n";

// ---------------------------------------------------------------- env

/** The value of `name` in `env` (any case on win32), or undefined. */
function envGet(env, name, platform) {
  if (platform !== "win32") return env[name];
  const k = Object.keys(env).find((x) => x.toUpperCase() === name);
  return k === undefined ? undefined : env[k];
}

/** The billing variables that are set: a credential when non-blank, a provider switch unless clearly off. */
export function billingSet(env, platform) {
  return BILLING_VARS.filter((n) => {
    const v = envGet(env, n, platform);
    if (v === undefined) return false;
    if (SWITCHES.includes(n)) return !SWITCH_OFF.includes(String(v).toLowerCase().trim());
    return String(v).trim() !== "";
  });
}

/** `env` without npm's own variables (a parent `npm run` sets npm_config_prefix and friends) and without `drop`. */
function childEnv(env, platform, drop = []) {
  const fold = (n) => (platform === "win32" ? n.toUpperCase() : n);
  const gone = new Set(drop.map(fold));
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || /^npm_/i.test(k) || gone.has(fold(k))) continue;
    out[k] = v;
  }
  return out;
}

/** Replaces the value of every variable whose name has KEY, TOKEN or SECRET in it. */
function redactor(env) {
  const secrets = Object.entries(env)
    .filter(([k, v]) => /key|token|secret/i.test(k) && typeof v === "string" && v.trim().length >= 4)
    .map(([, v]) => v)
    .sort((a, b) => b.length - a.length);
  return (text) => {
    let s = String(text);
    for (const v of secrets) s = s.split(v).join("[redacted]");
    return s;
  };
}

// ---------------------------------------------------------------- the steps

function lastLines(text, n = 12) {
  const lines = String(text).replace(/\r\n/g, "\n").trimEnd().split("\n");
  return lines.slice(-n).filter((l) => l.trim() !== "");
}

/** The first JSON array in npm's stdout (lifecycle output, if any, comes before it). */
function packInfo(stdout) {
  const s = String(stdout);
  for (let i = s.indexOf("["); i >= 0; i = s.indexOf("[", i + 1)) {
    try {
      const v = JSON.parse(s.slice(i));
      if (Array.isArray(v)) return v;
    } catch {
      /* try the next bracket */
    }
  }
  return undefined;
}

/** How npm is started: its npm-cli.js through this node when it can be found, else `npm` (`npm.cmd` on win32). */
function npmCommand(env, platform) {
  const exe = dirname(process.execPath);
  const cli = [
    envGet(env, "npm_execpath", platform) ?? "",
    join(exe, "node_modules", "npm", "bin", "npm-cli.js"),
    join(exe, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ].find((c) => /npm-cli\.js$/.test(c) && existsSync(c));
  if (cli !== undefined) return { file: process.execPath, pre: [cli] };
  return { file: platform === "win32" ? "npm.cmd" : "npm", pre: [] };
}

const hasSpace = (p) => / /.test(p);

function real(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

/**
 * Runs the install test with `deps` (see helpers.ts InstallDeps in tests/acceptance/T36: run, tempRoot, platform,
 * env, repo). Every child goes through deps.run. Resolves to { exitCode, report, steps }.
 */
export async function testInstall(deps, argv = []) {
  const { platform, repo } = deps;
  const env = deps.env ?? {};
  const redact = redactor(env);
  const steps = new Map(STEPS.map((id) => [id, { status: "skip", detail: "not reached" }]));
  const out = [];
  const set = (id, status, detail, extra = []) => {
    steps.set(id, { status, detail, extra });
  };
  const finish = (head) => {
    const lines = [...head];
    for (const id of STEPS) {
      const s = steps.get(id);
      lines.push(`${s.status.toUpperCase()} ${id}: ${s.detail}`);
      for (const x of s.extra ?? []) lines.push(`    | ${x}`);
    }
    const failed = STEPS.filter((id) => steps.get(id).status === "fail");
    lines.push(failed.length === 0 ? "test:install: no step failed" : `test:install: failed: ${failed.join(", ")}`);
    lines.push(...out);
    return {
      exitCode: failed.length === 0 ? 0 : 1,
      report: `${redact(lines.join("\n"))}\n`,
      steps: STEPS.map((id) => ({ id, status: steps.get(id).status })),
    };
  };

  const unknown = argv.filter((a) => a !== "--keep");
  if (unknown.length > 0) {
    return { exitCode: 2, report: redact(`test:install: unknown flag ${unknown[0]}\n${USAGE}`), steps: [] };
  }

  const live = envGet(env, "ULTRON_LIVE", platform) === "1";
  if (live) {
    const billing = billingSet(env, platform);
    if (billing.length > 0) {
      const names = billing.join(", ");
      set("live-hello", "fail", `refused before anything ran: ${names} set (ULTRON_LIVE=1 runs on the plan only)`);
      for (const id of STEPS.slice(0, -1)) set(id, "skip", "not run: the live opt-in was refused");
      return finish([`test:install: unset ${names} to run live, or drop ULTRON_LIVE=1`]);
    }
  } else {
    set("live-hello", "skip", "set ULTRON_LIVE=1 for one small live run of hello.ult");
  }

  const root = real(deps.tempRoot);
  if (hasSpace(root)) {
    set("pack", "fail", `the temp folder has a space in its path (${root}); npm shims break on it. Nothing ran.`);
    for (const id of STEPS.slice(1, -1)) set(id, "skip", "not run: no temp folder without a space");
    if (live) set("live-hello", "skip", "not run: no temp folder without a space");
    return finish([]);
  }
  const packDir = join(root, "pack");
  const prefix = join(root, "prefix");
  const project = join(root, "project");
  mkdirSync(packDir, { recursive: true });
  mkdirSync(prefix, { recursive: true });
  mkdirSync(project, { recursive: true });
  const npmrc = join(root, "npmrc");
  writeFileSync(npmrc, "", "utf8");
  const npmEnv = { ...childEnv(env, platform), npm_config_userconfig: npmrc };
  const npm = npmCommand(env, platform);
  const skipRest = (from, why) => {
    for (const id of STEPS.slice(STEPS.indexOf(from), -1)) set(id, "skip", why);
    if (live) set("live-hello", "skip", why);
  };

  // pack
  const pack = await deps.run(npm.file, [...npm.pre, "pack", "--json", "--pack-destination", packDir], {
    cwd: repo,
    env: npmEnv,
    timeoutMs: TIMEOUT.pack,
  });
  const info = pack.code === 0 ? packInfo(pack.stdout)?.[0] : undefined;
  if (pack.code !== 0 || info === undefined || typeof info.filename !== "string") {
    const why = pack.code !== 0 ? `npm pack exited ${pack.code}` : "npm pack printed no pack list";
    set("pack", "fail", why, lastLines(pack.stderr));
    skipRest("install", "not run: pack failed");
    return finish([]);
  }
  const packed = Array.isArray(info.files) ? info.files.map((f) => String(f.path).split("\\").join("/")) : [];
  const missing = REQUIRED_IN_PACK.filter((f) => !packed.includes(f));
  if (missing.length > 0) {
    set("pack", "fail", `the tarball has no ${missing.join(" and no ")} (an installed user needs it)`);
    skipRest("install", "not run: pack failed");
    return finish([]);
  }
  const tgz = join(packDir, info.filename);
  set("pack", "pass", `${info.filename}, ${packed.length} files`);

  // install
  const inst = await deps.run(
    npm.file,
    [...npm.pre, "install", "-g", tgz, "--prefix", prefix, "--no-audit", "--no-fund", "--loglevel=error"],
    { cwd: root, env: npmEnv, timeoutMs: TIMEOUT.install },
  );
  const pkgJson = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  const name = String(pkgJson.name);
  const binName = typeof pkgJson.bin === "object" && pkgJson.bin !== null ? Object.keys(pkgJson.bin)[0] : name;
  const win = platform === "win32";
  const pkgDir = win ? join(prefix, "node_modules", name) : join(prefix, "lib", "node_modules", name);
  const shim = win ? join(prefix, `${binName}.cmd`) : join(prefix, "bin", binName);
  if (inst.code !== 0) {
    set("install", "fail", `npm install exited ${inst.code}`, lastLines(inst.stderr));
    skipRest("version", "not run: install failed");
    return finish([]);
  }
  const lacking = [pkgDir, shim].filter((p) => !existsSync(p));
  if (lacking.length > 0) {
    set("install", "fail", `npm install made no ${lacking.join(" and no ")}`);
    skipRest("version", "not run: install failed");
    return finish([]);
  }
  set("install", "pass", `into ${prefix}`);

  // The project: copies of the shipped examples (the SDLC one with the std/sdlc.ult it imports).
  try {
    cpSync(join(pkgDir, "examples", "hello.ult"), join(project, "hello.ult"));
    cpSync(join(pkgDir, "examples", "sdlc"), join(project, "examples", "sdlc"), { recursive: true });
    mkdirSync(join(project, "std"), { recursive: true });
    cpSync(join(pkgDir, "std", "sdlc.ult"), join(project, "std", "sdlc.ult"));
    writeFileSync(join(project, "notes.md"), NOTES, "utf8");
  } catch (e) {
    set("version", "fail", `the installed package lacks a shipped example: ${e instanceof Error ? e.message : e}`);
    skipRest("check", "not run: the project could not be made");
    return finish([]);
  }

  const offlineEnv = childEnv(env, platform, BILLING_VARS);
  const ultron = (args, o = {}) =>
    deps.run(shim, args, { cwd: project, env: o.env ?? offlineEnv, timeoutMs: o.timeoutMs ?? TIMEOUT.ultron });
  const said = (r) => lastLines(`${r.stdout}\n${r.stderr}`);

  // version
  const want = `ultron ${pkgJson.version}`;
  const v = await ultron(["--version"]);
  const got = String(v.stdout).trim();
  if (v.code === 0 && got === want) set("version", "pass", want);
  else set("version", "fail", `expected "${want}", exit 0; got "${got}", exit ${v.code}`, said(v));

  // check
  const c = await ultron(["check", "hello.ult"]);
  if (c.code === 0 && /^ok: /m.test(c.stdout)) set("check", "pass", "hello.ult: ok");
  else set("check", "fail", `hello.ult: exit ${c.code}`, said(c));

  // run-fake
  const r = await ultron(["run", join("examples", "sdlc", "sdlc.ult"), ...SDLC_ARGS]);
  if (r.code === 0 && /^result: /m.test(r.stdout)) set("run-fake", "pass", "the SDLC example, fixtures pass");
  else set("run-fake", "fail", `the SDLC example exited ${r.code}`, said(r));

  // live-hello
  if (live) {
    const liveEnv = childEnv(env, platform, BILLING_VARS);
    const url = pathToFileURL(join(project, "notes.md")).href;
    const h = await ultron(["run", "hello.ult", "--arg", `file=${url}`], { env: liveEnv, timeoutMs: TIMEOUT.live });
    if (h.code === 0 && /^result: /m.test(h.stdout)) set("live-hello", "pass", "hello.ult ran live");
    else set("live-hello", "fail", `hello.ult exited ${h.code}`, said(h));
  }
  return finish([]);
}

// ---------------------------------------------------------------- the real world (when run directly)

/** Quotes one argument for a cmd.exe line; undefined when cmd.exe would change it (", %, ! or a newline). */
function cmdQuote(a) {
  if (/["%!\r\n]/.test(a)) return undefined;
  return /^[\w.:\\/=+-]+$/.test(a) ? a : `"${a}"`;
}

/** Runs a child, collecting its output, killing its tree after `timeoutMs`. A .cmd shim runs through cmd.exe. */
function realRun(file, args, o) {
  return new Promise((done) => {
    let cmd = file;
    let argv = [...args];
    const opts = { cwd: o.cwd, env: o.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] };
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(file)) {
      const parts = [file, ...args].map(cmdQuote);
      if (parts.includes(undefined)) {
        done({ code: 1, stdout: "", stderr: "test:install: an argument cmd.exe cannot pass safely\n" });
        return;
      }
      cmd = o.env.ComSpec ?? o.env.COMSPEC ?? process.env.ComSpec ?? "cmd.exe";
      argv = ["/d", "/s", "/c", `"${parts.join(" ")}"`];
      opts.windowsVerbatimArguments = true;
    }
    let child;
    try {
      child = spawn(cmd, argv, opts);
    } catch (e) {
      done({ code: 1, stdout: "", stderr: `${e instanceof Error ? e.message : e}\n` });
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.stdin.on("error", () => {});
    const timer = setTimeout(() => {
      stderr += `test:install: timed out after ${Math.round(o.timeoutMs / 1000)} s\n`;
      if (process.platform === "win32" && child.pid !== undefined) {
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      }
      child.kill("SIGKILL");
    }, o.timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      done({ code: 1, stdout, stderr: `${stderr}${e.message}\n` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr });
    });
    if (o.input !== undefined) child.stdin.write(o.input);
    child.stdin.end();
  });
}

const inside = (dir, p) => {
  const n = (x) => resolve(x).toLowerCase();
  return n(p) === n(dir) || n(p).startsWith(`${n(dir)}${process.platform === "win32" ? "\\" : "/"}`);
};

/** A fresh temp folder with no space in its real path, outside the checkout; undefined when there is none. */
function makeTempRoot(env) {
  const drive = env.SystemDrive ?? env.SYSTEMDRIVE ?? "C:";
  const bases = [env.ULTRON_TEST_INSTALL_DIR, tmpdir(), process.platform === "win32" ? `${drive}\\Temp` : "/tmp"];
  for (const base of bases) {
    if (!base) continue;
    try {
      mkdirSync(base, { recursive: true });
      const r = real(base);
      if (hasSpace(r) || inside(REPO, r)) continue;
      return real(mkdtempSync(join(r, "ultron-install-")));
    } catch {
      /* the next base */
    }
  }
  return undefined;
}

async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(USAGE);
    return 0;
  }
  const bad = argv.find((a) => a !== "--keep");
  if (bad !== undefined) {
    process.stderr.write(`test:install: unknown flag ${bad}\n${USAGE}`);
    return 2;
  }
  const tempRoot = makeTempRoot(process.env);
  if (tempRoot === undefined) {
    process.stderr.write(
      "test:install: no temp folder without a space was found; set ULTRON_TEST_INSTALL_DIR to a folder without one\n",
    );
    return 1;
  }
  const keep = argv.includes("--keep");
  try {
    const o = await testInstall(
      { run: realRun, tempRoot, platform: process.platform, env: process.env, repo: REPO },
      argv,
    );
    process.stdout.write(o.report);
    if (keep) process.stdout.write(`test:install: kept ${tempRoot}\n`);
    return o.exitCode;
  } finally {
    if (!keep) rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

function isMain() {
  try {
    return realpathSync.native(process.argv[1] ?? "") === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = await main(process.argv.slice(2));
