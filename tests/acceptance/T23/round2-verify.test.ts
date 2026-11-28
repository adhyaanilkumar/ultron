// T23 round-2 verification (tester): probes of b8dda0d, which sets NoDefaultCurrentDirectoryInExePath=1 for every
// Windows child. The parent's own value (0, other case, unset) must not turn it off. Also: no PATH at all, and a
// real .exe in the cwd versus PATH. Developers never edit this file. Outputs are prefixed ("EXE=") because
// readLog would read a bare absolute path (an 80 MB node.exe) as a log file.
import { copyFileSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanTemps, type ExecApi, loadExec, readLog, settleWithin, tempDir } from "./helpers.js";

const WIN = process.platform === "win32";
const CRLF = String.fromCodePoint(0x0d, 0x0a);
const NDC = "NoDefaultCurrentDirectoryInExePath";

let exec: ExecApi;
beforeAll(async () => {
  exec = await loadExec();
});
afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(cleanTemps);

type Outcome = { ok: true; log: string; exitCode: number } | { ok: false; message: string };
async function attempt(command: string, cwd: string): Promise<Outcome> {
  const s = await settleWithin(exec.runCommand({ name: "probe", command, cwd }), 20_000);
  if (s.ok === "timeout") return expect.fail(`runCommand did not settle: ${command}`);
  if (s.ok === false) return { ok: false, message: String((s.error as Error)?.message ?? s.error) };
  return { ok: true, log: readLog(s.value.log), exitCode: s.value.exitCode };
}

function write(dir: string, name: string, body: string): void {
  writeFileSync(join(dir, name), body.split("\n").join(CRLF), "utf8");
}

/** A PATH dir with a shim calling bare `node`, a cwd with a planted node.bat. */
function shimWorld(): { cwd: string; bin: string } {
  const cwd = tempDir();
  const bin = tempDir();
  write(bin, "t23shim2.cmd", "@node -e \"process.stdout.write('REAL-NODE')\"\n");
  write(bin, "t23env.cmd", `@echo NDC=[%${NDC}%]\n`);
  write(cwd, "node.bat", "@echo HIJACKED\n");
  return { cwd, bin };
}

describe.runIf(WIN)("T23 r2: the child env always has NoDefaultCurrentDirectoryInExePath=1", () => {
  const parents: [string, string, string | undefined][] = [
    ["set to 0", NDC, "0"],
    ["set to an empty string", NDC, ""],
    ["set to 0 under a lower-case name", NDC.toLowerCase(), "0"],
    ["set to 0 under an upper-case name", NDC.toUpperCase(), "0"],
    ["unset", NDC, undefined],
  ];
  for (const [label, name, value] of parents) {
    it(`probe: parent value ${label}: the shim runs PATH node, never the planted node.bat; the child sees 1`, async () => {
      const { cwd, bin } = shimWorld();
      vi.stubEnv("PATH", `${bin};${process.env.PATH ?? ""}`);
      vi.stubEnv(name, value);
      const r = await attempt("t23shim2", cwd);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (r.ok) {
        expect(r.log).toContain("REAL-NODE");
        expect(r.log).not.toContain("HIJACKED");
      }
      const e = await attempt("t23env", cwd);
      expect(e.ok && e.log.includes("NDC=[1]"), JSON.stringify(e)).toBe(true);
    }, 30_000);
  }
});

describe("T23 r2: PATH and the cwd", () => {
  it("probe: with no PATH at all, a bare name is not found (rejects) and nothing in the cwd runs", async () => {
    const cwd = tempDir();
    copyFileSync(process.execPath, join(cwd, "node.exe"));
    if (WIN) write(cwd, "node.bat", "@mkdir INJ-NOPATH\n");
    vi.stubEnv("PATH", undefined);
    const r = await attempt('node -e "require(`fs`).mkdirSync(`INJ-RAN`)"', cwd);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(/not found/);
    expect(readdirSync(cwd).filter((n) => n.startsWith("INJ"))).toEqual([]);
  }, 30_000);

  it("probe: a real .exe in the cwd is not run for a bare name; PATH's copy runs instead", async () => {
    const cwd = tempDir();
    const bin = tempDir();
    copyFileSync(process.execPath, join(cwd, "t23node.exe"));
    copyFileSync(process.execPath, join(bin, "t23node.exe"));
    // T39: POSIX has no PATHEXT, so the bare name there is the whole file name; PATH is split on `:` there.
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
    const bare = WIN ? "t23node" : "t23node.exe";
    const r = await attempt(`${bare} -e "process.stdout.write('EXE='+process.execPath)"`, cwd);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (r.ok) expect(r.log.toLowerCase()).toBe(`exe=${join(bin, "t23node.exe")}`.toLowerCase());
  }, 60_000);

  it("probe: a bare name found only in the cwd is not found; an explicit . path to it runs", async () => {
    const cwd = tempDir();
    copyFileSync(process.execPath, join(cwd, "t23only.exe"));
    const bare = await attempt('t23only -e "1"', cwd);
    expect(bare.ok).toBe(false);
    const sep = WIN ? "\\" : "/";
    const explicit = await attempt(`.${sep}t23only.exe -e "process.stdout.write('EXE='+process.execPath)"`, cwd);
    expect(explicit.ok, JSON.stringify(explicit)).toBe(true);
    if (explicit.ok) expect(explicit.log.toLowerCase()).toBe(`exe=${join(cwd, "t23only.exe")}`.toLowerCase());
    expect(existsSync(join(cwd, "t23only.exe"))).toBe(true);
  }, 60_000);
});
