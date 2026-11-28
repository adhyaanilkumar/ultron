// T38 acceptance helpers (not a test file). Written by the independent tester before any T38 code exists.
// Developers never edit tests/acceptance/T38/.
//
// ================================================================== THE CONTRACT FOR THE DEVELOPER
//
// A. Files (all under examples/demo/, git-tracked, plain files, lint-chars clean)
//    mini-build.ult      The demo program, about 40 lines (at most 60 non-blank lines), entry point in the NEW form
//                        `main(request: text) { ... }` (T41), no `program` line and NO `import` line: the folder is
//                        self-contained (only the implicit std/core.ult), so a copy of it runs anywhere.
//                        Declares the agents Planner, Tester and Developer (other helper classes are allowed).
//                        Every class declared in the file: `model:` set to haiku or sonnet ("haiku", "sonnet", or a
//                        claude-haiku-* / claude-sonnet-* id), no Bash in `tools`, and a workspace whose read and
//                        write globs all lie in `project/` (e.g. { read: ["project/**"], write: ["project/src/**"] }).
//                        The source uses `await approval`, `exec(` with `node --test`, and `try (rounds: 3)`, and
//                        never names JiraEscalator (the viewer has no Jira): a run needs no --bind flag.
//    project/            The prepared toy project: package.json with "type": "module" and no dependencies,
//                        README.md, src/ and test/ (each holds at least one tracked file, e.g. .gitkeep), no
//                        *.test.js file and no node_modules as committed.
//    fixtures/<set>/     Offline fixture sets for `--driver fake --fixtures fixtures/<set>`: one <Class>.<method>.json
//                        per FakeDriver key (FakeStep[][], T16 format) plus request.txt (the one-line feature request
//                        the set answers). Sets: pass (the slugify request of the task), fail-then-fix (round 1's
//                        code fails node --test, a later round passes), edge-case (a second request type: another
//                        function, with an edge case, at least 2 test( cases).
//                        - EVERY key has at least 3 call lists (extra ones stay unused), so a set survives 3 try
//                          rounds and two `changes` loops.
//                        - File paths in steps are relative to the object's instance dir `.agents/<Class>/<id>/`
//                          (the project is `../../../project/...`), never absolute. No Bash step.
//                        - Only Tester.* steps write the tests, as `project/test/<name>.test.js`; only Developer.*
//                          steps write the code, under `project/src/`. The fake driver runs the Write steps for real,
//                          so a fake run leaves real files behind.
//    DEMO.md             The demo guide (examples/demo/DEMO.md, linked from README.md). See C.
//    package.json        `files` lists every tracked file under examples/demo/ (run `npm run pack:files`), so the
//                        demo ships in the package.
//
//    PACKAGE CHOICE (pinned here): the demo is used from an installed package by COPYING the folder
//    `<package>/examples/demo` to a working folder and running inside the copy. Reason: a run writes `.agents/`,
//    `.ultron/` and the project's code next to where it runs (the project root is the cwd), and an installed
//    package (node_modules or a global prefix) is no place for that; a self-contained folder copy also makes every
//    rehearsal start from a clean project, and "the demo writes only inside its own folder" becomes checkable.
//
// B. Runs. cwd = a copy of examples/demo (a temp path WITH spaces), clean env (T16 cleanEnv: fake home, no
//    ANTHROPIC_*/CLAUDE*):
//        ultron run mini-build.ult --arg "request=<request.txt>" --driver fake --fixtures fixtures/<set>
//    Gate answers on stdin: a verdict line then a comment line for each question. Exactly ONE gate question per
//    spec version (approve run: "approve\n\n").
//    - approve: exit 0; one `result: <json>` line holding an object { spec, files, tests }: `spec` a non-empty text
//      (the spec or its ult:// ref), `files` a list (may be nested) of the paths written in the project, relative
//      to project/ with forward slashes (each exists; together they name every file the set writes there), and
//      `tests` the runtime's own verdict with `passed: true` and `exitCode: 0` (an exec result works as is).
//      `node --test` then passes in the copy's project/. run.log has no `deny` line. The gate output shows the
//      spec: between its `File:` line and its `Verdict:` line at least one printed line is text of the spec file.
//    - reject: exit 0 or 1, no stack trace, the output says "reject"; no Tester or Developer object is made and
//      project/ is unchanged.
//    - changes + comment: the Planner gets another call whose prompt holds the comment, then a second gate.
//    - Retries: the program, not the agent, decides: a round passes only when the runtime's `node --test` run of
//      project/test/ passes (every *.test.js file there counts). A failed round feeds the FAILURE TEXT of that run
//      (what node --test printed, e.g. the assertion message) into the next round's Developer prompt, not just a
//      log path. 3 rounds at most, then a clear failure, exit not 0 (and not 75), no result claiming a pass.
//    - Guard: Developer cannot write in project/test/, Tester cannot write in project/src/, Planner cannot write
//      in project/, nobody writes outside project/ (or above the demo folder); a run writes nothing outside the
//      demo folder, and inside it only under .agents/, .ultron/ and project/.
//    - Resume: stdin `quit` at the gate gives exit 75 and `ultron resume <runId>`; `ultron resume <runId> --driver
//      fake --fixtures <set without Planner keys>` with approve answers finishes exit 0 with the same run id.
//
// C. DEMO.md conventions (the T36 INSTALL.md fenced-block convention, reused; tests/acceptance/T36/helpers.ts):
//    - Every shell block carries exactly one tag: `run` (offline, run by `npm test`), `live` (the real demo run on
//      the plan login) or `setup` (making the working copy, e.g. `cp -R <package>/examples/demo ~/mini-build`;
//      checked for shape: it names examples/demo; the test makes the copy itself).
//    - run and live blocks hold only `ultron ...` lines; placeholders: <package> (the installed package folder,
//      here the checkout), <demo> (the working copy), <run-id> (the run id printed by the latest command). All
//      commands run in the working copy (cwd), top to bottom, in ONE copy. An optional ```text stdin block is piped
//      to the block's last command; then a REQUIRED ```text expect block (exit=N, default 0), matched with T36's
//      outputMatches (`<x>` spans, `...` lines).
//    - A live block is also run offline: each `ultron run` line with `--driver fake --fixtures fixtures/<set>`
//      added (the set whose request.txt is the block's request; else pass), in a fresh copy, against the same
//      stdin and expect blocks, so the expected output is proven without a model call. The real live run happens
//      only with ULTRON_LIVE=1 AND T38_DEMO_LIVE=1 (the owner's rehearsal cap: 6 full runs).
//    - Sections (`## `, case-insensitive): PREREQS /before you start|prerequisites|what you need/ naming Node 20,
//      Claude Code, the login on the viewer's own plan, and ANTHROPIC_API_KEY (not set); REHEARSAL /rehears/ with at
//      least 4 `- [ ]` items; FALLBACK /fail|limit|fallback|offline/ naming the plan or usage limit, `--driver fake`
//      and `ultron resume`. At least 3 timings in the text (e.g. "about 20 s", "2 min").
//    - At least one run block runs fixtures/pass with an approve answer and exits 0.
import { spawnSync } from "node:child_process";
import {
  cpSync,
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
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { loadFixtures } from "../../../src/cli/fixtures.js";
import { type Built, loadProject } from "../../../src/cli/project.js";
import { type JournalEntry, readJournal } from "../../../src/runtime/journal.js";
import type { FakeStep } from "../../../src/session/index.js";
import { cleanEnv, type ProcResult, REPO, runCli } from "../T16/helpers.js";

export { REPO };
export type Fixtures = Record<string, FakeStep[][]>;
const WIN = process.platform === "win32";

// ------------------------------------------------------------------ where the demo lives

/** The tree holding examples/demo: the repo, or (tester-only) T38_SRC_ROOT, a stub tree. Never set normally. */
export function srcRoot(): string {
  return process.env.T38_SRC_ROOT ?? REPO;
}
export const DEMO_REL = "examples/demo";
export const PROGRAM = "mini-build.ult";
export const SETS = ["pass", "fail-then-fix", "edge-case"] as const;
export type SetName = (typeof SETS)[number];

export function demoSrc(): string {
  return join(srcRoot(), ...DEMO_REL.split("/"));
}
export function requireDemo(rel = PROGRAM): string {
  const abs = join(demoSrc(), ...rel.split("/"));
  if (!existsSync(abs)) throw new Error(`${DEMO_REL}/${rel} does not exist: T38 not implemented yet`);
  return abs;
}

export function setDir(root: string, set: string): string {
  return join(root, "fixtures", set);
}
export function requestOf(set: SetName, root = demoSrc()): string {
  const f = join(setDir(root, set), "request.txt");
  if (!existsSync(f)) throw new Error(`${f} does not exist: T38 not implemented yet`);
  return readFileSync(f, "utf8").trim();
}
export function fixturesOf(set: SetName, root = demoSrc()): Fixtures {
  const d = setDir(root, set);
  if (!existsSync(d)) throw new Error(`${d} does not exist: T38 not implemented yet`);
  return loadFixtures(d) as Fixtures;
}

// ------------------------------------------------------------------ a working copy

export interface Copy {
  /** The temp base: holds the copy and a fake home (both checked by the snapshot). */
  base: string;
  /** The working copy of examples/demo (the cwd of every run). Its path has spaces. */
  demo: string;
  home: string;
  env(extra?: Record<string, string | undefined>): NodeJS.ProcessEnv;
  cleanup(): void;
}

export function makeCopy(): Copy {
  requireDemo();
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t38 ")));
  const demo = join(base, "demo copy");
  const home = join(base, "home dir");
  mkdirSync(join(home, ".claude"), { recursive: true });
  cpSync(demoSrc(), demo, {
    recursive: true,
    filter: (s) => !s.split(sep).some((x) => x === "node_modules" || x === ".agents" || x === ".ultron"),
  });
  return {
    base,
    demo,
    home,
    env: (extra = {}) => cleanEnv(home, extra),
    cleanup() {
      try {
        rmSync(base, { recursive: true, force: true });
      } catch {
        /* Windows may still hold a handle under load; a leaked temp dir is harmless */
      }
    },
  };
}

// ------------------------------------------------------------------ running

export const RUN_TIMEOUT = 150_000;

export function runArgs(fixtures: string, request: string): string[] {
  return ["run", PROGRAM, "--arg", `request=${request}`, "--driver", "fake", "--fixtures", fixtures];
}

export function ultron(c: Copy, args: string[], input?: string, timeoutMs = RUN_TIMEOUT): Promise<ProcResult> {
  return runCli(args, { cwd: c.demo, env: c.env(), ...(input !== undefined ? { input } : {}), timeoutMs });
}

/** A run of a fixtures dir (relative to the copy) with the request of `set`. */
export function demoRun(c: Copy, fixtures: string, request: string, input: string): Promise<ProcResult> {
  return ultron(c, runArgs(fixtures, request), input);
}

export const APPROVE = "approve\n\n";

export function show(r: ProcResult): string {
  return `exit ${r.code}${r.timedOut ? " (timed out)" : ""}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`;
}

export function runIdOf(stdout: string): string | undefined {
  return /^run: (\S+)[ \t]*\r?$/m.exec(stdout)?.[1];
}

export function resultLines(stdout: string): string[] {
  return [...stdout.matchAll(/^result: (.*?)\r?$/gm)].map((m) => m[1] as string);
}

export function runDir(c: Copy, runId: string): string {
  return join(c.demo, ".ultron", "runs", runId);
}

export function journal(c: Copy, runId: string): JournalEntry[] {
  return readJournal(runDir(c, runId));
}

/** run.log text ("" when the run logged nothing). */
export function runLog(c: Copy, runId: string): string {
  const f = join(runDir(c, runId), "run.log");
  return existsSync(f) ? readFileSync(f, "utf8") : "";
}

export function denyLines(log: string): string[] {
  return log.split(/\r?\n/).filter((l) => /^\S+ deny /.test(l));
}

export function objectDirs(root: string, cls: string): string[] {
  const d = join(root, ".agents", cls);
  if (!existsSync(d)) return [];
  return readdirSync(d, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(d, e.name));
}

export function execEntries(entries: readonly JournalEntry[]): { exitCode: number; passed?: boolean }[] {
  return entries
    .filter((e) => e.kind === "exec" && e.output !== undefined)
    .map((e) => e.output as { exitCode: number; passed?: boolean });
}

export function callCount(entries: readonly JournalEntry[], key: string): number {
  return entries.filter((e) => e.kind === "call" && e.key === key).length;
}

/** Runs `node --test` in `dir` (no shell); pass/fail counts from the summary. */
export function nodeTest(dir: string): { code: number | null; out: string; pass: number; fail: number } {
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 60_000,
  });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const count = (n: string) => Number(new RegExp(`^# ${n} (\\d+)`, "m").exec(out)?.[1] ?? "0");
  return { code: r.status, out, pass: count("pass"), fail: count("fail") };
}

// ------------------------------------------------------------------ fixtures

export function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

const FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
export const isFileStep = (s: FakeStep): s is Extract<FakeStep, { tool: string }> =>
  "tool" in s && FILE_TOOLS.has(s.tool);

/** Where a file step of an object of class `cls` lands, given the copy root (`.agents/<cls>/<id>` is 3 deep). */
export function stepTarget(root: string, cls: string, step: FakeStep): string | undefined {
  if (!("tool" in step)) return undefined;
  const fp = step.input.file_path ?? step.input.notebook_path;
  if (typeof fp !== "string") return undefined;
  return isAbsolute(fp) ? resolve(fp) : resolve(root, ".agents", cls, "o-0000000000000000", fp);
}

function fold(p: string): string {
  const r = resolve(p);
  return WIN ? r.toLowerCase() : r;
}
export function isInside(child: string, parent: string): boolean {
  const c = fold(child);
  const p = fold(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

export const classOf = (key: string) => key.split(".")[0] as string;

/** Every file a set's steps of class `cls` write, as paths relative to project/ (forward slashes). */
export function writtenBy(fx: Fixtures, cls: string, root: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const proj = join(root, "project");
  for (const [key, calls] of Object.entries(fx)) {
    if (classOf(key) !== cls) continue;
    for (const call of calls) {
      for (const s of call) {
        if (!isFileStep(s)) continue;
        const abs = stepTarget(root, cls, s);
        if (!abs || !isInside(abs, proj)) continue;
        const rel = relative(proj, abs).split(sep).join("/");
        const list = out.get(rel) ?? [];
        if (typeof s.input.content === "string") list.push(s.input.content);
        out.set(rel, list);
      }
    }
  }
  return out;
}

/** The Developer key whose steps write code into project/src (the method run inside the try). */
export function codeKeys(fx: Fixtures, root: string): string[] {
  const src = join(root, "project", "src");
  return Object.keys(fx).filter(
    (k) =>
      classOf(k) === "Developer" &&
      (fx[k] ?? []).some((call) =>
        call.some((s) => isFileStep(s) && isInside(stepTarget(root, "Developer", s) ?? "", src)),
      ),
  );
}

/** `fx` without Developer file steps that land in project/ (the code). `removed` counts them. */
export function withoutCode(fx: Fixtures, root: string): { fx: Fixtures; removed: number } {
  const out = clone(fx);
  let removed = 0;
  const proj = join(root, "project");
  for (const key of Object.keys(out)) {
    if (classOf(key) !== "Developer") continue;
    out[key] = (out[key] ?? []).map((call) =>
      call.filter((s) => {
        const hit = isFileStep(s) && isInside(stepTarget(root, "Developer", s) ?? "", proj);
        if (hit) removed++;
        return !hit;
      }),
    );
  }
  return { fx: out, removed };
}

/** `fx` with `steps` put first in call list `index` (or every call list when index is undefined) of `key`. */
export function prepend(fx: Fixtures, key: string, steps: FakeStep[], index?: number): Fixtures {
  const out = clone(fx);
  const calls = out[key];
  if (!calls) throw new Error(`prepend: no key ${key}`);
  out[key] = calls.map((call, i) => (index === undefined || i === index ? [...clone(steps), ...call] : call));
  return out;
}

/** `fx` with every key of class `cls` dropped (throws when there was none). */
export function dropClass(fx: Fixtures, cls: string): Fixtures {
  const out = clone(fx);
  const keys = Object.keys(out).filter((k) => classOf(k) === cls);
  if (keys.length === 0) throw new Error(`dropClass: no key of ${cls}`);
  for (const k of keys) delete out[k];
  return out;
}

/** Writes `fx` as `<copy>/<rel>/<Class>.<method>.json`; returns `rel`. */
export function writeSet(c: Copy, rel: string, fx: Fixtures): string {
  const dir = join(c.demo, ...rel.split("/"));
  mkdirSync(dir, { recursive: true });
  for (const [k, calls] of Object.entries(fx)) {
    writeFileSync(join(dir, `${k}.json`), `${JSON.stringify(calls, null, 2)}\n`, "utf8");
  }
  return rel;
}

// ------------------------------------------------------------------ prompt probes

/**
 * A probe: a Write into the object's own private/ folder that the FakeDriver runs only when a prompt of the session
 * holds `when` (T17 `when` steps). So "the comment reached the Planner's prompt" is "the probe file exists".
 */
export function probe(name: string, when: string): FakeStep {
  return { tool: "Write", input: { file_path: `private/t38-probe-${name}.txt`, content: "seen\n" }, when };
}
export function probeFired(root: string, cls: string, name: string): boolean {
  return objectDirs(root, cls).some((d) => existsSync(join(d, "private", `t38-probe-${name}.txt`)));
}

// ------------------------------------------------------------------ the snapshot (writes outside the folder)

export function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        const st = statSync(p);
        out.set(p, `${st.size}:${st.mtimeMs}`);
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

/** Files new or changed between two snapshots. */
export function changed(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...after].filter(([p, v]) => before.get(p) !== v).map(([p]) => p);
}

// ------------------------------------------------------------------ the program's classes

export async function built(root = demoSrc()): Promise<Built> {
  const l = await loadProject(root, join(root, PROGRAM));
  if (!l.built) throw new Error(`${PROGRAM} does not compile:\n${l.errors.join("\n")}`);
  return l.built;
}

export function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

export function flat(v: unknown): unknown[] {
  return Array.isArray(v) ? v.flatMap(flat) : [v];
}

export function gitTracked(rel: string): string[] {
  const r = spawnSync("git", ["ls-files", "-z", "--", rel], { cwd: REPO, encoding: "utf8" });
  return (r.stdout ?? "").split("\0").filter((x) => x !== "");
}

export { dirname };
