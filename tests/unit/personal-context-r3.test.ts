// T40 round 3 developer unit tests (sdlc/v0/tasks/T40/plan.md, "Round 3").
//
// WHAT THESE TESTS CANNOT SEE: whether the claude CLI loads ultron's hooks module, whether its hook fires, and what
// the model is sent. Round 2's module stored the value of `on(...)`; both real CLIs (2.1.331, 2.1.332) refused it at
// load, the start-up message said nothing, the account e-mail reached the model in every session, and every offline
// test was green, because a fake `on` accepts any spelling. The guard for that is task T33 (`npm run test:live`:
// `claude plugin validate` and the T40 transcript scanner). This file holds the offline tripwires in front of it:
//   1. the CLI's load rule for a registration, checked on every module the plugin names;
//   2. a pin on the plugin's bytes and on the SDK version, so a change is red until the real CLIs were asked again;
//   3. the `<folder>@inline` error tag; 4. the honest wording of the start-up alarm.
// Offline: nothing spawns the CLI. Every value here is synthetic (ZZ-T40-R3 markers, example.invalid).
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertPluginsPresent,
  CONTEXT_PLUGIN_DIR,
  contextPlugins,
  inspectPlugin,
  PLUGIN_MODULE_SUFFIXES,
  pluginLoadProblem,
} from "../../src/session/personal-context.js";
import { SdkDriver } from "../../src/session/sdk-driver.js";
import { dropAllContext, dropPersonalContext, register } from "../../std/plugins/ultron-context/hooks/register.js";

const NAME = "ultron-context";
const MARK = "ZZ-T40-R3-CLI-MESSAGE";
const EMAIL = "zz-t40-r3@example.invalid";

let scratch: string;
beforeEach(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "zz t40 r3 ")));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** A copy of ultron's plugin at `<scratch>/<sub>/<folder>`. */
function copyAs(sub: string, folder = NAME): string {
  const dir = join(scratch, sub, folder);
  cpSync(CONTEXT_PLUGIN_DIR, dir, { recursive: true });
  return dir;
}

// ------------------------------------------------------------------ 1. the CLI's load rule for a registration

interface Registered {
  event: string;
  hook: string;
  /** The text of the one `.catch(handler)` argument; undefined for a registration without a handler. */
  handler: string | undefined;
}

interface LoadRule {
  /** One line per break of the rule; empty when the module obeys it. */
  problems: string[];
  registrations: Registered[];
}

/**
 * The claude CLI's load rule for the registrations of a hooks module, as `claude plugin validate` (2.1.331 and
 * 2.1.332) states it: "the value of on(event) is kept (assigned, passed, read, or returned from a nested
 * function); it takes .catch(handler) where it is called and nothing else". The CLI reads the compiled source, so
 * type-only wrappers (`as`, `!`, `satisfies`, parentheses) are looked through.
 *
 * Deliberately STRICTER than the CLI: only the spellings measured to load are allowed. `on` (the first parameter
 * of the exported `register`) may only be called, directly in `register` (not in a nested function), with a
 * literal event name; the call's value is dropped (a statement, or the expression body of `register`) or takes
 * exactly one `.catch(handler)` whose own value is dropped.
 */
function loadRule(source: string, file = "module.ts"): LoadRule {
  const kind = /\.(tsx|jsx)$/.test(file)
    ? ts.ScriptKind.TSX
    : /\.[cm]?js$/.test(file)
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true, kind);
  const problems: string[] = [];
  const registrations: Registered[] = [];
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const textOf = (n: ts.Node) => n.getText(sf).split("\n")[0]?.slice(0, 100) ?? "";
  const isWrapper = (n: ts.Node) =>
    ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n);
  const unwrap = (n: ts.Expression): ts.Expression => {
    let at = n;
    while (isWrapper(at)) at = (at as ts.ParenthesizedExpression).expression;
    return at;
  };
  const up = (n: ts.Node): ts.Node => {
    let at = n;
    while (at.parent && isWrapper(at.parent)) at = at.parent;
    return at;
  };
  const exported = (n: ts.Node) =>
    ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

  const found: ts.FunctionLikeDeclaration[] = [];
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name?.text === "register" && exported(st)) found.push(st);
    if (!ts.isVariableStatement(st) || !exported(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || d.name.text !== "register" || !d.initializer) continue;
      const init = unwrap(d.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) found.push(init);
    }
  }
  const fn = found[0];
  if (fn === undefined || found.length !== 1) {
    return { problems: [`the module exports ${found.length} register functions, not one`], registrations };
  }
  const first = fn.parameters[0];
  if (first === undefined) return { problems, registrations }; // registers nothing
  if (!ts.isIdentifier(first.name) || first.dotDotDotToken !== undefined) {
    return { problems: ["register's first parameter is not a plain name"], registrations };
  }
  const onName = first.name.text;
  const dropped = (n: ts.Node) => ts.isExpressionStatement(n.parent) || n.parent === fn;
  const enclosing = (n: ts.Node): ts.Node | undefined => {
    let at: ts.Node | undefined = n.parent;
    while (at !== undefined && !ts.isFunctionLike(at)) at = at.parent;
    return at;
  };

  const judge = (id: ts.Identifier): void => {
    const call = id.parent;
    const where = `line ${lineOf(id)}`;
    if (!ts.isCallExpression(call) || call.expression !== id || call.questionDotToken !== undefined) {
      problems.push(
        `${where}: ${onName} is used without being called (passed, assigned, read or aliased): ${textOf(id.parent)}`,
      );
      return;
    }
    if (enclosing(call) !== fn) {
      problems.push(`${where}: ${onName}(...) is called in a nested function: ${textOf(call)}`);
      return;
    }
    const event = call.arguments[0];
    if (event === undefined || !(ts.isStringLiteral(event) || ts.isNoSubstitutionTemplateLiteral(event))) {
      problems.push(`${where}: the event of ${onName}(...) is not a literal string: ${textOf(call)}`);
      return;
    }
    const hook = call.arguments[call.arguments.length - 1];
    const made: Registered = {
      event: event.text,
      hook: hook === undefined ? "" : hook.getText(sf),
      handler: undefined,
    };
    const top = up(call);
    if (dropped(top)) {
      registrations.push(made);
      return;
    }
    const access = top.parent;
    const chained =
      ts.isPropertyAccessExpression(access) &&
      access.expression === top &&
      access.name.text === "catch" &&
      access.questionDotToken === undefined &&
      ts.isCallExpression(access.parent) &&
      access.parent.expression === access &&
      access.parent.questionDotToken === undefined
        ? access.parent
        : undefined;
    const handler = chained?.arguments[0];
    if (
      chained === undefined ||
      handler === undefined ||
      chained.arguments.length !== 1 ||
      ts.isSpreadElement(handler)
    ) {
      problems.push(
        `${where}: the value of ${onName}(...) is kept; it takes .catch(handler) where it is called and nothing else: ${textOf(top.parent)}`,
      );
      return;
    }
    if (!dropped(up(chained))) {
      problems.push(`${where}: the value of ${onName}(...).catch(...) is kept: ${textOf(up(chained).parent)}`);
      return;
    }
    registrations.push({ ...made, handler: handler.getText(sf) });
  };

  const isOwnName = (id: ts.Identifier): boolean => {
    const p = id.parent;
    if (ts.isShorthandPropertyAssignment(p)) return false; // `{ on }` reads it
    if (ts.isPropertyAccessExpression(p)) return p.name === id; // `x.on`
    return (
      (ts.isPropertyAssignment(p) ||
        ts.isMethodDeclaration(p) ||
        ts.isPropertySignature(p) ||
        ts.isMethodSignature(p)) &&
      p.name === id
    );
  };
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && n.text === onName && n !== first.name && !isOwnName(n)) judge(n);
    ts.forEachChild(n, visit);
  };
  for (const p of fn.parameters.slice(1)) visit(p);
  if (fn.body) visit(fn.body);
  return { problems, registrations };
}

/** The hooks modules ultron's plugin names, from the plugin's own hooks.json (as the runtime's file check reads it). */
function shippedModules(): { file: string; source: string }[] {
  const r = inspectPlugin(CONTEXT_PLUGIN_DIR);
  if (!r.ok) throw new Error(`the shipped plugin does not pass the file check: ${r.problem}`);
  return r.files
    .filter((f) => f !== ".claude-plugin/plugin.json" && f !== "hooks/hooks.json")
    .map((file) => ({ file, source: readFileSync(join(CONTEXT_PLUGIN_DIR, ...file.split("/")), "utf8") }));
}

const WHY =
  "CLI 2.1.331 and 2.1.332 refuse a hooks module that keeps the value of on(...): it does not load, the start-up message does not say so, and the account e-mail is sent (T40 round 2). See sdlc/v0/tasks/T40/plan.md, Round 3";

describe("T40 r3 the load-rule check itself", () => {
  it("the spellings measured to load pass, with what they register", () => {
    const loaded: [string, Registered[]][] = [
      [
        `export const register = (on) => on("prompt.context", h);`,
        [{ event: "prompt.context", hook: "h", handler: undefined }],
      ],
      [
        `export const register = (on) => { on("prompt.context", h); };`,
        [{ event: "prompt.context", hook: "h", handler: undefined }],
      ],
      [
        `export const register = (on) => { on("prompt.context", h).catch(d); };`,
        [{ event: "prompt.context", hook: "h", handler: "d" }],
      ],
      [
        `export const register = (on: On): void => { (on("prompt.context", h) as unknown as R).catch(d); };`,
        [{ event: "prompt.context", hook: "h", handler: "d" }],
      ],
      [
        `export function register(on) { on("prompt.context", h).catch(() => ({ blocks: [] })); }`,
        [{ event: "prompt.context", hook: "h", handler: "() => ({ blocks: [] })" }],
      ],
      // Round 3's own spelling: validated by `claude plugin validate` on both CLIs (plan.md, Round 3).
      [
        `export const register = (on: On): void => { try { on("prompt.context", h).catch(d); } catch { /* guarded */ } };`,
        [{ event: "prompt.context", hook: "h", handler: "d" }],
      ],
      [
        `export const register = (on) => { on("tool.call", { tool: "Edit" }, g).catch(d); on("prompt.context", h); };`,
        [
          { event: "tool.call", hook: "g", handler: "d" },
          { event: "prompt.context", hook: "h", handler: undefined },
        ],
      ],
      [`export const register = () => {};`, []],
    ];
    for (const [source, registrations] of loaded)
      expect(loadRule(source), source).toEqual({ problems: [], registrations });
  });

  it("round 2's spelling (the registration stored, the handler set later) is reported with its line", () => {
    const round2 = [
      "export const register = (on: On): void => {",
      '  const registration = on("prompt.context", dropPersonalContext);',
      "  try {",
      "    const handle = (registration as Registration | null | undefined)?.catch;",
      '    if (typeof handle === "function") handle.call(registration, dropAllContext);',
      "  } catch {",
      "    // The hook is registered; it guards itself.",
      "  }",
      "};",
    ].join("\n");
    const r = loadRule(round2);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toMatch(/^line 2: the value of on\(\.\.\.\) is kept/);
    expect(r.registrations).toEqual([]);
  });

  it("every kept, passed, read, aliased, nested, returned or oddly chained spelling is reported", () => {
    const refused = [
      // The tester's five (tests/acceptance/T40/verify2.test.ts).
      `export const register = (on) => { const r = on("prompt.context", h); r.catch(d); };`,
      `export const register = (on) => { keep(on("prompt.context", h)); };`,
      `export const register = (on) => { const f = () => on("prompt.context", h); f(); };`,
      `export const register = (on) => { on("prompt.context", h).catch(d).x; };`,
      `export const register = (on) => { let r; r = on("prompt.context", h); };`,
      // Kept in other ways.
      `export const register = (on) => { return on("prompt.context", h); };`,
      `export const register = (on) => { void on("prompt.context", h); };`,
      `export const register = async (on) => { await on("prompt.context", h); };`,
      `export const register = (on) => { x = on("prompt.context", h).catch(d); };`,
      `export const register = (on) => { [on("prompt.context", h)]; };`,
      `export const register = (on) => { ({ r: on("prompt.context", h) }); };`,
      `export const register = (on) => { on("prompt.context", h) || fail(); };`,
      // `on` itself passed, aliased or read.
      `export const register = (on) => { const o = on; o("prompt.context", h); };`,
      `export const register = (on) => { add(on); };`,
      `export const register = (on) => { [on].forEach((o) => o("prompt.context", h)); };`,
      `export const register = (on) => { use({ on }); };`,
      `export const register = (on) => { (0, on)("prompt.context", h); };`,
      `export const register = (on) => { on.call(undefined, "prompt.context", h); };`,
      `export const register = (on) => { on?.("prompt.context", h); };`,
      // In a nested function.
      `export const register = (on) => { function inner() { on("prompt.context", h); } inner(); };`,
      `export const register = (on) => { setTimeout(() => { on("prompt.context", h).catch(d); }); };`,
      // Something other than exactly one .catch(handler).
      `export const register = (on) => { on("prompt.context", h)?.catch(d); };`,
      `export const register = (on) => { on("prompt.context", h).catch?.(d); };`,
      `export const register = (on) => { on("prompt.context", h).catch(); };`,
      `export const register = (on) => { on("prompt.context", h).catch(d, d); };`,
      `export const register = (on) => { on("prompt.context", h).catch(...[d]); };`,
      `export const register = (on) => { on("prompt.context", h).catch(d).catch(d); };`,
      `export const register = (on) => { on("prompt.context", h).then(d); };`,
      `export const register = (on) => { on("prompt.context", h)["catch"](d); };`,
      `export const register = (on) => on("prompt.context", h).catch;`,
      // An event the CLI cannot read from the source.
      `export const register = (on) => { on(EVENT, h); };`,
      `export const register = (on) => { on(\`prompt.\${x}\`, h); };`,
      `export const register = (on) => { on(); };`,
      // No single exported register with a plain first parameter.
      `const register = (on) => { on("prompt.context", h); };`,
      `export default (on) => { on("prompt.context", h); };`,
      `export const register = ({ on }) => { on("prompt.context", h); };`,
      `export const register = (...on) => { on[0]("prompt.context", h); };`,
      `export const register = (on) => { on("a.b", h); };\nexport function register(on) { on("a.b", h); }`,
    ];
    for (const source of refused) expect(loadRule(source).problems.length, source).toBeGreaterThanOrEqual(1);
  });

  it("names that only look like the parameter are not uses of it", () => {
    const source = `export const register = (on) => { on("prompt.context", h).catch(d); log.on; const o = { on: 1 }; };`;
    expect(loadRule(source).problems).toEqual([]);
  });
});

describe("T40 r3 the shipped hooks modules obey the CLI's load rule", () => {
  it("every module hooks.json names has a registration shape the CLI loads", () => {
    const modules = shippedModules();
    expect(modules.length).toBeGreaterThanOrEqual(1);
    for (const m of modules) {
      expect(PLUGIN_MODULE_SUFFIXES.some((s) => m.file.endsWith(s))).toBe(true);
      expect(loadRule(m.source, m.file).problems, `${m.file}: ${WHY}`).toEqual([]);
    }
  });

  it("the plugin registers exactly one hook, prompt.context, with its fail-closed handler chained at the call", () => {
    const registrations = shippedModules().flatMap((m) => loadRule(m.source, m.file).registrations);
    expect(
      registrations,
      'one statement: on("prompt.context", dropPersonalContext).catch(dropAllContext). Without the .catch a failed hook is skipped and the e-mail is sent',
    ).toEqual([{ event: "prompt.context", hook: "dropPersonalContext", handler: "dropAllContext" }]);
  });

  it("the shipped modules call nothing on $ (the validator has rules for $ calls this test does not model)", () => {
    for (const m of shippedModules()) expect(m.source, m.file).not.toMatch(/\$\s*(\?\.|\.|\[)/);
  });

  // Green on round 2's module too: a fake `on` cannot refuse a spelling. It pins behaviour only.
  it("under the CLI's Registration rules (one .catch, none after register returned) the handler is set once and answers an empty context", async () => {
    let open = true;
    const made: { event: string; hook: unknown; handlers: unknown[] }[] = [];
    const on = (event: string, hook: unknown) => {
      if (made.some((r) => r.event === event)) throw new Error("zz a repeat throws");
      const reg = { event, hook, handlers: [] as unknown[] };
      made.push(reg);
      return {
        catch: (handler: unknown) => {
          if (!open) throw new Error("zz .catch after register() returned");
          if (reg.handlers.length > 0) throw new Error("zz a second .catch");
          reg.handlers.push(handler);
        },
      };
    };
    register(on as never);
    open = false;
    expect(made).toEqual([{ event: "prompt.context", hook: dropPersonalContext, handlers: [dropAllContext] }]);
    let below = 0;
    const next = async () => {
      below++;
      return { blocks: [{ name: "userEmail", text: EMAIL }] };
    };
    const handler = made[0]?.handlers[0] as (...args: unknown[]) => unknown;
    const answer = await handler({}, { blocks: [{ name: "userEmail", text: EMAIL }] }, next);
    expect(answer).toEqual({ blocks: [] });
    expect(below, "the handler asks nothing below it").toBe(0);
  });
});

// ------------------------------------------------------------------ 2. a change needs the real CLIs again

/**
 * The plugin's bytes as last accepted by the real CLIs. `claude plugin validate std/plugins/ultron-context` passed
 * for exactly these files on `clis`, with the report `./register.ts hooks: prompt.context` (plan.md, Round 3).
 * WHEN THIS TEST IS RED: the plugin or the SDK changed. Offline tests cannot tell whether the CLI still loads the
 * module. Run `claude plugin validate std/plugins/ultron-context` with the PATH CLI and with the SDK's bundled CLI
 * (`node_modules/@anthropic-ai/claude-agent-sdk-<platform>/claude[.exe]`), run `npm run test:live` (T33: the
 * validator and the T40 transcript scanner), and only then record the new digest, versions and date here.
 */
const VALIDATED = {
  digest: "412a754b0bd7f20d10d1a81f4f3f038c3c5a733c7a4a541cf9066f28575b7001",
  sdk: "0.3.331",
  clis: ["2.1.331 (bundled with SDK 0.3.331)", "2.1.332 (PATH)"],
  date: "2026-11-27",
};

/** sha256 over the plugin's required files (name and text, line endings normalised), in the file check's order. */
function pluginDigest(dir: string): string {
  const r = inspectPlugin(dir);
  if (!r.ok) throw new Error(`not a plugin folder: ${r.problem}`);
  const hash = createHash("sha256");
  for (const file of r.files) {
    const text = readFileSync(join(dir, ...file.split("/")), "utf8").replace(/\r\n?/g, "\n");
    hash.update(file).update(String.fromCodePoint(0)).update(text).update(String.fromCodePoint(0));
  }
  return hash.digest("hex");
}

describe("T40 r3 a change to the plugin or the SDK is red until the real CLIs were asked again", () => {
  const HOW = `re-validate with the real CLIs and run \`npm run test:live\`, then record the new values in VALIDATED (last validated ${VALIDATED.date} on ${VALIDATED.clis.join(" and ")})`;

  it("the shipped plugin's files are the ones the real CLIs validated", () => {
    expect(pluginDigest(CONTEXT_PLUGIN_DIR), `std/plugins/ultron-context changed: ${HOW}`).toBe(VALIDATED.digest);
  });

  it("the SDK (and so its bundled CLI) is the version the plugin was validated with", () => {
    const pkg = JSON.parse(readFileSync(resolve(CONTEXT_PLUGIN_DIR, "..", "..", "..", "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    expect(
      pkg.dependencies?.["@anthropic-ai/claude-agent-sdk"],
      `the SDK version changed, and with it the CLI that loads the plugin: ${HOW}`,
    ).toBe(VALIDATED.sdk);
  });

  it("the digest sees any change to a module, hooks.json or the manifest, and ignores line endings", () => {
    const same = copyAs("same");
    expect(pluginDigest(same)).toBe(pluginDigest(CONTEXT_PLUGIN_DIR));
    const moduleFile = join(same, "hooks", "register.ts");
    const text = readFileSync(moduleFile, "utf8");
    writeFileSync(moduleFile, text.replace(/\r?\n/g, "\r\n"), "utf8");
    expect(pluginDigest(same), "CRLF line endings").toBe(pluginDigest(CONTEXT_PLUGIN_DIR));
    writeFileSync(moduleFile, `${text}\n// zz one more line\n`, "utf8");
    expect(pluginDigest(same)).not.toBe(pluginDigest(CONTEXT_PLUGIN_DIR));
    const manifest = copyAs("manifest");
    writeFileSync(join(manifest, ".claude-plugin", "plugin.json"), JSON.stringify({ name: NAME, version: "9.9.9" }));
    expect(pluginDigest(manifest)).not.toBe(pluginDigest(CONTEXT_PLUGIN_DIR));
    const second = copyAs("second");
    writeFileSync(join(second, "hooks", "extra.ts"), "export const register = () => {};\n", "utf8");
    expect(pluginDigest(second), "a file hooks.json does not name is not part of the plugin").toBe(VALIDATED.digest);
    writeFileSync(join(second, "hooks", "hooks.json"), JSON.stringify({ modules: ["./register.ts", "./extra.ts"] }));
    expect(pluginDigest(second), "a module added to hooks.json").not.toBe(VALIDATED.digest);
  });
});

// ------------------------------------------------------------------ 3. the CLI's `<folder>@inline` error tag

const row = (path: string, name = NAME) => ({ name, path, version: "0.1.0" });
const init = (extra: Record<string, unknown>) => ({
  type: "system",
  subtype: "init",
  session_id: "zz-s1",
  claude_code_version: "0.0.0-zz",
  ...extra,
});
const success = { type: "result", subtype: "success", is_error: false, session_id: "zz-s1", num_turns: 1 };

describe("T40 r3 a load error tagged '<folder>@inline' with no path is about the plugin in that folder", () => {
  const FOLDER = "zz-other-folder";
  const error = (plugin: string, extra: Record<string, unknown> = {}) => ({
    plugin,
    type: "path-not-found",
    message: MARK,
    ...extra,
  });

  it("a plugin whose folder name differs from its manifest name: refused, listed or not", () => {
    const dir = copyAs("renamed", FOLDER);
    const mine = [{ name: NAME, path: dir }];
    expect(inspectPlugin(dir), "the manifest name may differ from the folder").toMatchObject({ ok: true, name: NAME });
    for (const plugins of [[row(dir)], []]) {
      const p = pluginLoadProblem(init({ plugins, plugin_errors: [error(`${FOLDER}@inline`)] }), mine);
      expect(p).toMatch(
        /session plugin did not load: the CLI reported a load error for ultron-context \(path-not-found\)/,
      );
      expect(p).toContain(dir);
      expect(p, "the CLI's message text is never copied").not.toContain(MARK);
      expect(p).not.toContain("\n");
    }
  });

  it("the plugin path in another spelling (a trailing separator, relative to the cwd) is the same folder", () => {
    const dir = copyAs("spelled", FOLDER);
    const errors = { plugins: [row(dir)], plugin_errors: [error(`${FOLDER}@inline`)] };
    expect(pluginLoadProblem(init(errors), [{ name: NAME, path: `${dir}${sep}` }])).toMatch(/load error/);
    expect(pluginLoadProblem(init(errors), [{ name: NAME, path: join("spelled", FOLDER) }], scratch)).toMatch(
      /load error/,
    );
  });

  it("the folder name is compared as the platform compares folder names", () => {
    const dir = copyAs("cased", FOLDER);
    const p = pluginLoadProblem(
      init({ plugins: [row(dir)], plugin_errors: [error(`${FOLDER.toUpperCase()}@inline`)] }),
      [{ name: NAME, path: dir }],
    );
    if (process.platform === "win32") expect(p).toMatch(/load error/);
    else expect(p).toBeUndefined();
  });

  it("no over-refusal: another folder's tag, a path elsewhere, a marketplace plugin of that name, an empty tag", () => {
    const dir = copyAs("mine", FOLDER);
    const mine = [{ name: NAME, path: dir }];
    const elsewhere = join(scratch, "elsewhere", FOLDER);
    const others = [
      error("zz-unrelated@inline"),
      error(`${FOLDER}-2@inline`),
      error(`zz-${FOLDER}@inline`),
      error(`${FOLDER}@inline`, { path: elsewhere }),
      error(`${FOLDER}@zz-market`),
      error(FOLDER),
      error("@inline"),
      error(`${FOLDER}@inline@inline`),
      error(`${FOLDER}@INLINE`),
    ];
    for (const e of others) {
      expect(
        pluginLoadProblem(init({ plugins: [row(dir)], plugin_errors: [e] }), mine),
        JSON.stringify(e),
      ).toBeUndefined();
    }
    expect(
      pluginLoadProblem(init({ plugins: [row(dir)], plugin_errors: [error(`${FOLDER}@inline`, { path: dir })] }), mine),
      "with a path, the path decides",
    ).toMatch(/load error/);
  });

  it("the shipped folder (named as its manifest) is matched as before", () => {
    const mine = [{ name: NAME, path: CONTEXT_PLUGIN_DIR }];
    const p = pluginLoadProblem(
      init({ plugins: [row(CONTEXT_PLUGIN_DIR)], plugin_errors: [error(`${NAME}@inline`)] }),
      mine,
    );
    expect(p).toMatch(/load error for ultron-context \(path-not-found\)/);
  });

  it("through SdkDriver: the session is stopped (closed, aborted, no event)", async () => {
    const dir = copyAs("driver", FOLDER);
    const o = { cwd: scratch, plugins: [{ type: "local", path: dir }], abortController: new AbortController() };
    const f = fakeQuery([init({ plugins: [row(dir)], plugin_errors: [error(`${FOLDER}@inline`)] }), success]);
    const r = await drive(f.query, o);
    expect(r.error).toMatch(/did not load: the CLI reported a load error for ultron-context/);
    expect(r.events).toBe(0);
    expect(f.seen).toMatchObject({ calls: 1, pulled: 1, closed: 1 });
    expect(o.abortController.signal.aborted).toBe(true);
  });
});

/** A fake SDK `Query`: an async iterator with `close()`, counting what the driver does to it. */
function fakeQuery(messages: unknown[]) {
  const seen = { calls: 0, pulled: 0, closed: 0 };
  let i = 0;
  const stream = {
    [Symbol.asyncIterator]() {
      return stream;
    },
    async next() {
      seen.pulled++;
      return i < messages.length ? { value: messages[i++], done: false } : { value: undefined, done: true };
    },
    async return() {
      return { value: undefined, done: true };
    },
    close() {
      seen.closed++;
    },
  };
  const query = (() => {
    seen.calls++;
    return stream;
  }) as never;
  return { query, seen };
}

async function drive(query: never, options: Record<string, unknown>): Promise<{ events: number; error: string }> {
  let events = 0;
  try {
    for await (const _e of new SdkDriver({ query, allowApiKey: true }).run({ key: "X.y", prompt: "p", options }))
      events++;
    return { events, error: "" };
  } catch (e) {
    return { events, error: String((e as Error).message) };
  }
}

// ------------------------------------------------------------------ 4. the start-up check is an alarm, not a guard

describe("T40 r3 the start-up refusal says what it is: an alarm after the fact", () => {
  // Measured live (round 2 tester, call 4): ultron aborted at the init message; the CLI still sent both requests
  // about 83 ms later, with the e-mail. Only the file check before query() prevents a send.
  const ALARM =
    /; session stopped, but the CLI may already have sent this turn's requests with the account e-mail in them \(this check is an alarm after the fact, not a guard\)$/;
  const P = CONTEXT_PLUGIN_DIR;
  const mine = [{ name: NAME, path: P }];

  it("every 'did not load' line says the requests may already have been sent, in one line", () => {
    const cases: Record<string, unknown>[] = [
      { plugins: [] },
      { plugins: [row(P)], plugin_errors: [{ plugin: NAME, type: "hook-load-failed", message: MARK }] },
      { plugins: [row(P)], plugin_errors: [{ plugin: "inline[0]", type: "path-not-found", message: MARK }] },
      { plugins: "x" },
      { plugins: [row(P)], plugin_errors: "x" },
    ];
    for (const extra of cases) {
      const p = String(pluginLoadProblem(init(extra), mine));
      expect(p, JSON.stringify(extra)).toMatch(/^ultron's session plugin did not load: /);
      expect(p, JSON.stringify(extra)).toMatch(ALARM);
      expect(p).not.toContain("\n");
      expect(p).not.toContain(MARK);
      expect(p, "no claim that the send was prevented").not.toMatch(
        /nothing was sent|never sent|not sent|before any request|prevented|protect/i,
      );
    }
  });

  it("the driver's error is that line, and the events after the init message are not read", async () => {
    const o = { cwd: scratch, plugins: contextPlugins(), abortController: new AbortController() };
    const f = fakeQuery([init({ plugins: [] }), { type: "assistant", session_id: "zz-s1", text: EMAIL }, success]);
    const r = await drive(f.query, o);
    expect(r.error).toMatch(/not in the CLI's start-up list/);
    expect(r.error).toMatch(ALARM);
    expect(r.error).not.toContain(EMAIL);
    expect(r.events).toBe(0);
    expect(f.seen).toMatchObject({ pulled: 1, closed: 1 });
  });

  it("the refusal before query() claims no send: there nothing was started", async () => {
    const dir = copyAs("gone");
    rmSync(join(dir, "hooks", "register.ts"));
    const options = { cwd: scratch, plugins: [{ type: "local", path: dir }] };
    expect(() => assertPluginsPresent(options)).toThrow(/plugin is missing or broken: hooks\/register\.ts is missing/);
    const f = fakeQuery([init({ plugins: [row(dir)] }), success]);
    const r = await drive(f.query, options);
    expect(r.error).toMatch(/missing or broken/);
    expect(r.error).not.toMatch(/may already have sent|alarm/);
    expect(f.seen.calls, "query() was never called").toBe(0);
  });
});
