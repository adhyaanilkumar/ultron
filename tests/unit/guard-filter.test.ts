// T20 developer unit tests: PostToolUse search-result filter (spec 4.2, decisions 25, 26).
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { type FilterEnv, filterSearchOutput } from "../../src/guard/filter.js";
import { createGuard, type GuardContext } from "../../src/guard/index.js";

let base: string;
let cwd: string;
let ok: string;
let bad: string;
let env: FilterEnv;

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "guard filter "))); // long names, as canonical() gives
  cwd = join(base, "cwd");
  ok = join(cwd, "ok");
  bad = join(base, "bad");
  mkdirSync(ok, { recursive: true });
  mkdirSync(bad, { recursive: true });
  writeFileSync(join(ok, "a-b.md"), "TOKEN a\n");
  writeFileSync(join(ok, "c.md"), "TOKEN c\n");
  writeFileSync(join(bad, "secret.md"), "TOKEN s\n");
  symlinkSync(bad, join(ok, "lnk"), process.platform === "win32" ? "junction" : "dir");
  // A Read is allowed only under cwd; the realpath decides (the junction target is outside).
  env = {
    cwd,
    allows: (c) => c.abs.toLowerCase().startsWith(cwd.toLowerCase()) && !c.abs.toLowerCase().includes("bad"),
  };
});

const glob = (filenames: string[], extra: Record<string, unknown> = {}) => ({
  durationMs: 1,
  numFiles: filenames.length,
  filenames,
  truncated: false,
  ...extra,
});

describe("filterSearchOutput: Glob and Grep filenames", () => {
  it("keeps the output unchanged when every hit is allowed", () => {
    const r = filterSearchOutput("Glob", {}, glob([join(ok, "c.md"), join(ok, "a-b.md")]), env);
    expect(r.action).toBe("keep");
  });

  it("drops a hit through a junction to a denied dir and fixes counts", () => {
    const files = [join(ok, "c.md"), join(ok, "lnk", "secret.md")];
    const r = filterSearchOutput("Glob", {}, glob(files, { totalMatches: 2, countIsComplete: true }), env);
    expect(r.action).toBe("replace");
    if (r.action !== "replace") return;
    const out = r.output as Record<string, unknown>;
    expect(out.filenames).toEqual([join(ok, "c.md")]);
    expect(out.numFiles).toBe(1);
    expect(out).not.toHaveProperty("totalMatches");
    expect(out).not.toHaveProperty("countIsComplete");
    expect(r.removed).toBe(1);
  });

  it("drops absolute hits from outside the allowed set", () => {
    const r = filterSearchOutput("Glob", {}, glob([join(bad, "secret.md")]), env);
    expect(r.action === "replace" && (r.output as { filenames: string[] }).filenames).toEqual([]);
  });

  it("resolves relative hits against the cwd and the call's path; every reading must allow", () => {
    // "c.md" relative to path=ok is allowed; relative to cwd it is cwd/c.md (missing, still under cwd): allowed.
    expect(filterSearchOutput("Glob", { path: ok }, glob(["c.md"]), env).action).toBe("keep");
    // "lnk/secret.md" relative to path=ok goes through the junction: dropped.
    const r = filterSearchOutput("Glob", { path: ok }, glob(["lnk/secret.md"]), env);
    expect(r.action).toBe("replace");
  });

  it("Grep files_with_matches is filtered the same way", () => {
    const resp = {
      mode: "files_with_matches",
      numFiles: 2,
      filenames: [join(ok, "c.md"), join(ok, "lnk", "secret.md")],
    };
    const r = filterSearchOutput("Grep", { pattern: "TOKEN" }, resp, env);
    expect(r.action === "replace" && r.output).toEqual({
      mode: "files_with_matches",
      numFiles: 1,
      filenames: [join(ok, "c.md")],
    });
  });
});

describe("filterSearchOutput: Grep content and count", () => {
  it("drops content lines of denied files, keeps allowed ones and separators, fixes numLines", () => {
    const content = [
      `${join(ok, "a-b.md")}:1:TOKEN a`,
      "--",
      `${join(ok, "lnk", "secret.md")}:1:TOKEN s`,
      `${join(ok, "a-b.md")}-2-context`,
    ].join("\n");
    const resp = { mode: "content", numFiles: 2, filenames: [], content, numLines: 4 };
    const r = filterSearchOutput("Grep", { output_mode: "content" }, resp, env);
    expect(r.action).toBe("replace");
    if (r.action !== "replace") return;
    const out = r.output as Record<string, unknown>;
    expect(out.content).toBe([`${join(ok, "a-b.md")}:1:TOKEN a`, "--", `${join(ok, "a-b.md")}-2-context`].join("\n"));
    expect(out.numLines).toBe(3);
    expect(out.numFiles).toBe(1);
    expect(String(out.content)).not.toContain("secret");
  });

  it("drops content lines with no recognisable file prefix (fail closed)", () => {
    const resp = { mode: "content", numFiles: 1, filenames: [], content: "nowhere:1:TOKEN", numLines: 1 };
    const r = filterSearchOutput("Grep", {}, resp, env);
    expect(r.action === "replace" && (r.output as { content: string }).content).toBe("");
  });

  it("a Grep on one file: lines carry no prefix and stand or fall with that file", () => {
    const resp = { mode: "content", numFiles: 1, filenames: [], content: "TOKEN s", numLines: 1 };
    expect(filterSearchOutput("Grep", { path: join(ok, "c.md") }, resp, env).action).toBe("keep");
    const r = filterSearchOutput("Grep", { path: join(ok, "lnk", "secret.md") }, resp, env);
    expect(r.action === "replace" && JSON.stringify(r.output)).not.toContain("TOKEN");
  });

  it("count mode: numMatches is recomputed from the kept lines", () => {
    const content = `${join(ok, "c.md")}:3\n${join(ok, "lnk", "secret.md")}:5`;
    const resp = { mode: "count", numFiles: 2, filenames: [], content, numMatches: 8 };
    const r = filterSearchOutput("Grep", { output_mode: "count" }, resp, env);
    expect(r.action === "replace" && (r.output as { numMatches: number }).numMatches).toBe(3);
  });
});

describe("filterSearchOutput: fail closed", () => {
  for (const [name, resp] of [
    ["a raw string", `/x/secret.md`],
    ["null", null],
    ["an unknown key", { ...glob([]), extra: "/x/secret.md" }],
    ["non-string filenames", { ...glob([]), filenames: [{ p: "/x/secret.md" }] }],
    ["a non-string content", { mode: "content", numFiles: 0, filenames: [], content: ["/x/secret.md"] }],
  ] as const) {
    it(`withholds ${name}`, () => {
      const r = filterSearchOutput("Glob", {}, resp, env);
      expect(r.action).toBe("replace");
      expect(JSON.stringify(r.action === "replace" ? r.output : null)).not.toContain("secret");
    });
  }

  it("withholds output of a tool it does not filter", () => {
    expect(filterSearchOutput("Read", {}, glob([]), env).action).toBe("replace");
  });
});

describe("createGuard PostToolUse wiring", () => {
  function ctx(over: Partial<GuardContext> = {}): GuardContext {
    const root = join(base, "proj");
    const me = join(root, ".agents", "Me", "m1");
    mkdirSync(join(me, "private"), { recursive: true });
    return {
      className: "Me",
      classChain: ["Me"],
      package: "p",
      instanceDir: me,
      projectRoot: root,
      workspaceRoot: join(base, "ws"),
      workspace: "none",
      tools: ["Glob", "Grep"],
      ...over,
    };
  }
  const post = async (g: ReturnType<typeof createGuard>, response: unknown) => {
    const m = g.hooks.PostToolUse[0];
    expect(m?.matcher).toBe("Glob|Grep");
    expect(m?.onFailure).toBe("block");
    const h = m?.hooks[0];
    if (!h) throw new Error("no hook");
    const input = { hook_event_name: "PostToolUse", tool_name: "Glob", tool_input: {}, tool_response: response };
    return h(input, "tu1", { signal: new AbortController().signal });
  };

  it("PreToolUse matchers fail closed too", () => {
    for (const m of createGuard(ctx()).hooks.PreToolUse) expect(m.onFailure).toBe("block");
  });

  it("replaces filtered output via updatedToolOutput", async () => {
    const r = await post(createGuard(ctx()), glob([join(bad, "secret.md")]));
    expect(r.hookSpecificOutput?.hookEventName).toBe("PostToolUse");
    expect(r.hookSpecificOutput && "updatedToolOutput" in r.hookSpecificOutput).toBe(true);
    expect(JSON.stringify(r)).not.toContain("secret");
  });

  it("an error inside the filter (here: the journal) withholds the output", async () => {
    const g = createGuard(
      ctx({
        journal: () => {
          throw new Error("journal down");
        },
      }),
    );
    const r = await post(g, glob([join(bad, "secret.md")]));
    expect(r.hookSpecificOutput && "updatedToolOutput" in r.hookSpecificOutput).toBe(true);
    expect(JSON.stringify(r)).not.toContain("secret");
  });

  it("filtering never counts as a denial", async () => {
    const g = createGuard(ctx());
    await post(g, glob([join(bad, "secret.md")]));
    expect(g.denials).toBe(0);
  });
});
