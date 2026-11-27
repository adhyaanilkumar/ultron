// T40 tester round 1 VERIFY (independent tester, never the developer). Offline: no test here calls the real CLI.
// Attacks the fix (sessionEnv, the ultron-context plugin, SdkDriver's fail-closed check) from the consumer's view.
// Every personal value is SYNTHETIC (ZZ-T40V-* markers, example.invalid).
//
// LIVE CHECK (2026-11-27, 8 calls, plan login, no API key, SDK 0.3.331 + bundled CLI 2.1.331, ultron's own
// buildOptions + SdkDriver from dist). Synthetic git repo (commit ZZ-T40V-GIT-MARKER, one dirty file, local synthetic
// git user) with synthetic auto-memory planted for the repo root, the project folder and each object folder key;
// every transcript scanned by category with this folder's scanner signatures plus the real account fields compared
// inside the scanner (counts only; nothing printed). All planted memory and session folders were deleted afterwards.
//   # | call                                               | mem | e-mail | git | cwd | date | facts | answer | ours
//   1 | pre-fix options (no env, no plugins): control      |  6  | 6 (3r) |  15 | yes | yes  |  yes  | ok     | 0
//   2 | constructor, fixed options                         |  0  |   0    |   0 | yes | yes  |  yes  | ok     | 1
//   3 | method ping() -> bool, resume of 2                 |  0  |   0    |   0 | yes | yes  |  yes  | {value:true} | 1
//   4 | method, resume of 1 (old session) with fixed opts  | new part: 0 mem, 0 e-mail, 15 git (re-emitted) | 1
//   5 | method, cwd + plugin under "sp ace <e-acute><CJK>"   |  0  |   0    |   0 | yes | yes  |  yes  | {value:true} | 1
//   6 | constructor, plugin copy whose hooks module has a  |  0  | 6 (3r) |   0 | yes | yes  |  yes  | ok     | 1, no
//     | syntax error (manifest + hooks.json present)       |     |        |     |     |      |       |        | errors
//  7-8| real `node dist/cli/bin.js run hello.ult` inside    |  0  |   0    |   0 | yes | yes  |  yes  | exit 0 | -
//     | the synthetic repo (constructor + summarize)       |     |        |     |     |      |       |        |
// (3r) = 3 of them the real account e-mail. "ours" = ultron-context rows in system/init `plugins`. Account and org
// ids appear only in transcript metadata entries (session-owner, credential_org), never in the request copy.
// Findings: (a) a broken hooks module is SILENT: the CLI lists the plugin as loaded, reports no plugin_errors,
// the e-mail reaches the model and SdkDriver returns success (call 6; zero-call probes: a missing module or a
// malformed hooks.json gives error_count 1, a syntax error, a throwing register or a renamed event gives 0).
// (b) a session made before the fix keeps its context on resume, and the CLI re-emits its git status block (4).
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../../src/cli/main.js";
import type { ClassIR } from "../../../src/compiler/index.js";
import { SdkDriver, SessionManager } from "../../../src/session/index.js";
import { appendPrompt } from "../../../src/session/options.js";
import {
  CONTEXT_PLUGIN_DIR,
  CONTEXT_SWITCHES,
  missingPlugins,
  sessionEnv,
} from "../../../src/session/personal-context.js";
import { assertPlanAuthOn, effectiveChildEnv, PLAN_AUTH_VARS } from "../../../src/session/plan-guard.js";
import { buildExample, makeWorld, type World } from "../T30/helpers.js";
import { hookDecision } from "../T31/helpers.js";
import {
  type ContextBlock,
  type ContextInput,
  capture,
  deepFreeze,
  FACTS,
  loadPlugin,
  optionsOf,
  pluginEntries,
  REPO,
  runContextHooks,
  SYN,
  scanTranscript,
  sink,
  switchProblems,
  syntheticBlocks,
} from "./helpers.js";

const SWITCHES = Object.keys(CONTEXT_SWITCHES);
const SECRET = "ZZ-T40V-ENV-VALUE-7f3c";

let w: World;
let scratch: string;
beforeEach(() => {
  w = makeWorld();
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t40v ")));
});
afterEach(() => {
  vi.unstubAllEnvs();
  w.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

type Hook = ($: unknown, e: ContextInput, next: (e: ContextInput) => Promise<unknown>) => Promise<unknown>;

async function theHook(): Promise<Hook> {
  const p = await loadPlugin(CONTEXT_PLUGIN_DIR);
  expect(p.contextHooks.length, "one prompt.context hook").toBe(1);
  return p.contextHooks[0] as unknown as Hook;
}

async function helloOptions(output = true): Promise<{ o: Record<string, unknown>; ir: ClassIR }> {
  const built = await buildExample("examples/hello.ult");
  const ir = built.classes.Summarizer as ClassIR;
  return { o: optionsOf(w, built, ir, output ? ir.methods.summarize?.output : undefined), ir };
}

/** A copy of ultron's plugin in a scratch folder, optionally broken, for the packaged-copy cases. */
function pluginCopy(name: string, breakIt?: (dir: string) => void): string {
  const dir = join(scratch, name, "ultron-context");
  cpSync(CONTEXT_PLUGIN_DIR, dir, { recursive: true });
  breakIt?.(dir);
  return dir;
}

async function drive(driver: SdkDriver, options: Record<string, unknown>): Promise<void> {
  for await (const _e of driver.run({ key: "Summarizer.summarize", prompt: "p", options })) {
    // drain
  }
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

// ------------------------------------------------------------------ the fail-closed check (SdkDriver)

describe("T40 verify [missing] [toctou] SdkDriver refuses a session whose e-mail filter cannot work", () => {
  it("[missing] a packaged copy without the hooks module that hooks.json names: refused before query() (the e-mail would reach the model)", async () => {
    const { o } = await helloOptions();
    o.plugins = [{ type: "local", path: pluginCopy("nomodule", (d) => rmSync(join(d, "hooks", "register.ts"))) }];
    const cap = capture();
    let refused: unknown;
    await drive(new SdkDriver({ query: cap.query }), o).catch((e: unknown) => {
      refused = e;
    });
    expect(
      { refused: refused !== undefined, queryCalls: cap.sent.length },
      "hooks/register.ts is the file that drops the userEmail block; without it the CLI starts the session unfiltered (live: a module that does not load leaves the e-mail in the transcript and the session succeeds). missingPlugins checks only plugin.json and hooks.json",
    ).toEqual({ refused: true, queryCalls: 0 });
  });

  it("[missing] no manifest, no hooks.json, or no folder at all: each refused before query()", async () => {
    const { o } = await helloOptions();
    const cases = [
      pluginCopy("nomanifest", (d) => rmSync(join(d, ".claude-plugin", "plugin.json"))),
      pluginCopy("nohooks", (d) => rmSync(join(d, "hooks", "hooks.json"))),
      join(scratch, "not-there", "ultron-context"),
    ];
    for (const path of cases) {
      const cap = capture();
      await expect(
        drive(new SdkDriver({ query: cap.query }), { ...o, plugins: [{ type: "local", path }] }),
      ).rejects.toThrow(/plugin is missing/);
      expect(cap.sent, path).toEqual([]);
    }
  });

  it("[toctou] the folder was there when the options were built and is gone when the session starts: refused", async () => {
    const { o } = await helloOptions();
    const copy = pluginCopy("later");
    o.plugins = [{ type: "local", path: copy }];
    expect(missingPlugins(o), "present at build time").toEqual([]);
    rmSync(join(copy, ".claude-plugin"), { recursive: true });
    const cap = capture();
    await expect(drive(new SdkDriver({ query: cap.query }), o)).rejects.toThrow(/plugin is missing/);
    expect(cap.sent).toEqual([]);
  });

  it("[over-refusal] the shipped plugin: query() is reached once with the very options object (T06 pass-through)", async () => {
    const { o } = await helloOptions();
    const cap = capture();
    await drive(new SdkDriver({ query: cap.query }), o);
    expect(cap.sent.length).toBe(1);
    expect(cap.sent[0]).toBe(o);
    expect(missingPlugins(o)).toEqual([]);
    expect(pluginEntries(o)).toEqual([{ type: "local", path: CONTEXT_PLUGIN_DIR }]);
  });

  it("[consumer] the refusal names the folder, never an environment value", async () => {
    vi.stubEnv("ZZ_T40V_SECRET", SECRET);
    const { o } = await helloOptions();
    o.plugins = [{ type: "local", path: join(scratch, "gone") }];
    const msg = await drive(new SdkDriver({ query: capture().query }), o).then(
      () => "",
      (e: unknown) => String((e as Error).message),
    );
    expect(msg).toMatch(/plugin is missing/);
    expect(msg).not.toContain(SECRET);
  });
});

// ------------------------------------------------------------------ sessionEnv: win32 and POSIX name rules

describe("T40 verify [repeated] [wrong type] [indirection] sessionEnv under the child's name rules", () => {
  const folded = (env: Record<string, string>, name: string) =>
    Object.entries(env)
      .filter(([k]) => {
        const cut = k.indexOf("=", 1);
        return (cut === -1 ? k : k.slice(0, cut)).toUpperCase() === name;
      })
      .map(([k, v]) => [k, v]);

  it("[repeated] win32: lower-case and mixed-case switch names with falsy values leave exactly one entry per switch, '1'", () => {
    const env = sessionEnv(
      {
        claude_code_disable_auto_memory: "0",
        Claude_Code_Disable_Git_Instructions: "false",
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "",
        PATH: "C:\\bin",
      },
      "win32",
    );
    for (const n of SWITCHES) expect(folded(env, n), n).toEqual([[n, "1"]]);
    expect(env.PATH).toBe("C:\\bin");
  });

  it("[indirection] win32 and POSIX: a smuggled 'NAME=x' key cannot carry a value into a switch", () => {
    for (const platform of ["win32", "linux"] as const) {
      const env = sessionEnv(
        { "CLAUDE_CODE_DISABLE_AUTO_MEMORY=0": "x", "CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=": "" },
        platform,
      );
      for (const n of SWITCHES) expect(folded(env, n), `${platform} ${n}`).toEqual([[n, "1"]]);
    }
    const win = sessionEnv({ "claude_code_disable_auto_memory=0": "x" }, "win32");
    expect(folded(win, "CLAUDE_CODE_DISABLE_AUTO_MEMORY")).toEqual([["CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1"]]);
  });

  it("[over-refusal] POSIX: a lower-case name is another variable there and is kept; the real switch is still '1'", () => {
    const env = sessionEnv({ claude_code_disable_auto_memory: "0" }, "linux");
    expect(env.claude_code_disable_auto_memory).toBe("0");
    expect(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
  });

  it("[over-refusal] values with '=', '=C:'-style names, very long and unicode values, case-twins: all kept unchanged", () => {
    const long = "y".repeat(1_000_000);
    const uni = `a${String.fromCodePoint(0xe9)}${String.fromCodePoint(0x6f22)}${String.fromCodePoint(0x1f600)}b`;
    const parent = {
      "=C:": "C:\\work",
      OPTS: "a=b=c",
      LONG: long,
      UNI: uni,
      Path: "C:\\one",
      PATH: "C:\\two",
      HOMEPATH: "\\Users\\ZZ T40V User",
    };
    for (const platform of ["win32", "linux"] as const) {
      const env = sessionEnv(parent, platform);
      for (const [k, v] of Object.entries(parent)) expect(env[k], `${platform} ${k}`).toBe(v);
      expect(Object.keys(env).length, `${platform}: nothing but the switches added`).toBe(
        Object.keys(parent).length + SWITCHES.length,
      );
    }
  });

  it("[wrong type] a non-string value is passed as the child reads it; undefined is dropped; '__proto__' stays data", () => {
    const parent = JSON.parse('{"__proto__":"zz-proto","N":"1"}') as Record<string, string | undefined>;
    (parent as Record<string, unknown>).NUM = 5;
    parent.GONE = undefined;
    const env = sessionEnv(parent, "linux");
    expect(Object.getPrototypeOf(env)).toBe(null);
    expect(Object.hasOwn(env, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(env, "__proto__")?.value).toBe("zz-proto");
    expect(env.NUM).toBe("5");
    expect(Object.hasOwn(env, "GONE")).toBe(false);
    expect(Object.values(env).every((v) => typeof v === "string")).toBe(true);
  });

  it("[repeated] two calls give two independent objects; a frozen parent is never mutated; the switches come last", () => {
    const parent = Object.freeze({ A: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" });
    const a = sessionEnv(parent, "win32");
    const b = sessionEnv(parent, "win32");
    expect(a).not.toBe(b);
    a.A = "changed";
    expect(b.A).toBe("1");
    expect(parent.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("0");
    expect(Object.keys(b).slice(-SWITCHES.length)).toEqual(SWITCHES);
  });

  it("[toctou] options.env is a snapshot: a parent change after buildOptions cannot turn a source back on", async () => {
    const { o } = await helloOptions();
    vi.stubEnv("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "0");
    vi.stubEnv("CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS", "0");
    expect(switchProblems(o)).toEqual([]);
  });
});

// ------------------------------------------------------------------ the Max-plan guard's view of the environment

describe("T40 verify [consumer] [toctou] the Max-plan guard sees the same environment as before the fix", () => {
  it("[consumer] same variable names and values as with no options.env, except the two switches", async () => {
    vi.stubEnv("ZZ_T40V_PARENT", "kept");
    vi.stubEnv("CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS", "0");
    const { o } = await helloOptions();
    const before = effectiveChildEnv(undefined, process.platform);
    const after = effectiveChildEnv(o.env, process.platform);
    const fold = (n: string) => (process.platform === "win32" ? n.toUpperCase() : n);
    const sw = new Set(SWITCHES.map(fold));
    const added = [...after.keys()].filter((k) => !before.has(k) && !sw.has(k));
    const hidden = [...before.keys()].filter((k) => !after.has(k));
    const changed = [...before.keys()].filter(
      (k) => !sw.has(k) && JSON.stringify([...new Set(before.get(k))]) !== JSON.stringify([...new Set(after.get(k))]),
    );
    expect({ added, hidden, changed }).toEqual({ added: [], hidden: [], changed: [] });
  });

  it("[consumer] ANTHROPIC_API_KEY in the parent: SdkDriver refuses, query() never reached, the value never printed", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", SECRET);
    const { o } = await helloOptions();
    expect((o.env as Record<string, string>).ANTHROPIC_API_KEY, "the env copy keeps it (nothing hidden)").toBe(SECRET);
    const cap = capture();
    const msg = await drive(new SdkDriver({ query: cap.query }), o).then(
      () => "",
      (e: unknown) => String((e as Error).message),
    );
    expect(msg).toMatch(/ANTHROPIC_API_KEY/);
    expect(msg).not.toContain(SECRET);
    expect(cap.sent).toEqual([]);
  });

  it("[toctou] the key was set when the options were built and unset before the run: still refused (the child would get the copy)", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", SECRET);
    const { o } = await helloOptions();
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
    const cap = capture();
    await expect(drive(new SdkDriver({ query: cap.query }), o)).rejects.toThrow(/ANTHROPIC_API_KEY/);
    expect(cap.sent).toEqual([]);
  });

  it("[repeated] win32: the key in lower case in the parent is refused too", async () => {
    if (process.platform !== "win32") return;
    vi.stubEnv("anthropic_api_key", SECRET);
    const { o } = await helloOptions();
    const cap = capture();
    await expect(drive(new SdkDriver({ query: cap.query }), o)).rejects.toThrow(/ANTHROPIC_API_KEY/);
    expect(cap.sent).toEqual([]);
  });

  it("[over-refusal] switches already '0', 'false' or '' in the parent: the guard passes, the child gets '1'", async () => {
    for (const v of ["0", "false", ""]) {
      vi.stubEnv("CLAUDE_CODE_DISABLE_AUTO_MEMORY", v);
      vi.stubEnv("CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS", v);
      const { o } = await helloOptions();
      expect(() => assertPlanAuthOn(process.platform, { env: o.env }), JSON.stringify(v)).not.toThrow();
      expect(switchProblems(o), JSON.stringify(v)).toEqual([]);
      const cap = capture();
      await drive(new SdkDriver({ query: cap.query }), o);
      expect(cap.sent.length).toBe(1);
    }
  });

  it("[over-refusal] --allow-api-key: the session runs and the child keeps the key unchanged (the user opted in)", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", SECRET);
    const { o } = await helloOptions();
    const cap = capture();
    await drive(new SdkDriver({ query: cap.query, allowApiKey: true }), o);
    expect(cap.sent.length).toBe(1);
    for (const n of PLAN_AUTH_VARS) expect((o.env as Record<string, unknown>)[n], n).toBe(process.env[n]);
    expect(switchProblems(o)).toEqual([]);
  });
});

// ------------------------------------------------------------------ nothing prints the environment

describe("T40 verify [consumer] no log, journal, run record or output carries the child environment", () => {
  async function runHello(env: Record<string, string>): Promise<{ code: number; text: string; files: string[] }> {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const root = join(w.root, "proj");
    mkdirSync(join(root, "examples"), { recursive: true });
    writeFileSync(join(root, "examples", "hello.ult"), readFileSync(join(REPO, "examples", "hello.ult"), "utf8"));
    const md = join(root, "notes.md");
    writeFileSync(md, "# Notes\nZZ-T40V notes.\n", "utf8");
    const cap = capture();
    const out = sink();
    const err = sink();
    const stdin = new PassThrough();
    stdin.end();
    const code = await main(
      ["run", "examples/hello.ult", "--arg", `file=${pathToFileURL(md).href}`],
      { stdout: out, stderr: err, stdin, cwd: root, env: { ...process.env } },
      { sdkDriver: (x) => new SdkDriver({ ...x, query: cap.query }) },
    );
    const files = filesUnder(root).filter((f) => !f.endsWith("notes.md") && !f.endsWith(".ult"));
    return { code, text: `${out.text()}\n${err.text()}`, files };
  }

  it("[consumer] a successful run: the secret value is in no output line and no file the run wrote", async () => {
    const r = await runHello({ ZZ_T40V_SECRET: SECRET });
    expect(r.code, r.text).toBe(0);
    expect(r.text).not.toContain(SECRET);
    expect(r.files.length, "the run wrote its records").toBeGreaterThan(0);
    const leaking = r.files.filter((f) => readFileSync(f, "utf8").includes(SECRET));
    expect(leaking).toEqual([]);
  }, 30_000);

  it("[consumer] a run refused by the Max-plan guard: names the variable, never its value, in output or files", async () => {
    const r = await runHello({ ANTHROPIC_API_KEY: SECRET });
    expect(r.code, r.text).not.toBe(0);
    expect(r.text).toMatch(/ANTHROPIC_API_KEY/);
    expect(r.text).not.toContain(SECRET);
    expect(r.files.filter((f) => readFileSync(f, "utf8").includes(SECRET))).toEqual([]);
  }, 30_000);
});

// ------------------------------------------------------------------ the prompt.context hook, exercised directly

describe("T40 verify [nested] [wrong type] [missing] [repeated] the prompt.context hook on its own", () => {
  const below =
    (calls: ContextInput[], answer?: (e: ContextInput) => unknown) =>
    async (e: ContextInput): Promise<unknown> => {
      calls.push(e);
      return answer ? answer(e) : { blocks: e.blocks };
    };

  it("[consumer] the module imports nothing and registers exactly one event, prompt.context (no tool.* hook)", async () => {
    const src = readFileSync(join(CONTEXT_PLUGIN_DIR, "hooks", "register.ts"), "utf8");
    expect(src).not.toMatch(/^\s*import\s/m);
    expect(src).not.toMatch(/\brequire\s*\(|\bprocess\.|\bawait import\(/);
    const p = await loadPlugin(CONTEXT_PLUGIN_DIR);
    expect(p.events).toEqual(["prompt.context"]);
    expect(p.manifest.name).toBe("ultron-context");
  });

  it("[wrong type] a deep-frozen input with nested values: no throw, input unchanged, a new answer object", async () => {
    const hook = await theHook();
    const input = deepFreeze({
      blocks: [
        ...syntheticBlocks(),
        { name: "attachedProject", text: "ZZ-T40V-PROJECT", meta: { deep: [1, { x: 2 }] } },
      ],
      instructionFiles: [{ path: "C:/zz/CLAUDE.md", content: "" }],
    } as ContextInput);
    const snap = JSON.stringify(input);
    const calls: ContextInput[] = [];
    const r = (await hook({}, input, below(calls))) as ContextInput;
    expect(JSON.stringify(input)).toBe(snap);
    expect(r).not.toBe(input);
    expect(r.blocks.map((b) => b.name)).toEqual(["currentDate", "attachedProject"]);
    expect(calls.length, "next called once").toBe(1);
    expect(calls[0]?.instructionFiles, "other fields reach the layers below").toEqual(input.instructionFiles);
  });

  it("[nested] a block that only MENTIONS userEmail (in its text or a nested field) is not the e-mail block: kept as is", async () => {
    const hook = await theHook();
    const inner = {
      name: "attachedProject",
      text: '{"name":"userEmail","text":"ZZ"}',
      children: [{ name: "userEmail" }],
    };
    const r = (await hook({}, { blocks: [inner as ContextBlock, ...syntheticBlocks()] }, below([]))) as ContextInput;
    expect(r.blocks).toEqual([inner, { name: "currentDate", text: SYN.date }]);
  });

  it("[repeated] userEmail sent twice and added again by a lower layer: none reaches the answer; order kept", async () => {
    const hook = await theHook();
    const blocks = [
      { name: "userEmail", text: "a" },
      { name: "currentDate", text: SYN.date },
      { name: "userEmail", text: "b" },
      { name: "attachedProject", text: "p" },
    ];
    const calls: ContextInput[] = [];
    const r = (await hook(
      {},
      { blocks },
      below(calls, (e) => ({ blocks: [{ name: "userEmail", text: SYN.email }, ...e.blocks], extra: 1 })),
    )) as ContextInput & { extra?: number };
    expect(calls[0]?.blocks.map((b) => b.name)).toEqual(["currentDate", "attachedProject"]);
    expect(r.blocks.map((b) => b.name)).toEqual(["currentDate", "attachedProject"]);
    expect(r.extra, "the answer's other fields pass through").toBe(1);
  });

  it("[missing] empty list, no blocks key, a lower layer that answers nothing: no throw, never an e-mail", async () => {
    const hook = await theHook();
    const calls: ContextInput[] = [];
    expect(((await hook({}, { blocks: [] }, below(calls))) as ContextInput).blocks).toEqual([]);
    expect(calls[0]?.blocks).toEqual([]);
    const noKey = (await hook({}, {} as ContextInput, below([]))) as ContextInput;
    expect(Array.isArray(noKey.blocks)).toBe(true);
    const nothing = (await hook({}, { blocks: syntheticBlocks() }, async () => undefined)) as ContextInput;
    expect(nothing.blocks).toEqual([]);
  });

  it("[wrong type] junk entries (null, numbers, strings, a nameless object) do not make the hook throw or keep the e-mail", async () => {
    const hook = await theHook();
    const blocks = [null, 5, "userEmail", { text: "x" }, ...syntheticBlocks()] as unknown as ContextBlock[];
    const r = (await hook({}, { blocks }, below([]))) as ContextInput;
    expect(JSON.stringify(r.blocks)).not.toContain(SYN.email);
    expect(r.blocks.some((b) => (b as ContextBlock | null)?.name === "currentDate")).toBe(true);
  });

  it("[nested] unicode texts are kept byte-exact; only the userEmail block goes", async () => {
    const hook = await theHook();
    const text = ["x", 0xe9, 0x6f22, 0x1f600, 0x5d0].map((c) => (typeof c === "number" ? String.fromCodePoint(c) : c));
    const blocks = [
      { name: "currentDate", text: text.join("") },
      { name: "userEmail", text: `${text.join("")} ${SYN.email}` },
    ];
    const r = (await hook({}, { blocks }, below([]))) as ContextInput;
    expect(r.blocks).toEqual([blocks[0]]);
  });

  it("[repeated] a huge context (20,000 blocks, every tenth an e-mail block): all e-mail blocks gone, order kept, fast", async () => {
    const hook = await theHook();
    const blocks = Array.from({ length: 20_000 }, (_, i) =>
      i % 10 === 0 ? { name: "userEmail", text: SYN.email } : { name: `b${i}`, text: "t".repeat(50) },
    );
    const t = Date.now();
    const r = (await hook({}, { blocks }, below([]))) as ContextInput;
    expect(Date.now() - t).toBeLessThan(2_000);
    expect(r.blocks.length).toBe(18_000);
    expect(r.blocks.map((b) => b.name)).toEqual(blocks.filter((b) => b.name !== "userEmail").map((b) => b.name));
  });

  it("[consumer] through the engine chain (frozen input, as the CLI sends it): the model's context has date, not e-mail", async () => {
    const p = await loadPlugin(CONTEXT_PLUGIN_DIR);
    const r = await runContextHooks([p], { blocks: syntheticBlocks() });
    const text = JSON.stringify(r);
    expect(scanTranscript(text).email).toBe(0);
    expect(text).toContain(SYN.date);
  });
});

// ------------------------------------------------------------------ SessionManager + the real SdkDriver

describe("T40 verify [consumer] [repeated] SessionManager with the real SdkDriver and a fake query()", () => {
  it("[repeated] constructor then two method calls on one object: one plugin entry and the same switches every time", async () => {
    const built = await buildExample("examples/hello.ult");
    const cap = capture();
    const manager = new SessionManager({
      driver: new SdkDriver({ query: cap.query }),
      classes: built.classes,
      schemas: built.schemas,
      projectRoot: w.root,
      workspaceRoot: w.workspace,
      facts: FACTS,
    });
    const dir = w.objectDir("Summarizer", "s1");
    writeFileSync(join(dir, "object.json"), `${JSON.stringify({ class: "Summarizer", args: { tone: "plain" } })}\n`);
    const path = pathToFileURL(join(w.root, "n.md")).href;
    await manager.call({ objectDir: dir, className: "Summarizer", method: "init", args: { tone: "plain" } });
    const a = await manager.call({ objectDir: dir, className: "Summarizer", method: "summarize", args: { path } });
    const b = await manager.call({ objectDir: dir, className: "Summarizer", method: "summarize", args: { path } });
    expect(a, "the structured answer still arrives").toBeDefined();
    expect(b).toBeDefined();
    expect(cap.sent.length).toBe(3);
    // (Resumed sessions are covered by no-personal-context.test.ts's fixture run and by live calls 3 and 4.)
    for (const [i, o] of cap.sent.entries()) {
      expect(switchProblems(o), `call ${i}`).toEqual([]);
      expect(pluginEntries(o), `call ${i}: one entry, never accumulated`).toEqual([
        { type: "local", path: CONTEXT_PLUGIN_DIR },
      ]);
    }
    const envs = cap.sent.map((o) => o.env);
    expect(new Set(envs).size, "a fresh env object per call").toBe(3);
  });
});

// ------------------------------------------------------------------ over-refusal: nothing else changed

describe("T40 verify [over-refusal] the rest of the session is as before", () => {
  it("[over-refusal] preset + append (facts block with today's date and model ids), settingSources [], cwd, guard decisions", async () => {
    const { o, ir } = await helloOptions();
    expect(o.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: appendPrompt(ir, FACTS) });
    const append = String((o.systemPrompt as { append: string }).append);
    expect(append).toContain(`Today's date: ${FACTS.date}`);
    expect(append).toContain(FACTS.models.haiku);
    expect(o.settingSources).toEqual([]);
    expect(o.settings, "no settings object added").toBeUndefined();
    const objectDir = w.objectDir("Summarizer", "o1");
    expect(o.cwd).toBe(objectDir);
    expect(await hookDecision({ options: o, objectDir }, "StructuredOutput", { title: "t" })).toBe("allow");
    expect(await hookDecision({ options: o, objectDir }, "PowerShell", { command: "dir" })).toBe("deny");
    expect(await hookDecision({ options: o, objectDir }, "Write", { file_path: join(REPO, "zz.md") })).toBe("deny");
  });

  it("[over-refusal] the plugin folder lives inside std/ and is not under the cwd or ~/.claude", () => {
    expect(CONTEXT_PLUGIN_DIR).toBe(resolve(REPO, "std", "plugins", "ultron-context"));
    expect(CONTEXT_PLUGIN_DIR.toLowerCase()).not.toContain(`${join(".claude", "plugins")}`.toLowerCase());
  });
});
