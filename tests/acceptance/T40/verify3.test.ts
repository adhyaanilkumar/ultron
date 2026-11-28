// T40 tester round 3 VERIFY (independent tester, never the developer). Attacks round 3 (77662ac): the registration
// spelled `on(...).catch(handler)` at the call, the `<folder>@inline` tag, the alarm wording and the digest pin.
// Offline: no test here spawns the CLI or calls a model. Every personal value is SYNTHETIC.
//
// ROUND 3 LIVE TABLE (2026-11-27, 8 calls, plan login, no API key, SDK 0.3.331, bundled CLI 2.1.331 unless noted;
// ultron's own buildOptions + SdkDriver + loadProject from dist, the real SDK query() teed only to read the init and
// result messages; haiku unless noted; the parent Claude Code session's own CLAUDE_CODE_* variables removed. Each
// call in its own synthetic git repo: commit ZZ-T40V3-GIT-MARKER, a dirty and a modified file, a synthetic local git
// user, synthetic auto-memory planted under the CLI's projects folder for the repo root and the object folder.
// Every transcript scanned with this folder's scanTranscript (copied out of helpers.ts unchanged) plus the real
// account e-mail compared inside the harness (counts only; nothing printed). Only extra option: `debugFile` in the
// harness folder, read for counts. All session and planted-memory folders the calls made were deleted afterwards.)
//   # | call                                               | mem | e-mail (real) | git | cwd/facts/date | answer
//   1 | constructor, shipped plugin, fresh                 |  0  | 0 (0)         |  0  | 3 / 3 / yes    | success
//   2 | method ping() -> Ping (schema), fresh              |  0  | 0 (0)         |  0  | 3 / 3 / yes    | {ok:true}
//   3 | resume of 1 as a method with schema (new part)     |  0  | 0 (0)         |  0  | - / 2 / yes    | {ok:true}
//   4 | `node dist/cli/bin.js run hello.ult` (sonnet) in a |  0  | 0 (0)         |  0  | 3 / 5 / yes    | exit 0
//     | git repo, tiny notes file                          |     |               |     |                |
//   5 | same, project AND ultron copy (dist, std,          |  0  | 0 (0)         |  0  | 3 / 5 / yes    | exit 0
//     | reference, node_modules junction) under            |     |               |     |                |
//     | "sp ace e-acute CJK" (sonnet)                      |     |               |     |                |
//   6 | CONTROL: copy with ROUND 2's register.ts (40f8beb) |  0  | 6 (3)         |  0  | 3 / 3 / yes    | success
//   7 | CONTROL: copy whose hook fires and drops nothing,  |  6  | 6 (3)         | 15  | 3 / 3 / yes    | success
//     | and the two env switches removed                   |     |               |     |                |
//   8 | as 1 on the PATH CLI 2.1.332                       |  0  | 0 (0)         |  0  | 3 / 3 / yes    | success
//     | (pathToClaudeCodeExecutable, path with spaces)     |     |               |     |                |
// Every init message listed ultron-context once with no plugin_errors, in all 8 calls (also 6 and 7). The CLI's
// debug log: calls 1, 2, 3, 7, 8 "hooks module ultron-context@inline loaded (worker ...); events: prompt.context"
// and "prompt.context settled (worker hop)": the hook FIRES; call 6 "hooks module did not load" (round 2's failure,
// reproduced; the scanner tells the difference). The account e-mail was 0 in every debug log. The account id
// appears only in `session-owner` metadata entries (2-3 per transcript), never in a block sent to the model.
// `claude plugin validate` (not a model call): the shipped plugin passes with warnings on 2.1.332 and 2.1.331
// (`./register.ts hooks: prompt.context`); round 2's copy fails on both ("the value of on(...) is kept"); the no-op
// copy passes; a copy with a SYNTAX ERROR FAILS on both ("does not parse"): validate sees a broken module, the init
// message does not (round 1, call 6). Not measured: a hook that overruns its budget live; macOS/Linux.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CONTEXT_PLUGIN_DIR,
  CONTEXT_SWITCHES,
  contextPlugins,
  inspectPlugin,
  pluginLoadProblem,
  sessionEnv,
} from "../../../src/session/personal-context.js";
import { assertPlanAuthOn } from "../../../src/session/plan-guard.js";
import { SdkDriver } from "../../../src/session/sdk-driver.js";
import { dropAllContext } from "../../../std/plugins/ultron-context/hooks/register.js";
import { REPO, SYN } from "./helpers.js";

const NAME = "ultron-context";
const MODULE = join(CONTEXT_PLUGIN_DIR, "hooks", "register.ts");
const CLI_MSG = "ZZ-T40V3-CLI-MESSAGE";
const ALARM = "(this check is an alarm after the fact, not a guard)";

let scratch: string;
beforeEach(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "ultron t40v3 ")));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** A hand copy (Node 22's cpSync mangles non-ASCII folder names on Windows). */
function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (e.isDirectory()) copyTree(join(from, e.name), join(to, e.name));
    else writeFileSync(join(to, e.name), readFileSync(join(from, e.name)));
  }
}

function pluginCopy(sub: string, folder = NAME): string {
  const dir = join(scratch, sub, folder);
  copyTree(CONTEXT_PLUGIN_DIR, dir);
  return dir;
}

// ------------------------------------------------------------------ the registration, read as the CLI reads it

interface Shape {
  /** Every use of register's first parameter, as a short description. */
  uses: string[];
  /** The registrations found: event, hook, handler; plus where the statement sits. */
  regs: { event: string; hook: string; handler: string; path: string[] }[];
  /** Top-level statements that run code at load (anything but declarations, imports of types and exports). */
  sideEffects: string[];
  imports: string[];
  /** Names the CLI's hooks environment does not have (no Node, no DOM). */
  hostNames: string[];
}

/** An independent reading of a hooks module (TypeScript's parser; the tester's model, not the developer's). */
function shapeOf(source: string): Shape {
  const sf = ts.createSourceFile("m.ts", source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const out: Shape = { uses: [], regs: [], sideEffects: [], imports: [], hostNames: [] };
  let fn: ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | undefined;
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) || ts.isImportEqualsDeclaration(st)) out.imports.push(st.getText(sf));
    else if (ts.isExpressionStatement(st) || ts.isIfStatement(st) || ts.isForStatement(st) || ts.isTryStatement(st))
      out.sideEffects.push(st.getText(sf).slice(0, 80));
    else if (ts.isExportAssignment(st)) out.sideEffects.push("export default");
    if (ts.isFunctionDeclaration(st) && st.name?.text === "register") fn = st;
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === "register" && d.initializer) {
          if (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) fn = d.initializer;
        }
      }
    }
  }
  const host = new Set(["process", "require", "globalThis", "module", "window", "document", "eval", "Function"]);
  const walkHost = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && host.has(n.text) && !ts.isPropertyAccessExpression(n.parent)) out.hostNames.push(n.text);
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) out.imports.push("import()");
    ts.forEachChild(n, walkHost);
  };
  walkHost(sf);
  const param = fn?.parameters[0];
  if (!fn || !param || !ts.isIdentifier(param.name)) return out;
  const on = param.name.text;
  const kinds = (n: ts.Node): string[] => {
    const path: string[] = [];
    for (let at = n.parent; at && at !== fn; at = at.parent) path.push(ts.SyntaxKind[at.kind]);
    return path;
  };
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && n.text === on && n !== param.name) {
      const call = n.parent;
      if (!ts.isCallExpression(call) || call.expression !== n) {
        out.uses.push(`read: ${call.getText(sf).slice(0, 60)}`);
      } else {
        const acc = call.parent;
        const chained = ts.isPropertyAccessExpression(acc) && acc.expression === call && acc.name.text === "catch";
        const outer = chained && ts.isCallExpression(acc.parent) ? acc.parent : undefined;
        const stmt = outer?.parent;
        if (!outer || !stmt || !ts.isExpressionStatement(stmt) || outer.arguments.length !== 1) {
          out.uses.push(`call kept or unchained: ${call.parent.getText(sf).slice(0, 60)}`);
        } else {
          out.uses.push("call");
          out.regs.push({
            event: ts.isStringLiteral(call.arguments[0] as ts.Node)
              ? (call.arguments[0] as ts.StringLiteral).text
              : `?${call.arguments[0]?.getText(sf)}`,
            hook: call.arguments
              .map((a) => a.getText(sf))
              .slice(1)
              .join(","),
            handler: outer.arguments[0]?.getText(sf) ?? "",
            path: kinds(stmt),
          });
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  if (fn.body) visit(fn.body);
  return out;
}

const ROUND2 = [
  "export const register = (on: On): void => {",
  '  const registration = on("prompt.context", dropPersonalContext);',
  "  try {",
  "    const handle = (registration as Registration | null | undefined)?.catch;",
  '    if (typeof handle === "function") handle.call(registration, dropAllContext);',
  "  } catch {}",
  "};",
].join("\n");

describe("T40 verify3 [consumer] the shipped hooks module is spelled the way the CLI loads it", () => {
  it("[consumer] exactly one registration: on('prompt.context', dropPersonalContext).catch(dropAllContext), a statement", () => {
    const s = shapeOf(readFileSync(MODULE, "utf8"));
    expect(s.uses, "every use of `on` is that one chained call").toEqual(["call"]);
    expect(s.regs.map(({ event, hook, handler }) => ({ event, hook, handler }))).toEqual([
      { event: "prompt.context", hook: "dropPersonalContext", handler: "dropAllContext" },
    ]);
  });

  it("[nested] [repeated] the statement sits in register itself (only a block and a try around it): no nested function, loop, condition or second registration in the catch", () => {
    const s = shapeOf(readFileSync(MODULE, "utf8"));
    expect(s.regs).toHaveLength(1);
    expect(s.regs[0]?.path).toEqual(["Block", "TryStatement", "Block"]);
  });

  it("[indirection] the module imports nothing, runs nothing at load, uses no host names (the CLI's hooks environment has no Node or DOM)", () => {
    const s = shapeOf(readFileSync(MODULE, "utf8"));
    expect(s.imports).toEqual([]);
    expect(s.sideEffects).toEqual([]);
    expect(s.hostNames).toEqual([]);
  });

  it("[consumer] the same reading flags round 2's spelling (measured refused live) and passes round 1's and the control's (measured loaded)", () => {
    expect(shapeOf(ROUND2).uses).toEqual([expect.stringMatching(/^call kept or unchained/)]);
    expect(shapeOf(ROUND2).regs).toEqual([]);
    const control = `export const register = (on: any): void => {\n  on("prompt.context", async (_$: unknown, e: any, next: any) => next(e)).catch(() => ({ blocks: [] }));\n};`;
    expect(shapeOf(control).uses).toEqual(["call"]);
  });

  it("[wrong type] the handler is the fail-closed one: it answers an empty context, a new object per call, and never looks below", () => {
    const a = dropAllContext();
    const b = dropAllContext();
    expect(a).toEqual({ blocks: [] });
    expect(a).not.toBe(b);
    expect(JSON.stringify(a)).not.toContain(SYN.email);
  });

  it("[indirection] every module hooks.json names is read the same way (a module added later is covered), and only that one is named", () => {
    const hooks = JSON.parse(readFileSync(join(CONTEXT_PLUGIN_DIR, "hooks", "hooks.json"), "utf8")) as {
      modules: string[];
    };
    expect(hooks).toEqual({ modules: ["./register.ts"] });
    for (const m of hooks.modules) {
      const s = shapeOf(readFileSync(join(CONTEXT_PLUGIN_DIR, "hooks", m), "utf8"));
      expect(s.uses, m).toEqual(["call"]);
      expect(s.imports, m).toEqual([]);
    }
    const manifest = JSON.parse(readFileSync(join(CONTEXT_PLUGIN_DIR, ".claude-plugin", "plugin.json"), "utf8"));
    expect(manifest.name, "the CLI tags inline errors by folder; folder and manifest name agree").toBe(NAME);
  });
});

// ------------------------------------------------------------------ the start-up message: the alarm and the folder tag

type Msg = Record<string, unknown>;

function fakeQuery(messages: Msg[], closeThrows = false) {
  const seen = { calls: 0, pulled: 0, closed: 0 };
  let i = 0;
  const stream = {
    [Symbol.asyncIterator]() {
      return stream;
    },
    async next() {
      seen.pulled++;
      const value = messages[i++];
      return value === undefined ? { done: true, value: undefined } : { done: false, value };
    },
    async return() {
      return { done: true, value: undefined };
    },
    close() {
      seen.closed++;
      if (closeThrows) throw new Error("zz close throws");
    },
  };
  const query = (() => {
    seen.calls++;
    return stream;
  }) as never;
  return { query, seen };
}

const success: Msg = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "ok",
  session_id: "zz",
  num_turns: 1,
};

/** The init message as both CLIs sent it live this round (ultron's row and four built-in rows; values synthetic). */
function liveInit(path: string, version: string, extra: Msg = {}): Msg {
  return {
    type: "system",
    subtype: "init",
    session_id: "zz",
    claude_code_version: version,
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

async function drive(query: never, options: Msg) {
  let events = 0;
  let error = "";
  try {
    for await (const _e of new SdkDriver({ query, allowApiKey: true }).run({ key: "Zz.m", prompt: "p", options }))
      events++;
  } catch (e) {
    error = String((e as Error).message);
  }
  return { events, error };
}

describe("T40 verify3 [consumer] [over-refusal] the start-up message as measured this round", () => {
  it("[over-refusal] the clean init of both CLIs (2.1.331 bundled, 2.1.332 PATH) runs to its result", async () => {
    for (const v of ["2.1.331", "2.1.332"]) {
      const o = { plugins: contextPlugins(), abortController: new AbortController() };
      const f = fakeQuery([liveInit(CONTEXT_PLUGIN_DIR, v), { type: "assistant", session_id: "zz" }, success]);
      expect(await drive(f.query, o)).toEqual({ events: 3, error: "" });
      expect(f.seen.closed).toBe(0);
      expect(o.abortController.signal.aborted).toBe(false);
    }
  });

  it("[missing] ultron's row missing: one line, says it is an alarm after the fact, copies no CLI text; closed, aborted, nothing read after", async () => {
    const o = { plugins: contextPlugins(), abortController: new AbortController() };
    const init = liveInit(CONTEXT_PLUGIN_DIR, "2.1.331");
    init.plugins = (init.plugins as Msg[]).slice(1);
    const f = fakeQuery([init, { type: "assistant", text: SYN.email }, success]);
    const r = await drive(f.query, o);
    expect(r.error).toMatch(/^ultron's session plugin did not load: ultron-context is not in the CLI's start-up list/);
    expect(r.error.endsWith(ALARM)).toBe(true);
    expect(r.error).toContain("may already have sent this turn's requests");
    expect(r.error).not.toContain("\n");
    expect(r.error).not.toContain(SYN.email);
    expect(r.events).toBe(0);
    expect(f.seen).toMatchObject({ pulled: 1, closed: 1 });
    expect(o.abortController.signal.aborted).toBe(true);
  });

  it("[wrong type] a close() and an abort() that throw never swallow the refusal (no catch hides it)", async () => {
    class LoudAbort extends AbortController {
      override abort(): void {
        throw new Error("zz abort throws");
      }
    }
    const o = { plugins: contextPlugins(), abortController: new LoudAbort() };
    const f = fakeQuery([liveInit(CONTEXT_PLUGIN_DIR, "2.1.331", { plugins: [] }), success], true);
    const r = await drive(f.query, o);
    expect(r.error).toMatch(/did not load/);
    expect(r.error.endsWith(ALARM)).toBe(true);
    expect(f.seen.closed).toBe(1);
  });

  it("[consumer] the refusal BEFORE query() (a module gone) is not called an alarm: nothing was started", async () => {
    const dir = pluginCopy("gone");
    rmSync(join(dir, "hooks", "register.ts"));
    const f = fakeQuery([liveInit(dir, "2.1.331"), success]);
    const r = await drive(f.query, { plugins: [{ type: "local", path: dir }] });
    expect(r.error).toMatch(/^ultron's session plugin is missing or broken: hooks\/register\.ts is missing/);
    expect(r.error).toMatch(/reinstall ultron$/);
    expect(r.error).not.toContain("alarm");
    expect(f.seen.calls).toBe(0);
  });
});

describe("T40 verify3 [indirection] a load error tagged '<folder>@inline' (no path) is the plugin in that folder", () => {
  const FOLDER = "zz-renamed-folder";
  const err = (plugin: unknown, extra: Msg = {}) => ({ plugin, type: "path-not-found", message: CLI_MSG, ...extra });
  const judge = (dir: string, errors: unknown[]) =>
    pluginLoadProblem(liveInit(dir, "2.1.331", { plugin_errors: errors }), [{ name: NAME, path: dir }]);

  it("[toctou] the module is removed after check 1 passed; the CLI reports '<folder>@inline': the session is stopped (round 2 live call 3)", async () => {
    const dir = pluginCopy("toctou", FOLDER);
    expect(inspectPlugin(dir).ok).toBe(true);
    const o = { plugins: [{ type: "local", path: dir }], abortController: new AbortController() };
    const f = fakeQuery([]);
    const messages: Msg[] = [liveInit(dir, "2.1.331", { plugin_errors: [err(`${FOLDER}@inline`)] }), success];
    // check 1 runs inside run(), before query(); the file goes away between check 1 and the CLI's load.
    const query = ((args: unknown) => {
      rmSync(join(dir, "hooks", "register.ts"));
      const q = fakeQuery(messages);
      f.seen.calls++;
      return (q.query as unknown as (a: unknown) => unknown)(args);
    }) as never;
    const r = await drive(query, o);
    expect(f.seen.calls).toBe(1);
    expect(r.error).toMatch(/did not load: the CLI reported a load error for ultron-context \(path-not-found\)/);
    expect(r.error).not.toContain(CLI_MSG);
    expect(o.abortController.signal.aborted).toBe(true);
  });

  it("[repeated] another plugin's error first, then ours: still found", () => {
    const dir = pluginCopy("rep", FOLDER);
    expect(judge(dir, [err("zz-user@zz-market"), err(`${FOLDER}@inline`)])).toMatch(/load error/);
  });

  it("[wrong type] an entry whose tag is not a string (number, null, missing, object) counts as ours (fail closed)", () => {
    const dir = pluginCopy("wt", FOLDER);
    for (const bad of [5, null, undefined, { name: FOLDER }]) {
      expect(judge(dir, [err(bad)]), JSON.stringify(bad)).toMatch(/load error/);
    }
    expect(judge(dir, ["zz-not-an-object"])).toMatch(/load error/);
  });

  it("[nested] [over-refusal] a tag with a path segment, another folder's tag, or a path elsewhere is someone else's", () => {
    const dir = pluginCopy("nest", FOLDER);
    for (const e of [
      err(`zz/${FOLDER}@inline`),
      err(`${FOLDER}-zz@inline`),
      err(`${FOLDER}@inline`, { path: join(scratch, "elsewhere", FOLDER) }),
    ]) {
      expect(judge(dir, [e]), JSON.stringify(e.plugin)).toBeUndefined();
    }
    expect(judge(dir, [err(`${FOLDER}@inline`, { path: "" })]), "an empty path is no path: the tag decides").toMatch(
      /load error/,
    );
  });

  it("[over-refusal] under spaces and non-ASCII characters (live call 5's kind of folder) the tag still matches only its folder", () => {
    const odd = `zz sp ace ${String.fromCodePoint(0xe9)}${String.fromCodePoint(0x6f22)}`;
    const dir = pluginCopy("odd", odd);
    expect(inspectPlugin(dir).ok).toBe(true);
    expect(judge(dir, [err(`${odd}@inline`)])).toMatch(/load error/);
    expect(judge(dir, [err(`${odd}x@inline`)])).toBeUndefined();
    expect(pluginLoadProblem(liveInit(dir, "2.1.331"), [{ name: NAME, path: dir }])).toBeUndefined();
  });

  it("[indirection] on win32 the tag's case does not matter (folder names are case-insensitive there)", () => {
    if (process.platform !== "win32") return;
    const dir = pluginCopy("case", FOLDER);
    expect(judge(dir, [err(`${FOLDER.toUpperCase()}@inline`)])).toMatch(/load error/);
  });
});

// ------------------------------------------------------------------ the digest pin (re-validate after any change)

const UNIT = join(REPO, "tests", "unit", "personal-context-r3.test.ts");

/** The pin as documented in the unit test: sha256 over each required file's name, NUL, text (LF), NUL. */
function digestOf(dir: string): string {
  const r = inspectPlugin(dir);
  if (!r.ok) throw new Error(r.problem);
  const hash = createHash("sha256");
  const nul = String.fromCodePoint(0);
  for (const f of r.files) {
    const text = readFileSync(join(dir, ...f.split("/")), "utf8").replace(/\r\n?/g, "\n");
    hash.update(f).update(nul).update(text).update(nul);
  }
  return hash.digest("hex");
}

function pinned(): { digest: string; sdk: string } {
  const text = readFileSync(UNIT, "utf8");
  const digest = /digest: "([0-9a-f]{64})"/.exec(text)?.[1] ?? "";
  const sdk = /sdk: "([0-9.]+)"/.exec(text)?.[1] ?? "";
  return { digest, sdk };
}

describe("T40 verify3 [consumer] [toctou] the digest pin covers exactly the bytes validated live this round", () => {
  it("[consumer] an independent digest of the shipped plugin equals the pinned one (the bytes `claude plugin validate` passed on both CLIs and the 8 live calls ran)", () => {
    expect(pinned().digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digestOf(CONTEXT_PLUGIN_DIR)).toBe(pinned().digest);
  });

  it("[toctou] one changed byte in the module, the manifest or hooks.json makes the pin red; recording the new digest (the documented step) makes it green again", () => {
    const base = digestOf(CONTEXT_PLUGIN_DIR);
    const changes: [string, (d: string) => void][] = [
      ["module", (d) => writeFileSync(join(d, "hooks", "register.ts"), `${readFileSync(MODULE, "utf8")} `)],
      ["manifest", (d) => writeFileSync(join(d, ".claude-plugin", "plugin.json"), JSON.stringify({ name: NAME }))],
      ["hooks.json", (d) => writeFileSync(join(d, "hooks", "hooks.json"), '{ "modules": ["register.ts"] }')],
    ];
    for (const [what, change] of changes) {
      const d = pluginCopy(`chg-${what.replace(/\W/g, "")}`);
      change(d);
      const red = digestOf(d);
      expect(red, what).not.toBe(base);
      expect(digestOf(d), `${what}: deterministic, so the recorded new value is green`).toBe(red);
    }
  });

  it("[consumer] the SDK pin is the version installed (the bundled CLI ships in it), not only the one package.json names", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
    const sdk = JSON.parse(
      readFileSync(join(REPO, "node_modules", "@anthropic-ai", "claude-agent-sdk", "package.json"), "utf8"),
    );
    expect(pkg.dependencies["@anthropic-ai/claude-agent-sdk"]).toBe(pinned().sdk);
    expect(sdk.version).toBe(pinned().sdk);
    if (process.platform !== "win32") return;
    const bundled = JSON.parse(
      readFileSync(join(REPO, "node_modules", "@anthropic-ai", "claude-agent-sdk-win32-x64", "package.json"), "utf8"),
    );
    expect(bundled.version).toBe(pinned().sdk);
  });

  it("[missing] the red message tells the reader to ask the real CLIs again (`claude plugin validate` on the plugin)", () => {
    const text = readFileSync(UNIT, "utf8");
    expect(text).toContain("claude plugin validate std/plugins/ultron-context");
    expect(text).toMatch(/re-validate with the real CLIs/);
  });
});

// ------------------------------------------------------------------ over-refusal: nothing else changed

describe("T40 verify3 [over-refusal] the child environment and the Max-plan guard", () => {
  it("[over-refusal] the child env is the parent's plus the two switches; the Max-plan guard decides the same on both", () => {
    const parent: Record<string, string> = { PATH: "C:/zz bin", USERPROFILE: "C:/Users/zz sp ace", ZZ_T40V3: "keep" };
    const child = sessionEnv(parent, process.platform);
    expect({ ...child }).toEqual({ ...parent, ...CONTEXT_SWITCHES });
    const verdict = (env: unknown) => {
      try {
        assertPlanAuthOn(process.platform, { env });
        return "pass";
      } catch {
        return "refused";
      }
    };
    expect(verdict(child)).toBe(verdict(parent));
    const billed = { ...parent, ANTHROPIC_API_KEY: "zz-not-a-key" };
    expect(verdict(sessionEnv(billed, process.platform))).toBe("refused");
    expect(verdict(billed)).toBe("refused");
  });

  it("[over-refusal] no env or test switch in the runtime files or the hooks module", () => {
    for (const f of ["src/session/personal-context.ts", "src/session/sdk-driver.ts", "src/session/options.ts"]) {
      const text = readFileSync(join(REPO, f), "utf8");
      // An env NAME read as a string (`"ULTRON_LIVE"`), not a constant such as ULTRON_RUN_TOOL.
      expect(text, f).not.toMatch(/\bVITEST\b|NODE_ENV|["'`]ULTRON_[A-Z_]+["'`]|env\.ULTRON_/);
      expect((text.match(/process\.env/g) ?? []).length, f).toBeLessThanOrEqual(1);
    }
    expect(readFileSync(MODULE, "utf8")).not.toMatch(/process|VITEST|ULTRON_/);
  });
});
