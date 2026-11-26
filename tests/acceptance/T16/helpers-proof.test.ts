// T16: proves the test helpers and sources on their own, before any CLI exists (lessons T05-tester-2,
// T18-tester-2, T23-tester-1). These must pass at the red commit; only the CLI tests may fail.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type ClassIR, compile } from "../../../src/compiler/index.js";
import { compileSchemas } from "../../../src/compiler/schema.js";
import { parseString } from "../../../src/language/parse.js";
import { runCommand, runProgram } from "../../../src/runtime/index.js";
import { createUltronServer } from "../../../src/session/index.js";
import {
  backslashed,
  callUltronRun,
  cleanEnv,
  controlChars,
  ESC,
  makeProject,
  objectDirs,
  type Project,
  REPO,
  resultOf,
  runIdOf,
  runNode,
  writeDoc,
} from "./helpers.js";
import {
  BOOM,
  COMMANDS,
  DEPTH_6,
  DOC_REF,
  ECHO,
  ECHO2,
  escalatingSource,
  GATED,
  HELLO_FIXTURES,
  helloSource,
  LENIENT,
  LOOP_30,
  LOOP_FOREVER,
  MARK_SCRIPT,
  reviewersSource,
  reviewFixtures,
  TWO_PROGRAMS,
} from "./sources.js";

let p: Project | undefined;
afterEach(() => {
  p?.cleanup();
  p = undefined;
});

const CORE = readFileSync(join(REPO, "std", "core.ult"), "utf8");

function compiled(src: string) {
  const { ast, diagnostics } = parseString(`${CORE}\n${src}`, "proof.ult");
  const result = compile(ast, { package: "t16" });
  const classes: Record<string, ClassIR> = {};
  for (const c of result.classes) classes[c.name] = c;
  const enums: Record<string, string[]> = {};
  for (const d of ast.decls) {
    const decl = d as unknown as { $type: string; name: string; values?: string[] };
    if (decl.$type === "Enum") enums[decl.name] = [...(decl.values ?? [])];
  }
  return {
    diagnostics,
    errors: result.diagnostics.filter((d) => d.severity === "error"),
    result,
    classes,
    enums,
    schemas: compileSchemas(ast),
  };
}

const noRunner = {
  async call(): Promise<never> {
    throw new Error("no session call expected");
  },
};

describe("T16 proof: sources parse and compile with std/core.vis", () => {
  const clean: [string, string][] = [
    ["hello.ult", helloSource()],
    ["reviewers.ult", reviewersSource()],
    ["reviewers.ult + LenientCritic", reviewersSource(LENIENT)],
    ["ECHO", ECHO],
    ["ECHO2", ECHO2],
    ["BOOM", BOOM],
    ["escalating", escalatingSource()],
    ["GATED", GATED],
    ["COMMANDS", COMMANDS],
    ["LOOP_FOREVER", LOOP_FOREVER],
    ["LOOP_30", LOOP_30],
    ["DEPTH_6", DEPTH_6],
  ];
  for (const [name, src] of clean) {
    it(`${name} parses and compiles with zero errors and has a program`, () => {
      const c = compiled(src);
      expect(c.diagnostics).toEqual([]);
      expect(c.errors).toEqual([]);
      expect(c.result.program).toBeDefined();
    });
  }

  it("TWO_PROGRAMS parses but fails to compile with multiple-programs", () => {
    const c = compiled(TWO_PROGRAMS);
    expect(c.diagnostics).toEqual([]);
    expect(c.errors.map((e) => e.code)).toContain("multiple-programs");
  });

  it("the semicolon fixture gives a parse error on line 5", () => {
    const text = readFileSync(join(REPO, "tests", "fixtures", "bad", "syntax-semicolon.ult"), "utf8");
    const { diagnostics } = parseString(text, "bad.ult");
    expect(diagnostics.some((d) => d.severity === "error" && d.line === 5)).toBe(true);
  });

  it("fixture keys name real prompted methods of compiled classes", () => {
    const check = (src: string, keys: string[]) => {
      const c = compiled(src);
      for (const k of keys) {
        const [cls, method] = k.split(".") as [string, string];
        expect(c.classes[cls], k).toBeDefined();
        if (method !== "init") expect(Object.keys(c.classes[cls]?.methods ?? {}), k).toContain(method);
      }
    };
    check(helloSource(), Object.keys(HELLO_FIXTURES));
    check(reviewersSource(), Object.keys(reviewFixtures("approve")));
    check(reviewersSource(LENIENT), Object.keys(reviewFixtures("approve", "LenientCritic")));
  });
});

describe("T16 proof: the limit programs really depend on the limits (T11 runProgram)", () => {
  function opts(src: string, root: string, limits?: { maxSteps?: number; maxCallDepth?: number }) {
    const c = compiled(src);
    return {
      program: c.result.program as NonNullable<typeof c.result.program>,
      classes: c.classes,
      enums: c.enums,
      args: {},
      root,
      runDir: join(root, ".ultron", "runs", "r1"),
      runner: noRunner,
      ...(limits ? { limits } : {}),
    };
  }

  it("LOOP_30 passes by default and fails with maxSteps 5", async () => {
    p = makeProject();
    expect((await runProgram(opts(LOOP_30, p.root))).value).toBe("dd");
    await expect(runProgram(opts(LOOP_30, p.root, { maxSteps: 5 }))).rejects.toMatchObject({ kind: "LimitExceeded" });
  });

  it("DEPTH_6 passes by default and with maxCallDepth 50, fails with maxCallDepth 3", async () => {
    p = makeProject();
    expect((await runProgram(opts(DEPTH_6, p.root))).value).toBe("bottom");
    expect((await runProgram(opts(DEPTH_6, p.root, { maxCallDepth: 50 }))).value).toBe("bottom");
    await expect(runProgram(opts(DEPTH_6, p.root, { maxCallDepth: 3 }))).rejects.toMatchObject({
      kind: "LimitExceeded",
    });
  });

  it("LOOP_FOREVER ends with LimitExceeded under maxSteps 50", async () => {
    p = makeProject();
    await expect(runProgram(opts(LOOP_FOREVER, p.root, { maxSteps: 50 }))).rejects.toMatchObject({
      kind: "LimitExceeded",
    });
  });

  it("ECHO returns its arg; BOOM rejects with CommandFailed", async () => {
    p = makeProject();
    const echo = { ...opts(ECHO, p.root), args: { x: "a=b" } };
    expect((await runProgram(echo)).value).toBe("a=b");
    await expect(runProgram(opts(BOOM, p.root))).rejects.toMatchObject({ kind: "CommandFailed" });
    await expect(runProgram(opts(ECHO, p.root))).rejects.toMatchObject({ kind: "ProgramError" });
    await expect(runProgram({ ...opts(ECHO, p.root), args: { x: "1", y: "2" } })).rejects.toMatchObject({
      kind: "ProgramError",
    });
  });
});

describe("T16 proof: process and project helpers", () => {
  it("runNode passes args with spaces, the cwd with spaces, stdin, and the exit code", async () => {
    p = makeProject();
    const script = p.write(
      "probe.cjs",
      `let input = "";
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  console.log(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), input }));
  process.exit(7);
});
`,
    );
    const r = await runNode(script, ["a b", "--arg", "k=v=w"], { cwd: p.root, env: p.env(), input: "hi\n" });
    expect(r.code).toBe(7);
    const out = JSON.parse(r.stdout) as { argv: string[]; cwd: string; input: string };
    expect(out).toEqual({ argv: ["a b", "--arg", "k=v=w"], cwd: p.root, input: "hi\n" });
    expect(p.root).toContain(" ");
  });

  it("runNode with keepStdinOpen times out a child that waits for EOF, and reports it", async () => {
    p = makeProject();
    const script = p.write("wait.cjs", `process.stdin.resume();\n`);
    const r = await runNode(script, [], { cwd: p.root, env: p.env(), keepStdinOpen: true, timeoutMs: 1500 });
    expect(r.timedOut).toBe(true);
    expect(r.code).not.toBe(0);
  });

  it("cleanEnv drops ANTHROPIC_* and CLAUDE* variables and points home and Claude config at the fake home", async () => {
    p = makeProject();
    process.env.ANTHROPIC_API_KEY_T16_PROBE = "x";
    try {
      const env = cleanEnv(p.home, { NO_COLOR: "1", PATH: undefined });
      expect(Object.keys(env).filter((k) => /^(ANTHROPIC|CLAUDE(?!_CONFIG_DIR))/i.test(k))).toEqual([]);
      expect(env.CLAUDE_CONFIG_DIR).toBe(join(p.home, ".claude"));
      expect(env.USERPROFILE).toBe(p.home);
      expect(env.NO_COLOR).toBe("1");
      expect(env.PATH).toBeUndefined();
      const script = p.write("env.cjs", `console.log(JSON.stringify(process.env));\n`);
      const r = await runNode(script, [], { cwd: p.root, env: p.env({ ANTHROPIC_API_KEY: "sk-probe" }) });
      const seen = JSON.parse(r.stdout) as Record<string, string>;
      expect(seen.ANTHROPIC_API_KEY).toBe("sk-probe");
      expect(seen.ANTHROPIC_API_KEY_T16_PROBE).toBeUndefined();
    } finally {
      delete process.env.ANTHROPIC_API_KEY_T16_PROBE;
    }
  });

  it("fixtures() writes one <Class>.<method>.json per key with the step lists", () => {
    p = makeProject();
    const dir = p.fixtures("fx dir", HELLO_FIXTURES);
    expect(JSON.parse(readFileSync(join(dir, "Summarizer.summarize.json"), "utf8"))).toEqual(
      HELLO_FIXTURES["Summarizer.summarize"],
    );
    expect(existsSync(join(dir, "Summarizer.init.json"))).toBe(true);
  });

  it("writeDoc writes the doc behind a vis ref; objectDirs skips .failed", () => {
    p = makeProject();
    writeDoc(p.root, DOC_REF);
    expect(readFileSync(join(p.root, ".agents", "Author", "a1", "public", "draft.md"), "utf8")).toMatch(/^---\n---\n/);
    p.write(".agents/Author/.failed/x/object.json", "{}");
    expect(objectDirs(p.root, "Author")).toEqual([join(p.root, ".agents", "Author", "a1")]);
    expect(objectDirs(p.root, "Nobody")).toEqual([]);
  });

  it("runIdOf and resultOf read the run: and result: lines and refuse duplicates", () => {
    expect(runIdOf("run: r-1_a\nother\n")).toBe("r-1_a");
    expect(runIdOf("run: r2\r\n")).toBe("r2");
    expect(runIdOf("nothing\n")).toBeUndefined();
    expect(() => runIdOf("run: a\nrun: b\n")).toThrow();
    expect(resultOf('x\nresult: {"a":"b=c"}\n')).toEqual({ a: "b=c" });
    expect(resultOf("result: null\r\n")).toBeNull();
    expect(() => resultOf("result: 1\nresult: 2\n")).toThrow();
    expect(() => resultOf("none\n")).toThrow();
  });

  it("controlChars finds ESC and C1 CSI but allows tab, LF and CR", () => {
    expect(controlChars(`a\tb\r\nc`)).toEqual([]);
    expect(controlChars(`${ESC}[31mred${ESC}[0m`)).toEqual([0x1b, 0x1b]);
    expect(controlChars(`x${String.fromCodePoint(0x9b)}y`)).toEqual([0x9b]);
  });

  it("backslashed turns a path into a Windows-style one", () => {
    expect(backslashed("C:/a b/c.ult")).toBe("C:\\a b\\c.ult");
  });
});

describe("T16 proof: the ultron MCP helper runs a declared command through T23's runCommand", () => {
  it("callUltronRun runs `mark`, which writes marker.txt in the workspace", async () => {
    p = makeProject();
    p.write("mark.cjs", MARK_SCRIPT);
    const server = await createUltronServer({ commands: { mark: "node mark.cjs" }, cwd: p.root, runCommand });
    const text = await callUltronRun({ mcpServers: { ultron: server } }, "mark");
    expect(JSON.parse(text)).toMatchObject({ exitCode: 0 });
    expect(readFileSync(join(p.root, "marker.txt"), "utf8")).toContain("ran in");
  });

  it("without a runCommand the helper sees the 'no command runner' error (what T16 must avoid)", async () => {
    p = makeProject();
    const server = await createUltronServer({ commands: { mark: "node mark.cjs" }, cwd: p.root });
    const text = await callUltronRun({ mcpServers: { ultron: server } }, "mark");
    expect(text).toContain("no command runner");
    expect(existsSync(join(p.root, "marker.txt"))).toBe(false);
  });
});
