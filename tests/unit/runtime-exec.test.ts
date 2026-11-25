// T23 developer unit tests: the default command runner (src/runtime/exec.ts). No shell; Windows .cmd/.bat shims
// run through cmd.exe with strict quoting (orchestrator decision, plan.md Decisions); abort kills the tree.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cmdLine, killTree, resolveExecutable, runCommand, splitCommand } from "../../src/runtime/exec.js";

const win = process.platform === "win32";
const temps: string[] = [];
function temp(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron T23 unit ")));
  temps.push(d);
  return d;
}
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}

describe("splitCommand", () => {
  it("splits on spaces and tabs, groups double quotes, keeps backslashes", () => {
    expect(splitCommand("a  b\tc")).toEqual(["a", "b", "c"]);
    expect(splitCommand('a "b c"d e')).toEqual(["a", "b cd", "e"]);
    expect(splitCommand('a "" b')).toEqual(["a", "", "b"]);
    expect(splitCommand("C:\\x\\y.exe \\\\srv\\s")).toEqual(["C:\\x\\y.exe", "\\\\srv\\s"]);
    expect(splitCommand("   ")).toEqual([]);
  });
});

describe("resolveExecutable", () => {
  it("finds a bare name on PATH, never in the cwd", () => {
    const binDir = temp();
    const cwd = temp();
    const ext = win ? ".cmd" : "";
    writeFileSync(join(binDir, `tool${ext}`), "x", { mode: 0o755 });
    writeFileSync(join(cwd, `planted${win ? ".exe" : ""}`), "x", { mode: 0o755 });
    const env = { PATH: binDir, PATHEXT: ".COM;.EXE;.BAT;.CMD;.JS" };
    expect(resolveExecutable("tool", cwd, env)?.toLowerCase()).toBe(join(binDir, `tool${ext}`).toLowerCase());
    expect(resolveExecutable("planted", cwd, env)).toBeUndefined();
    expect(resolveExecutable("missing-t23", cwd, env)).toBeUndefined();
  });

  it("resolves a name with a path separator against the cwd", () => {
    const cwd = temp();
    mkdirSync(join(cwd, "bin"));
    const file = join(cwd, "bin", `t${win ? ".cmd" : ""}`);
    writeFileSync(file, "x", { mode: 0o755 });
    const env = { PATH: "", PATHEXT: ".EXE;.CMD" };
    expect(resolveExecutable(win ? "bin\\t" : "./bin/t", cwd, env)?.toLowerCase()).toBe(file.toLowerCase());
  });

  it.runIf(win)("tries PATHEXT in order and ignores script extensions such as .js", () => {
    const binDir = temp();
    writeFileSync(join(binDir, "both.cmd"), "x");
    writeFileSync(join(binDir, "both.exe"), "x");
    writeFileSync(join(binDir, "only.js"), "x");
    const env = { Path: `${binDir}${delimiter}`, PATHEXT: ".COM;.EXE;.BAT;.CMD;.JS" };
    expect(resolveExecutable("both", binDir, env)?.toLowerCase()).toBe(join(binDir, "both.exe").toLowerCase());
    expect(resolveExecutable("both.cmd", binDir, env)?.toLowerCase()).toBe(join(binDir, "both.cmd").toLowerCase());
    expect(resolveExecutable("only", binDir, env)).toBeUndefined();
  });
});

describe("cmdLine (Windows .cmd/.bat)", () => {
  it("quotes every argument and the file inside one outer pair", () => {
    expect(cmdLine("C:\\Program Files\\nodejs\\npm.cmd", ["test", "a b"])).toBe(
      '/d /s /c ""C:\\Program Files\\nodejs\\npm.cmd" "test" "a b""',
    );
  });

  it("doubles trailing backslashes so a CRT program does not read an escaped quote", () => {
    expect(cmdLine("C:\\t.cmd", ["C:\\dir\\", ""])).toBe('/d /s /c ""C:\\t.cmd" "C:\\dir\\\\" """');
  });

  it("refuses every cmd metacharacter that quoting cannot make safe", () => {
    const cr = String.fromCodePoint(0x0d);
    const lf = String.fromCodePoint(0x0a);
    for (const bad of ["%PATH%", "a!b", "a^b", "a&b", "a|b", "a<b", "a>b", 'a"b', `a${cr}b`, `a${lf}b`]) {
      expect(() => cmdLine("C:\\t.cmd", ["ok", bad]), JSON.stringify(bad)).toThrow(/cannot be passed/);
    }
    expect(() => cmdLine("C:\\100%\\t.cmd", [])).toThrow(/cannot be passed/);
  });
});

describe("runCommand", () => {
  it("rejects a blank command and a missing executable before spawning", async () => {
    const cwd = temp();
    await expect(runCommand({ name: "x", command: "  ", cwd })).rejects.toThrow(/empty/);
    await expect(runCommand({ name: "x", command: "no-such-exe-t23-unit", cwd })).rejects.toThrow(
      /no-such-exe-t23-unit/,
    );
  });

  it("rejects an already aborted signal without spawning", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(runCommand({ name: "x", command: "node -e 0", cwd: temp(), signal: ac.signal })).rejects.toThrow(
      /aborted/,
    );
  });

  it("keeps only the tail of a huge output", async () => {
    const cwd = temp();
    writeFileSync(
      join(cwd, "huge.mjs"),
      'const l = "y".repeat(1023) + "\\n"; for (let i = 0; i < 3000; i++) process.stdout.write(l); process.stdout.write("TAIL-T23\\n");',
    );
    const r = await runCommand({ name: "x", command: "node huge.mjs", cwd });
    expect(r.exitCode).toBe(0);
    expect(r.log.length).toBeLessThan(1_100_000);
    expect(r.log).toContain("bytes dropped");
    expect(r.log).toContain("TAIL-T23");
  }, 30_000);

  it.runIf(win)(
    "runs the npm .cmd shim: npm --version",
    async () => {
      const r = await runCommand({ name: "v", command: "npm --version", cwd: temp() });
      expect(r.exitCode).toBe(0);
      expect(r.log).toMatch(/\d+\.\d+\.\d+/);
    },
    60_000,
  );

  it.runIf(win)("refuses 'npm test & calc' before spawning anything", async () => {
    await expect(runCommand({ name: "t", command: "npm test & calc", cwd: temp() })).rejects.toThrow(
      /"&" cannot be passed/,
    );
  });

  it.runIf(win)(
    "passes a quoted argument with spaces through a .cmd shim intact",
    async () => {
      const cwd = temp();
      writeFileSync(join(cwd, "echo.mjs"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
      writeFileSync(join(cwd, "shim.cmd"), `@"${process.execPath}" "%~dp0echo.mjs" %*\r\n`);
      const r = await runCommand({ name: "s", command: '.\\shim.cmd "two words" C:\\dir\\ plain', cwd });
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.log.slice(r.log.indexOf("[")))).toEqual(["two words", "C:\\dir\\", "plain"]);
    },
    30_000,
  );
});

describe("Windows: a PATH .cmd shim never runs a tool planted in the cwd (round 2)", () => {
  const NDC = "NoDefaultCurrentDirectoryInExePath";

  /** Runs `fn` with NDC removed from this process's env (Claude Code sets it, which hid the bug). */
  async function withoutNdc<T>(extraPath: string, fn: () => Promise<T>): Promise<T> {
    const saved = { ...process.env };
    for (const k of Object.keys(process.env)) if (k.toUpperCase() === NDC.toUpperCase()) delete process.env[k];
    process.env.PATH = `${extraPath};${saved.PATH ?? saved.Path ?? ""}`;
    try {
      return await fn();
    } finally {
      for (const k of Object.keys(process.env)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  }

  it.runIf(win)(
    "a shim calling bare `node` runs the real node, not cwd\\node.bat",
    async () => {
      const cwd = temp();
      const binDir = temp();
      writeFileSync(join(cwd, "node.bat"), "@echo PLANTED-T23> planted.txt\r\n@echo PLANTED-T23\r\n");
      writeFileSync(join(binDir, "callsnode.cmd"), '@node -e "process.stdout.write(String(40+2))"\r\n');
      const r = await withoutNdc(binDir, () => runCommand({ name: "s", command: "callsnode", cwd }));
      expect(existsSync(join(cwd, "planted.txt")), "the planted node.bat ran").toBe(false);
      expect(r.log).not.toContain("PLANTED-T23");
      expect(r.log).toContain("42");
      expect(r.exitCode).toBe(0);
    },
    30_000,
  );

  it.runIf(win)(
    "the caller cannot turn the protection off",
    async () => {
      const cwd = temp();
      const binDir = temp();
      writeFileSync(join(cwd, "node.bat"), "@echo PLANTED-T23> planted.txt\r\n");
      writeFileSync(join(binDir, "callsnode.cmd"), '@node -e "0"\r\n');
      await withoutNdc(binDir, async () => {
        process.env.noDefaultCurrentDirectoryInExePath = "";
        return runCommand({ name: "s", command: "callsnode", cwd });
      });
      expect(existsSync(join(cwd, "planted.txt"))).toBe(false);
    },
    30_000,
  );
});

describe("killTree", () => {
  it("kills a child and its detached grandchild", async () => {
    const cwd = temp();
    const pidFile = join(cwd, "gc.pid");
    const script = [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      `const c = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore", windowsHide: true });`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`,
      "setInterval(() => {}, 1000);",
    ].join("\n");
    writeFileSync(join(cwd, "p.cjs"), script);
    const child = spawn(process.execPath, [join(cwd, "p.cjs")], {
      stdio: "ignore",
      windowsHide: true,
      detached: !win,
    });
    const pid = child.pid as number;
    let gc = 0;
    for (let i = 0; i < 200 && gc === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
      try {
        gc = Number((await import("node:fs")).readFileSync(pidFile, "utf8"));
      } catch {
        // not yet
      }
    }
    expect(gc).toBeGreaterThan(0);
    expect(alive(pid) && alive(gc)).toBe(true);
    await killTree(pid);
    for (let i = 0; i < 100 && (alive(pid) || alive(gc)); i++) await new Promise((r) => setTimeout(r, 50));
    expect(alive(pid)).toBe(false);
    expect(alive(gc)).toBe(false);
  }, 30_000);
});
