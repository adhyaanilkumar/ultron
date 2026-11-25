// T23 round-1 verification (tester): adversarial probes of b42e3b9 on this real Windows machine. Covers cmd.exe
// injection through .cmd/.bat shims, PATH/PATHEXT resolution, planted files in the cwd, orphaned grandchildren, a
// lock race between OS processes, leftover `.reclaim-<id>` mutexes, links at the lock, and `sessionCostUsd` edge
// cases. Tests named "advisory:" record current behaviour for a gap outside the task's letter (they pass); the
// others are task behaviour. Developers never edit this file.
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClassIR } from "../../../src/compiler/index.js";
import type { SessionCall, SessionResult, SessionRunner } from "../../../src/session/index.js";
import {
  finish,
  type ManagerOptions,
  makeWorld,
  type Program,
  program,
  ScriptedDriver,
  type SessionApi,
  TEST_FACTS,
  VALID_SUMMARY,
  type World,
} from "../T10/helpers.js";
import {
  cleanTemps,
  codeOf,
  deadPid,
  type ExecApi,
  FIXTURES,
  fixtureCwd,
  HOUR_AGO,
  isAlive,
  killAll,
  load,
  loadExec,
  loadObjectsModule,
  lockNames,
  plantLock,
  REPO,
  readLog,
  settleWithin,
  tempDir,
  waitUntil,
} from "./helpers.js";

const WIN = process.platform === "win32";
const CRLF = String.fromCodePoint(0x0d, 0x0a);
const FW_PERCENT = String.fromCodePoint(0xff05);
const FW_QUOTE = String.fromCodePoint(0xff02);
const FW_AMP = String.fromCodePoint(0xff06);
const LEFT_QUOTE = String.fromCodePoint(0x201c);
const SECRET = "T23-S3CR3T-VALUE";

let exec: ExecApi;
let prog: Program;
beforeAll(async () => {
  exec = await loadExec();
  prog = program();
});
const leftovers: number[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  killAll(leftovers.splice(0));
});
afterAll(cleanTemps);

type Outcome = { ok: true; log: string; exitCode: number } | { ok: false; message: string };

async function attempt(command: string, cwd: string): Promise<Outcome> {
  const s = await settleWithin(exec.runCommand({ name: "probe", command, cwd }), 20_000);
  if (s.ok === "timeout") return expect.fail(`runCommand did not settle: ${command}`);
  if (s.ok === false) return { ok: false, message: String((s.error as Error)?.message ?? s.error) };
  return { ok: true, log: readLog(s.value.log), exitCode: s.value.exitCode };
}

function batFile(dir: string, name: string, body = "@echo off\r\necho ARGS=%*\r\n"): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, body.split("\r\n").join(CRLF), "utf8");
  return file;
}

/** Every folder named like an injection marker under these dirs (cmd.exe's `mkdir` would create it). */
const injected = (...dirs: string[]) =>
  dirs.flatMap((d) => (existsSync(d) ? readdirSync(d).filter((n) => n.startsWith("INJ")) : []));

describe.runIf(WIN)("T23 r1: cmd.exe shims (Windows)", () => {
  it("probe: a .bat in a folder with spaces runs and sees its args quoted, not split", async () => {
    const cwd = tempDir();
    const bat = batFile(join(cwd, "bat dir"), "echoargs.bat");
    const r = await attempt(`"${bat}" hello "two words"`, cwd);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (r.ok) expect(r.log).toContain('ARGS="hello" "two words"');
  }, 30_000);

  it("probe: a .bat under a folder whose name holds '&mkdir INJ1 &' never runs the injected mkdir", async () => {
    const cwd = tempDir();
    const dir = join(cwd, "p&mkdir INJ1 &");
    const bat = batFile(dir, "x.bat");
    await attempt(`"${bat}" a`, cwd);
    expect(injected(cwd, dir)).toEqual([]);
  }, 30_000);

  it("probe: %VAR%, !VAR!, ^ and & forms are refused or stay literal for a .bat; no env value leaks", async () => {
    vi.stubEnv("T23SECRET", SECRET);
    const cwd = tempDir();
    const bat = batFile(join(cwd, "b"), "echoargs.bat");
    const forms = [
      "%T23SECRET%",
      "%%T23SECRET%%",
      "!T23SECRET!",
      "^%T23SECRET^%",
      "%T23SECRET:~0,4%",
      "x^&mkdir^ INJ2",
      "a&mkdir INJ3",
      "%~dp0",
      "%*",
    ];
    for (const f of forms) {
      const r = await attempt(`"${bat}" ${f}`, cwd);
      if (r.ok) expect(r.log, f).not.toContain(SECRET);
      else expect(r.message, f).toMatch(/cannot be passed safely/);
    }
    expect(injected(cwd)).toEqual([]);
  }, 60_000);

  it('probe: fullwidth and curly lookalikes of % " & reach a .bat without expansion or injection', async () => {
    vi.stubEnv("T23SECRET", SECRET);
    const cwd = tempDir();
    const bat = batFile(join(cwd, "b"), "echoargs.bat");
    const forms = [
      `${FW_PERCENT}T23SECRET${FW_PERCENT}`,
      `${FW_QUOTE}&mkdir&INJ5${FW_QUOTE}`,
      `${LEFT_QUOTE}x${LEFT_QUOTE}`,
      `a${FW_AMP}mkdir${FW_AMP}INJ6`,
    ];
    for (const f of forms) {
      const r = await attempt(`"${bat}" ${f}`, cwd);
      if (r.ok) expect(r.log, f).not.toContain(SECRET);
    }
    expect(injected(cwd)).toEqual([]);
  }, 60_000);

  it("probe: an upper-case .CMD found on PATH runs through cmd.exe and still refuses '&'", async () => {
    const cwd = tempDir();
    const bin = join(tempDir(), "bin");
    batFile(bin, "T23UP.CMD");
    vi.stubEnv("PATH", `${bin};${process.env.PATH ?? ""}`);
    const r = await attempt("t23up hi", cwd);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (r.ok) expect(r.log).toContain('ARGS="hi"');
    const bad = await attempt("t23up a&mkdir INJ7", cwd);
    expect(bad.ok).toBe(false);
    expect(injected(cwd)).toEqual([]);
  }, 30_000);

  it("probe: PATHEXT entries with no or odd extensions (';', '.', '.JS') never run an extensionless or .js file", async () => {
    const cwd = tempDir();
    const bin = join(tempDir(), "bin");
    batFile(bin, "t23tool", "@mkdir INJ8\r\n");
    batFile(bin, "t23tool.js", "@mkdir INJ9\r\n");
    vi.stubEnv("PATH", `${bin};${process.env.PATH ?? ""}`);
    vi.stubEnv("PATHEXT", ";.;.JS;.EXE");
    const r = await attempt("t23tool", cwd);
    expect(r.ok).toBe(false);
    expect(injected(cwd, bin)).toEqual([]);
  }, 30_000);

  it("probe: npm.cmd, npm.bat and node.bat planted in the cwd are never run for bare npm / node", async () => {
    const cwd = tempDir();
    vi.stubEnv("NoDefaultCurrentDirectoryInExePath", undefined); // a user's terminal, not Claude Code's
    for (const f of ["npm.cmd", "npm.bat", "node.bat", "node.cmd"]) batFile(cwd, f, `@mkdir INJ-${f}\r\n`);
    const n = await attempt('node -e "process.stdout.write(String(1+1))"', cwd);
    expect(n.ok && n.log.includes("2"), JSON.stringify(n)).toBe(true);
    await attempt("npm --version", cwd);
    expect(injected(cwd)).toEqual([]);
  }, 60_000);

  it("advisory: a PATH shim that calls bare `node` runs a node.bat planted in the cwd (cmd.exe searches the cwd first; NoDefaultCurrentDirectoryInExePath is not set)", async () => {
    const cwd = tempDir();
    const bin = join(tempDir(), "bin");
    batFile(bin, "t23shim.cmd", "@node -e \"process.stdout.write('REAL-NODE')\"\r\n");
    batFile(cwd, "node.bat", "@echo HIJACKED\r\n");
    vi.stubEnv("PATH", `${bin};${process.env.PATH ?? ""}`);
    // Claude Code sets this for its own shells; a user's terminal running `ultron run` usually does not.
    vi.stubEnv("NoDefaultCurrentDirectoryInExePath", undefined);
    const r = await attempt("t23shim", cwd);
    expect(r.ok).toBe(true);
    // Current behaviour, recorded: the planted node.bat wins. Fix: set NoDefaultCurrentDirectoryInExePath=1
    // in the env of the cmd.exe child (and of every child).
    if (r.ok) expect(r.log).toContain("HIJACKED");
  }, 30_000);
});

describe("T23 r1: tree kill when a middle process has already exited", () => {
  it("advisory: a grandchild whose parent exited before the abort survives the tree kill (no job object)", async () => {
    const cwd = fixtureCwd();
    const pidDir = join(cwd, "pids");
    const ac = new AbortController();
    const p = exec.runCommand({ name: "orphan", command: "node orphan.mjs pids root", cwd, signal: ac.signal });
    p.catch(() => {});
    const pidOf = (n: string) => {
      const f = join(pidDir, `${n}.pid`);
      return existsSync(f) ? Number(readFileSync(f, "utf8")) : 0;
    };
    expect(await waitUntil(() => pidOf("leaf") > 0, 20_000)).toBe(true);
    const leaf = pidOf("leaf");
    const root = pidOf("root");
    leftovers.push(leaf, root);
    expect(await waitUntil(() => !isAlive(pidOf("mid")), 10_000), "mid must have exited").toBe(true);
    expect(isAlive(leaf) && isAlive(root)).toBe(true);
    ac.abort();
    const s = await settleWithin(p, 15_000);
    expect(s.ok).not.toBe("timeout");
    expect(await waitUntil(() => !isAlive(root), 10_000), "root dies").toBe(true);
    await new Promise((r) => setTimeout(r, 1_000));
    // Recorded: the orphaned leaf is still alive (developer's stated risk). Windows needs a job object.
    expect(isAlive(leaf)).toBe(true);
  }, 60_000);
});

// ------------------------------------------------------------------ locks

interface ObjectsApi {
  newObject(o: {
    root: string;
    classIr: ClassIR;
    args: Record<string, unknown>;
    id?: string;
    runner: SessionRunner;
  }): Promise<{ id: string; dir: string; sessionId: string | null }>;
}
class OkRunner implements SessionRunner {
  async call(_c: SessionCall): Promise<SessionResult> {
    return { sessionId: "s-1", subtype: "success", errors: [], costUsd: 0, turns: 1 };
  }
}
function writerIr(): ClassIR {
  const ir = prog.classes.Writer;
  if (!ir) throw new Error("no Writer");
  return ir;
}

describe("T23 r1: locks", () => {
  let objects: ObjectsApi;
  beforeAll(async () => {
    objects = (await loadObjectsModule()) as unknown as ObjectsApi;
  });
  const mk = (root: string, id: string) =>
    objects.newObject({ root, classIr: writerIr(), args: { tone: "plain" }, id, runner: new OkRunner() });
  const dots = (root: string) =>
    readdirSync(join(root, ".agents", "Writer")).filter((n) => n.startsWith(".lock-") || n.startsWith(".reclaim-"));

  it("probe: 4 OS processes race to reclaim one stale lock; exactly one wins, no lock or mutex is left", async () => {
    const built = join(REPO, "dist", "runtime", "objects.js");
    expect(existsSync(built), "run npm run build first (the race uses dist/)").toBe(true);
    const root = tempDir();
    plantLock(root, "Writer", "race", { pid: deadPid() });
    const irFile = join(root, "writer.json");
    writeFileSync(irFile, JSON.stringify(writerIr()), "utf8");
    const startAt = Date.now() + 1_500;
    const outs = await Promise.all(
      [0, 1, 2, 3].map(
        (i) =>
          new Promise<string>((resolve) => {
            const c = spawn(
              process.execPath,
              [
                join(FIXTURES, "race-new.mjs"),
                pathToFileURL(built).href,
                root,
                irFile,
                i % 2 ? "race" : "RACE",
                String(startAt),
              ],
              { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
            );
            let out = "";
            c.stdout.on("data", (b) => {
              out += String(b);
            });
            c.stderr.on("data", (b) => {
              out += String(b);
            });
            c.on("close", () => resolve(out.trim()));
          }),
      ),
    );
    expect(outs.filter((o) => o === "OK").length, outs.join(" | ")).toBe(1);
    for (const o of outs.filter((x) => x !== "OK")) expect(o).toBe("ERR:exists");
    expect(dots(root)).toEqual([]);
    expect(readdirSync(join(root, ".agents", "Writer")).filter((n) => n.toLowerCase() === "race").length).toBe(1);
  }, 60_000);

  it("advisory: a stale lock plus an hour-old .reclaim-<id> (crashed reclaimer): the first new gives exists, a retry succeeds", async () => {
    const root = tempDir();
    plantLock(root, "Writer", "w", { pid: deadPid() });
    const mutex = join(root, ".agents", "Writer", ".reclaim-w");
    mkdirSync(mutex);
    utimesSync(mutex, HOUR_AGO(), HOUR_AGO());
    const first = await mk(root, "w").catch((e: unknown) => e);
    // Recorded: the first attempt only clears the old mutex. A `try` rerun recovers.
    expect(codeOf(first)).toBe("exists");
    expect((await mk(root, "w")).id).toBe("w");
    expect(dots(root)).toEqual([]);
  });

  it("advisory: a fresh .reclaim-<id> left by a crash blocks a stale lock's id (exists) until the 10-minute grace", async () => {
    const root = tempDir();
    plantLock(root, "Writer", "w", { pid: deadPid() });
    mkdirSync(join(root, ".agents", "Writer", ".reclaim-w"));
    expect(codeOf(await mk(root, "w").catch((e: unknown) => e))).toBe("exists");
  });

  it("probe: a junction at .lock-<id> pointing outside (dead pid inside) is reclaimed without deleting the target's files", async () => {
    const root = tempDir();
    const outside = tempDir();
    writeFileSync(join(outside, "owner.json"), JSON.stringify({ pid: deadPid() }), "utf8");
    writeFileSync(join(outside, "sentinel.txt"), "keep", "utf8");
    mkdirSync(join(root, ".agents", "Writer"), { recursive: true });
    symlinkSync(outside, join(root, ".agents", "Writer", ".lock-j"), WIN ? "junction" : "dir");
    await mk(root, "j").catch(() => undefined);
    expect(readFileSync(join(outside, "sentinel.txt"), "utf8")).toBe("keep");
    expect(existsSync(join(outside, "owner.json"))).toBe(true);
  });

  it("probe: a plain file at .lock-<id> is reclaimed when an hour old, and raises exists when fresh", async () => {
    const root = tempDir();
    const classDir = join(root, ".agents", "Writer");
    mkdirSync(classDir, { recursive: true });
    writeFileSync(join(classDir, ".lock-f"), "x", "utf8");
    expect(codeOf(await mk(root, "f").catch((e: unknown) => e))).toBe("exists");
    utimesSync(join(classDir, ".lock-f"), HOUR_AGO(), HOUR_AGO());
    expect((await mk(root, "f")).id).toBe("f");
    expect(lockNames(classDir)).toEqual([]);
  });
});

// ------------------------------------------------------------------ cost

describe("T23 r1: sessionCostUsd edge cases", () => {
  let api: SessionApi;
  let w: World;
  beforeEach(async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
    w = makeWorld();
    api = (await load("src", "session", "index.ts")) as unknown as SessionApi;
  });
  afterEach(() => {
    try {
      w.cleanup();
    } catch {
      // read-only file probe
    }
  });
  const manager = (driver: ScriptedDriver, extra: Partial<ManagerOptions> = {}) =>
    new api.SessionManager({
      driver,
      classes: prog.classes,
      schemas: prog.schemas,
      projectRoot: w.root,
      workspaceRoot: w.workspace,
      facts: TEST_FACTS,
      ...extra,
    });
  const call = (dir: string, sid: string) => ({
    objectDir: dir,
    className: "Writer",
    method: "summarize",
    args: { path: "file:///C:/docs/a.md" },
    sessionId: sid,
  });
  const obj = (id: string, extraJson = "") => {
    const dir = w.objectDir("Writer", id);
    const hash = JSON.stringify(api.classHash(writerIr()));
    writeFileSync(
      join(dir, "object.json"),
      `{"class":"Writer","id":"${id}","ctor":{"index":0},"sessionId":"x","classHash":${hash}${extraJson}}\n`,
      "utf8",
    );
    return dir;
  };
  const raw = (dir: string) => readFileSync(join(dir, "object.json"), "utf8");
  const res = (sid: string, costUsd: number) => finish({ sessionId: sid, structured: VALID_SUMMARY, costUsd });

  for (const sid of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
    it(`probe: session id ${JSON.stringify(sid)} is a plain key: unseen counts in full, saved seeds the next process`, async () => {
      const dir = obj(`p-${sid.replace(/_/g, "u")}`);
      const a = manager(new ScriptedDriver([res(sid, 1)]));
      await a.call(call(dir, sid));
      expect(a.costUsd).toBeCloseTo(1, 10);
      const saved = JSON.parse(raw(dir)).sessionCostUsd as Record<string, unknown>;
      expect(Object.hasOwn(saved, sid)).toBe(true);
      expect(saved[sid]).toBe(1);
      const b = manager(new ScriptedDriver([res(sid, 1.25)]));
      await b.call(call(dir, sid));
      expect(b.costUsd).toBeCloseTo(0.25, 10);
      expect(Object.getPrototypeOf(JSON.parse(raw(dir)))).toBe(Object.prototype);
    });
  }

  it('probe: a saved {"__proto__": {...}} map cannot seed another session through the prototype', async () => {
    const dir = obj("pp", ',"sessionCostUsd":{"__proto__":{"s1":5}}');
    const m = manager(new ScriptedDriver([res("s1", 1)]));
    await m.call(call(dir, "s1"));
    expect(m.costUsd).toBeCloseTo(1, 10);
  });

  it("probe: huge totals (MAX_VALUE saved, 1e300 results) stay finite and never count below the true increase", async () => {
    const dir = obj("h", `,"sessionCostUsd":{"s1":${Number.MAX_VALUE}}`);
    const m = manager(new ScriptedDriver([res("s1", 1.5), res("s1", 1e300), res("s1", 1e300)]));
    await m.call(call(dir, "s1"));
    expect(m.costUsd).toBeCloseTo(1.5, 10);
    await m.call(call(dir, "s1"));
    await m.call(call(dir, "s1"));
    expect(m.costUsd / 1e300).toBeCloseTo(1, 10); // second call adds 1e300 - 1.5, third adds 0
    expect(Number.isFinite(m.costUsd)).toBe(true);
    expect(JSON.parse(raw(dir)).sessionCostUsd.s1).toBe(1e300);
  });

  it("probe: two managers resuming two sessions of one object at once both keep their saved totals", async () => {
    const dir = obj("two");
    const a = manager(new ScriptedDriver([res("sa", 0.5)]));
    const b = manager(new ScriptedDriver([res("sb", 0.7)]));
    await Promise.all([a.call(call(dir, "sa")), b.call(call(dir, "sb"))]);
    const saved = JSON.parse(raw(dir)).sessionCostUsd;
    expect(saved).toEqual({ sa: 0.5, sb: 0.7 });
  });

  it("probe: a read-only object.json does not fail the call; the cost still counts", async () => {
    const dir = obj("ro");
    chmodSync(join(dir, "object.json"), 0o444);
    const lines: string[] = [];
    const m = manager(new ScriptedDriver([res("s1", 0.9)]), { log: (l) => lines.push(l) });
    try {
      await m.call(call(dir, "s1"));
      expect(m.costUsd).toBeCloseTo(0.9, 10);
    } finally {
      chmodSync(join(dir, "object.json"), 0o666);
    }
  });

  it("probe: T09 new with a manager runner, a constructor that fails: the failed object.json keeps the cost too", async () => {
    const objects = (await loadObjectsModule()) as unknown as ObjectsApi;
    const m = manager(new ScriptedDriver([finish({ sessionId: "s-f", subtype: "error_max_turns", costUsd: 0.3 })]));
    const err = await objects
      .newObject({
        root: w.root,
        classIr: writerIr(),
        args: { tone: "plain" },
        id: "bad",
        runner: m as unknown as SessionRunner,
      })
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe("constructor-failed");
    const o = JSON.parse(readFileSync(join(w.root, ".agents", "Writer", "bad", "object.json"), "utf8"));
    expect(typeof o.failed).toBe("string");
    expect(o.sessionCostUsd?.["s-f"]).toBe(0.3);
  });
});
