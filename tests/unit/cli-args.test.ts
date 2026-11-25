// T16 developer unit tests: the pure argv parser (src/cli/args.ts).
import { describe, expect, it } from "vitest";
import { parseArgv, UsageError } from "../../src/cli/args.js";

function usage(argv: string[]): string {
  try {
    parseArgv(argv);
  } catch (e) {
    expect(e).toBeInstanceOf(UsageError);
    return (e as Error).message;
  }
  throw new Error(`expected a usage error for ${JSON.stringify(argv)}`);
}

describe("parseArgv: commands", () => {
  it("check and build take exactly one file", () => {
    expect(parseArgv(["check", "a.vis"])).toEqual({ cmd: "check", file: "a.vis" });
    expect(parseArgv(["build", "a b.vis"])).toEqual({ cmd: "build", file: "a b.vis" });
    usage(["check"]);
    usage(["check", "a.vis", "b.vis"]);
    expect(usage(["check", "a.vis", "--arg", "x=1"])).toContain("--arg");
    expect(usage(["build", "a.vis", "-x"])).toContain("-x");
  });

  it("objects takes nothing", () => {
    expect(parseArgv(["objects"])).toEqual({ cmd: "objects" });
    usage(["objects", "x.vis"]);
    expect(usage(["objects", "--driver", "fake"])).toContain("--driver");
  });

  it("no command, an unknown command, an empty command", () => {
    usage([]);
    expect(usage(["frob"])).toContain("frob");
    usage([""]);
    usage(["--"]);
  });
});

describe("parseArgv: run flags", () => {
  it("defaults", () => {
    expect(parseArgv(["run", "a.vis"])).toEqual({
      cmd: "run",
      file: "a.vis",
      flags: { args: {}, binds: {}, driver: "sdk", allowApiKey: false },
    });
  });

  it("--arg splits at the first '=' and keeps text; --bind; --allow-api-key; limits", () => {
    const c = parseArgv([
      "run",
      "a.vis",
      "--arg",
      "x=a=b",
      "--arg",
      "y=",
      "--bind",
      "Reviewer=Lenient",
      "--allow-api-key",
      "--max-steps",
      "5",
      "--max-depth",
      "50",
      "--driver",
      "fake",
      "--fixtures",
      "fx dir",
    ]);
    expect(c).toEqual({
      cmd: "run",
      file: "a.vis",
      flags: {
        args: { x: "a=b", y: "" },
        binds: { Reviewer: "Lenient" },
        driver: "fake",
        fixtures: "fx dir",
        allowApiKey: true,
        maxSteps: 5,
        maxDepth: 50,
      },
    });
  });

  it("a __proto__ arg name stays data", () => {
    const c = parseArgv(["run", "a.vis", "--arg", "__proto__=x"]);
    if (c.cmd !== "run") throw new Error("not run");
    expect(Object.keys(c.flags.args)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(c.flags.args)).toBe(Object.prototype);
  });

  it("malformed --arg and --bind", () => {
    expect(usage(["run", "a.vis", "--arg"])).toContain("--arg");
    expect(usage(["run", "a.vis", "--arg", "x"])).toContain("x");
    expect(usage(["run", "a.vis", "--arg", "=v"])).toContain("--arg");
    expect(usage(["run", "a.vis", "--arg", "x=1", "--arg", "x=2"])).toContain("x");
    expect(usage(["run", "a.vis", "--bind", "R"])).toContain("--bind");
    expect(usage(["run", "a.vis", "--bind", "=C"])).toContain("--bind");
    expect(usage(["run", "a.vis", "--bind", "R="])).toContain("--bind");
    expect(usage(["run", "a.vis", "--bind"])).toContain("--bind");
  });

  it("driver and fixtures go together", () => {
    expect(usage(["run", "a.vis", "--driver", "bogus", "--fixtures", "f"])).toContain("bogus");
    expect(usage(["run", "a.vis", "--driver", "fake"])).toContain("--fixtures");
    expect(usage(["run", "a.vis", "--fixtures", "f"])).toContain("--driver");
    expect(usage(["run", "a.vis", "--driver", "sdk", "--fixtures", "f"])).toContain("--driver");
  });

  it("limits must be positive whole numbers", () => {
    for (const flag of ["--max-steps", "--max-depth"]) {
      for (const bad of ["abc", "0", "-1", "1.5", "", "1e3x", "1e3", " 5", "99999999999999999999"]) {
        expect(usage(["run", "a.vis", flag, bad]), `${flag} ${JSON.stringify(bad)}`).toContain(flag);
      }
      expect(usage(["run", "a.vis", flag])).toContain(flag);
    }
  });

  it("unknown flags are named; run needs one file", () => {
    expect(usage(["run", "a.vis", "--drvier", "fake"])).toContain("--drvier");
    usage(["run"]);
    usage(["run", ""]);
    usage(["run", "a.vis", "b.vis"]);
  });
});

describe("parseArgv: resume", () => {
  it("takes a plain run id and the run flags except --arg", () => {
    expect(parseArgv(["resume", "r-1_A", "--bind", "Gate=AutoGate"])).toEqual({
      cmd: "resume",
      runId: "r-1_A",
      flags: { args: {}, binds: { Gate: "AutoGate" }, driver: "sdk", allowApiKey: false },
    });
    expect(usage(["resume", "r1", "--arg", "x=1"])).toContain("--arg");
  });

  it("refuses ids that are not plain names", () => {
    for (const bad of ["", "../x", "a/b", "a\\b", "C:\\runs\\r1", ".", "..", "a b", "r.1"]) {
      usage(["resume", bad]);
    }
    usage(["resume"]);
  });
});
