// T40 developer unit tests: agent sessions carry no personal context (sdlc/v0/tasks/T40/plan.md).
// The env merge (switches forced to "1", every other parent key kept), the plugin path and files, the
// prompt.context hook on synthetic context blocks, the buildOptions wiring and the SdkDriver presence check.
// Offline: nothing spawns the CLI. Every personal value here is synthetic (zz-t40-unit markers).
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_STD_DIR } from "../../src/checker/index.js";
import type { ClassIR } from "../../src/compiler/index.js";
import {
  assertPluginsPresent,
  CONTEXT_PLUGIN_DIR,
  CONTEXT_SWITCHES,
  contextPlugins,
  missingPlugins,
  sessionEnv,
} from "../../src/session/personal-context.js";
import { SdkDriver } from "../../src/session/sdk-driver.js";
import {
  DROPPED_BLOCKS,
  dropPersonalContext,
  register,
  withoutPersonalBlocks,
} from "../../std/plugins/ultron-context/hooks/register.js";
import { buildExample, makeWorld, REPO, type World } from "../acceptance/T30/helpers.js";
import { capture, optionsOf } from "../acceptance/T40/helpers.js";

const SW = Object.keys(CONTEXT_SWITCHES);
const MEM = "CLAUDE_CODE_DISABLE_AUTO_MEMORY";
const GIT = "CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS";
const EMAIL = "zz-t40-unit@example.invalid";

type Block = { name: string; text: string };
const sample = (): Block[] => [
  { name: "userEmail", text: `The user's email address is ${EMAIL}.` },
  { name: "attachedProject", text: "zz project" },
  { name: "currentDate", text: "Today's date is 2031-01-02." },
];

function deepFreeze<T>(v: T): T {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v as Record<string, unknown>)) deepFreeze(x);
  }
  return v;
}

const inside = (dir: string, p: string) => {
  const fold = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
  const rel = relative(fold(dir), fold(p));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

// ------------------------------------------------------------------ the env merge

describe("T40 sessionEnv: the parent env with the context switches forced on", () => {
  it("both switches are the string '1', on win32 and on linux", () => {
    expect(CONTEXT_SWITCHES).toEqual({ [MEM]: "1", [GIT]: "1" });
    for (const platform of ["win32", "linux", "darwin"] as const) {
      const env = sessionEnv({ PATH: "/bin" }, platform);
      expect(env[MEM], platform).toBe("1");
      expect(env[GIT], platform).toBe("1");
    }
  });

  it("an inherited 'on' value ('0', 'false', '', ' ') never survives", () => {
    for (const v of ["0", "false", "", " ", "no", "1"]) {
      const env = sessionEnv({ [MEM]: v, [GIT]: v }, "linux");
      expect([env[MEM], env[GIT]], JSON.stringify(v)).toEqual(["1", "1"]);
    }
  });

  it("win32: every casing of a switch name is dropped, one entry per switch is left", () => {
    const env = sessionEnv(
      { claude_code_disable_auto_memory: "0", Claude_Code_Disable_Git_Instructions: "false", Path: "C:\\x" },
      "win32",
    );
    for (const n of SW) {
      const entries = Object.keys(env).filter((k) => k.toUpperCase() === n);
      expect(entries, n).toEqual([n]);
      expect(env[n]).toBe("1");
    }
    expect(env.Path).toBe("C:\\x");
  });

  it("linux: another casing is a different variable the CLI never reads, so it is kept", () => {
    const env = sessionEnv({ claude_code_disable_auto_memory: "0" }, "linux");
    expect(env.claude_code_disable_auto_memory).toBe("0");
    expect(env[MEM]).toBe("1");
  });

  it("a key holding '=' is read by the child under the name before it: a switch smuggled that way is dropped", () => {
    const env = sessionEnv({ [`${MEM}=0`]: "x", "=C:": "C:\\here", "A=B": "c" }, "win32");
    expect(Object.keys(env)).not.toContain(`${MEM}=0`);
    expect(env["=C:"], "a Windows drive key (= at index 0) is kept").toBe("C:\\here");
    expect(env["A=B"], "other keys with '=' are kept").toBe("c");
    expect(env[MEM]).toBe("1");
  });

  it("every other parent key is kept with its value (PATH, a home with spaces, the plan login); undefined is skipped", () => {
    const parent: Record<string, string | undefined> = {
      PATH: "C:\\Program Files\\nodejs;C:\\Users\\Zz Unit\\bin",
      HOME: "/home/zz unit",
      USERPROFILE: "C:\\Users\\Zz Unit",
      CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
      ZZ_EMPTY: "",
      ZZ_GONE: undefined,
    };
    const env = sessionEnv(parent, "win32");
    const { ZZ_GONE: _gone, ...defined } = parent;
    expect(env).toEqual({ ...defined, [MEM]: "1", [GIT]: "1" });
    expect(Object.keys(env)).not.toContain("ZZ_GONE");
  });

  it("adds no billing or login variable, and passes the ones the parent has through unchanged", () => {
    expect(Object.keys(sessionEnv({}, "win32")).sort()).toEqual([...SW].sort());
    const env = sessionEnv({ ANTHROPIC_API_KEY: "zz-not-a-key", CLAUDE_CODE_OAUTH_TOKEN: "zz-tok" }, "linux");
    expect(env.ANTHROPIC_API_KEY).toBe("zz-not-a-key");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("zz-tok");
  });

  it("a frozen parent is not mutated; the result is a new object each call", () => {
    const parent = Object.freeze({ [MEM]: "0", PATH: "/bin" });
    const a = sessionEnv(parent, "linux");
    const b = sessionEnv(parent, "linux");
    expect(parent[MEM]).toBe("0");
    expect(a).not.toBe(b);
    a.PATH = "changed";
    expect(b.PATH).toBe("/bin");
  });

  it("a parent key named __proto__ is kept as data, never as a prototype", () => {
    const parent = JSON.parse('{"__proto__":"zz","PATH":"/bin"}') as Record<string, string>;
    const env = sessionEnv(parent, "linux");
    expect(Object.hasOwn(env, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(env, "__proto__")?.value).toBe("zz");
    expect(Object.getPrototypeOf(env)).toBe(null);
  });

  it("every value is a string", () => {
    const env = sessionEnv({ A: "1", B: "two" }, "linux");
    expect(Object.values(env).every((v) => typeof v === "string")).toBe(true);
  });

  it("defaults to process.env and the host platform", () => {
    vi.stubEnv("ZZ_T40_UNIT_PARENT", "kept");
    vi.stubEnv(MEM, "0");
    const env = sessionEnv();
    expect(env.ZZ_T40_UNIT_PARENT).toBe("kept");
    expect(env[MEM]).toBe("1");
    vi.unstubAllEnvs();
  });
});

// ------------------------------------------------------------------ the plugin folder

describe("T40 the ultron-context plugin folder", () => {
  it("CONTEXT_PLUGIN_DIR is absolute, inside the package, outside ~/.claude and not resolved from the cwd", () => {
    expect(isAbsolute(CONTEXT_PLUGIN_DIR)).toBe(true);
    expect(resolve(CONTEXT_PLUGIN_DIR)).toBe(CONTEXT_PLUGIN_DIR);
    expect(inside(REPO, CONTEXT_PLUGIN_DIR)).toBe(true);
    // Inside std/, which ships next to dist/ in every copy (T29), so no new location read is needed (T31 verify3).
    expect(relative(REPO, CONTEXT_PLUGIN_DIR).split(/[\\/]/)).toEqual(["std", "plugins", "ultron-context"]);
    expect(CONTEXT_PLUGIN_DIR).toBe(resolve(DEFAULT_STD_DIR, "plugins", "ultron-context"));
    expect(inside(join(homedir(), ".claude"), CONTEXT_PLUGIN_DIR)).toBe(false);
    const cwd = process.cwd();
    const tmp = mkdtempSync(join(tmpdir(), "zz t40 cwd "));
    try {
      process.chdir(tmp);
      expect(contextPlugins()).toEqual([{ type: "local", path: CONTEXT_PLUGIN_DIR }]);
    } finally {
      process.chdir(cwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("holds the manifest, hooks.json with one module, and that module", () => {
    const manifest = JSON.parse(readFileSync(join(CONTEXT_PLUGIN_DIR, ".claude-plugin", "plugin.json"), "utf8"));
    expect(manifest.name).toBe("ultron-context");
    expect(typeof manifest.version).toBe("string");
    const hooks = JSON.parse(readFileSync(join(CONTEXT_PLUGIN_DIR, "hooks", "hooks.json"), "utf8"));
    expect(hooks).toEqual({ modules: ["./register.ts"] });
    expect(existsSync(join(CONTEXT_PLUGIN_DIR, "hooks", "register.ts"))).toBe(true);
  });

  it("the hooks module imports nothing (the CLI's hooks modules have no Node)", () => {
    const text = readFileSync(join(CONTEXT_PLUGIN_DIR, "hooks", "register.ts"), "utf8");
    expect(text).not.toMatch(/^\s*import\s/m);
    expect(text).not.toMatch(/\brequire\(|\bimport\(/);
  });

  it("missingPlugins / assertPluginsPresent: the shipped folder passes, a missing or empty folder is named", () => {
    expect(missingPlugins({ plugins: contextPlugins() })).toEqual([]);
    expect(() => assertPluginsPresent({ plugins: contextPlugins() })).not.toThrow();
    expect(missingPlugins({})).toEqual([]);
    const empty = mkdtempSync(join(tmpdir(), "zz t40 plugin "));
    try {
      const gone = join(empty, "nope");
      expect(
        missingPlugins({
          plugins: [
            { type: "local", path: gone },
            { type: "local", path: empty },
          ],
        }),
      ).toEqual([gone, empty]);
      expect(() => assertPluginsPresent({ plugins: [{ type: "local", path: empty }] })).toThrow(/plugin/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

// ------------------------------------------------------------------ the prompt.context hook

describe("T40 the prompt.context hook drops userEmail and keeps the rest", () => {
  const engineNext = async (e: { blocks: readonly Block[] }) => ({ blocks: e.blocks });

  it("register adds exactly one hook, for prompt.context, and no tool.* hook", () => {
    const seen: string[] = [];
    const hooks: unknown[] = [];
    register(((event: string, hook: unknown) => {
      seen.push(event);
      hooks.push(hook);
    }) as never);
    expect(seen).toEqual(["prompt.context"]);
    expect(hooks).toEqual([dropPersonalContext]);
    expect(DROPPED_BLOCKS).toEqual(["userEmail"]);
  });

  it("a frozen sample: userEmail gone, attachedProject and currentDate kept in order, input unchanged", async () => {
    const input = deepFreeze({ blocks: sample() });
    const r = await dropPersonalContext({}, input, engineNext);
    expect(r.blocks.map((b) => b.name)).toEqual(["attachedProject", "currentDate"]);
    expect(JSON.stringify(r)).not.toContain(EMAIL);
    expect(input.blocks.map((b) => b.name)).toEqual(["userEmail", "attachedProject", "currentDate"]);
  });

  it("the layers below never see the block, and a block they add back is dropped too", async () => {
    const seenBelow: string[][] = [];
    const r = await dropPersonalContext({}, deepFreeze({ blocks: sample() }), async (e) => {
      seenBelow.push(e.blocks.map((b) => b.name));
      return { blocks: [...e.blocks, { name: "userEmail", text: EMAIL }] };
    });
    expect(seenBelow).toEqual([["attachedProject", "currentDate"]]);
    expect(r.blocks.map((b) => b.name)).toEqual(["attachedProject", "currentDate"]);
  });

  it("two userEmail blocks are both dropped; instructionFiles and other fields pass through", async () => {
    const files = [{ path: "zz/CLAUDE.md", content: "zz" }];
    const input = deepFreeze({ blocks: [...sample(), { name: "userEmail", text: EMAIL }], instructionFiles: files });
    let below: unknown;
    const r = await dropPersonalContext({}, input, async (e) => {
      below = e;
      return { blocks: e.blocks, instructionFiles: e.instructionFiles };
    });
    expect(r.blocks.filter((b) => b.name === "userEmail")).toEqual([]);
    expect(r.instructionFiles).toEqual(files);
    expect((below as { instructionFiles?: unknown }).instructionFiles).toEqual(files);
  });

  it("an empty list stays empty; a context without userEmail passes through equal", async () => {
    expect((await dropPersonalContext({}, deepFreeze({ blocks: [] }), engineNext)).blocks).toEqual([]);
    const date = [{ name: "currentDate", text: "d" }];
    expect((await dropPersonalContext({}, deepFreeze({ blocks: date }), engineNext)).blocks).toEqual(date);
  });

  it("blocks that are not an array count as empty (fail closed), also in the answer from below", async () => {
    expect(withoutPersonalBlocks(undefined as never)).toEqual([]);
    expect(withoutPersonalBlocks("userEmail" as never)).toEqual([]);
    const r = await dropPersonalContext({}, { blocks: null as never }, async () => ({ blocks: null as never }));
    expect(r.blocks).toEqual([]);
  });

  it("only the exact name userEmail is dropped (other names, case variants of other blocks stay)", () => {
    const blocks = [
      { name: "currentDate", text: "d" },
      { name: "userEmailNote", text: "kept" },
    ];
    expect(withoutPersonalBlocks(blocks)).toEqual(blocks);
  });
});

// ------------------------------------------------------------------ buildOptions and SdkDriver

describe("T40 buildOptions and SdkDriver wiring", () => {
  let w: World;
  beforeEach(() => {
    w = makeWorld();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    w.cleanup();
  });

  it("methods, constructors and resumes get env switches and the one plugin; the env is a fresh copy each call", async () => {
    vi.stubEnv(MEM, "false");
    const built = await buildExample("examples/hello.ult");
    const ir = built.classes.Summarizer as ClassIR;
    const all = [
      optionsOf(w, built, ir, ir.methods.summarize?.output),
      optionsOf(w, built, ir, undefined),
      optionsOf(w, built, ir, ir.methods.summarize?.output, { resume: "s1", iteration: [1] }),
    ];
    for (const o of all) {
      const env = o.env as Record<string, string>;
      expect([env[MEM], env[GIT]]).toEqual(["1", "1"]);
      expect(o.plugins).toEqual([{ type: "local", path: CONTEXT_PLUGIN_DIR }]);
      expect(o.settings, "no settings object").toBeUndefined();
    }
    expect(all[0]?.env).not.toBe(all[1]?.env);
  });

  it("SdkDriver refuses a session whose plugin folder is missing, before query()", async () => {
    const cap = capture();
    const driver = new SdkDriver({ query: cap.query });
    const tmp = mkdtempSync(join(tmpdir(), "zz t40 driver "));
    try {
      const run = async () => {
        for await (const _ of driver.run({
          key: "X.y",
          prompt: "p",
          options: { cwd: tmp, plugins: [{ type: "local", path: join(tmp, "gone") }] },
        }))
          void _;
      };
      await expect(run()).rejects.toThrow(/plugin/);
      expect(cap.sent).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("SdkDriver passes options with the shipped plugin through unchanged", async () => {
    const cap = capture();
    const driver = new SdkDriver({ query: cap.query });
    const options = { cwd: w.root, plugins: contextPlugins(), env: sessionEnv() };
    for await (const _ of driver.run({ key: "X.y", prompt: "p", options })) void _;
    expect(cap.sent).toEqual([options]);
  });
});
