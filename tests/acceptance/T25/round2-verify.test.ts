// T25 round 2 verify (tester, 2026-11-25): probes against fa891a5, which shares one lazy snapshot helper and
// makes enum-named variables a ProgramError. Developers never edit this folder.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { loadInterpreter, makeWorld, noRunner, options, recorder, rejection, type World } from "../T11/helpers.js";
import { isAlive, killAll, waitUntil } from "../T23/helpers.js";
import { buildWith, exported, T23_FIXTURES } from "./helpers.js";

const temps: string[] = [];
const pids: number[] = [];
let t11: World | undefined;
afterEach(() => {
  t11?.cleanup();
  t11 = undefined;
});
afterAll(() => {
  killAll(pids);
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

const PS = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const win = process.platform === "win32";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** powershell.exe processes whose parent is this process (the query itself excluded). */
function helpers(): number[] {
  const cmd = `Get-CimInstance Win32_Process -Filter "Name='powershell.exe' AND ParentProcessId=${process.pid}" | Where-Object { $_.ProcessId -ne $PID } | ForEach-Object { $_.ProcessId }`;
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
const runCommand = () => exported<RunCommand>("runCommand", "src", "runtime", "exec.ts");

function dir(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t25 r2 ")));
  temps.push(d);
  return d;
}

/** Starts T23's tree.mjs (depth 2) through runCommand; resolves the 3 pids once written. */
async function treeCommand(signal: AbortSignal, waitAll = true) {
  const run = await runCommand();
  const cwd = dir();
  const pidDir = join(cwd, "pids");
  const p = run({ name: "tree", command: `node "${join(T23_FIXTURES, "tree.mjs")}" "${pidDir}" 2`, cwd, signal });
  p.catch(() => {});
  const pidOf = (d: number) => {
    const f = join(pidDir, `${d}.pid`);
    return existsSync(f) ? Number(readFileSync(f, "utf8")) : 0;
  };
  const ok = await waitUntil(() => (waitAll ? [0, 1, 2].every((d) => pidOf(d) > 0) : pidOf(2) > 0), 20_000);
  expect(ok, "tree.mjs started").toBe(true);
  const all = [pidOf(2), pidOf(1), pidOf(0)].filter((n) => n > 0);
  pids.push(...all);
  return { p, pidOf, all };
}

async function allDead(list: () => number[]): Promise<boolean> {
  return waitUntil(() => list().every((n) => n === 0 || !isAlive(n)), 10_000);
}

describe("T25 r2: one shared helper (Windows)", () => {
  it("8 parallel abortable commands share at most one helper", async () => {
    if (!win) return;
    const run = await runCommand();
    const ac = new AbortController();
    const all = Array.from({ length: 8 }, () =>
      run({ name: "s", command: "node -e setTimeout(()=>{},8000)", cwd: tmpdir(), signal: ac.signal }).catch(() => {}),
    );
    await sleep(3000);
    const seen = helpers();
    ac.abort();
    await Promise.all(all);
    expect(seen.length).toBeLessThanOrEqual(1);
  }, 60_000);

  it("a command with no signal starts no helper", async () => {
    if (!win) return;
    await waitUntil(() => helpers().length === 0, 8000);
    const run = await runCommand();
    const p = run({ name: "s", command: "node -e setTimeout(()=>{},3000)", cwd: tmpdir() });
    await sleep(1500);
    const seen = helpers();
    await p;
    expect(seen).toEqual([]);
  }, 30_000);

  it("an abort that lands as the idle close fires still kills the whole tree", async () => {
    if (!win) return;
    const run = await runCommand();
    const { HELPER_IDLE_MS } = (await import("../../../src/runtime/procs.js")) as { HELPER_IDLE_MS: number };
    for (const offset of [-30, 0, 30]) {
      const warm = new AbortController();
      await run({ name: "v", command: "node --version", cwd: tmpdir(), signal: warm.signal });
      await sleep(HELPER_IDLE_MS + offset);
      const ac = new AbortController();
      const t = await treeCommand(ac.signal);
      ac.abort();
      expect(await allDead(() => t.all), `offset ${offset}: tree dies`).toBe(true);
    }
  }, 120_000);

  it("a helper that crashes mid-run: the abort still kills, and the next command gets a fresh helper", async () => {
    if (!win) return;
    const ac = new AbortController();
    const t = await treeCommand(ac.signal);
    await sleep(2500);
    const hs = helpers();
    expect(hs.length).toBe(1);
    killAll(hs);
    await waitUntil(() => hs.every((h) => !isAlive(h)), 5000);
    ac.abort();
    expect(await allDead(() => t.all), "the tree dies with the helper gone").toBe(true);
    const ac2 = new AbortController();
    const t2 = await treeCommand(ac2.signal);
    await sleep(2500);
    expect(helpers().length, "a new helper replaced the crashed one").toBe(1);
    ac2.abort();
    expect(await allDead(() => t2.all)).toBe(true);
  }, 90_000);

  it("an abort with a cold helper (not ready yet) falls back to taskkill /T and kills the live tree", async () => {
    if (!win) return;
    await waitUntil(() => helpers().length === 0, 8000);
    const ac = new AbortController();
    const t = await treeCommand(ac.signal, false);
    ac.abort();
    await sleep(1000);
    expect(await allDead(() => [t.pidOf(2), t.pidOf(1), t.pidOf(0)]), "every tree process dies").toBe(true);
  }, 60_000);

  it("no helper is left a few seconds after the last command", async () => {
    if (!win) return;
    expect(await waitUntil(() => helpers().length === 0, 10_000)).toBe(true);
  }, 30_000);
});

describe("T25 r2: variables named like an enum", () => {
  async function fails(src: string, args: Record<string, unknown> = {}): Promise<string> {
    const api = await loadInterpreter();
    t11 = makeWorld();
    const e = await rejection(
      api.runProgram(options(t11, buildWith(src), noRunner(), { natives: recorder().natives, args })),
    );
    expect(e.kind, e.message).toBe("ProgramError");
    return e.message;
  }

  it("let Verdict = .. is a ProgramError", async () => {
    expect(await fails(`program P() {\n  let Verdict = { approve: "x" }\n  return Verdict.approve\n}`)).toContain(
      "Verdict",
    );
  });

  it("a fn param named like an enum (Tone) is a ProgramError", async () => {
    expect(
      await fails(`program P() {\n  fn f(Tone: text) -> text { return Tone }\n  return f(Tone: "x")\n}`),
    ).toContain("Tone");
  });

  it("a for variable named like an enum (Choice) is a ProgramError", async () => {
    expect(
      await fails(`program P(xs: text[]) {\n  for Choice in xs { let y = Choice }\n  return "ok"\n}`, { xs: ["a"] }),
    ).toContain("Choice");
  });

  it("a program param named like an enum (Verdict) is a ProgramError", async () => {
    expect(await fails(`program P(Verdict: text) {\n  return Verdict\n}`, { Verdict: "x" })).toContain("Verdict");
  });
});
