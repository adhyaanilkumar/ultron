// T40 round 2 developer unit tests (sdlc/v0/tasks/T40/plan.md, "Round 2").
//   1. The fail-closed file check: the files a plugin needs are DERIVED from its hooks.json, and every one must be
//      a real, non-empty, regular file inside the plugin folder (round 1 looked for two fixed files).
//   2. The CLI's start-up (system init) message: a plugin the CLI did not load, or reports an error for, stops
//      the session (SdkDriver with a fake SDK message stream).
//   3. The prompt.context hook cannot fail open: a throwing or odd input answers an empty context.
// Offline: nothing spawns the CLI. Every value here is synthetic (ZZ-T40-R2 markers, example.invalid).
import { cpSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertPluginsPresent,
  CONTEXT_PLUGIN_DIR,
  contextPlugins,
  inspectPlugin,
  missingPlugins,
  PLUGIN_MODULE_SUFFIXES,
  pluginLoadProblem,
  pluginProblems,
} from "../../src/session/personal-context.js";
import { SdkDriver } from "../../src/session/sdk-driver.js";
import type { DriverEvent } from "../../src/session/types.js";
import {
  dropAllContext,
  dropPersonalContext,
  register,
  withoutPersonalBlocks,
} from "../../std/plugins/ultron-context/hooks/register.js";

const NAME = "ultron-context";
const MARK = "ZZ-T40-R2-FILE-CONTENT";
const SECRET = "ZZ-T40-R2-ENV-VALUE-91ab";
const EMAIL = "zz-t40-r2@example.invalid";
const SHIPPED = [".claude-plugin/plugin.json", "hooks/hooks.json", "hooks/register.ts"];

let scratch: string;
beforeEach(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "zz t40 r2 ")));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

/** A copy of ultron's plugin in the scratch folder, optionally changed. */
function copy(name: string, change?: (dir: string) => void): string {
  const dir = join(scratch, name, NAME);
  cpSync(CONTEXT_PLUGIN_DIR, dir, { recursive: true });
  change?.(dir);
  return dir;
}
const manifestOf = (dir: string) => join(dir, ".claude-plugin", "plugin.json");
const hooksOf = (dir: string) => join(dir, "hooks", "hooks.json");
const moduleOf = (dir: string) => join(dir, "hooks", "register.ts");
const local = (path: unknown) => ({ plugins: [{ type: "local", path }] });
const modules = (dir: string, list: unknown) => writeFileSync(hooksOf(dir), JSON.stringify({ modules: list }), "utf8");

function problemOf(dir: unknown): string {
  const r = inspectPlugin(dir);
  return r.ok ? "" : r.problem;
}

/** Makes `path` a link to `target`; false where the OS refuses (a file link on Windows needs a privilege). */
function link(target: string, path: string, type: "file" | "junction"): boolean {
  try {
    symlinkSync(target, path, type);
    return true;
  } catch {
    return false;
  }
}

async function refusal(run: () => unknown): Promise<string> {
  try {
    await run();
    return "";
  } catch (e) {
    return String((e as Error).message);
  }
}

// ------------------------------------------------------------------ 1. the fail-closed file check

describe("T40 r2 the required files are derived from the plugin's own hooks.json", () => {
  it("the shipped plugin passes; its list is the manifest, hooks.json and every module hooks.json names", () => {
    expect(inspectPlugin(CONTEXT_PLUGIN_DIR)).toEqual({ ok: true, name: NAME, files: SHIPPED });
    expect(pluginProblems({ plugins: contextPlugins() })).toEqual([]);
    expect(missingPlugins({ plugins: contextPlugins() })).toEqual([]);
    expect(assertPluginsPresent({ plugins: contextPlugins() })).toEqual([
      { path: CONTEXT_PLUGIN_DIR, name: NAME, files: SHIPPED },
    ]);
    expect(inspectPlugin(copy("plain"))).toEqual({ ok: true, name: NAME, files: SHIPPED });
  });

  it("the tester's case: a copy with the manifest and hooks.json but no hooks/register.ts is refused, naming the file", () => {
    const dir = copy("nomodule", (d) => rmSync(moduleOf(d)));
    expect(problemOf(dir)).toMatch(/hooks\/register\.ts is missing/);
    expect(missingPlugins(local(dir))).toEqual([dir]);
    expect(() => assertPluginsPresent(local(dir))).toThrow(
      /plugin is missing or broken: hooks\/register\.ts is missing/,
    );
  });

  it("a module added to hooks.json later is required at once, with no change to the runtime", () => {
    const dir = copy("second", (d) => modules(d, ["./register.ts", "./lib/extra.mjs", "../root.js"]));
    expect(problemOf(dir)).toMatch(/hooks\/lib\/extra\.mjs is missing/);
    mkdirSync(join(dir, "hooks", "lib"));
    writeFileSync(join(dir, "hooks", "lib", "extra.mjs"), "export const register = () => {};\n", "utf8");
    expect(problemOf(dir)).toMatch(/root\.js is missing/);
    writeFileSync(join(dir, "root.js"), "export const register = () => {};\n", "utf8");
    expect(inspectPlugin(dir)).toEqual({
      ok: true,
      name: NAME,
      files: [...SHIPPED, "hooks/lib/extra.mjs", "root.js"],
    });
  });

  it("the suffixes are the ones the CLI loads, exactly as written (no .ts to .js guessing)", () => {
    expect([...PLUGIN_MODULE_SUFFIXES].sort()).toEqual([".cjs", ".cts", ".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"]);
    const dir = copy("suffix");
    for (const entry of ["./register.js", "./register", "./register.txt", "./register.ts.bak", "./hooks.json"]) {
      modules(dir, [entry]);
      expect(problemOf(dir), entry).toMatch(/is missing|suffix the CLI does not load/);
    }
    writeFileSync(join(dir, "hooks", "register.txt"), "export const register = () => {};\n", "utf8");
    modules(dir, ["./register.txt"]);
    expect(problemOf(dir), "an existing file with another suffix").toMatch(/suffix the CLI does not load/);
  });

  const odd: [string, (d: string) => void, RegExp][] = [
    ["an empty module", (d) => writeFileSync(moduleOf(d), ""), /hooks\/register\.ts is empty/],
    ["a blank module", (d) => writeFileSync(moduleOf(d), " \n\t\r\n"), /hooks\/register\.ts is empty/],
    [
      "a directory in the module's place",
      (d) => {
        rmSync(moduleOf(d));
        mkdirSync(moduleOf(d));
      },
      /hooks\/register\.ts is not a file/,
    ],
    ["no hooks.json", (d) => rmSync(hooksOf(d)), /hooks\/hooks\.json is missing/],
    ["an empty hooks.json", (d) => writeFileSync(hooksOf(d), ""), /hooks\/hooks\.json is empty/],
    [
      "a hooks.json that is not JSON",
      (d) => writeFileSync(hooksOf(d), `{ "modules": ["./register.ts"], "${MARK}"`),
      /hooks\/hooks\.json is not valid JSON/,
    ],
    ["a hooks.json that is a list", (d) => writeFileSync(hooksOf(d), '["./register.ts"]'), /names no modules/],
    ["a hooks.json that is a string", (d) => writeFileSync(hooksOf(d), '"./register.ts"'), /names no modules/],
    ["no modules key", (d) => writeFileSync(hooksOf(d), '{"hooks":{}}'), /names no modules/],
    ["an empty modules list", (d) => modules(d, []), /names no modules/],
    ["modules that is a string", (d) => modules(d, "./register.ts"), /names no modules/],
    ["a modules entry that is a number", (d) => modules(d, ["./register.ts", 5]), /entry that is not a path/],
    ["a modules entry that is null", (d) => modules(d, [null]), /entry that is not a path/],
    ["a modules entry that is empty", (d) => modules(d, [""]), /entry that is not a path/],
    ["a modules entry that is a list", (d) => modules(d, [["./register.ts"]]), /entry that is not a path/],
    [
      "a hooks folder that is a file",
      (d) => {
        rmSync(join(d, "hooks"), { recursive: true });
        writeFileSync(join(d, "hooks"), "x");
      },
      /hooks is not a folder/,
    ],
    ["no hooks folder", (d) => rmSync(join(d, "hooks"), { recursive: true }), /hooks\/hooks\.json is missing/],
    ["no manifest", (d) => rmSync(manifestOf(d)), /\.claude-plugin\/plugin\.json is missing/],
    ["no manifest folder", (d) => rmSync(join(d, ".claude-plugin"), { recursive: true }), /plugin\.json is missing/],
    ["an empty manifest", (d) => writeFileSync(manifestOf(d), ""), /plugin\.json is empty/],
    ["a manifest that is not JSON", (d) => writeFileSync(manifestOf(d), `{ ${MARK}`), /plugin\.json is not valid JSON/],
    ["a manifest that is a list", (d) => writeFileSync(manifestOf(d), "[]"), /plugin\.json has no name/],
    ["a manifest without a name", (d) => writeFileSync(manifestOf(d), '{"version":"1"}'), /plugin\.json has no name/],
    [
      "a manifest whose name is a number",
      (d) => writeFileSync(manifestOf(d), '{"name":5}'),
      /plugin\.json has no name/,
    ],
    ["a manifest whose name is empty", (d) => writeFileSync(manifestOf(d), '{"name":""}'), /plugin\.json has no name/],
    [
      "a directory in the manifest's place",
      (d) => {
        rmSync(manifestOf(d));
        mkdirSync(manifestOf(d));
      },
      /plugin\.json is not a file/,
    ],
  ];
  for (const [label, change, want] of odd) {
    it(`${label}: refused before query(), in one line that quotes no file content`, async () => {
      const dir = copy("odd", change);
      expect(problemOf(dir)).toMatch(want);
      expect(missingPlugins(local(dir))).toEqual([dir]);
      const calls: unknown[] = [];
      const query = ((a: unknown) => {
        calls.push(a);
        return (async function* () {})();
      }) as never;
      const msg = await refusal(async () => {
        for await (const _ of new SdkDriver({ query, allowApiKey: true }).run({
          key: "X.y",
          prompt: "p",
          options: local(dir),
        }))
          void _;
      });
      expect(msg).toMatch(/plugin is missing or broken/);
      expect(msg).toMatch(want);
      expect(msg).toContain(dir);
      expect(msg).not.toContain("\n");
      expect(msg).not.toContain(MARK);
      expect(calls).toEqual([]);
    });
  }

  it("a modules entry that leaves the plugin folder is refused, even when the file it names exists", () => {
    const dir = copy("escape");
    const outside = join(scratch, "escape", "x.ts");
    writeFileSync(outside, "export const register = () => {};\n", "utf8");
    // A sibling folder whose name starts with the plugin's name is outside too.
    mkdirSync(`${dir}-twin`);
    writeFileSync(join(`${dir}-twin`, "register.ts"), "export const register = () => {};\n", "utf8");
    const twin = `../../${NAME}-twin/register.ts`;
    for (const entry of ["../../x.ts", "..\\..\\x.ts", "../..", "..", ".", twin]) {
      modules(dir, [entry]);
      expect(problemOf(dir), entry).not.toBe("");
    }
    for (const entry of ["../../x.ts", "../..", "../../../x.ts", twin]) {
      modules(dir, [entry]);
      expect(problemOf(dir), entry).toMatch(/outside the plugin folder/);
    }
    // An absolute path is not "one path, relative to that file", even when it points inside the plugin.
    for (const entry of [outside, outside.split("\\").join("/"), moduleOf(dir)]) {
      modules(dir, [entry]);
      expect(problemOf(dir), entry).toMatch(/is not a relative path/);
    }
  });

  it("a link in a required file's place is refused (skipped where the OS refuses file links)", () => {
    for (const file of [moduleOf, hooksOf, manifestOf]) {
      const dir = copy(`link-${basename(file(""))}`);
      const real = join(scratch, `real-${basename(file(""))}`);
      renameSync(file(dir), real);
      if (!link(real, file(dir), "file")) continue;
      expect(problemOf(dir), file(dir)).toMatch(/is a link/);
      expect(missingPlugins(local(dir))).toEqual([dir]);
    }
  });

  it("a linked folder inside the plugin, or a linked plugin folder, is refused (a junction on Windows)", () => {
    for (const sub of ["hooks", ".claude-plugin"]) {
      const dir = copy(`junction-${sub}`);
      const real = join(scratch, `real-${sub}`);
      renameSync(join(dir, sub), real);
      if (!link(real, join(dir, sub), "junction")) continue;
      expect(problemOf(dir), sub).toMatch(new RegExp(`${sub.replace(".", "\\.")} is a link`));
    }
    const real = copy("whole");
    const linked = join(scratch, "linked-plugin");
    if (link(real, linked, "junction")) {
      expect(inspectPlugin(real).ok).toBe(true);
      expect(problemOf(linked)).toMatch(/plugin folder is a link/);
    }
  });

  it("the plugin folder itself: missing, a file, a relative path, not a path", () => {
    expect(problemOf(join(scratch, "nope"))).toMatch(/plugin folder is missing/);
    const file = join(scratch, "a-file");
    writeFileSync(file, "x");
    expect(problemOf(file)).toMatch(/plugin folder is not a folder/);
    expect(problemOf(relative(process.cwd(), CONTEXT_PLUGIN_DIR))).toMatch(/not an absolute path/);
    for (const bad of ["", 5, null, undefined, {}, ["x"]]) expect(problemOf(bad), String(bad)).toMatch(/absolute path/);
  });

  it("options.plugins: absent names nothing; an entry ultron cannot verify refuses; every bad entry is named", () => {
    expect(pluginProblems({})).toEqual([]);
    expect(pluginProblems({ plugins: undefined })).toEqual([]);
    expect(pluginProblems({ plugins: [] })).toEqual([]);
    expect(assertPluginsPresent({})).toEqual([]);
    for (const plugins of ["x", 5, {}, true]) {
      expect(pluginProblems({ plugins }).length, JSON.stringify(plugins)).toBe(1);
      expect(() => assertPluginsPresent({ plugins })).toThrow(
        /plugin is missing or broken: options\.plugins is not a list/,
      );
    }
    for (const entry of [
      null,
      "x",
      5,
      [],
      { type: "remote", path: CONTEXT_PLUGIN_DIR },
      { path: CONTEXT_PLUGIN_DIR },
    ]) {
      expect(() => assertPluginsPresent({ plugins: [entry] }), JSON.stringify(entry)).toThrow(
        /not a local folder entry/,
      );
    }
    for (const path of [undefined, 5, "", "rel/dir"]) {
      expect(() => assertPluginsPresent(local(path)), String(path)).toThrow(/absolute path/);
    }
    const broken = copy("two", (d) => rmSync(moduleOf(d)));
    const gone = join(scratch, "gone");
    const options = { plugins: [...contextPlugins(), { type: "local", path: broken }, { type: "local", path: gone }] };
    expect(missingPlugins(options)).toEqual([broken, gone]);
    expect(() => assertPluginsPresent(options)).toThrow(/hooks\/register\.ts is missing/);
  });

  it("the refusal never carries an environment value", () => {
    vi.stubEnv("ZZ_T40_R2_SECRET", SECRET);
    const dir = copy("env", (d) => writeFileSync(hooksOf(d), `{"modules": ${SECRET}`));
    const msg = String((inspectPlugin(dir) as { problem?: string }).problem);
    expect(msg).toMatch(/not valid JSON/);
    expect(msg).not.toContain(SECRET);
    expect(() => assertPluginsPresent(local(dir))).toThrow(/plugin is missing or broken/);
    expect(String(refusalSync(() => assertPluginsPresent(local(dir))))).not.toContain(SECRET);
  });
});

function refusalSync(run: () => unknown): string {
  try {
    run();
    return "";
  } catch (e) {
    return String((e as Error).message);
  }
}

// ------------------------------------------------------------------ 2. the CLI's start-up message

const row = (path: string, name = NAME) => ({ name, path, version: "0.1.0" });
const init = (extra: Record<string, unknown>) => ({
  type: "system",
  subtype: "init",
  session_id: "zz-s1",
  claude_code_version: "0.0.0-zz",
  tools: ["Read"],
  ...extra,
});
const success = { type: "result", subtype: "success", is_error: false, session_id: "zz-s1", num_turns: 1 };

describe("T40 r2 pluginLoadProblem: what the CLI's start-up message says about ultron's plugin", () => {
  const P = CONTEXT_PLUGIN_DIR;
  const named = [{ name: NAME, path: P }];
  const judge = (extra: Record<string, unknown>, cwd?: string) => pluginLoadProblem(init(extra), named, cwd);

  it("listed and no errors: no problem (also next to other plugins and their errors)", () => {
    expect(judge({ plugins: [row(P)] })).toBeUndefined();
    expect(judge({ plugins: [row(P)], plugin_errors: [] })).toBeUndefined();
    expect(judge({ plugins: [row(P)], plugin_errors: null })).toBeUndefined();
    const other = join(scratch, "zz-other");
    expect(
      judge({
        plugins: [row(other, "zz-other"), row(P)],
        plugin_errors: [
          { plugin: "zz-other@zz-market", type: "hook-load-failed", message: MARK },
          { plugin: "zz-third@zz-market", type: "path-not-found", message: MARK, path: other },
        ],
      }),
      "another plugin's load error is not ultron's (the owner's own plugins: backlog)",
    ).toBeUndefined();
  });

  it("not listed: a problem that names the plugin and its folder", () => {
    for (const plugins of [[], [row(join(scratch, "zz-other"), "zz-other")], [null, 5, "x", {}]]) {
      const p = judge({ plugins });
      expect(p, JSON.stringify(plugins)).toMatch(/session plugin did not load/);
      expect(p).toMatch(/ultron-context is not in the CLI's start-up list/);
      expect(p).toContain(P);
      expect(p).not.toContain("\n");
    }
  });

  it("a row with the plugin's name at ANOTHER folder is not ultron's plugin", () => {
    const elsewhere = copy("elsewhere");
    expect(judge({ plugins: [row(elsewhere)] })).toMatch(/not in the CLI's start-up list/);
    expect(judge({ plugins: [row(elsewhere), row(P)] })).toBeUndefined();
  });

  it("the same folder in another spelling still counts; so does a row with the name and no path", () => {
    const dir = copy("spelling");
    const mine = [{ name: NAME, path: dir }];
    const spellings = [
      dir,
      dir.split("\\").join("/"),
      `${dir}${process.platform === "win32" ? "\\" : "/"}`,
      join(dir, "hooks", ".."),
      relative(scratch, dir),
    ];
    if (process.platform === "win32") spellings.push(dir.toUpperCase(), dir.toLowerCase(), `\\\\?\\${dir}`);
    for (const path of spellings) {
      expect(pluginLoadProblem(init({ plugins: [row(path)] }), mine, scratch), path).toBeUndefined();
    }
    expect(pluginLoadProblem(init({ plugins: [row(dir, `${NAME}@inline`)] }), mine, scratch)).toBeUndefined();
    expect(pluginLoadProblem(init({ plugins: [{ name: NAME }] }), mine, scratch)).toBeUndefined();
    expect(pluginLoadProblem(init({ plugins: [{ name: "zz-other" }] }), mine, scratch)).toMatch(/not in the CLI/);
  });

  it("an error that names the plugin (by name, name@marketplace, inline[N], path, lock) is a problem, listed or not", () => {
    const errors: Record<string, unknown>[] = [
      { plugin: NAME, type: "hook-load-failed", message: MARK },
      { plugin: `${NAME}@zz-market`, type: "hook-load-failed", message: MARK },
      { plugin: "inline[0]", type: "path-not-found", message: MARK, path: P },
      { plugin: "inline[3]", type: "manifest-validation-error", message: MARK },
      { plugin: "zz-x@zz-market", type: "generic-error", message: MARK, path: P.split("\\").join("/") },
      { plugin: "zz-x", type: "generic-error", message: MARK, managed_lock: { plugin_enabled: false, name: NAME } },
      { type: "generic-error", message: MARK },
    ];
    for (const e of errors) {
      for (const plugins of [[row(P)], []]) {
        const p = judge({ plugins, plugin_errors: [e] });
        expect(p, JSON.stringify(e)).toMatch(
          /session plugin did not load: the CLI reported a load error for ultron-context/,
        );
        expect(p).toContain(String(e.type));
        expect(p, "the CLI's message text is never copied").not.toContain(MARK);
        expect(p).not.toContain("\n");
      }
    }
    for (const junk of [null, "x", 5, []]) {
      expect(judge({ plugins: [row(P)], plugin_errors: [junk] }), JSON.stringify(junk)).toMatch(/load error/);
    }
  });

  it("only a cleaned, short copy of the error type is quoted", () => {
    const type = `hook-load-failed\n${MARK} ${EMAIL} ${"x".repeat(200)}`;
    const p = String(judge({ plugins: [row(P)], plugin_errors: [{ plugin: NAME, type, message: MARK }] }));
    expect(p).toMatch(/load error/);
    expect(p).not.toContain("\n");
    expect(p).not.toContain(EMAIL);
    expect(p).not.toContain("x".repeat(60));
    expect(String(judge({ plugins: [row(P)], plugin_errors: [{ plugin: NAME, type: 5 }] }))).toMatch(/load error/);
  });

  it("a start-up message ultron cannot read is a problem; one without a plugins list is not judged", () => {
    for (const plugins of [null, "x", 5, {}, true]) {
      expect(judge({ plugins }), JSON.stringify(plugins)).toMatch(/did not load: the CLI's start-up message/);
    }
    for (const plugin_errors of ["x", 5, {}, true]) {
      expect(judge({ plugins: [row(P)], plugin_errors }), JSON.stringify(plugin_errors)).toMatch(/did not load/);
    }
    expect(judge({}), "no plugins key (the acceptance tests' fake streams)").toBeUndefined();
    expect(judge({ plugin_errors: [{ plugin: NAME, type: "hook-load-failed" }] })).toMatch(/load error/);
    for (const notInit of [null, undefined, "x", 5, []]) expect(pluginLoadProblem(notInit, named)).toBeUndefined();
  });

  it("no plugin named: nothing to judge, whatever the message says", () => {
    expect(pluginLoadProblem(init({ plugins: [] }), [])).toBeUndefined();
    expect(pluginLoadProblem(init({ plugins: "x", plugin_errors: [{ plugin: "inline[0]" }] }), [])).toBeUndefined();
  });

  it("two plugins named: each must be listed; the first one that is not is named", () => {
    const second = copy("second-plugin");
    const two = [...named, { name: "zz-second", path: second }];
    expect(pluginLoadProblem(init({ plugins: [row(P), row(second, "zz-second")] }), two)).toBeUndefined();
    expect(pluginLoadProblem(init({ plugins: [row(P)] }), two)).toMatch(/zz-second is not in the CLI's start-up list/);
  });
});

/** A fake SDK `Query`: an async iterator with `close()`, counting what the driver does to it. */
function fakeQuery(messages: unknown[], withClose = true) {
  const seen = { calls: 0, pulled: 0, closed: 0, returned: 0 };
  let i = 0;
  const stream: Record<string | symbol, unknown> = {
    [Symbol.asyncIterator]() {
      return stream;
    },
    async next() {
      seen.pulled++;
      return i < messages.length ? { value: messages[i++], done: false } : { value: undefined, done: true };
    },
    async return() {
      seen.returned++;
      return { value: undefined, done: true };
    },
  };
  if (withClose) {
    stream.close = () => {
      seen.closed++;
    };
  }
  const query = (() => {
    seen.calls++;
    return stream;
  }) as never;
  return { query, seen };
}

async function drive(
  query: never,
  options: Record<string, unknown>,
): Promise<{ events: DriverEvent[]; error: string }> {
  const events: DriverEvent[] = [];
  try {
    for await (const e of new SdkDriver({ query, allowApiKey: true }).run({ key: "X.y", prompt: "p", options })) {
      events.push(e);
    }
    return { events, error: "" };
  } catch (e) {
    return { events, error: String((e as Error).message) };
  }
}

describe("T40 r2 SdkDriver reads the start-up message and stops a session whose plugin did not load", () => {
  const P = CONTEXT_PLUGIN_DIR;
  const options = () => ({ cwd: scratch, plugins: contextPlugins(), abortController: new AbortController() });

  it("the normal run (plugin listed, no errors) is unchanged: progress, then one result; nothing closed or aborted", async () => {
    const o = options();
    const f = fakeQuery([init({ plugins: [row(P)] }), { type: "assistant", session_id: "zz-s1" }, success]);
    const r = await drive(f.query, o);
    expect(r.error).toBe("");
    expect(r.events.map((e) => e.type)).toEqual(["progress", "progress", "result"]);
    expect(f.seen).toMatchObject({ calls: 1, closed: 0 });
    expect(o.abortController.signal.aborted).toBe(false);
  });

  it("a fake stream whose init message has no plugins list (the acceptance tests' streams) still passes", async () => {
    const f = fakeQuery([{ type: "system", subtype: "init", session_id: "zz-s1", tools: ["Read"] }, success]);
    const r = await drive(f.query, options());
    expect(r.error).toBe("");
    expect(r.events.map((e) => e.type)).toEqual(["progress", "result"]);
  });

  it("not listed: the stream is closed, the controller aborted, nothing more is read, no event is sent", async () => {
    vi.stubEnv("ZZ_T40_R2_SECRET", SECRET);
    const o = options();
    const f = fakeQuery([init({ plugins: [] }), { type: "assistant", session_id: "zz-s1", text: EMAIL }, success]);
    const r = await drive(f.query, o);
    expect(r.error).toMatch(/session plugin did not load: ultron-context is not in the CLI's start-up list/);
    expect(r.error).toMatch(/session stopped/);
    expect(r.events, "no progress and no result event").toEqual([]);
    expect(f.seen.pulled, "only the init message was read").toBe(1);
    expect(f.seen.closed).toBe(1);
    expect(f.seen.returned).toBeGreaterThanOrEqual(1);
    expect(o.abortController.signal.aborted).toBe(true);
    expect(r.error).not.toContain(SECRET);
    expect(r.error).not.toContain(EMAIL);
    expect(r.error).not.toContain("\n");
  });

  it("a load error for the plugin stops the session even when the plugin is listed; the CLI's text is not copied", async () => {
    const o = options();
    const f = fakeQuery([
      init({ plugins: [row(P)], plugin_errors: [{ plugin: "inline[0]", type: "hook-load-failed", message: MARK }] }),
      success,
    ]);
    const r = await drive(f.query, o);
    expect(r.error).toMatch(/load error for ultron-context \(hook-load-failed\)/);
    expect(r.error).not.toContain(MARK);
    expect(r.events).toEqual([]);
    expect(f.seen).toMatchObject({ pulled: 1, closed: 1 });
    expect(o.abortController.signal.aborted).toBe(true);
  });

  it("every init message is judged: a second turn's message that drops the plugin stops the session", async () => {
    const f = fakeQuery([
      init({ plugins: [row(P)] }),
      { type: "assistant", session_id: "zz-s1" },
      init({ plugins: [] }),
      success,
    ]);
    const r = await drive(f.query, options());
    expect(r.error).toMatch(/did not load/);
    expect(r.events.map((e) => e.type)).toEqual(["progress", "progress"]);
    expect(f.seen).toMatchObject({ pulled: 3, closed: 1 });
  });

  it("a stream without close() and options without a controller: still stopped (the iterator is returned)", async () => {
    const f = fakeQuery([init({ plugins: [] }), success], false);
    const r = await drive(f.query, { cwd: scratch, plugins: contextPlugins() });
    expect(r.error).toMatch(/did not load/);
    expect(f.seen.returned).toBeGreaterThanOrEqual(1);
    expect(f.seen.pulled).toBe(1);
    let finished = false;
    const gen = (() =>
      (async function* () {
        try {
          yield init({ plugins: [] });
          yield success;
        } finally {
          finished = true;
        }
      })()) as never;
    expect((await drive(gen, options())).error).toMatch(/did not load/);
    expect(finished, "a plain generator stream is ended").toBe(true);
  });

  it("a close() or abort() that throws does not hide the refusal", async () => {
    const f = fakeQuery([init({ plugins: [] }), success]);
    const stream = (f.query as unknown as () => Record<string, unknown>)();
    stream.close = () => {
      throw new Error("zz close failed");
    };
    const r = await drive((() => stream) as never, options());
    expect(r.error).toMatch(/did not load/);
  });

  it("options that name no plugin are never judged (T06 pass-through)", async () => {
    const f = fakeQuery([init({ plugins: [], plugin_errors: [{ plugin: "inline[0]", type: "x" }] }), success]);
    const r = await drive(f.query, { cwd: scratch });
    expect(r.error).toBe("");
    expect(r.events.map((e) => e.type)).toEqual(["progress", "result"]);
  });

  it("a plugin missing on disk is refused before query(); the start-up check never runs", async () => {
    const dir = copy("gone-module", (d) => rmSync(moduleOf(d)));
    const f = fakeQuery([init({ plugins: [row(dir)] }), success]);
    const r = await drive(f.query, { cwd: scratch, plugins: [{ type: "local", path: dir }] });
    expect(r.error).toMatch(/plugin is missing or broken: hooks\/register\.ts is missing/);
    expect(f.seen.calls).toBe(0);
  });
});

// ------------------------------------------------------------------ 3. the hook cannot fail open

type Block = { name: string; text: string };
type Ctx = Parameters<typeof dropPersonalContext>[1];
const emailBlock = (): Block => ({ name: "userEmail", text: `The user's email address is ${EMAIL}.` });
const dateBlock = (): Block => ({ name: "currentDate", text: "Today's date is 2031-01-02." });
const echo = async (e: Ctx) => ({ blocks: e.blocks });

function revoked(): unknown {
  const p = Proxy.revocable({}, {});
  p.revoke();
  return p.proxy;
}

describe("T40 r2 the prompt.context hook answers an empty context when it cannot do its job", () => {
  it("dropAllContext answers { blocks: [] }, a new object each time", () => {
    expect(dropAllContext()).toEqual({ blocks: [] });
    expect(dropAllContext()).not.toBe(dropAllContext());
    expect(dropAllContext().blocks).not.toBe(dropAllContext().blocks);
  });

  it("a next that throws or rejects: no throw, an empty context (never the unfiltered one)", async () => {
    const input = { blocks: [emailBlock(), dateBlock()] };
    const failing: ((e: Ctx) => Promise<Ctx>)[] = [
      () => {
        throw new Error("zz below failed");
      },
      () => Promise.reject(new Error("zz below rejected")),
      () => Promise.reject(undefined),
    ];
    for (const next of failing) {
      const r = await dropPersonalContext({}, input, next);
      expect(r).toEqual({ blocks: [] });
    }
  });

  it("an input the hook cannot read: no throw, an empty context", async () => {
    const throwing = {
      get blocks(): never {
        throw new Error("zz blocks getter");
      },
    };
    for (const e of [null, undefined, "userEmail", 5, [emailBlock()], throwing, revoked()]) {
      const r = await dropPersonalContext({}, e as never, echo);
      expect(r, String(typeof e)).toEqual({ blocks: [] });
    }
  });

  it("an answer from below the hook cannot read: an empty context; odd entries in it are dropped", async () => {
    const input = { blocks: [emailBlock(), dateBlock()] };
    for (const answer of [undefined, null, "userEmail", 5, [emailBlock()], revoked()]) {
      const r = await dropPersonalContext({}, input, async () => answer as never);
      expect(r, String(typeof answer)).toEqual({ blocks: [] });
    }
    const r = await dropPersonalContext({}, input, async () => ({
      blocks: [emailBlock(), null, 5, "userEmail", { name: "userEmail" }, { text: EMAIL }, dateBlock()] as never,
      instructionFiles: [],
    }));
    expect(r).toEqual({ blocks: [dateBlock()], instructionFiles: [] });
  });

  it("withoutPersonalBlocks keeps only well-shaped blocks; an entry it cannot read is dropped, never kept", () => {
    const badName = {
      get name(): never {
        throw new Error("zz name getter");
      },
      text: EMAIL,
    };
    const blocks = [
      dateBlock(),
      badName,
      revoked(),
      { name: "currentDate" },
      { name: 5, text: EMAIL },
      { name: Object("userEmail"), text: EMAIL },
      { name: "zzNote", text: 5 },
      emailBlock(),
      { name: "attachedProject", text: "zz project", extra: { deep: [1] } },
    ];
    expect(withoutPersonalBlocks(blocks as never)).toEqual([
      dateBlock(),
      { name: "attachedProject", text: "zz project", extra: { deep: [1] } },
    ]);
    expect(JSON.stringify(withoutPersonalBlocks(blocks as never))).not.toContain(EMAIL);
    for (const junk of [revoked(), null, undefined, "userEmail", 5, { length: 1, 0: emailBlock() }]) {
      expect(withoutPersonalBlocks(junk as never)).toEqual([]);
    }
  });

  it("register gives the registration one .catch handler, and that handler answers an empty context", () => {
    const hooks: unknown[] = [];
    const handlers: unknown[] = [];
    register(((event: string, hook: unknown) => {
      hooks.push([event, hook]);
      return {
        catch: (h: unknown) => {
          handlers.push(h);
        },
      };
    }) as never);
    expect(hooks).toEqual([["prompt.context", dropPersonalContext]]);
    expect(handlers).toEqual([dropAllContext]);
    expect((handlers[0] as () => unknown)()).toEqual({ blocks: [] });
  });

  it("register never throws: an on() that returns nothing, no .catch, or a .catch that throws still adds the hook", () => {
    const returns: unknown[] = [
      undefined,
      null,
      5,
      "x",
      {},
      { catch: "x" },
      {
        catch: () => {
          throw new Error("zz catch refused");
        },
      },
      revoked(),
    ];
    for (const value of returns) {
      const events: string[] = [];
      expect(() =>
        register(((event: string) => {
          events.push(event);
          return value;
        }) as never),
      ).not.toThrow();
      expect(events).toEqual(["prompt.context"]);
    }
  });

  it("the normal answer is unchanged: the e-mail block goes, the rest stays in order, other fields pass through", async () => {
    const input = Object.freeze({
      blocks: Object.freeze([emailBlock(), dateBlock()]),
      instructionFiles: Object.freeze([]),
    });
    const r = await dropPersonalContext({}, input, async (e) => ({ ...e, zzExtra: 1 }));
    expect(r).toEqual({ blocks: [dateBlock()], instructionFiles: [], zzExtra: 1 });
  });
});
