// T23 acceptance (tester, round 0, red first): the default command runner (tasks.md T23 criterion 1; spec 4 Bash
// row, 5.4, decision 30). No shell: the command string is split into argv and spawned in `req.cwd`. When the
// request's AbortSignal fires, the whole process tree dies, grandchildren included, on Windows too.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runDeclared } from "../../../src/session/index.js";
import { COMMAND_TIMEOUT_MS } from "../../../src/session/ultron-mcp.js";
import {
  type CommandResult,
  cleanTemps,
  type ExecApi,
  fixtureCwd,
  isAlive,
  killAll,
  loadExec,
  loadRuntimeIndex,
  readLog,
  settleWithin,
  treePids,
  waitUntil,
} from "./helpers.js";

let api: ExecApi;
beforeAll(async () => {
  api = await loadExec();
});
const leftovers: number[] = [];
afterEach(() => {
  killAll(leftovers.splice(0));
});
afterAll(cleanTemps);

const T = 30_000;

async function run(command: string, cwd: string, signal?: AbortSignal): Promise<CommandResult> {
  const req = signal ? { name: "t", command, cwd, signal } : { name: "t", command, cwd };
  const s = await settleWithin(api.runCommand(req), 20_000);
  if (s.ok === "timeout") expect.fail(`runCommand did not settle for ${JSON.stringify(command)}`);
  if (s.ok === false) expect.fail(`runCommand rejected for ${JSON.stringify(command)}: ${String(s.error)}`);
  return s.value;
}

function argvOf(r: CommandResult): { argv: string[]; cwd: string } {
  const text = readLog(r.log);
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) expect.fail(`no JSON from args.mjs in the log: ${text}`);
  return JSON.parse(text.slice(start, end + 1)) as { argv: string[]; cwd: string };
}

describe("T23 runner: exports", () => {
  it("src/runtime/index.ts re-exports runCommand and splitCommand", async () => {
    const idx = await loadRuntimeIndex();
    expect(idx.runCommand).toBe(api.runCommand);
    expect(idx.splitCommand).toBe(api.splitCommand);
  });

  it("decision 30: agent commands still stop after 20 minutes (T10 constant unchanged)", () => {
    expect(COMMAND_TIMEOUT_MS).toBe(20 * 60_000);
  });
});

describe("T23 runner: argv split, no shell", () => {
  it("splits on spaces and tabs; double quotes group; backslashes stay literal", () => {
    expect(api.splitCommand("node --test")).toEqual(["node", "--test"]);
    expect(api.splitCommand("  node \t  a   b  ")).toEqual(["node", "a", "b"]);
    expect(api.splitCommand('node "a b" c')).toEqual(["node", "a b", "c"]);
    expect(api.splitCommand('"C:\\Program Files\\nodejs\\node.exe" x.js')).toEqual([
      "C:\\Program Files\\nodejs\\node.exe",
      "x.js",
    ]);
    expect(api.splitCommand("node C:\\a\\b.js")).toEqual(["node", "C:\\a\\b.js"]);
  });

  it(
    "shell metacharacters reach the program as literal argv entries; nothing is redirected, piped or expanded",
    async () => {
      const cwd = fixtureCwd();
      const meta = ["a&b", "x|y", ";rm", ">out.txt", "<in.txt", "^c", "%PATH%", "$HOME", "`id`", "$(id)", "*.mjs"];
      const r = await run(`node args.mjs ${meta.join(" ")}`, cwd);
      expect(r.exitCode).toBe(0);
      expect(argvOf(r).argv).toEqual(meta);
      expect(existsSync(join(cwd, "out.txt")), "'>out.txt' must not redirect").toBe(false);
    },
    T,
  );

  it(
    "a separate '&&' or '|' token is an argument, not a second command",
    async () => {
      const cwd = fixtureCwd();
      const r = await run("node args.mjs one && node streams.mjs 9 | more", cwd);
      expect(r.exitCode).toBe(0);
      expect(argvOf(r).argv).toEqual(["one", "&&", "node", "streams.mjs", "9", "|", "more"]);
      expect(readLog(r.log)).not.toContain("OUT-MARK-T23");
    },
    T,
  );

  it(
    "runs in req.cwd (a folder with a space in its name)",
    async () => {
      const cwd = fixtureCwd("ultron T23 cwd ");
      const r = await run("node args.mjs", cwd);
      expect(argvOf(r).cwd.toLowerCase()).toBe(cwd.toLowerCase());
    },
    T,
  );

  it(
    "a quoted executable path with spaces and backslashes runs, and quoted args keep their spaces",
    async () => {
      const cwd = fixtureCwd();
      const r = await run(`"${process.execPath}" "${join(cwd, "args.mjs")}" "two words" plain`, cwd);
      expect(r.exitCode).toBe(0);
      expect(argvOf(r).argv).toEqual(["two words", "plain"]);
    },
    T,
  );
});

describe("T23 runner: results", () => {
  it(
    "captures stdout and stderr in the log and returns the exit code",
    async () => {
      const cwd = fixtureCwd();
      const ok = await run("node streams.mjs 0", cwd);
      expect(ok.exitCode).toBe(0);
      const text = readLog(ok.log);
      expect(text).toContain("OUT-MARK-T23");
      expect(text).toContain("ERR-MARK-T23");
      expect(typeof ok.durationMs).toBe("number");
      expect(ok.durationMs).toBeGreaterThanOrEqual(0);

      const bad = await run("node streams.mjs 7", cwd);
      expect(bad.exitCode).toBe(7);
      expect(readLog(bad.log)).toContain("ERR-MARK-T23");
    },
    T,
  );

  it(
    "megabytes of output on both streams do not deadlock the runner",
    async () => {
      const cwd = fixtureCwd();
      const r = await run("node big.mjs", cwd);
      expect(r.exitCode).toBe(0);
      expect(readLog(r.log)).toContain("BIG-END-T23");
    },
    T,
  );

  it(
    "a missing executable settles: a rejection naming it, or a non-zero exit code whose log names it",
    async () => {
      const cwd = fixtureCwd();
      const name = "no-such-exe-t23-zq";
      const s = await settleWithin(api.runCommand({ name: "t", command: `${name} --x`, cwd }), 20_000);
      expect(s.ok, "runCommand must settle").not.toBe("timeout");
      if (s.ok === true) {
        expect(s.value.exitCode).not.toBe(0);
        expect(readLog(s.value.log)).toContain(name);
      } else if (s.ok === false) {
        expect(s.error).toBeInstanceOf(Error);
        expect(String((s.error as Error).message)).toContain(name);
      }
    },
    T,
  );

  it(
    "an empty or blank command runs nothing: a rejection or a non-zero exit code",
    async () => {
      const cwd = fixtureCwd();
      for (const command of ["", "   "]) {
        const s = await settleWithin(api.runCommand({ name: "t", command, cwd }), 20_000);
        expect(s.ok, `runCommand must settle for ${JSON.stringify(command)}`).not.toBe("timeout");
        if (s.ok === true) expect(s.value.exitCode).not.toBe(0);
      }
    },
    T,
  );
});

describe("T23 runner: abort kills the whole process tree (decision 30)", () => {
  /** Starts `node tree.mjs pids 2` (runner child -> grandchild -> great-grandchild); waits for all 3 pids. */
  async function startTree(signal: AbortSignal) {
    const cwd = fixtureCwd();
    const pidDir = join(cwd, "pids");
    const p = api.runCommand({ name: "tree", command: "node tree.mjs pids 2", cwd, signal });
    p.catch(() => {});
    const all = await waitUntil(() => treePids(pidDir).size === 3, 20_000);
    const pids = [...treePids(pidDir).values()];
    leftovers.push(...pids);
    expect(all, `tree.mjs started ${pids.length} of 3 processes`).toBe(true);
    // The attack really happened: all three are alive before the abort (lesson T10-tester-2).
    for (const pid of pids) expect(isAlive(pid), `pid ${pid} alive before abort`).toBe(true);
    return { p, pids, pidDir };
  }

  it("aborting the signal settles the call and leaves no process of the tree alive (grandchildren included)", async () => {
    const ac = new AbortController();
    const { p, pids } = await startTree(ac.signal);
    ac.abort();
    const s = await settleWithin(p, 15_000);
    expect(s.ok, "runCommand must settle after abort").not.toBe("timeout");
    if (s.ok === true) expect(s.value.exitCode, "an aborted command is not a success").not.toBe(0);
    const gone = await waitUntil(() => pids.every((pid) => !isAlive(pid)), 10_000);
    const alive = pids.filter(isAlive);
    expect(gone, `still alive after abort: ${alive.join(", ")}`).toBe(true);
  }, 60_000);

  it("through T10's runDeclared with a short timeout: CommandFailed for the agent and no orphan left", async () => {
    const cwd = fixtureCwd();
    const pidDir = join(cwd, "pids");
    const res = await runDeclared(
      { commands: { tree: "node tree.mjs pids 2" }, cwd, runCommand: api.runCommand, timeoutMs: 6_000 },
      "tree",
    );
    const pids = [...treePids(pidDir).values()];
    leftovers.push(...pids);
    expect(pids.length, "the tree must have started all 3 processes before the timeout").toBe(3);
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("CommandFailed");
    const gone = await waitUntil(() => pids.every((pid) => !isAlive(pid)), 10_000);
    expect(gone, `still alive after timeout: ${pids.filter(isAlive).join(", ")}`).toBe(true);
  }, 60_000);

  it("a signal that is already aborted starts nothing that survives", async () => {
    const cwd = fixtureCwd();
    const pidDir = join(cwd, "pids");
    const ac = new AbortController();
    ac.abort();
    const s = await settleWithin(
      api.runCommand({ name: "tree", command: "node tree.mjs pids 2", cwd, signal: ac.signal }),
      15_000,
    );
    expect(s.ok, "runCommand must settle").not.toBe("timeout");
    if (s.ok === true) expect(s.value.exitCode).not.toBe(0);
    await new Promise((r) => setTimeout(r, 1_500)); // any child it did start would have written its pid
    const pids = [...treePids(pidDir).values()];
    leftovers.push(...pids);
    const alive = pids.filter(isAlive);
    expect(alive, "no tree process may be alive").toEqual([]);
  }, 60_000);

  it(
    "a normal run leaves its own tree untouched until it exits, then returns its exit code",
    async () => {
      const cwd = fixtureCwd();
      const ac = new AbortController();
      const r = await run("node streams.mjs 3", cwd, ac.signal);
      expect(r.exitCode).toBe(3);
      ac.abort(); // aborting after the end is harmless
    },
    T,
  );
});
