// T40 tester round 2 VERIFY (independent tester, never the developer). Attacks round 2 (40f8beb): the derived plugin
// file check (inspectPlugin), the start-up message check (pluginLoadProblem in SdkDriver) and the hook that cannot
// fail open (register.ts). Offline: no test here spawns the CLI or calls a model. Every personal value is SYNTHETIC.
//
// LIVE CHECK (2026-11-27, 8 calls, plan login, no API key, SDK 0.3.331; bundled CLI 2.1.331 unless noted; ultron's
// own buildOptions + SdkDriver from dist; haiku, 1 turn; synthetic git repo per call: commit ZZ-T40V2-GIT-MARKER, a
// dirty file, synthetic local git user, synthetic auto-memory planted for the repo root and the object folder).
// Every transcript scanned with helpers.ts scanTranscript plus the real account e-mail compared inside the scanner
// (counts only, nothing printed); all session, memory and temp folders the calls made were deleted afterwards.
//   # | call                                                   | refused | mem | e-mail (real) | git | cwd/facts/date
//   1 | shipped plugin, fresh session                          | no      |  0  | 9 (3)         |  0  | yes
//   2 | resume of 1, PATH CLI 2.1.332, + 8 copies at odd paths | no      | new part: 0 / 0 / 0           | -
//   3 | copy at folder != manifest name, module removed after  | no      |  0  | 9 (3)         |  0  | yes
//     | check 1 (CLI error "<folder>@inline", path-not-found)  |         |     |               |     |
//   4 | same, folder == manifest name ("ultron-context@inline")| YES     |  0  | 9 (3)         |  0  | yes
//   5 | copy whose hook throws, `.catch` at the call site      | no      |  0  | 0 (0)         |  0  | yes
//   6 | real `ultron run examples/hello.ult` from the repo     | exit 0  |  0  | 9 (3)         |  0  | yes
//   7 | real run, project + ultron copy under "sp ace e-acute CJK" | exit 0 | 0 | 9 (3)         |  0  | yes
//   8 | copy with ROUND 1's register.ts (contrast)             | no      |  0  | 0 (0)         |  0  | yes
// Findings. (a) BOTH CLIs refuse to load the shipped hooks module: the debug log says "hooks module did not load:
// ... register.ts, compiled line 40 `const registration = on("prompt.context", dropPersonalContext);`: the value of
// on("prompt.context") is kept (assigned, passed, read, or returned from a nested function); it takes .catch(handler)
// where it is called and nothing else". `claude plugin validate std/plugins/ultron-context` fails with the same error
// on 2.1.331 and 2.1.332 (round 1's module validates). The init message still lists the plugin with no
// plugin_errors, so neither check sees it, and the account e-mail reaches the model in every round 2 session
// (calls 1, 6, 7). (b) The canonical spelling `on(...).catch(handler)` loads, and its `.catch` answer
// `{ blocks: [] }` stands when the hook throws ("hook failed closed ... its .catch answered", call 5). (c) The abort
// race: in call 4 the host read the init message at +506 ms and closed the query and aborted at once; the CLI's
// debug log shows BOTH /v1/messages requests (source=sdk and source=generate_session_title) dispatched 83 ms LATER,
// and the transcript holds the user turn with the e-mail and the model's answer. The init-message refusal stops
// ultron's run; it does not stop the first request. (d) The CLI tags an inline load error `<folder name>@inline`
// with no path (call 3): a plugin whose folder name differs from its manifest name is not matched.
// (e) Folder matching: the CLI reports every --plugin-dir spelling as given (8.3 short name, `\\?\`, UNC
// `\\localhost\C$`, lower-case drive, mixed slashes, a trailing separator stripped, a junction above the plugin,
// spaces and non-ASCII): all matched, no over-refusal (call 2). Every init message carried `plugins`.
import {
  cpSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CONTEXT_PLUGIN_DIR,
  contextPlugins,
  inspectPlugin,
  pluginLoadProblem,
} from "../../../src/session/personal-context.js";
import { SdkDriver } from "../../../src/session/sdk-driver.js";
import { type ContextBlock, type ContextInput, loadPlugin, runContextHooks, SYN, scanTranscript } from "./helpers.js";

const NAME = "ultron-context";
const MODULE = join(CONTEXT_PLUGIN_DIR, "hooks", "register.ts");

let scratch: string;
beforeEach(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t40v2 ")));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** A hand copy (Node 22's cpSync mangles non-ASCII folder names on Windows, measured). */
function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (e.isDirectory()) copyTree(join(from, e.name), join(to, e.name));
    else writeFileSync(join(to, e.name), readFileSync(join(from, e.name)));
  }
}

function pluginCopy(sub: string, change?: (dir: string) => void, folder = NAME): string {
  const dir = join(scratch, sub, folder);
  copyTree(CONTEXT_PLUGIN_DIR, dir);
  change?.(dir);
  return dir;
}

const hooksOf = (d: string) => join(d, "hooks", "hooks.json");
const setModules = (d: string, list: unknown) => writeFileSync(hooksOf(d), JSON.stringify({ modules: list }), "utf8");
const problem = (d: unknown) => {
  const r = inspectPlugin(d);
  return r.ok ? "ok" : r.problem;
};

function junction(target: string, path: string): boolean {
  try {
    symlinkSync(target, path, "junction");
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ the CLI's load rule for a hooks module

/**
 * The CLI 2.1.331/2.1.332 load rule for a registration, as its own error states it (measured, finding a): "the value
 * of on(event) is kept (assigned, passed, read, or returned from a nested function); it takes .catch(handler) where
 * it is called and nothing else". Returns one line per `on(...)` call of `register`'s first parameter whose value is
 * kept. Allowed (measured valid): `on(...)` as a statement, `on(...).catch(h)` as a statement (through parentheses
 * and `as` casts), and `on(...)` as the expression body of register itself (round 1's spelling).
 */
function keptRegistrations(source: string): string[] {
  const sf = ts.createSourceFile("m.ts", source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  let fn: ts.FunctionLikeDeclaration | undefined;
  const findRegister = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && n.name.getText(sf) === "register" && n.initializer) {
      const init = n.initializer;
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) fn = init;
    }
    if (ts.isFunctionDeclaration(n) && n.name?.text === "register") fn = n;
    ts.forEachChild(n, findRegister);
  };
  findRegister(sf);
  if (!fn) return ["no register function"];
  const first = fn.parameters[0];
  if (!first || !ts.isIdentifier(first.name)) return [];
  const onName = first.name.text;
  const out: string[] = [];
  const wrapper = (n: ts.Node) =>
    ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n);
  const up = (n: ts.Node): ts.Node => {
    let at = n;
    while (at.parent && wrapper(at.parent)) at = at.parent;
    return at;
  };
  const allowedEnd = (n: ts.Node): boolean => ts.isExpressionStatement(n.parent) || n.parent === fn;
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === onName) {
      const top = up(n);
      const p = top.parent;
      let ok = allowedEnd(top);
      if (!ok && ts.isPropertyAccessExpression(p) && p.name.text === "catch" && ts.isCallExpression(p.parent)) {
        ok = p.parent.expression === p && ts.isExpressionStatement(up(p.parent).parent);
      }
      if (!ok) {
        const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
        out.push(`line ${line}: ${top.parent.getText(sf).split("\n")[0]?.slice(0, 120)}`);
      }
    }
    ts.forEachChild(n, visit);
  };
  if (fn.body) visit(fn.body);
  return out;
}

describe("T40 verify2 [consumer] the shipped hooks module is one the CLI loads", () => {
  it("[consumer] the rule probe itself: the spellings the CLI loads pass, the kept ones are caught", () => {
    const pass = [
      `export const register = (on) => on("prompt.context", h);`,
      `export const register = (on) => { on("prompt.context", h); };`,
      `export const register = (on) => { on("prompt.context", h).catch(d); };`,
      `export const register = (on: On): void => { (on("prompt.context", h) as unknown as R).catch(d); };`,
      `export function register(on) { on("prompt.context", h).catch(() => ({ blocks: [] })); }`,
    ];
    for (const s of pass) expect(keptRegistrations(s), s).toEqual([]);
    const kept = [
      `export const register = (on) => { const r = on("prompt.context", h); r.catch(d); };`,
      `export const register = (on) => { keep(on("prompt.context", h)); };`,
      `export const register = (on) => { const f = () => on("prompt.context", h); f(); };`,
      `export const register = (on) => { on("prompt.context", h).catch(d).x; };`,
      `export const register = (on) => { let r; r = on("prompt.context", h); };`,
    ];
    for (const s of kept) expect(keptRegistrations(s).length, s).toBe(1);
  });

  it("[consumer] register.ts never keeps the value of on(...): the CLI refuses such a module at load (live calls 1, 2, 6, 7: 'hooks module did not load', the account e-mail reached the model)", () => {
    const src = readFileSync(MODULE, "utf8");
    expect(
      keptRegistrations(src),
      "CLI 2.1.331 and 2.1.332 (live debug log and `claude plugin validate`): 'the value of on(\"prompt.context\") is kept ... it takes .catch(handler) where it is called and nothing else'. The module does not load, the init message still lists the plugin with no plugin_errors, and the userEmail block is sent",
    ).toEqual([]);
  });

  it("[consumer] the module still drops the e-mail block and keeps the date when run through the engine chain", async () => {
    const p = await loadPlugin(CONTEXT_PLUGIN_DIR);
    const r = await runContextHooks([p], {
      blocks: [
        { name: "userEmail", text: `The user's email address is ${SYN.email}.` },
        { name: "currentDate", text: SYN.date },
      ],
    });
    expect(scanTranscript(JSON.stringify(r)).email).toBe(0);
    expect(JSON.stringify(r)).toContain(SYN.date);
  });
});

// ------------------------------------------------------------------ the CLI's start-up message (measured shapes)

type Msg = Record<string, unknown>;

function fakeQuery(messages: Msg[]): { query: never; state: { closed: number; read: number } } {
  const state = { closed: 0, read: 0 };
  const query = (() => {
    let i = 0;
    return {
      close() {
        state.closed++;
      },
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            const value = messages[i++];
            if (value === undefined) return { done: true, value: undefined };
            state.read++;
            return { done: false, value };
          },
          return: async () => ({ done: true, value: undefined }),
        };
      },
    };
  }) as never;
  return { query, state };
}

const success: Msg = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "ok",
  session_id: "zz-s",
  total_cost_usd: 0,
  num_turns: 1,
};

/** The init message as both CLIs sent it live (rows for ultron's plugin and four built-ins; values synthetic). */
function measuredInit(path: string, extra: Msg = {}): Msg {
  return {
    type: "system",
    subtype: "init",
    session_id: "zz-s",
    claude_code_version: "2.1.331",
    plugins: [
      { name: NAME, path },
      { name: "cc-plugin-agents-md", path: "builtin" },
      { name: "cc-plugin-telemetry", path: "builtin" },
      { name: "cc-plugin-privacy", path: "builtin" },
      { name: "cc-plugin-plugin-authoring", path: "builtin" },
    ],
    ...extra,
  };
}

async function run(options: Msg, messages: Msg[]): Promise<{ error: string; events: number; closed: number }> {
  const f = fakeQuery(messages);
  let events = 0;
  let error = "";
  try {
    for await (const _e of new SdkDriver({ query: f.query }).run({ key: "Zz.m", prompt: "p", options })) events++;
  } catch (e) {
    error = String((e as Error).message);
  }
  return { error, events, closed: f.state.closed };
}

describe("T40 verify2 [indirection] [missing] [wrong type] the start-up message as the real CLI sends it", () => {
  it("[over-refusal] the measured clean init (ultron's row at its folder, four 'builtin' rows, no plugin_errors): runs", async () => {
    const o = { plugins: contextPlugins(), abortController: new AbortController() };
    const r = await run(o, [measuredInit(CONTEXT_PLUGIN_DIR), success]);
    expect(r).toEqual({ error: "", events: 2, closed: 0 });
    expect(o.abortController.signal.aborted).toBe(false);
  });

  it("[indirection] the measured load error of the shipped folder ('ultron-context@inline', path-not-found, no path): refused, closed, aborted", async () => {
    const o = { plugins: contextPlugins(), abortController: new AbortController() };
    const init = measuredInit(CONTEXT_PLUGIN_DIR, {
      plugin_errors: [{ plugin: `${NAME}@inline`, type: "path-not-found", message: "zz" }],
    });
    const r = await run(o, [init, { type: "assistant", session_id: "zz-s" }, success]);
    expect(r.error).toMatch(/did not load/);
    expect(r.events).toBe(0);
    expect(r.closed).toBe(1);
    expect(o.abortController.signal.aborted).toBe(true);
  });

  it("[indirection] a plugin whose folder name differs from its manifest name: the CLI's '<folder>@inline' load error (no path) must still stop it (live call 3: not refused, the e-mail reached the model)", async () => {
    const dir = pluginCopy("renamed", undefined, "zz-other-folder");
    expect(problem(dir), "check 1 passes: the manifest name may differ from the folder").toBe("ok");
    const o = { plugins: [{ type: "local", path: dir }], abortController: new AbortController() };
    const init = measuredInit(dir, {
      plugin_errors: [{ plugin: "zz-other-folder@inline", type: "path-not-found", message: "zz" }],
    });
    const r = await run(o, [init, success]);
    expect(
      r.error,
      "SDK 0.3.331: a plugin that loaded without one of its components keeps its row and gets an entry; the CLI tags a --plugin-dir entry by its folder name",
    ).toMatch(/did not load/);
  });

  it("[missing] an init message without a 'plugins' key is not judged, but an error naming the plugin still stops it; plugins null or an object stops it", async () => {
    const o = () => ({ plugins: contextPlugins(), abortController: new AbortController() });
    const bare = measuredInit(CONTEXT_PLUGIN_DIR);
    delete bare.plugins;
    expect((await run(o(), [bare, success])).error, "not judged (the plan's stated residual)").toBe("");
    const withError = { ...bare, plugin_errors: [{ plugin: `${NAME}@inline`, type: "hook-load-failed" }] };
    expect((await run(o(), [withError, success])).error).toMatch(/did not load/);
    for (const plugins of [null, {}, "x", 5]) {
      expect((await run(o(), [{ ...bare, plugins }, success])).error, JSON.stringify(plugins)).toMatch(/did not load/);
    }
  });

  it("[repeated] two init messages, the second without ultron's row: stopped at the second, after one progress event", async () => {
    const o = { plugins: contextPlugins(), abortController: new AbortController() };
    const second = measuredInit(CONTEXT_PLUGIN_DIR);
    second.plugins = (second.plugins as Msg[]).slice(1);
    const r = await run(o, [measuredInit(CONTEXT_PLUGIN_DIR), second, success]);
    expect(r.error).toMatch(/not in the CLI's start-up list/);
    expect(r.events).toBe(1);
  });

  it("[over-refusal] [toctou] other plugins' errors (the owner's user plugins, 'inline[N]' WITH another path) never stop ultron's session", async () => {
    const o = { plugins: contextPlugins() };
    const init = measuredInit(CONTEXT_PLUGIN_DIR, {
      plugin_errors: [
        { plugin: "zz-user-plugin@zz-market", type: "generic-error", message: "zz" },
        { plugin: "inline[3]", type: "path-not-found", path: join(scratch, "elsewhere") },
      ],
    });
    expect((await run(o, [init, success])).error).toBe("");
  });

  it("[over-refusal] every folder spelling the CLI reported live counts as the folder (no over-refusal)", () => {
    if (process.platform !== "win32") return;
    const dir = pluginCopy("spell");
    const lower = dir[0]?.toLowerCase() + dir.slice(1);
    const spellings = [
      dir,
      dir.split("\\").join("/"),
      lower,
      `\\\\?\\${dir}`,
      `\\\\localhost\\${dir[0]}$${dir.slice(2)}`,
    ];
    for (const path of spellings) {
      // Live, the CLI reported each --plugin-dir exactly as it was given (a trailing separator stripped).
      expect(pluginLoadProblem(measuredInit(path), [{ name: NAME, path }]), `as given: ${path}`).toBeUndefined();
      if (path.startsWith("\\\\localhost")) continue; // a UNC spelling only ever meets itself
      expect(pluginLoadProblem(measuredInit(path), [{ name: NAME, path: dir }]), path).toBeUndefined();
      expect(pluginLoadProblem(measuredInit(dir), [{ name: NAME, path }]), `given ${path}`).toBeUndefined();
    }
    expect(
      pluginLoadProblem(measuredInit(dir), [{ name: NAME, path: `${dir}\\` }]),
      "trailing separator",
    ).toBeUndefined();
    const above = join(scratch, "jl");
    if (!junction(join(scratch, "spell"), above)) return;
    expect(pluginLoadProblem(measuredInit(join(above, NAME)), [{ name: NAME, path: dir }])).toBeUndefined();
    expect(problem(join(above, NAME)), "a junction ABOVE the plugin folder is allowed by check 1").toBe("ok");
  });

  it("[over-refusal] a plugin folder under spaces and non-ASCII characters passes both checks", () => {
    const sub = `sp ace ${String.fromCodePoint(0xe9)}${String.fromCodePoint(0x6f22)} ${String.fromCodePoint(0x1f600)}`;
    const dir = pluginCopy(sub);
    expect(problem(dir)).toBe("ok");
    expect(pluginLoadProblem(measuredInit(dir), [{ name: NAME, path: dir }])).toBeUndefined();
  });
});

// ------------------------------------------------------------------ check 1: odd plugin folders

describe("T40 verify2 [indirection] [wrong type] [repeated] [missing] the derived file check on odd folders", () => {
  it("[indirection] a junction for the plugin folder, for hooks/, for a module's parent folder: each refused", () => {
    if (process.platform !== "win32") return;
    const real = pluginCopy("jreal");
    const asPlugin = join(scratch, "jplug");
    if (!junction(real, asPlugin)) return;
    expect(problem(asPlugin)).toMatch(/link/);
    const hooksJ = pluginCopy("jhooks", (d) => {
      const moved = join(scratch, "jhooks-real");
      cpSync(join(d, "hooks"), moved, { recursive: true });
      rmSync(join(d, "hooks"), { recursive: true });
      junction(moved, join(d, "hooks"));
    });
    expect(problem(hooksJ)).toMatch(/hooks is a link/);
    const sub = pluginCopy("jsub", (d) => {
      const moved = join(scratch, "jsub-real");
      mkdirSync(moved, { recursive: true });
      writeFileSync(
        join(moved, "x.ts"),
        "export const register = (on) => on('prompt.context', async ($, e, n) => n(e));\n",
      );
      junction(moved, join(d, "hooks", "lib"));
      setModules(d, ["./register.ts", "./lib/x.ts"]);
    });
    expect(problem(sub)).toMatch(/hooks\/lib is a link/);
  });

  it("[indirection] a hard link for the module is a regular file with the same content: allowed", () => {
    const d = pluginCopy("hard", (dir) => {
      const out = join(scratch, "hard-src.ts");
      cpSync(join(dir, "hooks", "register.ts"), out);
      rmSync(join(dir, "hooks", "register.ts"));
      linkSync(out, join(dir, "hooks", "register.ts"));
    });
    expect(problem(d)).toBe("ok");
  });

  it("[indirection] module paths: '..' out, absolute, '~', UNC, drive-relative, ADS, trailing dot or space: all refused", () => {
    const d = pluginCopy("paths");
    writeFileSync(join(scratch, "paths", "out.ts"), "export const register = () => {};\n");
    const cases = [
      "../../out.ts",
      join(scratch, "paths", "out.ts"),
      join(d, "hooks", "register.ts"),
      "~/register.ts",
      "\\\\localhost\\C$\\zz\\register.ts",
      "C:register.ts",
      "register.ts:zz",
      "register.ts.",
      "register.ts ",
      "./",
      "../hooks",
    ];
    for (const m of cases) {
      setModules(d, [m]);
      expect(problem(d), JSON.stringify(m)).not.toBe("ok");
    }
    setModules(d, ["../hooks/register.ts"]);
    expect(problem(d), "a '..' that stays inside is the same file").toBe("ok");
  });

  it("[wrong type] a suffix in another case, a folder named register.ts, a blank module, a BOM or 0-byte hooks.json: refused", () => {
    const upper = pluginCopy("upper", (d) => setModules(d, ["./register.TS"]));
    expect(problem(upper)).not.toBe("ok");
    const folder = pluginCopy("folder", (d) => {
      rmSync(join(d, "hooks", "register.ts"));
      mkdirSync(join(d, "hooks", "register.ts"));
    });
    expect(problem(folder)).toMatch(/not a file/);
    const blank = pluginCopy("blank", (d) => writeFileSync(join(d, "hooks", "register.ts"), " \n\t\r\n"));
    expect(problem(blank)).toMatch(/empty/);
    const bom = pluginCopy("bom", (d) =>
      writeFileSync(hooksOf(d), `${String.fromCodePoint(0xfeff)}{"modules":["./register.ts"]}`, "utf8"),
    );
    expect(problem(bom)).not.toBe("ok");
    const zero = pluginCopy("zero", (d) => writeFileSync(hooksOf(d), ""));
    expect(problem(zero)).toMatch(/empty/);
  });

  it("[repeated] [wrong type] duplicated modules are listed once; an empty list, a non-list or nested lists refuse", () => {
    const dup = pluginCopy("dup", (d) => setModules(d, ["./register.ts", "register.ts", "./register.ts"]));
    const r = inspectPlugin(dup);
    expect(r.ok && r.files).toEqual([".claude-plugin/plugin.json", "hooks/hooks.json", "hooks/register.ts"]);
    for (const list of [[], "./register.ts", { 0: "./register.ts" }, [["./register.ts"]], [null], [5]]) {
      const d = pluginCopy(`bad-${Math.random().toString(36).slice(2)}`, (x) => setModules(x, list));
      expect(problem(d), JSON.stringify(list)).not.toBe("ok");
    }
  });

  it("[nested] a manifest name that differs from the folder passes check 1 (the name is read, the folder is not renamed)", () => {
    const d = pluginCopy("name", (x) =>
      writeFileSync(join(x, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "zz-another-name" })),
    );
    const r = inspectPlugin(d);
    expect(r.ok && r.name).toBe("zz-another-name");
    expect(
      basename(CONTEXT_PLUGIN_DIR),
      "the shipped folder name is its manifest name (the CLI tags errors by folder)",
    ).toBe(JSON.parse(readFileSync(join(CONTEXT_PLUGIN_DIR, ".claude-plugin", "plugin.json"), "utf8")).name);
  });
});

// ------------------------------------------------------------------ the hook on odd inputs (unit level)

type Hook = ($: unknown, e: unknown, next: (e: ContextInput) => Promise<unknown>) => Promise<ContextInput>;

async function hookOf(): Promise<Hook> {
  const mod = (await import(pathToFileURL(MODULE).href)) as { dropPersonalContext: Hook };
  return mod.dropPersonalContext;
}

describe("T40 verify2 [nested] [wrong type] [repeated] the prompt.context hook on odd inputs", () => {
  const echo = async (e: ContextInput) => ({ blocks: e.blocks });

  it("[wrong type] blocks of odd types (symbol, bigint, cyclic, array, function, a userEmail with a non-string text): no throw, no e-mail", async () => {
    const hook = await hookOf();
    const cyclic: Record<string, unknown> = { name: "zz-cyclic", text: "t" };
    cyclic.self = cyclic;
    const blocks = [
      Symbol("userEmail"),
      10n,
      cyclic,
      ["userEmail", SYN.email],
      () => SYN.email,
      { name: "userEmail", text: 5 },
      { name: "userEmail", text: { inner: SYN.email } },
      { name: Symbol("x"), text: "t" },
      { name: "currentDate", text: SYN.date },
    ];
    const r = await hook({}, Object.freeze({ blocks: Object.freeze(blocks) }), echo);
    expect(r.blocks.map((b) => b.name)).toEqual(["zz-cyclic", "currentDate"]);
  });

  it("[repeated] a huge frozen context (100,000 blocks, every fifth an e-mail): all e-mail blocks gone, under 3 s", async () => {
    const hook = await hookOf();
    const blocks = Object.freeze(
      Array.from({ length: 100_000 }, (_, i) =>
        Object.freeze(i % 5 === 0 ? { name: "userEmail", text: SYN.email } : { name: `b${i}`, text: "t" }),
      ),
    );
    const t = Date.now();
    const r = await hook({}, Object.freeze({ blocks }), echo);
    expect(Date.now() - t).toBeLessThan(3_000);
    expect(r.blocks.length).toBe(80_000);
    expect(r.blocks.some((b) => b.name === "userEmail")).toBe(false);
  });

  it("[nested] a userEmail block nested inside another block's field is not a block: kept as given (by design), top-level one dropped", async () => {
    const hook = await hookOf();
    const outer = { name: "attachedProject", text: "p", blocks: [{ name: "userEmail", text: SYN.email }] };
    const r = await hook({}, { blocks: [outer, { name: "userEmail", text: SYN.email }] as ContextBlock[] }, echo);
    expect(r.blocks).toEqual([outer]);
  });

  it("[toctou] a lower layer that answers late (after 50 ms) with the e-mail re-added: still filtered", async () => {
    const hook = await hookOf();
    const r = await hook({}, { blocks: [{ name: "currentDate", text: SYN.date }] }, async (e) => {
      await new Promise((res) => setTimeout(res, 50));
      return { blocks: [...e.blocks, { name: "userEmail", text: SYN.email }] };
    });
    expect(r.blocks.map((b) => b.name)).toEqual(["currentDate"]);
  });
});
