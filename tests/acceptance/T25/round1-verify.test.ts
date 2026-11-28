// T25 round 1 verify (tester, 2026-11-25): new probes against the developer's 7716aa1. Each `it` is a
// criterion probe; tests marked "advisory" pin current behaviour the spec leaves open. Developers never edit
// this folder.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { ClassIR } from "../../../src/compiler/index.js";
import { type EscalationInput, JiraEscalator } from "../../../src/escalation/index.js";
import { descendantsOf, removeDir } from "../../support/processes.js";
import { edit, expectAllowed, expectDenied, factory, run, write } from "../T08/helpers.js";
import { type Program, program } from "../T10/helpers.js";
import {
  loadInterpreter,
  makeWorld,
  noRunner,
  options,
  recorder,
  rejection,
  type World as T11World,
  TEST_FACTS,
} from "../T11/helpers.js";
import {
  cleanup,
  compileOk,
  make,
  markdownFiles,
  readCore,
  refOf,
  scripted,
  settledWithin,
  type World,
  world,
} from "../T14/helpers.js";
import { codeOf, deadPid, isAlive, killAll, plantLock, tempDir, waitUntil } from "../T23/helpers.js";
import { buildWith, exported, osStartTime, REPO, tick, ttyStream, waitForText } from "./helpers.js";

const roots: string[] = [];
const pids: number[] = [];
let t11: T11World | undefined;
afterEach(() => {
  for (const r of roots.splice(0)) cleanup(r);
  t11?.cleanup();
  t11 = undefined;
});
afterAll(() => killAll(pids));

async function runVis(src: string, args: Record<string, unknown> = {}) {
  const api = await loadInterpreter();
  t11 = makeWorld();
  const rec = recorder();
  return api.runProgram(
    options(t11, buildWith(src), noRunner(), {
      natives: rec.natives,
      args,
      escalators: { StubEsc: () => ({ escalate: async () => ({ id: "E1", path: "x" }) }) },
    }),
  );
}

// ------------------------------------------------------------------ item 1

describe("T25 r1 item 1: qualified values in more positions", () => {
  it("list literal, while condition, assignment and return", async () => {
    const out = await runVis(`program P() {
  let xs = [Verdict.approve, Tone.plain]
  let i = Verdict.changes
  while i != Verdict.reject { i = Verdict.reject }
  return { xs: xs, i: i }
}`);
    expect(out.value).toEqual({ xs: ["approve", "plain"], i: "reject" });
  });

  it("qualified and bare labels mix in one match; a try body sees qualified values", async () => {
    const out = await runVis(
      `program P(v: Verdict) {
  let esc = new StubEsc()
  let r = "none"
  try (rounds: 1) {
    match v {
      changes => { r = "bare" }
      Verdict.reject => { r = "qualified" }
      _ => { r = "other" }
    }
  } escalate (e) to esc
  return r
}`,
      { v: "reject" },
    );
    expect(out.value).toBe("qualified");
  });

  it("a fn param that shadows an enum value is a ProgramError naming both", async () => {
    const e = await rejection(
      runVis(`program P() {
  fn f(skip: text) -> text { return skip }
  return f(skip: "x")
}`),
    );
    expect(e.kind).toBe("ProgramError");
    expect(e.message).toContain("Choice.skip");
  });

  it("GAP: a variable named like an enum (let Verdict = ..) makes Verdict.approve ambiguous: ProgramError", async () => {
    // Today `Verdict.approve` silently reads the variable's field ("x"): the qualified form, which the README
    // calls never ambiguous, means two things. Decision 38: a shadowed enum name is an error naming both.
    const e = await rejection(
      runVis(`program P() {
  let Verdict = { approve: "x" }
  return Verdict.approve
}`),
    );
    expect(e.kind).toBe("ProgramError");
    expect(e.message).toContain("Verdict");
  });

  it("advisory: a label of another enum (Choice.approve) matches a Verdict subject by text", async () => {
    const out = await runVis(
      `program P(v: Verdict) {
  match v {
    Choice.approve => { return "C" }
    _ => { return "o" }
  }
}`,
      { v: "approve" },
    );
    expect(out.value).toBe("C");
  });

  it("an object key named like an enum value is a field, not an ambiguity", async () => {
    const out = await runVis(`program P() {
  let o = { approve: 1 }
  return o.approve
}`);
    expect(out.value).toBe(1);
  });
});

// ------------------------------------------------------------------ item 2

describe("T25 r1 item 2: raisedAs reaches Jira", () => {
  it("JiraEscalator (stub fetch): the issue description holds raisedAs; the doc frontmatter too", async () => {
    const root = tempDir("ultron T25 jira ");
    const bodies: unknown[] = [];
    const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (init?.method === "POST") bodies.push(JSON.parse(String(init.body)));
      const body = u.endsWith("/issue")
        ? { key: "ESC-99" }
        : u.includes("fields=status")
          ? { fields: { status: { statusCategory: { key: "indeterminate" } } } }
          : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const jira = new JiraEscalator({
      fetch: fakeFetch,
      // T37a: ULTRON_JIRA_SITE, owner decision 2026-11-28
      env: { JIRA_EMAIL: "a@example.com", JIRA_API_TOKEN: "tok", ULTRON_JIRA_SITE: "example-site.atlassian.net" },
      facts: TEST_FACTS,
    });
    const input = {
      runDir: root,
      className: "P",
      method: "raise",
      kind: "Raised",
      raisedAs: "UsageLimit",
      rounds: [{ round: 1, did: 'raise UsageLimit("q")', error: "Raised: q" }],
      lastErrors: ["q"],
    } as EscalationInput;
    const r = await jira.escalate(input);
    expect(r.issueKey).toBe("ESC-99");
    expect(JSON.stringify(bodies)).toContain("UsageLimit");
    const text = readFileSync(r.path, "utf8");
    expect(text).toMatch(/raisedAs: UsageLimit/);
    rmSync(root, { recursive: true, force: true });
  });
});

// ------------------------------------------------------------------ item 3

async function setup(input: NodeJS.ReadableStream): Promise<{ w: World; gate: { dir: string }; subject: string }> {
  const w = await world(input);
  roots.push(w.root);
  const gate = await make(w.root, w.c, "HumanGate", { name: "owner" }, "owner");
  const writer = await make(w.root, w.c, "Writer", {}, "w1");
  return { w, gate: gate as never, subject: refOf(writer, "public", "spec.md") };
}

describe("T25 r1 item 3: TTY drop versus piped", () => {
  it("TTY: a partial line typed before the question is dropped too", async () => {
    const tty = ttyStream();
    const { w, gate, subject } = await setup(tty);
    tty.write("appr");
    await tick();
    const p = w.approve(gate as never, { subject });
    await waitForText(() => w.out.text(), "Verdict:");
    tty.write("ove\nreject\nfresh\n");
    const r = await settledWithin(p, 5000);
    expect((r as { value: unknown }).value).toEqual({ verdict: "reject", comment: "fresh" });
  });

  it("piped: a partial line is kept and completed by the next write", async () => {
    const piped = scripted("appr");
    // scripted() ends the stream, so use an open one instead
    void piped;
    const { PassThrough } = await import("node:stream");
    const open = new PassThrough();
    open.write("appr");
    const { w, gate, subject } = await setup(open);
    await tick();
    const p = w.approve(gate as never, { subject });
    open.write("ove\nkept\n");
    const r = await settledWithin(p, 5000);
    expect((r as { value: unknown }).value).toEqual({ verdict: "approve", comment: "kept" });
  });

  it("TTY: stale lines then EOF pause the gate (exit 75), never a stale decision", async () => {
    const tty = ttyStream();
    const { w, gate, subject } = await setup(tty);
    tty.end("approve\nold\n");
    await tick();
    const r = await settledWithin(w.approve(gate as never, { subject }), 5000);
    expect(r.state).toBe("rejected");
    expect((r as { error: { exitCode?: number } }).error.exitCode).toBe(75);
    expect(markdownFiles((gate as { dir: string }).dir)).toEqual([]);
  });
});

// ------------------------------------------------------------------ item 4

describe("T25 r1 item 4: DecisionDoc through the T08 hook", () => {
  it("a sendBack file with to is allowed; to as a number or a missing comment is refused", async () => {
    const { w, gate, subject } = await setup(scripted("sendBack\nDesign\nredo\n"));
    await w.approve(gate as never, { subject });
    const [file] = markdownFiles(gate.dir);
    const path = file ?? "";
    const text = readFileSync(path, "utf8");
    const schema = compileOk(readCore()).schemas.docs.DecisionDoc;
    const hooks = factory()({ cwd: gate.dir, stateFiles: { [path]: { kind: "doc", schema: schema ?? {} } } }).hooks
      .PreToolUse;
    expectAllowed(await run(hooks, "Write", write(path, text), gate.dir));
    expectDenied(await run(hooks, "Write", write(path, text.replace(/to: .*/, "to: 5")), gate.dir));
    expectDenied(await run(hooks, "Edit", edit(path, text.match(/comment: .*/)?.[0] ?? "", ""), gate.dir));
  });
});

// ------------------------------------------------------------------ item 5

let prog: Program | undefined;
async function mk(root: string, id: string) {
  prog ??= program();
  const objects = await import(pathToFileURL(join(REPO, "src", "runtime", "objects.ts")).href);
  return objects.newObject({
    root,
    classIr: prog.classes.Writer as ClassIR,
    args: { tone: "plain" },
    id,
    runner: { call: async () => ({ sessionId: "s", subtype: "success", errors: [], costUsd: 0, turns: 1 }) },
  });
}
async function outcome(root: string, id: string): Promise<"made" | "exists" | string> {
  try {
    await mk(root, id);
    return "made";
  } catch (e) {
    return codeOf(e) === "exists" ? "exists" : String(e);
  }
}
const owner = (pid: number, startedAtMs: number, host = hostname()) => ({
  pid,
  createdAt: new Date().toISOString(),
  startedAt: new Date(startedAtMs).toISOString(),
  host,
});

describe("T25 r1 item 5: start-time tolerance, other host, races", () => {
  it("1 s off holds the lock; 10 s off is a reused pid and is reclaimed", async () => {
    const real = osStartTime(process.pid) ?? 0;
    const a = tempDir();
    plantLock(a, "Writer", "near", owner(process.pid, real + 1000));
    expect(await outcome(a, "near")).toBe("exists");
    const b = tempDir();
    plantLock(b, "Writer", "far", owner(process.pid, real - 10_000));
    expect(await outcome(b, "far")).toBe("made");
  }, 30_000);

  it("another host's lock is never reclaimed, even an hour old with a dead pid", async () => {
    const root = tempDir();
    plantLock(root, "Writer", "old", owner(deadPid(), Date.now() - 1000, "t25-other"), true);
    expect(await outcome(root, "old")).toBe("exists");
  });

  it("8 racing new calls on a reused-pid lock make exactly one object", async () => {
    const root = tempDir();
    plantLock(root, "Writer", "race", owner(process.pid, Date.now() - 3_600_000));
    const rs = await Promise.all(Array.from({ length: 8 }, () => outcome(root, "race")));
    expect(rs.filter((r) => r === "made")).toHaveLength(1);
    expect(rs.filter((r) => r !== "made").every((r) => r === "exists")).toBe(true);
  }, 30_000);
});

// ------------------------------------------------------------------ item 6

interface ProcInfo {
  pid: number;
  ppid: number;
  startMs: number;
}

describe("T25 r1 item 6: snapshot with reused pids", () => {
  it("a 'child' that started before its parent is a reused pid, not a child; cycles end", async () => {
    const descendantsIn = await exported<(l: ProcInfo[], pid: number) => number[]>(
      "descendantsIn",
      "src",
      "runtime",
      "procs.ts",
    );
    const list: ProcInfo[] = [
      { pid: 10, ppid: 1, startMs: 1000 },
      { pid: 11, ppid: 10, startMs: 1100 },
      { pid: 12, ppid: 11, startMs: 1200 },
      { pid: 20, ppid: 10, startMs: 500 }, // older than 10: its real parent died, 10 is a reused pid
      { pid: 30, ppid: 31, startMs: 0 },
      { pid: 31, ppid: 30, startMs: 0 },
    ];
    expect(descendantsIn(list, 10).sort()).toEqual([11, 12]);
    expect(descendantsIn(list, 30).sort()).toEqual([31]);
  });
});

// ------------------------------------------------------------------ departure (b): the PowerShell helper

const PS = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

/** powershell.exe processes whose parent is `parent` (this query itself excluded). */
function helpersOf(parent: number): number[] {
  const cmd = `Get-CimInstance Win32_Process -Filter "Name='powershell.exe' AND ParentProcessId=${parent}" | Where-Object { $_.ProcessId -ne $PID } | ForEach-Object { $_.ProcessId }`;
  const r = spawnSync(PS, ["-NoProfile", "-EncodedCommand", Buffer.from(cmd, "utf16le").toString("base64")], {
    encoding: "utf8",
    windowsHide: true,
  });
  return String(r.stdout ?? "")
    .split("\n")
    .map((l) => Number(l.trim()))
    .filter((n) => Number.isSafeInteger(n) && n > 0);
}

type RunCommand = (r: { name: string; command: string; cwd: string; signal?: AbortSignal }) => Promise<unknown>;

describe("T25 r1 departure (b): the snapshot helper's cost (Windows)", () => {
  it("baseline: the helper count probe sees none while nothing runs", () => {
    if (process.platform !== "win32") return;
    expect(helpersOf(process.pid)).toEqual([]);
  }, 30_000);

  it("GAP: a command with no signal can never be aborted, so it starts no PowerShell helper", async () => {
    if (process.platform !== "win32") return;
    const runCommand = await exported<RunCommand>("runCommand", "src", "runtime", "exec.ts");
    const p = runCommand({ name: "s", command: "node -e setTimeout(()=>{},4000)", cwd: tmpdir() });
    await new Promise((r) => setTimeout(r, 2000));
    const seen = helpersOf(process.pid);
    await p;
    expect(seen, "no signal, no helper").toEqual([]);
  }, 30_000);

  it("GAP: 8 parallel commands (parallel for) share at most one helper, not one each (~80 MB each)", async () => {
    if (process.platform !== "win32") return;
    const runCommand = await exported<RunCommand>("runCommand", "src", "runtime", "exec.ts");
    const ac = new AbortController();
    const all = Array.from({ length: 8 }, () =>
      runCommand({ name: "s", command: "node -e setTimeout(()=>{},8000)", cwd: tmpdir(), signal: ac.signal }).catch(
        () => {},
      ),
    );
    await new Promise((r) => setTimeout(r, 3000));
    const seen = helpersOf(process.pid);
    ac.abort();
    await Promise.all(all);
    expect(seen.length, `helpers alive: ${seen.length}`).toBeLessThanOrEqual(1);
  }, 60_000);

  it("no helper outlives its commands (3 s after they end)", async () => {
    if (process.platform !== "win32") return;
    const runCommand = await exported<RunCommand>("runCommand", "src", "runtime", "exec.ts");
    const ac = new AbortController();
    await runCommand({ name: "v", command: "node --version", cwd: tmpdir(), signal: ac.signal });
    const p = runCommand({ name: "s", command: "node -e setTimeout(()=>{},20000)", cwd: tmpdir(), signal: ac.signal });
    p.catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));
    ac.abort();
    await settledWithin(p, 15_000);
    expect(await waitUntil(() => helpersOf(process.pid).length === 0, 6000)).toBe(true);
  }, 60_000);

  it("a crashed runtime (killed hard) leaves no helper behind", async () => {
    if (process.platform !== "win32") return;
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t25 crash ")));
    const script = join(dir, "crash.mjs");
    const execUrl = pathToFileURL(join(REPO, "dist", "runtime", "exec.js")).href;
    writeFileSync(
      script,
      `import { runCommand } from ${JSON.stringify(execUrl)};
const ac = new AbortController();
runCommand({ name: "s", command: "node -e setTimeout(()=>{},30000)", cwd: ${JSON.stringify(dir)}, signal: ac.signal }).catch(() => {});
setInterval(() => {}, 1000);
`,
      "utf8",
    );
    const child = spawn(process.execPath, [script], { stdio: "ignore", windowsHide: true });
    const cpid = child.pid ?? 0;
    pids.push(cpid);
    expect(await waitUntil(() => helpersOf(cpid).length > 0, 15_000), "the runtime started a helper").toBe(true);
    const helpers = helpersOf(cpid);
    pids.push(...helpers);
    process.kill(cpid, "SIGKILL");
    expect(await waitUntil(() => helpers.every((h) => !isAlive(h)), 10_000), "helpers die with the runtime").toBe(true);
    // Cleanup (T26): the command child (cwd = dir) outlives the hard-killed runtime as an orphan and holds the
    // folder (EBUSY), so it is killed first; then a bounded-retry delete.
    const orphans = await descendantsOf(cpid);
    pids.push(...orphans);
    killAll(orphans);
    removeDir(dir);
  }, 60_000);
});
