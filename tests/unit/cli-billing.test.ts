// T35 round 2 developer unit tests: the billing check per driver and per kind of variable, and the no-program
// advice line (src/cli/setup.ts, src/cli/main.ts, src/session/plan-guard.ts). Model: sdlc/v0/tasks/T35/plan.md.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CliDeps, main } from "../../src/cli/main.js";
import { CORE_PATH, resolveSource } from "../../src/cli/project.js";
import { billingProblem, billingVars, type LoginProbe, readSwitch } from "../../src/cli/setup.js";
import { type AgentDriver, FakeDriver } from "../../src/session/index.js";
import {
  assertPlanAuthOn,
  BILLING_VARS,
  PLAN_AUTH_VARS,
  PROVIDER_SWITCH_VARS,
  planAuthVarsSet,
} from "../../src/session/plan-guard.js";

const REPO = join(import.meta.dirname, "..", "..");
const HELLO = readFileSync(join(REPO, "examples", "hello.ult"), "utf8");
const KEY = "ANTHROPIC_API_KEY";
const TOKEN = "ANTHROPIC_AUTH_TOKEN";
const BEDROCK = "CLAUDE_CODE_USE_BEDROCK";
const VERTEX = "CLAUDE_CODE_USE_VERTEX";
const PLATFORMS: NodeJS.Platform[] = ["linux", "win32", "darwin"];
const NBSP = String.fromCodePoint(0xa0);
const NUL = String.fromCodePoint(0);
const FULLWIDTH_ONE = String.fromCodePoint(0xff11);
const LONG = `zz-long-${"k".repeat(1_000_000)}`;

/** What Claude Code reads as on: lower-cased and trimmed, one of 1, true, yes, on. */
const ON = [
  "1",
  "true",
  "TRUE",
  "True",
  "tRuE",
  "yes",
  "YES",
  "Yes",
  "on",
  "ON",
  "On",
  " 1 ",
  "\ttrue\n",
  "on ",
  ` yes`,
];
/** Clearly off: lower-cased and trimmed, one of 0, false, no, off, or nothing at all. */
const OFF = [
  "0",
  "false",
  "FALSE",
  "False",
  "no",
  "NO",
  "off",
  "OFF",
  "Off",
  "",
  " ",
  "   ",
  "\t",
  "\n",
  " 0 ",
  "off\r\n",
];
/** Neither: refused (fail closed). */
const UNCLEAR = [
  "2",
  "maybe",
  "-1",
  "01",
  "10",
  "1.0",
  "t",
  "y",
  "n",
  "enabled",
  "disabled",
  "null",
  "none",
  "0x1",
  "1 1",
  "true;",
  "true false",
  "on,off",
  "zz-key-marker",
  "1".repeat(5000),
  `0${NUL}1`,
  FULLWIDTH_ONE,
  LONG,
];

let dirs: string[] = [];
beforeEach(() => {
  // The host's own variables never decide a test.
  for (const n of BILLING_VARS) {
    vi.stubEnv(n, "");
    vi.stubEnv(n.toLowerCase(), "");
  }
});
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  dirs = [];
  vi.unstubAllEnvs();
});
function tmp(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t35 billing ")));
  dirs.push(d);
  return d;
}
const lines = (s: string) => s.split("\n").filter((l) => l.trim() !== "");
const short = (v: string) => (v.length > 40 ? `${v.slice(0, 40)}... (${v.length})` : JSON.stringify(v));

// ---------------------------------------------------------------- the two kinds of variable

describe("the lists", () => {
  it("credentials and switches are two lists; BILLING_VARS is both, in order; PLAN_AUTH_VARS is unchanged", () => {
    expect(PLAN_AUTH_VARS).toEqual([KEY, TOKEN]);
    expect(PROVIDER_SWITCH_VARS).toEqual([BEDROCK, VERTEX]);
    expect(BILLING_VARS).toEqual([KEY, TOKEN, BEDROCK, VERTEX]);
  });
});

describe("readSwitch: a provider switch is a boolean, read the way Claude Code reads it", () => {
  it("on: 1, true, yes, on in any case, with spaces around", () => {
    for (const v of ON) expect(readSwitch(v), short(v)).toBe("on");
    // JS trim (the CLI's own) also drops a no-break space.
    expect(readSwitch(`${NBSP}1${NBSP}`)).toBe("on");
  });

  it("off: 0, false, no, off in any case, empty and blank", () => {
    for (const v of OFF) expect(readSwitch(v), short(v)).toBe("off");
  });

  it("unclear: anything else, however long", () => {
    for (const v of UNCLEAR) expect(readSwitch(v), short(v)).toBe("unclear");
  });

  it("the same normalisation as the CLI decides on: lower-case, trim, then the list", () => {
    const cliReadsOn = (v: string) => ["1", "true", "yes", "on"].includes(v.toLowerCase().trim());
    for (const v of [...ON, ...OFF, ...UNCLEAR, `${NBSP}on`, "ON\n\n", " Yes\t"]) {
      expect(readSwitch(v) === "on", short(v)).toBe(cliReadsOn(v));
    }
  });
});

describe("billingVars on the real driver", () => {
  for (const platform of PLATFORMS) {
    it(`${platform}: a switch is set when on, unclear when neither, absent when off`, () => {
      for (const name of PROVIDER_SWITCH_VARS) {
        for (const v of ON)
          expect(billingVars({ [name]: v }, platform, "sdk"), short(v)).toEqual({ set: [name], unclear: [] });
        for (const v of OFF)
          expect(billingVars({ [name]: v }, platform, "sdk"), short(v)).toEqual({ set: [], unclear: [] });
        for (const v of UNCLEAR) {
          expect(billingVars({ [name]: v }, platform, "sdk"), short(v)).toEqual({ set: [], unclear: [name] });
        }
      }
    });

    it(`${platform}: a credential is set when non-blank, whatever it says (0 and false are keys)`, () => {
      for (const name of PLAN_AUTH_VARS) {
        for (const v of ["0", "false", "FALSE", "no", "off", "1", "true", "maybe", " 0 ", "zz-key-marker", LONG]) {
          expect(billingVars({ [name]: v }, platform, "sdk"), short(v)).toEqual({ set: [name], unclear: [] });
        }
        for (const v of ["", " ", "\t", "\n  "]) {
          expect(billingVars({ [name]: v }, platform, "sdk"), short(v)).toEqual({ set: [], unclear: [] });
        }
      }
    });
  }

  it("names come back in list order, set and unclear apart; values never come back", () => {
    const env = { [VERTEX]: "zz-marker-v", [BEDROCK]: "yes", [TOKEN]: "zz-marker-t", [KEY]: "  " };
    const found = billingVars(env, "linux", "sdk");
    expect(found).toEqual({ set: [TOKEN, BEDROCK], unclear: [VERTEX] });
    expect(JSON.stringify(found)).not.toContain("zz-marker");
    expect(billingVars({}, "linux", "sdk")).toEqual({ set: [], unclear: [] });
    expect(billingVars(undefined, "linux", "sdk")).toEqual({ set: [], unclear: [] });
  });

  it("several values for one name (process.env and the given env): on wins, then unclear, then off", () => {
    vi.stubEnv(BEDROCK, "1");
    expect(billingVars({ [BEDROCK]: "0" }, process.platform, "sdk")).toEqual({ set: [BEDROCK], unclear: [] });
    vi.stubEnv(BEDROCK, "maybe");
    expect(billingVars({ [BEDROCK]: "0" }, process.platform, "sdk")).toEqual({ set: [], unclear: [BEDROCK] });
    expect(billingVars({ [BEDROCK]: "on" }, process.platform, "sdk")).toEqual({ set: [BEDROCK], unclear: [] });
    vi.stubEnv(BEDROCK, "off");
    expect(billingVars({ [BEDROCK]: "0" }, process.platform, "sdk")).toEqual({ set: [], unclear: [] });
    expect(billingVars({}, process.platform, "sdk")).toEqual({ set: [], unclear: [] });
  });

  it("win32 folds names to upper case; elsewhere a lower-case name is another variable", () => {
    expect(billingVars({ claude_code_use_bedrock: "1" }, "win32", "sdk")).toEqual({ set: [BEDROCK], unclear: [] });
    expect(billingVars({ Claude_Code_Use_Vertex: "maybe" }, "win32", "sdk")).toEqual({ set: [], unclear: [VERTEX] });
    expect(billingVars({ [BEDROCK]: "0", claude_code_use_bedrock: "true" }, "win32", "sdk")).toEqual({
      set: [BEDROCK],
      unclear: [],
    });
    expect(billingVars({ anthropic_api_key: "0" }, "win32", "sdk")).toEqual({ set: [KEY], unclear: [] });
    for (const platform of ["linux", "darwin"] as const) {
      expect(billingVars({ claude_code_use_bedrock: "1", anthropic_api_key: "zz" }, platform, "sdk")).toEqual({
        set: [],
        unclear: [],
      });
    }
  });
});

describe("billingVars on the fake driver: exactly the session guard's set (what v0-lang refused), nothing more", () => {
  const VALUES = [undefined, "", " ", "0", "false", "1", "true", "maybe", "zz-key-marker"];
  /** One switch value of each kind: unset, off, on, unclear. */
  const SWITCH_VALUES = [undefined, "0", "1", "maybe"];

  /** The names the session guard refuses for `env` (from its error message), [] when it lets the session start. */
  function guardRefuses(env: Record<string, string | undefined>, platform: NodeJS.Platform): string[] {
    try {
      assertPlanAuthOn(platform, { env });
      return [];
    } catch (e) {
      const text = (e as Error).message;
      return BILLING_VARS.filter((n) => text.includes(n));
    }
  }

  for (const platform of ["linux", "win32"] as const) {
    it(`${platform}: every mix of values for the four names`, () => {
      let checked = 0;
      for (const k of VALUES) {
        for (const t of VALUES) {
          for (const b of SWITCH_VALUES) {
            for (const v of SWITCH_VALUES) {
              const env: Record<string, string | undefined> = { [KEY]: k, [TOKEN]: t, [BEDROCK]: b, [VERTEX]: v };
              const found = billingVars(env, platform, "fake");
              const mine = PLAN_AUTH_VARS.filter((n) => (env[n] ?? "").trim() !== "");
              if (found.unclear.length > 0 || String(found.set) !== String(mine)) {
                expect(found, JSON.stringify(env)).toEqual({ set: mine, unclear: [] });
              }
              // The session guard itself, asked with the same env: the same names, whatever the switches say.
              const guard = guardRefuses(env, platform);
              if (String(guard) !== String(found.set)) expect(guard, JSON.stringify(env)).toEqual(found.set);
              if (b === undefined && v === undefined) {
                expect(planAuthVarsSet(env, platform), JSON.stringify(env)).toEqual(mine);
              }
              checked++;
            }
          }
        }
      }
      expect(checked).toBe(VALUES.length ** 2 * SWITCH_VALUES.length ** 2);
    }, 60_000);
  }

  it("a switch that is on, off or unclear is never named on the fake driver, with or without a key", () => {
    for (const name of PROVIDER_SWITCH_VARS) {
      for (const v of [...ON, ...OFF, ...UNCLEAR]) {
        expect(billingVars({ [name]: v }, process.platform, "fake"), short(v)).toEqual({ set: [], unclear: [] });
        expect(billingVars({ [name]: v, [KEY]: "0" }, process.platform, "fake"), short(v)).toEqual({
          set: [KEY],
          unclear: [],
        });
      }
    }
    vi.stubEnv(BEDROCK, "1");
    vi.stubEnv(VERTEX, "maybe");
    expect(billingVars({}, process.platform, "fake")).toEqual({ set: [], unclear: [] });
  });

  it("the session guard still refuses the same values after the filter moved", () => {
    expect(() => assertPlanAuthOn("linux", { env: { [KEY]: "0" } })).toThrow(/ANTHROPIC_API_KEY is set/);
    expect(() => assertPlanAuthOn("linux", { env: { [KEY]: "a", [TOKEN]: "b" } })).toThrow(
      /ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN are set/,
    );
    expect(() => assertPlanAuthOn("linux", { env: { [KEY]: " ", [BEDROCK]: "1" } })).not.toThrow();
    expect(() => assertPlanAuthOn("linux", { env: { [KEY]: "a" }, allowApiKey: true })).not.toThrow();
  });
});

// ---------------------------------------------------------------- the words

describe("billingProblem: set, unclear, or both", () => {
  const UNDERSTOOD = "(on is 1, true, yes or on; off is 0, false, no or off)";
  const two = (p: readonly [string, string] | undefined): [string, string] => {
    expect(p).toBeDefined();
    const [first, advice] = p as readonly [string, string];
    for (const l of [first, advice]) {
      expect(l.trim()).not.toBe("");
      expect(l).not.toContain("\n");
      expect(l).not.toMatch(/\bundefined\b|Error\b|\bT\d{2}\b/);
    }
    return [first, advice];
  };

  it("set only: round 1's words, unchanged", () => {
    expect(billingProblem([KEY])).toEqual([
      "ANTHROPIC_API_KEY is set, so this run would bill per call instead of using your Claude plan.",
      "Unset it to use your Claude plan, or pass --allow-api-key. To unset it: unset ANTHROPIC_API_KEY (bash, zsh) or Remove-Item Env:ANTHROPIC_API_KEY (PowerShell).",
    ]);
    expect(billingProblem([KEY], [])).toEqual(billingProblem([KEY]));
    const [first, advice] = two(billingProblem([KEY, BEDROCK]));
    expect(first).toBe(
      "ANTHROPIC_API_KEY and CLAUDE_CODE_USE_BEDROCK are set, so this run would bill per call instead of using your Claude plan.",
    );
    expect(advice).toContain("Unset them to use your Claude plan, or pass --allow-api-key.");
  });

  it("unclear only: names the variable, says the value is not understood and what is, could bill", () => {
    const [first, advice] = two(billingProblem([], [BEDROCK]));
    expect(first).toBe(
      `CLAUDE_CODE_USE_BEDROCK has a value ultron does not understand ${UNDERSTOOD}, so this run could bill per call instead of using your Claude plan.`,
    );
    expect(advice).toBe(
      "Unset it to use your Claude plan, or pass --allow-api-key. To unset it: unset CLAUDE_CODE_USE_BEDROCK (bash, zsh) or Remove-Item Env:CLAUDE_CODE_USE_BEDROCK (PowerShell).",
    );
    const [both, adviceBoth] = two(billingProblem([], [BEDROCK, VERTEX]));
    expect(both).toBe(
      `CLAUDE_CODE_USE_BEDROCK and CLAUDE_CODE_USE_VERTEX have values ultron does not understand ${UNDERSTOOD}, so this run could bill per call instead of using your Claude plan.`,
    );
    expect(adviceBoth).toContain("Unset them to use your Claude plan, or pass --allow-api-key. To unset them: ");
    for (const n of [BEDROCK, VERTEX]) {
      expect(adviceBoth).toContain(`unset ${n}`);
      expect(adviceBoth).toContain(`Remove-Item Env:${n}`);
    }
  });

  it("both kinds: one two-line message naming every variable, set first", () => {
    const [first, advice] = two(billingProblem([KEY, TOKEN], [BEDROCK, VERTEX]));
    expect(first).toBe(
      `ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN are set, and CLAUDE_CODE_USE_BEDROCK and CLAUDE_CODE_USE_VERTEX have values ultron does not understand ${UNDERSTOOD}, so this run would bill per call instead of using your Claude plan.`,
    );
    for (const n of BILLING_VARS) {
      expect(advice).toContain(`unset ${n}`);
      expect(advice).toContain(`Remove-Item Env:${n}`);
    }
    expect(advice).toContain("Unset them to use your Claude plan, or pass --allow-api-key.");
    const [one, adviceOne] = two(billingProblem([KEY], [VERTEX]));
    expect(one).toBe(
      `ANTHROPIC_API_KEY is set, and CLAUDE_CODE_USE_VERTEX has a value ultron does not understand ${UNDERSTOOD}, so this run would bill per call instead of using your Claude plan.`,
    );
    expect(adviceOne).toContain("Unset them");
  });

  it("nothing found, no problem", () => {
    expect(billingProblem([])).toBeUndefined();
    expect(billingProblem([], [])).toBeUndefined();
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

async function cli(argv: string[], o: { root: string; env?: Record<string, string>; deps?: CliDeps }) {
  const out = sink();
  const err = sink();
  const code = await main(
    argv,
    { stdout: out, stderr: err, stdin: Readable.from([]), cwd: o.root, env: o.env ?? {} },
    o.deps ?? {},
  );
  return { code, out: out.text(), err: err.text() };
}

const SUMMARY = { title: "t", bullets: [], tone: "plain" };
const FIXTURES = { "Summarizer.init": [[]], "Summarizer.summarize": [[{ structured: SUMMARY }]] };

function project(): string {
  const root = tmp();
  writeFileSync(join(root, "hello.ult"), HELLO, "utf8");
  mkdirSync(join(root, "fx"));
  for (const [k, v] of Object.entries(FIXTURES)) {
    writeFileSync(join(root, "fx", `${k}.json`), JSON.stringify(v), "utf8");
  }
  return root;
}
const nothingWritten = (root: string) => {
  expect(existsSync(join(root, ".ultron"))).toBe(false);
  expect(existsSync(join(root, ".agents"))).toBe(false);
};
const FAKE_RUN = ["run", "hello.ult", "--arg", "file=file:///d.md", "--driver", "fake", "--fixtures", "fx"];
const REAL_RUN = ["run", "hello.ult", "--arg", "file=file:///d.md"];

/** The real driver's deps: a plan login from the probe and an offline driver in place of the SDK. */
function realDeps(): { deps: CliDeps; probed: () => number } {
  let n = 0;
  const d: AgentDriver = new FakeDriver({ fixtures: FIXTURES });
  const probeLogin = async (): Promise<LoginProbe> => {
    n++;
    return { kind: "exited", code: 0, stdout: '{"loggedIn":true,"authMethod":"claude.ai"}' };
  };
  return { deps: { sdkDriver: () => d, probeLogin }, probed: () => n };
}

describe("main on --driver fake: the offline run keeps working with a cloud switch", () => {
  it("a switch that is on or unclear, in the given env or in process.env: exit 0 with the result", async () => {
    for (const name of PROVIDER_SWITCH_VARS) {
      for (const v of ["1", "true", "YES", "maybe", "zz-marker-value"]) {
        const r = await cli(FAKE_RUN, { root: project(), env: { [name]: v } });
        expect(r.code, `${name}=${v}\n${r.err}`).toBe(0);
        expect(r.err).toBe("");
        expect(r.out).toContain(`result: ${JSON.stringify(SUMMARY)}`);
      }
      vi.stubEnv(name, "1");
      const p = await cli(FAKE_RUN, { root: project() });
      expect(p.code, p.err).toBe(0);
      vi.stubEnv(name, "");
    }
  });

  it("a key or a token is still refused (even 0 or false), in two lines, before anything is written", async () => {
    for (const name of PLAN_AUTH_VARS) {
      for (const v of ["zz-marker-value", "0", "false"]) {
        const root = project();
        const r = await cli(FAKE_RUN, { root, env: { [name]: v, [BEDROCK]: "1", [VERTEX]: "maybe" } });
        expect(r.code, `${name}=${v}`).toBe(1);
        expect(lines(r.err)).toEqual([...(billingProblem([name]) ?? [])]);
        expect(r.err).not.toContain("zz-marker");
        expect(r.err).not.toContain("CLAUDE_CODE_USE");
        expect(r.out).toBe("");
        nothingWritten(root);
      }
    }
  });

  it("--allow-api-key runs with everything set", async () => {
    const env = { [KEY]: "zz", [TOKEN]: "zz", [BEDROCK]: "1", [VERTEX]: "maybe" };
    const r = await cli([...FAKE_RUN, "--allow-api-key"], { root: project(), env });
    expect(r.code, r.err).toBe(0);
  });
});

describe("main on the real driver: a provider switch is a boolean", () => {
  it("off (0, false, no, OFF, empty, blank) with a plan login runs", async () => {
    for (const name of PROVIDER_SWITCH_VARS) {
      for (const v of ["0", "false", "FALSE", "no", "OFF", "", "  "]) {
        const { deps, probed } = realDeps();
        const r = await cli(REAL_RUN, { root: project(), env: { [name]: v }, deps });
        expect(r.code, `${name}=${JSON.stringify(v)}\n${r.err}`).toBe(0);
        expect(r.err).toBe("");
        expect(r.out).toContain(`result: ${JSON.stringify(SUMMARY)}`);
        expect(probed()).toBe(1);
      }
    }
  });

  it("on (1, true, TRUE, yes, on) is refused before the login check, named, nothing written", async () => {
    for (const name of PROVIDER_SWITCH_VARS) {
      for (const v of ["1", "true", "TRUE", "yes", " on "]) {
        const { deps, probed } = realDeps();
        const root = project();
        const r = await cli(REAL_RUN, { root, env: { [name]: v }, deps });
        expect(r.code, `${name}=${v}`).toBe(1);
        expect(lines(r.err)).toEqual([...(billingProblem([name]) ?? [])]);
        expect(r.out).toBe("");
        expect(probed()).toBe(0);
        nothingWritten(root);
      }
    }
  });

  it("unclear (2, maybe, a long value) is refused: the variable named, the value not understood, never shown", async () => {
    for (const name of PROVIDER_SWITCH_VARS) {
      for (const v of ["2", "maybe", "zz-marker-value", LONG]) {
        const { deps, probed } = realDeps();
        const root = project();
        const r = await cli(REAL_RUN, { root, env: { [name]: v }, deps });
        expect(r.code, `${name}=${short(v)}`).toBe(1);
        expect(lines(r.err)).toEqual([...(billingProblem([], [name]) ?? [])]);
        expect(r.err).toContain(`${name} has a value ultron does not understand`);
        expect(r.err).not.toMatch(/maybe|zz-marker|zz-long|kkkk/);
        expect(r.out).toBe("");
        expect(probed()).toBe(0);
        nothingWritten(root);
      }
    }
  });

  it("a credential that says 0 or false is still a credential", async () => {
    for (const name of PLAN_AUTH_VARS) {
      for (const v of ["0", "false", "off"]) {
        const { deps, probed } = realDeps();
        const root = project();
        const r = await cli(REAL_RUN, { root, env: { [name]: v }, deps });
        expect(r.code, `${name}=${v}`).toBe(1);
        expect(lines(r.err)).toEqual([...(billingProblem([name]) ?? [])]);
        expect(probed()).toBe(0);
        nothingWritten(root);
      }
    }
  });

  it("all four at once: one two-line message; --allow-api-key gets past an unclear switch", async () => {
    const env = { [KEY]: "zz-marker-1", [TOKEN]: "zz-marker-2", [BEDROCK]: "zz-marker-3", [VERTEX]: "1" };
    const a = realDeps();
    const root = project();
    const r = await cli(REAL_RUN, { root, env, deps: a.deps });
    expect(r.code).toBe(1);
    expect(lines(r.err)).toEqual([...(billingProblem([KEY, TOKEN, VERTEX], [BEDROCK]) ?? [])]);
    expect(r.err).not.toContain("zz-marker");
    nothingWritten(root);
    const b = realDeps();
    const ok = await cli([...REAL_RUN, "--allow-api-key"], {
      root: project(),
      env: { [BEDROCK]: "maybe" },
      deps: b.deps,
    });
    expect(ok.code, ok.err).toBe(0);
  });
});

// ---------------------------------------------------------------- a file with no program block

describe("main: run of a file with no program block", () => {
  const ADVICE = "Add a program block to it (see examples/hello.ult), or run a file that has one.";

  it("the T29 line, then exactly one advice line, exit 2, nothing written, on both drivers", async () => {
    const root = tmp();
    writeFileSync(join(root, "noprog.ult"), "enum Mood { calm }\n", "utf8");
    writeFileSync(join(root, "agent only.ult"), 'agent A {\n  model: "haiku"\n  hi() -> text """hi"""\n}\n', "utf8");
    mkdirSync(join(root, "fx"));
    for (const [file, extra] of [
      ["noprog.ult", []],
      ["noprog.ult", ["--driver", "fake", "--fixtures", "fx"]],
      ["agent only.ult", []],
      ["agent only.ult", ["--allow-api-key"]],
    ] as const) {
      const r = await cli(["run", file, ...extra], { root, env: { [KEY]: "zz", [BEDROCK]: "1" } });
      expect(r.code, r.err).toBe(2);
      expect(r.err).toBe(`${resolveSource(root, file)}: error: the file has no program to run.\n${ADVICE}\n`);
      expect(r.out).toBe("");
      nothingWritten(root);
    }
  });

  it("the same advice for std/core.ult", async () => {
    const root = tmp();
    const r = await cli(["run", CORE_PATH], { root });
    expect(r.code, r.err).toBe(2);
    expect(r.err).toBe(`${CORE_PATH}: error: the file has no program to run.\n${ADVICE}\n`);
    nothingWritten(root);
  });

  it("the advice is one plain line: no error:, no usage:, names what to add", () => {
    expect(ADVICE).not.toMatch(/error:|usage:|\n/);
    expect(ADVICE).toMatch(/program/);
    expect(ADVICE.length).toBeLessThanOrEqual(120);
  });
});
