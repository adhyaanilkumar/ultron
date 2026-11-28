// T39 round 2 (tester, 2026-11-28): the login probe dies with ultron. Developer round 2 (99e1e37) added, while
// probeClaudeLogin runs, an `exit` listener that kills the probe's tree, and on POSIX SIGINT/SIGTERM/SIGHUP
// listeners that kill its process group and re-raise the signal only when nobody else listens; all are removed
// when the probe answers, fails or times out. POSIX only (process groups, an sh `claude`): the Windows branch
// (taskkill /T /F) is not reachable from a Linux run and has no test here. Developers never edit this folder.
//
// Two kinds of test:
// - a child `node` harness imports the BUILT probe (dist/cli/setup.js, so run `npm run build` first) with a fake
//   claude that hangs and has a child; the test signals or exits the harness and checks that both pids are gone;
// - in-process: process.listenerCount for exit and the three signals is unchanged after an answer, a timeout,
//   a spawn failure, two probes in parallel, two in sequence, and a claude that exits early.
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { probeClaudeLogin } from "../../../src/cli/setup.js";

const WIN = process.platform === "win32";
const REPO = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const BUILT = join(REPO, "dist", "cli", "setup.js");
const T = 30_000;
const temps: string[] = [];
const started: number[] = [];
const harnesses: ChildProcess[] = [];

afterEach(() => {
  for (const h of harnesses.splice(0)) if (h.exitCode === null && h.signalCode === null) h.kill("SIGKILL");
  for (const pid of started.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // gone
    }
  }
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function deadWithin(pids: number[], ms: number): Promise<number[]> {
  const end = Date.now() + ms;
  for (;;) {
    const live = pids.filter(alive);
    if (live.length === 0 || Date.now() > end) return live;
    await new Promise((r) => setTimeout(r, 100));
  }
}

type Kind = "hang-child" | "early-exit-holder" | "child-ignores-term" | "answer" | "exit-early" | "bad-interpreter";

/** A folder with a fake `claude` (sh) of `kind`; `pids()` reads `<claude pid> <child pid>` once written. */
function world(kind: Kind): { root: string; bin: string; pidFile: string; env: Record<string, string> } {
  const root = mkdtempSync(join(tmpdir(), "ultron-t39-sig-"));
  temps.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const pidFile = join(root, "pids");
  const body: Record<Kind, string[]> = {
    // hangs; its child (same group) hangs too
    "hang-child": ["sleep 300 &", `echo "$$ $!" > '${pidFile}'`, "wait"],
    // exits at once; its child keeps the probe's stdout open, so the probe has not answered yet
    "early-exit-holder": ["sleep 300 &", `echo "$$ $!" > '${pidFile}'`, "exit 0"],
    // hangs; its child ignores SIGTERM (and SIGINT, SIGHUP)
    "child-ignores-term": [`sh -c 'trap "" TERM INT HUP; exec sleep 300' &`, `echo "$$ $!" > '${pidFile}'`, "wait"],
    answer: [`echo '{"loggedIn":true,"authMethod":"claude.ai"}'`],
    // exits early with nothing on stdout and no child
    "exit-early": ["exit 3"],
    "bad-interpreter": [],
  };
  const head = kind === "bad-interpreter" ? "#!/nonexistent/t39-shell" : "#!/bin/sh";
  writeFileSync(join(bin, "claude"), [head, ...body[kind], ""].join("\n"), "utf8");
  chmodSync(join(bin, "claude"), 0o755);
  return { root, bin, pidFile, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root } };
}

function pidsOf(pidFile: string): number[] {
  if (!existsSync(pidFile)) return [];
  const list = readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number).filter(Number.isSafeInteger);
  for (const p of list) if (!started.includes(p)) started.push(p);
  return list;
}

const HARNESS = `// T39 harness: runs the built probe, then waits to be signalled or told to exit
import { existsSync, readFileSync } from "node:fs";
const [built, mode, bin, root, pidFile] = process.argv.slice(2);
const { probeClaudeLogin } = await import(built);
if (mode === "user-sigint") process.on("SIGINT", () => process.stdout.write("USER\\n"));
if (mode === "exit-in-handler") process.on("SIGINT", () => process.exit(5));
const keep = setInterval(() => {}, 1000);
probeClaudeLogin({ env: { PATH: bin + ":/usr/bin:/bin", HOME: root }, cwd: root, timeoutMs: 60000 }).then((r) => {
  process.stdout.write("ANSWER " + r.kind + " SIGINT=" + process.listenerCount("SIGINT") + " EXIT=" + process.listenerCount("exit") + "\\n");
  if (mode === "user-sigint") setTimeout(() => process.exit(0), 300);
});
const poll = setInterval(() => {
  if (!existsSync(pidFile) || readFileSync(pidFile, "utf8").trim().split(/\\s+/).length < 2) return;
  clearInterval(poll);
  process.stdout.write("READY\\n");
  if (mode === "exit") setTimeout(() => process.exit(3), 50);
}, 20);
void keep;
`;

interface Ended {
  code: number | null;
  signal: NodeJS.Signals | null;
  out: string;
  pids: number[];
}

/** Starts the harness in `mode` against a fake of `kind`; `act` runs once it printed READY. */
function runHarness(mode: string, kind: Kind, act: (h: ChildProcess) => void): Promise<Ended> {
  const w = world(kind);
  const file = join(w.root, "harness.mjs");
  writeFileSync(file, HARNESS, "utf8");
  const h = spawn(process.execPath, [file, pathToFileURL(BUILT).href, mode, w.bin, w.root, w.pidFile], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  harnesses.push(h);
  let out = "";
  let acted = false;
  return new Promise((done) => {
    const on = (b: Buffer) => {
      out += b.toString();
      if (!acted && /^READY$/m.test(out)) {
        acted = true;
        act(h);
      }
    };
    h.stdout?.on("data", on);
    h.stderr?.on("data", on);
    const guard = setTimeout(() => h.kill("SIGKILL"), 20_000);
    h.on("close", (code, signal) => {
      clearTimeout(guard);
      done({ code, signal, out, pids: pidsOf(w.pidFile) });
    });
  });
}

const counts = () =>
  ["exit", "SIGINT", "SIGTERM", "SIGHUP"].map((e) => `${e}=${process.listenerCount(e as NodeJS.Signals)}`).join(" ");

describe("T39 r2: a signal or exit of ultron kills the probe's whole tree (POSIX, built probe)", () => {
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    it(
      `${sig} to ultron while claude hangs with a child: ultron ends by ${sig}, claude and its child are dead`,
      async () => {
        if (WIN) return;
        expect(existsSync(BUILT), "run npm run build first").toBe(true);
        const r = await runHarness("plain", "hang-child", (h) => h.kill(sig));
        expect(r.pids, r.out).toHaveLength(2);
        expect(r.signal, `re-raised: ${r.out}`).toBe(sig);
        expect(await deadWithin(r.pids, 3_000), "nothing the probe started is alive").toEqual([]);
      },
      T,
    );
  }

  it(
    "process.exit while claude hangs with a child: the exit code is kept, both pids are dead",
    async () => {
      if (WIN) return;
      const r = await runHarness("exit", "hang-child", () => {});
      expect(r.pids, r.out).toHaveLength(2);
      expect(r.code).toBe(3);
      expect(await deadWithin(r.pids, 3_000)).toEqual([]);
    },
    T,
  );

  it(
    "[consumer] a user's own SIGINT handler still runs, ultron is not re-killed, the tree is dead, only the user's listener is left",
    async () => {
      if (WIN) return;
      const r = await runHarness("user-sigint", "hang-child", (h) => h.kill("SIGINT"));
      expect(r.out).toContain("USER");
      expect(r.signal, r.out).toBeNull();
      expect(r.code, r.out).toBe(0);
      expect(
        r.out,
        "the probe answered after the kill; one SIGINT listener (the user's), the exit one removed",
      ).toMatch(/ANSWER \w+ SIGINT=1 EXIT=0/);
      expect(await deadWithin(r.pids, 3_000)).toEqual([]);
    },
    T,
  );

  it(
    "[nested] process.exit inside the user's SIGINT handler: exit code 5, both pids dead",
    async () => {
      if (WIN) return;
      const r = await runHarness("exit-in-handler", "hang-child", (h) => h.kill("SIGINT"));
      expect(r.code, r.out).toBe(5);
      expect(await deadWithin(r.pids, 3_000)).toEqual([]);
    },
    T,
  );

  it(
    "[nested] a hung claude whose child ignores SIGTERM: SIGTERM to ultron still kills the child (SIGKILL to the group)",
    async () => {
      if (WIN) return;
      const r = await runHarness("plain", "child-ignores-term", (h) => h.kill("SIGTERM"));
      expect(r.pids, r.out).toHaveLength(2);
      expect(await deadWithin(r.pids, 3_000)).toEqual([]);
    },
    T,
  );

  it(
    "[indirection] claude exited at once but its child holds the probe's stdout: SIGINT to ultron kills that child too",
    async () => {
      if (WIN) return;
      const r = await runHarness("plain", "early-exit-holder", (h) => h.kill("SIGINT"));
      expect(r.pids, r.out).toHaveLength(2);
      expect(r.signal, r.out).toBe("SIGINT");
      expect(await deadWithin(r.pids, 3_000), "the stdout holder outlived ultron").toEqual([]);
    },
    T,
  );

  it(
    "[indirection] claude exited at once but its child holds stdout: process.exit kills that child too",
    async () => {
      if (WIN) return;
      const r = await runHarness("exit", "early-exit-holder", () => {});
      expect(r.code, r.out).toBe(3);
      expect(await deadWithin(r.pids, 3_000), "the stdout holder outlived ultron").toEqual([]);
    },
    T,
  );
});

describe("T39 r2: the probe's listeners are removed every way it ends (POSIX, in process)", () => {
  const probe = (kind: Kind, timeoutMs = 10_000) => {
    const w = world(kind);
    return { w, p: probeClaudeLogin({ env: w.env, cwd: w.root, timeoutMs }) };
  };

  it("an answer: listeners back to before", async () => {
    if (WIN) return;
    const before = counts();
    const { p } = probe("answer");
    expect(counts(), "guarded while it runs").not.toBe(before);
    expect((await p).kind).toBe("exited");
    expect(counts()).toBe(before);
  });

  it("a claude that exits early with nothing: listeners back to before", async () => {
    if (WIN) return;
    const before = counts();
    const r = await probe("exit-early").p;
    expect(r.kind).toBe("exited");
    expect(counts()).toBe(before);
  });

  it(
    "a timeout: listeners back to before, and the tree is dead",
    async () => {
      if (WIN) return;
      const before = counts();
      const { w, p } = probe("hang-child", 1_000);
      expect((await p).kind).toBe("timeout");
      expect(counts()).toBe(before);
      expect(await deadWithin(pidsOf(w.pidFile), 3_000)).toEqual([]);
    },
    T,
  );

  it("a spawn failure (bad interpreter) and a missing claude: listeners back to before", async () => {
    if (WIN) return;
    const before = counts();
    expect((await probe("bad-interpreter").p).kind).toBe("failed");
    expect(counts()).toBe(before);
    const none = mkdtempSync(join(tmpdir(), "ultron-t39-none-"));
    temps.push(none);
    expect((await probeClaudeLogin({ env: { PATH: none }, cwd: none, timeoutMs: 1_000 })).kind).toBe("missing");
    expect(counts()).toBe(before);
  });

  it(
    "[repeated] two probes in parallel: the one that answers first leaves the other's listeners in place",
    async () => {
      if (WIN) return;
      const before = counts();
      const slow = probe("hang-child", 2_000);
      const one = counts();
      const fast = probe("answer");
      expect((await fast.p).kind).toBe("exited");
      expect(counts(), "the slow probe is still guarded").toBe(one);
      expect((await slow.p).kind).toBe("timeout");
      expect(counts()).toBe(before);
    },
    T,
  );

  it("[repeated] two probes in sequence: listeners back to before each time", async () => {
    if (WIN) return;
    const before = counts();
    for (let i = 0; i < 2; i++) {
      expect((await probe("answer").p).kind).toBe("exited");
      expect(counts(), `after probe ${i + 1}`).toBe(before);
    }
  });
});
