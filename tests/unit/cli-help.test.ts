// T35 developer unit tests: help, version, file problems and the setup checks through main (src/cli/*).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileProblem, parseArgv, UsageError } from "../../src/cli/args.js";
import { COMMAND_HELP, helpFor, TOP_HELP } from "../../src/cli/help.js";
import { type CliDeps, main } from "../../src/cli/main.js";
import { resolveSource } from "../../src/cli/project.js";
import type { LoginProbe } from "../../src/cli/setup.js";
import { type AgentDriver, FakeDriver } from "../../src/session/index.js";
import { BILLING_VARS } from "../../src/session/plan-guard.js";

const REPO = join(import.meta.dirname, "..", "..");
const VERSION = (JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { version: string }).version;
const COMMANDS = ["check", "build", "run", "resume", "objects"] as const;
const HELLO = readFileSync(join(REPO, "examples", "hello.ult"), "utf8");
const ECHO = "program Echo(x: text) {\n  return x\n}\n";

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  dirs = [];
  vi.unstubAllEnvs();
});
function tmp(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t35 help ")));
  dirs.push(d);
  return d;
}

function parseError(argv: string[]): UsageError {
  try {
    parseArgv(argv);
  } catch (e) {
    expect(e).toBeInstanceOf(UsageError);
    return e as UsageError;
  }
  throw new Error(`expected a usage error for ${JSON.stringify(argv)}`);
}

describe("parseArgv: help and version", () => {
  it("--help, -h, help, and repeats give the top-level help", () => {
    for (const a of [["--help"], ["-h"], ["help"], ["--help", "--help"], ["help", "-h"]]) {
      expect(parseArgv(a), JSON.stringify(a)).toEqual({ cmd: "help" });
    }
  });

  it("a command's help: before it, after it, after the file, after a bad flag", () => {
    for (const c of COMMANDS) {
      for (const a of [
        [c, "--help"],
        [c, "-h"],
        ["--help", c],
        ["help", c],
        [c, "--help", "--help"],
      ]) {
        expect(parseArgv(a), JSON.stringify(a)).toEqual({ cmd: "help", topic: c });
      }
    }
    expect(parseArgv(["run", "a.ult", "--arg", "x=1", "--help"])).toEqual({ cmd: "help", topic: "run" });
    expect(parseArgv(["run", "a.ult", "--bogus", "-h"])).toEqual({ cmd: "help", topic: "run" });
    expect(parseArgv(["check", "a.ult", "--help"])).toEqual({ cmd: "help", topic: "check" });
  });

  it("--help as the value of a flag is that value, not help", () => {
    expect(parseError(["run", "a.ult", "--arg", "--help"]).message).toContain("--arg");
    expect(parseArgv(["run", "a.ult", "--arg", "x=--help"])).toMatchObject({
      cmd: "run",
      flags: { args: { x: "--help" } },
    });
  });

  it("help of an unknown command names it", () => {
    expect(parseError(["help", "frob"]).message).toContain("frob");
    expect(parseError(["--help", "frob"]).message).toContain("frob");
  });

  it("--version alone gives the version; with more it is a usage error", () => {
    expect(parseArgv(["--version"])).toEqual({ cmd: "version" });
    expect(parseError(["--version", "x"]).message).toContain("--version");
  });
});

describe("parseArgv: file problems are usage errors with advice", () => {
  it("no file or an empty name for check, build and run: two lines, the advice shows a command", () => {
    for (const a of [["run"], ["run", ""], ["check"], ["check", ""], ["build"], ["run", "--arg", "x=1"]]) {
      const e = parseError(a);
      expect(e, JSON.stringify(a)).toBeInstanceOf(FileProblem);
      expect(e.message).toMatch(/file/);
      expect((e as FileProblem).advice).toContain(`ultron ${a[0]} `);
      expect(`${e.message}\n${(e as FileProblem).advice}`).not.toContain("\n\n");
    }
  });

  it("two files is a plain usage error (with the help), not a file problem", () => {
    expect(parseError(["check", "a.ult", "b.ult"])).not.toBeInstanceOf(FileProblem);
    expect(parseError(["run", "a.ult", "b.ult"])).not.toBeInstanceOf(FileProblem);
  });
});

describe("resolveSource: file problems", () => {
  it("a missing file, a folder, an empty name, a name not ending in .ult", () => {
    const root = tmp();
    mkdirSync(join(root, "adir.ult"));
    writeFileSync(join(root, "notes.txt"), ECHO, "utf8");
    writeFileSync(join(root, "UP.ULT"), ECHO, "utf8");
    const cases: [string, string][] = [
      ["no such.ult", "no such.ult"],
      ["adir.ult", "adir.ult"],
      ["notes.txt", "notes.txt"],
      ["missing.txt", "missing.txt"],
    ];
    for (const [file, named] of cases) {
      let e: unknown;
      try {
        resolveSource(root, file);
      } catch (x) {
        e = x;
      }
      expect(e, file).toBeInstanceOf(FileProblem);
      expect((e as FileProblem).message).toContain(named);
      expect((e as FileProblem).advice.length).toBeGreaterThan(10);
    }
    let e: unknown;
    try {
      resolveSource(root, "notes.txt");
    } catch (x) {
      e = x;
    }
    expect(`${(e as FileProblem).message} ${(e as FileProblem).advice}`).toContain(".ult");
    expect(() => resolveSource(root, "")).toThrow(FileProblem);
    expect(resolveSource(root, "UP.ULT")).toBe(join(root, "UP.ULT"));
  });
});

describe("help texts", () => {
  const all = [TOP_HELP, ...COMMANDS.map((c) => COMMAND_HELP[c])];

  it("first lines", () => {
    expect(TOP_HELP.split("\n")[0]).toBe("usage: ultron <command> [flags]");
    expect(COMMAND_HELP.check.split("\n")[0]).toBe("usage: ultron check <file.ult>");
    expect(COMMAND_HELP.build.split("\n")[0]).toBe("usage: ultron build <file.ult>");
    expect(COMMAND_HELP.run.split("\n")[0]).toBe("usage: ultron run <file.ult> [flags]");
    expect(COMMAND_HELP.resume.split("\n")[0]).toBe("usage: ultron resume <runId> [flags]");
    expect(COMMAND_HELP.objects.split("\n")[0]).toBe("usage: ultron objects");
    expect(helpFor()).toBe(TOP_HELP);
    for (const c of COMMANDS) expect(helpFor(c)).toBe(COMMAND_HELP[c]);
  });

  it("every flag the help shows is parsed in args.ts; lines are short; no control characters", () => {
    const args = readFileSync(join(REPO, "src", "cli", "args.ts"), "utf8");
    for (const t of all) {
      for (const m of t.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)) expect(args).toContain(`"${m[0]}"`);
      for (const l of t.split("\n")) expect(l.length, l).toBeLessThanOrEqual(120);
      const bad = [...t].filter((ch) => {
        const n = ch.codePointAt(0) ?? 0;
        return (n < 0x20 && n !== 0x0a) || n === 0x7f;
      });
      expect(bad).toEqual([]);
      expect(t).toMatch(/example/i);
      expect(t).toContain("--help");
    }
  });

  it("--allow-api-key is said to bill per call, wherever it is listed", () => {
    for (const t of all) {
      for (const l of t.split("\n"))
        if (l.includes("--allow-api-key") && !l.startsWith("usage:")) expect(l).toMatch(/bill/);
    }
  });
});

// ---------------------------------------------------------------- through main, in process

interface Sink {
  write(s: string): boolean;
  text(): string;
}
function sink(): Sink {
  let t = "";
  return {
    write(s: string) {
      t += s;
      return true;
    },
    text: () => t,
  };
}

async function cli(argv: string[], o: { root?: string; env?: Record<string, string>; deps?: CliDeps } = {}) {
  const out = sink();
  const err = sink();
  const root = o.root ?? tmp();
  const code = await main(
    argv,
    { stdout: out, stderr: err, stdin: Readable.from([]), cwd: root, env: o.env ?? {} },
    o.deps ?? {},
  );
  return { code, out: out.text(), err: err.text(), root };
}

const lines = (s: string) => s.split("\n").filter((l) => l.trim() !== "");

describe("main: help, version, usage", () => {
  it("--help and run --help print on stdout, exit 0, nothing on stderr", async () => {
    const r = await cli(["--help"]);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.out).toBe(`${TOP_HELP}\n`);
    const c = await cli(["run", "--help"]);
    expect(c.out).toBe(`${COMMAND_HELP.run}\n`);
  });

  it("--version prints the package.json version", async () => {
    const r = await cli(["--version"]);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe(`ultron ${VERSION}`);
  });

  it("no arguments, an unknown command, an unknown flag: exit 2, the offender, then the help", async () => {
    const none = await cli([]);
    expect(none.code).toBe(2);
    expect(none.out).toBe("");
    expect(none.err).toContain(TOP_HELP);
    const frob = await cli(["frob"]);
    expect(lines(frob.err)[0]).toContain("frob");
    expect(frob.err).toContain(TOP_HELP);
    const root = tmp();
    writeFileSync(join(root, "a.ult"), ECHO, "utf8");
    const bogus = await cli(["run", "a.ult", "--bogus"], { root });
    expect(bogus.code).toBe(2);
    expect(lines(bogus.err)[0]).toContain("--bogus");
    expect(bogus.err).toContain(COMMAND_HELP.run);
  });

  it("a file problem: exactly two lines, no help", async () => {
    const r = await cli(["run"]);
    expect(r.code).toBe(2);
    expect(lines(r.err)).toHaveLength(2);
    expect(r.err).not.toMatch(/usage:/);
  });
});

describe("main: the setup checks", () => {
  function project(src = HELLO): string {
    const root = tmp();
    writeFileSync(join(root, "hello.ult"), src, "utf8");
    return root;
  }
  function stubBilling(): void {
    for (const n of BILLING_VARS) vi.stubEnv(n, "");
  }
  const nothingWritten = (root: string) => {
    expect(existsSync(join(root, ".ultron"))).toBe(false);
    expect(existsSync(join(root, ".agents"))).toBe(false);
  };

  it("an old Node refuses check and run in two lines; help still works", async () => {
    const root = project();
    for (const argv of [["check", "hello.ult"], ["run", "hello.ult"], ["objects"]]) {
      const r = await cli(argv, { root, deps: { nodeVersion: "v18.19.0" } });
      expect(r.code, r.err).toBe(1);
      expect(lines(r.err)).toHaveLength(2);
      expect(r.err).toContain("18.19.0");
      nothingWritten(root);
    }
    expect((await cli(["--help"], { deps: { nodeVersion: "v18.19.0" } })).code).toBe(0);
  });

  it("not logged in: two lines, nothing written, the probe gets the cwd and env", async () => {
    stubBilling();
    const root = project();
    const seen: { cwd: string; env: Record<string, string | undefined> }[] = [];
    const probeLogin = async (o: { cwd: string; env: Record<string, string | undefined> }): Promise<LoginProbe> => {
      seen.push(o);
      return { kind: "exited", code: 1, stdout: '{"loggedIn":false,"authMethod":"none"}' };
    };
    const r = await cli(["run", "hello.ult", "--arg", "file=file:///d.md"], {
      root,
      env: { Z: "1" },
      deps: { probeLogin },
    });
    expect(r.code, r.err).toBe(1);
    expect(lines(r.err)).toHaveLength(2);
    expect(r.err).toMatch(/not logged in/);
    expect(r.out).toBe("");
    nothingWritten(root);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.cwd).toBe(root);
    expect(seen[0]?.env).toEqual({ Z: "1" });
  });

  it("a billing variable comes before the probe, and is refused on the fake driver too", async () => {
    stubBilling();
    vi.stubEnv("ANTHROPIC_API_KEY", "zz-key");
    const root = project();
    let probed = 0;
    const probeLogin = async (): Promise<LoginProbe> => {
      probed++;
      return { kind: "missing" };
    };
    const real = await cli(["run", "hello.ult"], { root, deps: { probeLogin } });
    expect(real.code).toBe(1);
    expect(real.err).toContain("ANTHROPIC_API_KEY is set");
    expect(real.err).not.toContain("zz-key");
    expect(probed).toBe(0);
    mkdirSync(join(root, "fx"));
    const fake = await cli(["run", "hello.ult", "--driver", "fake", "--fixtures", "fx"], { root });
    expect(fake.code).toBe(1);
    expect(lines(fake.err)).toHaveLength(2);
    nothingWritten(root);
  });

  it("never probed: check, build, --driver fake, a program with no session, an injected sdkDriver", async () => {
    stubBilling();
    const root = project();
    let probed = 0;
    const probeLogin = async (): Promise<LoginProbe> => {
      probed++;
      return { kind: "missing" };
    };
    expect((await cli(["check", "hello.ult"], { root, deps: { probeLogin } })).code).toBe(0);
    expect((await cli(["build", "hello.ult"], { root, deps: { probeLogin } })).code).toBe(0);
    mkdirSync(join(root, "fx"));
    writeFileSync(join(root, "fx", "Summarizer.init.json"), "[[]]", "utf8");
    writeFileSync(
      join(root, "fx", "Summarizer.summarize.json"),
      JSON.stringify([[{ structured: { title: "t", bullets: [], tone: "plain" } }]]),
      "utf8",
    );
    const fake = await cli(["run", "hello.ult", "--arg", "file=file:///d.md", "--driver", "fake", "--fixtures", "fx"], {
      root,
      deps: { probeLogin },
    });
    expect(fake.code, fake.err).toBe(0);
    writeFileSync(join(root, "echo.ult"), ECHO, "utf8");
    expect((await cli(["run", "echo.ult", "--arg", "x=1"], { root, deps: { probeLogin } })).code).toBe(0);
    expect(probed).toBe(0);
    // No PATH in io.env: the default probe would refuse ("not found"); an injected driver skips it.
    const d: AgentDriver = new FakeDriver({
      fixtures: {
        "Summarizer.init": [[]],
        "Summarizer.summarize": [[{ structured: { title: "t", bullets: [], tone: "plain" } }]],
      },
    });
    const injected = await cli(["run", "hello.ult", "--arg", "file=file:///d.md"], {
      root,
      deps: { sdkDriver: () => d },
    });
    expect(injected.code, injected.err).toBe(0);
  });

  it("no PATH in io.env and no injected driver: Claude Code not found (the host's claude is never used)", async () => {
    stubBilling();
    const root = project();
    const r = await cli(["run", "hello.ult", "--arg", "file=file:///d.md"], { root, env: {} });
    expect(r.code).toBe(1);
    expect(lines(r.err)).toHaveLength(2);
    expect(r.err).toMatch(/Claude Code .*not found/);
    nothingWritten(root);
  });
});
